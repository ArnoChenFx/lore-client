//! 原生宿主的只读门面。保留适配层的路径检查、仓库身份和阻塞调度，
//! 不向 TSX 导出任意命令分派器、上游事件、存储句柄或账户凭据。
use super::*;

pub use super::{
    LoreCommandError, LoreRevisionChange, LoreRevisionFile, LoreRevisionHistoryEntry, LoreTag,
};

/// 只在第一次实际读取前配置全局并发，NSH 枚举模块、生成类型时不启动 Lore。
fn context(root: Option<&str>) -> OperationContext {
    static START: std::sync::Once = std::sync::Once::new();
    static NEXT: AtomicU64 = AtomicU64::new(1);
    START.call_once(|| {
        let _ = lore::set_thread_limit(8);
    });
    OperationContext {
        request_id: format!("reader-{}", NEXT.fetch_add(1, Ordering::Relaxed)),
        workspace_key: root.map(str::to_owned),
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReaderBranch {
    pub id: String,
    pub name: String,
    pub latest: Option<String>,
    pub current: bool,
    pub remote: bool,
    pub archived: bool,
}

/// HEAD、当前分支和历史查询的起点可以是三个不同的值。切换历史起点不检出工作区。
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReaderWorkspace {
    pub root: String,
    pub branch: String,
    pub head: Option<String>,
    pub anchor: Option<String>,
    pub branches: Vec<ReaderBranch>,
    pub tags: Vec<LoreTag>,
    pub entries: Vec<LoreRevisionHistoryEntry>,
    pub remote_state: &'static str,
}

fn revision_id(value: &Value) -> Option<String> {
    value
        .as_str()
        .filter(|id| !id.is_empty() && !is_zero_hash(id))
        .map(str::to_owned)
}

/// 只投影当前命令的稳定错误类型。不会把服务端原始事件或账户信息写入页面状态。
fn check_status(status: i32, events: &[Value]) -> Result<(), LoreCommandError> {
    if status == 0 {
        return Ok(());
    }
    let code = if operation_failure_indicates_unauthenticated(status, events) {
        "auth_required"
    } else {
        match status {
            17 | 19 => "reader_permission_denied",
            28 | 29 => "reader_offline",
            30..=32 | 193..=195 => "reader_unavailable",
            9 => "reader_unsupported",
            8 | 89 => "reader_invalid_repository",
            79..=88 | 90..=92 => "reader_missing_object",
            _ => "reader_operation_failed",
        }
    };
    Err(LoreCommandError::new(
        code,
        format!("Lore read failed: {}", describe_status_code(status)),
    ))
}

fn parse_branches(events: &[Value]) -> Result<Vec<ReaderBranch>, LoreCommandError> {
    events
        .iter()
        .filter(|event| event["tagName"] == "branchListEntry")
        .map(|event| {
            let item = &event["data"];
            let name = item["name"]
                .as_str()
                .filter(|name| !name.is_empty())
                .ok_or_else(|| {
                    LoreCommandError::new("reader_invalid_repository", "Missing branch name")
                })?;
            let remote = item["location"]
                .as_str()
                .is_some_and(|s| s.eq_ignore_ascii_case("remote"));
            let id = item["id"]
                .as_str()
                .filter(|id| !id.is_empty())
                .unwrap_or(name);
            Ok(ReaderBranch {
                id: format!("{}:{id}", if remote { "remote" } else { "local" }),
                name: name.to_owned(),
                latest: revision_id(&item["latest"]),
                current: !remote && item["isCurrent"].as_bool() == Some(true),
                remote,
                archived: item["archived"].as_bool() == Some(true),
            })
        })
        .collect()
}

/// 选中普通目录时只报告未受管理。损坏的仓库保留原始现场，不初始化、修复或切换任何分支。
pub async fn open(directory: String, limit: u32) -> Result<ReaderWorkspace, LoreCommandError> {
    let probe = repository::lore_repository_probe(context(None), directory).await?;
    let root = probe.repository_path.ok_or_else(|| {
        LoreCommandError::new(
            "reader_unmanaged",
            "The selected directory is outside a Lore repository",
        )
    })?;
    let ctx = context(Some(&root));
    let path = root.clone();
    let (branch, head, online, remote_state) = run_lore_task(ctx.clone(), move || {
        let status = read_revision_status(&path)?;
        check_status(status.status, &status.events)?;
        let item = status
            .events
            .iter()
            .find(|item| item["tagName"] == "repositoryStatusRevision")
            .map(|event| &event["data"])
            .ok_or_else(|| {
                LoreCommandError::new("reader_invalid_repository", "Missing status revision")
            })?;
        let branch = item["branchName"].as_str().unwrap_or_default().to_owned();
        let available = item["remoteAvailable"].as_bool() == Some(true);
        let online = available && item["remoteAuthorized"].as_bool() == Some(true);
        let configured = read_repository_configuration(Path::new(&path))?
            .remote_url
            .is_some();
        let remote_state = if online {
            "online"
        } else if !configured {
            "local"
        } else if available || item["remoteUnauthenticated"].as_bool() == Some(true) {
            "unauthorized"
        } else {
            "offline"
        };
        Ok((branch, revision_id(&item["revision"]), online, remote_state))
    })
    .await?;
    let list = branch::lore_branch_list(ctx.clone(), root.clone(), true, online).await?;
    check_status(list.status, &list.events)?;
    let branches = parse_branches(&list.events)?;
    // 本地分支 Latest 优先，脱离分支或缺失指针才从锚点开始。全零哨兵不是真实历史。
    let anchor = branches
        .iter()
        .find(|b| !b.remote && !b.archived && b.latest.is_some() && (b.current || b.name == branch))
        .and_then(|b| b.latest.clone())
        .or_else(|| head.clone());
    let entries = match &anchor {
        Some(id) => history(root.clone(), id.clone(), limit).await?,
        None => Vec::new(),
    };
    let tags = composition::lore_tag_list(ctx, root.clone()).await?;
    Ok(ReaderWorkspace {
        root,
        branch,
        head,
        anchor,
        branches,
        tags,
        entries,
        remote_state,
    })
}

/// 只接受明确的修订 ID。分支与标签菜单都先解析精确指针，查询不会改变附着态。
pub async fn history(
    root: String,
    revision: String,
    limit: u32,
) -> Result<Vec<LoreRevisionHistoryEntry>, LoreCommandError> {
    let revision = validate_revision(&revision)?;
    let result = history::lore_revision_history(
        context(Some(&root)),
        root,
        Some(limit),
        Some(revision),
        None,
        None,
        Some(false),
    )
    .await?;
    check_status(result.status, &result.events)?;
    Ok(result.entries)
}

/// 只读树的轻量清单与单文件补丁走不同的并发通道。根修订保留 None，不能替换成 HEAD。
pub async fn changes(
    root: String,
    source: Option<String>,
    target: String,
) -> Result<Vec<LoreRevisionChange>, LoreCommandError> {
    workspace::lore_revision_changes(context(Some(&root)), root, source, target).await
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReaderPatch {
    pub path: String,
    pub patch: String,
    pub binary: bool,
}

// QuickJS 和绘制器都会临时持有补丁。两个不可变端点先核对大小，再交给 Lore，
// 根修订、删除以及较小文件覆盖大文件的场景均使用同一个限制。
const TEXT_LIMIT: u64 = workspace::DEFAULT_WORKSPACE_TEXT_LIMIT_BYTES;

fn has_asset_preview(path: &Path) -> bool {
    binary_preview_format(path)
        .is_some_and(|(_, mime)| !matches!(mime, "image/svg+xml" | "text/csv"))
}

/// 该入口永远只传一条已验证路径。Lore 没有返回对应文件时不能把空结果当作“无差异”。
pub async fn diff(
    root: String,
    source: Option<String>,
    target: String,
    path: String,
) -> Result<ReaderPatch, LoreCommandError> {
    let relative = validate_repository_relative_path(&path)?;
    if has_asset_preview(&relative) {
        return Ok(ReaderPatch {
            path,
            patch: String::new(),
            binary: true,
        });
    }
    let path = relative
        .to_string_lossy()
        .replace(std::path::MAIN_SEPARATOR, "/");
    let target = validate_revision(&target)?;
    let source = source.as_deref().map(validate_revision).transpose()?;
    let probe_root = root.clone();
    let probe_path = path.clone();
    let endpoints = [source.clone(), Some(target.clone())];
    run_lore_task(context(Some(&root)), move || {
        for revision in endpoints.into_iter().flatten() {
            let files = collect_revision_tree_files_at_paths(
                &probe_root,
                &revision,
                std::slice::from_ref(&probe_path),
            )?;
            if files.iter().any(|file| file.size > TEXT_LIMIT) {
                return Err(LoreCommandError::new(
                    "reader_too_large",
                    "File exceeds the native text diff limit",
                ));
            }
        }
        Ok(())
    })
    .await?;
    let result = workspace::lore_revision_diff(
        context(Some(&root)),
        root,
        source,
        target,
        vec![path.clone()],
        Some(3),
        None,
        None,
    )
    .await?;
    let patch = result
        .events
        .iter()
        .filter(|event| event["tagName"] == "fileDiff")
        .map(|event| &event["data"])
        .find(|data| data["path"] == path)
        .and_then(|data| data["patch"].as_str())
        .ok_or_else(|| {
            LoreCommandError::new("reader_missing_object", "Missing selected file diff")
        })?;
    if patch.len() as u64 > TEXT_LIMIT * 2 {
        return Err(LoreCommandError::new(
            "reader_too_large",
            "Patch exceeds the native text diff limit",
        ));
    }
    let binary = patch
        .lines()
        .take_while(|line| !line.starts_with("@@"))
        .any(|line| {
            line == "Binary files differ"
                || line.starts_with("Binary files ") && line.ends_with(" differ")
        });
    Ok(ReaderPatch {
        path,
        patch: if binary {
            String::new()
        } else {
            patch.to_owned()
        },
        binary,
    })
}

pub async fn files(
    root: String,
    revision: String,
) -> Result<Vec<LoreRevisionFile>, LoreCommandError> {
    workspace::lore_revision_files(context(Some(&root)), root, revision).await
}

/// NSH 偏好与 Tauri 的会话及账户隔离。只在应用配置目录保存非敏感选项。
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Preferences {
    pub language: Option<String>,
    pub theme: String,
    pub sidebar: bool,
    pub split: bool,
    pub inspector: String,
    pub tree: bool,
    pub last_root: Option<String>,
    pub sidebar_width: f64,
    pub inspector_width: f64,
    pub files_width: f64,
}

fn preferences_path() -> Result<PathBuf, LoreCommandError> {
    directories::BaseDirs::new()
        .map(|dirs| {
            dirs.config_dir()
                .join("com.arnochenfx.loreclient.native")
                .join("client-preferences.json")
        })
        .ok_or_else(|| {
            LoreCommandError::new(
                "reader_preferences_unavailable",
                "No application configuration directory",
            )
        })
}

fn decode_preferences(bytes: &[u8]) -> Result<Preferences, LoreCommandError> {
    let invalid = || {
        LoreCommandError::new(
            "reader_preferences_invalid",
            "Invalid native reader preferences",
        )
    };
    let value: Preferences = serde_json::from_slice(bytes).map_err(|_| invalid())?;
    if !matches!(value.theme.as_str(), "system" | "light" | "dark")
        || !matches!(value.inspector.as_str(), "overview" | "changes" | "files")
        || !matches!(value.language.as_deref(), None | Some("zh-CN" | "en-US"))
        || ![
            value.sidebar_width,
            value.inspector_width,
            value.files_width,
        ]
        .iter()
        .all(|n| n.is_finite() && *n > 0.0)
        || value
            .last_root
            .as_deref()
            .is_some_and(|path| !Path::new(path).is_absolute())
    {
        return Err(invalid());
    }
    Ok(value)
}

pub async fn preferences() -> Result<Option<Preferences>, LoreCommandError> {
    run_lore_task(context(None), || match fs::read(preferences_path()?) {
        Ok(bytes) => decode_preferences(&bytes).map(Some),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(LoreCommandError::new(
            "reader_preferences_unavailable",
            error.to_string(),
        )),
    })
    .await
}

pub async fn save_preferences(json: String) -> Result<(), LoreCommandError> {
    run_lore_task(context(None), move || {
        let value = decode_preferences(json.as_bytes())?;
        let path = preferences_path()?;
        let bytes = serde_json::to_vec_pretty(&value).map_err(|error| {
            LoreCommandError::new("reader_preferences_invalid", error.to_string())
        })?;
        fs::create_dir_all(path.parent().expect("preferences always have a parent"))
            .and_then(|_| crate::atomic_file::write_file_atomically(&path, &bytes))
            .map_err(|error| {
                LoreCommandError::new("reader_preferences_unavailable", error.to_string())
            })
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn branch_projection_keeps_location_and_never_uses_zero_as_an_anchor() {
        let events = [
            serde_json::json!({"tagName":"branchListEntry","data":{"name":"main","latest":"0000","id":"x","isCurrent":true,"location":"local"}}),
            serde_json::json!({"tagName":"branchListEntry","data":{"name":"main","latest":"ab","id":"x","isCurrent":true,"location":"remote"}}),
            serde_json::json!({"tagName":"branchListEntry","data":{"name":"old","latest":"cd","id":"y","archived":true}}),
        ];
        let branches = parse_branches(&events).unwrap();
        assert!(branches[0].current && branches[0].latest.is_none());
        assert_ne!(branches[0].id, branches[1].id);
        assert!(branches[1].remote && !branches[1].current);
        assert_eq!(branches[2].latest.as_deref(), Some("cd"));
        assert!(branches[2].archived);
    }

    #[test]
    fn native_settings_reject_unknown_keys_relative_paths_and_unsupported_modes() {
        let settings = serde_json::json!({
            "language":"zh-CN","theme":"dark","sidebar":true,"split":true,"inspector":"files","tree":false,
            "lastRoot":null,"sidebarWidth":210.0,"inspectorWidth":700,"filesWidth":200
        });
        assert!(decode_preferences(&serde_json::to_vec(&settings).unwrap()).is_ok());
        for (key, value) in [
            ("language", "other"),
            ("theme", "blue"),
            ("lastRoot", "../outside"),
            ("token", "invalid"),
        ] {
            let mut invalid = settings.clone();
            invalid[key] = Value::String(value.to_owned());
            assert!(decode_preferences(&serde_json::to_vec(&invalid).unwrap()).is_err());
        }
    }

    #[test]
    fn reader_never_forwards_specialized_assets_to_text_diff() {
        assert!(has_asset_preview(Path::new("Scene.GLB")));
        assert!(has_asset_preview(Path::new("Design.PDF")));
        assert!(!has_asset_preview(Path::new("Settings.ini")));
        assert!(!has_asset_preview(Path::new("Values.csv")));
        assert!(!has_asset_preview(Path::new("Icon.svg")));
    }

    #[test]
    fn reader_preserves_native_failure_classes() {
        for (status, code) in [
            (16, "auth_required"),
            (17, "reader_permission_denied"),
            (29, "reader_offline"),
            (32, "reader_unavailable"),
            (88, "reader_missing_object"),
            (9, "reader_unsupported"),
        ] {
            assert_eq!(check_status(status, &[]).unwrap_err().code, code);
        }
    }
}
