//! 原生宿主的只读门面。保留适配层的路径检查、仓库身份和阻塞调度，
//! 不向 TSX 导出任意命令分派器、上游事件、存储句柄或账户凭据。
use super::*;

pub use super::{
    LoreCommandError, LoreRevisionChange, LoreRevisionFile, LoreRevisionHistoryEntry, LoreTag,
    WorkspaceFileStamp,
};

/// 只在第一次实际读取前配置全局并发，NSH 枚举模块、生成类型时不启动 Lore。
fn context(root: Option<&str>) -> OperationContext {
    static NEXT: AtomicU64 = AtomicU64::new(1);
    crate::initialize_lore();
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
    /// 只需要最近的分支点作为第一父链边界，避免为每个分支传输完整祖先栈。
    pub branch_point: Option<String>,
}

/// HEAD、当前分支和历史查询的起点可以是三个不同的值。切换历史起点不检出工作区。
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReaderWorkspace {
    pub root: String,
    pub id: String,
    pub branch: String,
    pub head: Option<String>,
    pub anchor: Option<String>,
    pub branches: Vec<ReaderBranch>,
    pub tags: Vec<LoreTag>,
    pub entries: Vec<LoreRevisionHistoryEntry>,
    pub remote_state: &'static str,
    pub ahead: u64,
    pub behind: u64,
}

/// 固定版本的状态事件使用 u8，部分分支事件则是 bool。只把明确的真值视为成立，
/// 不允许仅凭有非空字段推断已连接、已获授权或分支归属。
fn flag(value: &Value) -> bool {
    value.as_bool() == Some(true) || value.as_u64() == Some(1) || value.as_str() == Some("true")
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
                current: !remote && flag(&item["isCurrent"]),
                remote,
                archived: flag(&item["archived"]),
                branch_point: item["stack"].as_array().and_then(|stack| {
                    stack
                        .iter()
                        .find_map(|point| revision_id(&point["revision"]))
                }),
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
    let (repository_id, branch, head, online, remote_state, ahead, behind) =
        run_lore_task(ctx.clone(), move || {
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
            let available = flag(&item["remoteAvailable"]);
            let online = available && flag(&item["remoteAuthorized"]);
            let configured = read_repository_configuration(Path::new(&path))?
                .remote_url
                .is_some();
            let remote_state = if online {
                "online"
            } else if !configured {
                "local"
            } else if available || flag(&item["remoteUnauthenticated"]) {
                "unauthorized"
            } else {
                "offline"
            };
            let local = item["revisionLocalNumber"].as_u64().unwrap_or_default();
            let remote = item["revisionRemoteNumber"].as_u64().unwrap_or_default();
            let ahead = if online && flag(&item["isLocalAhead"]) {
                local.saturating_sub(remote).max(1)
            } else {
                0
            };
            let behind = if online && flag(&item["isRemoteAhead"]) {
                remote.saturating_sub(local).max(1)
            } else {
                0
            };
            Ok((
                item["repository"].as_str().unwrap_or_default().to_owned(),
                branch,
                revision_id(&item["revision"]),
                online,
                remote_state,
                ahead,
                behind,
            ))
        })
        .await?;
    // 分支列表与标签列表彼此独立，联网打开时并发请求可省去一次完整远端往返延迟。
    // 使用 join! 等待双端完整结束并优先检查分支列表错误，避免 tag_metadata_read_failed 掩盖
    // auth_required / reader_offline / reader_permission_denied，也不提前丢弃阻塞任务。
    let (list_res, tags_res) = tokio::join!(
        branch::lore_branch_list(ctx.clone(), root.clone(), true, online),
        composition::lore_tag_list_with_remote(ctx, root.clone(), online),
    );
    let list = list_res?;
    check_status(list.status, &list.events)?;
    let tags = tags_res?;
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
    Ok(ReaderWorkspace {
        id: repository_id,
        root,
        branch,
        head,
        anchor,
        branches,
        tags,
        entries,
        remote_state,
        ahead,
        behind,
    })
}

/// 切换或关闭仓库标签时主动释放 Lore keep-alive 上下文与分类缓存，避免多仓库切换叠加常驻内存。
pub async fn release_repository(root: String) -> Result<(), LoreCommandError> {
    if root.trim().is_empty() {
        return Ok(());
    }
    let ctx = context(None);
    run_lore_task(ctx, move || {
        let Ok(canonical) = validate_existing_directory(&root, "Repository directory") else {
            return Ok(());
        };
        repository::prune_workspace_classification_cache(&canonical);
        // 若该路径从未打开过或上下文已自然过期，释放失败不阻塞前端切仓。
        let _ = repository_lifecycle::release_repository_cache(&canonical);
        Ok(())
    })
    .await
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
    context_lines: Option<u32>,
    ignore_whitespace_eol: Option<bool>,
    ignore_whitespace_inline: Option<bool>,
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
    let clamped_context = context_lines.map(|lines| lines.min(100)).or(Some(3));
    let result = workspace::lore_revision_diff(
        context(Some(&root)),
        root,
        source,
        target,
        vec![path.clone()],
        clamped_context,
        ignore_whitespace_eol,
        ignore_whitespace_inline,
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
    #[serde(default)]
    pub desktop: Option<DesktopOptions>,
    pub sidebar_width: f64,
    pub inspector_width: f64,
    pub files_width: f64,
}

/// 外部 Diff 工具及其无 Shell 参数模板。
///
/// 参数数组会逐项传给 `std::process::Command`；偏好层只限制大小，模板完整性在实际
/// 启动时校验，使用户编辑中间态不会导致整个偏好文件保存失败。
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(default, rename_all = "camelCase", deny_unknown_fields)]
pub struct ExternalDiffPreference {
    pub id: String,
    pub kind: String,
    pub name: String,
    pub executable: String,
    pub arguments: Vec<String>,
    pub primary: bool,
}

impl Default for ExternalDiffPreference {
    fn default() -> Self {
        Self {
            id: "diff-none".to_owned(),
            kind: "none".to_owned(),
            name: String::new(),
            executable: String::new(),
            arguments: vec!["{before}".to_owned(), "{after}".to_owned()],
            primary: false,
        }
    }
}

/// 两种宿主保存相同的参数数组。允许尚在编辑的空名称、空模板，执行前仍由适配层
/// 检查必填占位符。不允许超长字段、嵌入 NUL 或在同一组保留多个主工具。
pub(crate) fn valid_tool_group(tools: &[ExternalDiffPreference]) -> bool {
    tools.len() <= 32
        && tools.iter().filter(|t| t.primary).count() <= 1
        && tools.iter().all(|t| {
            matches!(
                t.kind.as_str(),
                "none" | "vscode" | "cursor" | "beyondCompare" | "p4merge" | "meld" | "custom"
            ) && !t.id.is_empty()
                && t.id.len() <= 128
                && !t.id.contains('\0')
                && t.name.len() <= 128
                && !t.name.contains('\0')
                && t.executable.len() <= 4096
                && !t.executable.contains('\0')
                && t.arguments.len() <= 64
                && t.arguments
                    .iter()
                    .all(|arg| arg.len() <= 4096 && !arg.contains('\0'))
        })
}

/// 宿主偏好只接受列举的非敏感字段。不要把表单、会话日志或一次性身份凭据整体序列化。
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DesktopOptions {
    #[serde(default)]
    pub bindings: Vec<RepositoryAuthAccountBinding>,
    pub open_roots: Vec<String>,
    pub recent_roots: Vec<String>,
    pub view: String,
    pub identity: String,
    pub server: String,
    pub stage_split: f64,
    #[serde(default = "default_changes_width")]
    pub changes_width: f64,
    #[serde(default = "default_browser_width")]
    pub browser_width: f64,
    pub context_lines: u32,
    #[serde(default)]
    pub ignore_whitespace: bool,
    #[serde(default)]
    pub ignore_whitespace_eol: Option<bool>,
    #[serde(default)]
    pub ignore_whitespace_inline: Option<bool>,
    #[serde(default)]
    pub expand_full_file: bool,
    #[serde(default = "default_dark_color_scheme")]
    pub dark_color_scheme: String,
    #[serde(default = "default_light_color_scheme")]
    pub light_color_scheme: String,
    pub binary_diff: bool,
    pub binary_limit: f64,
    #[serde(default)]
    pub auto_check_updates: Option<bool>,
    pub watch: bool,
    pub diff_tool: String,
    pub merge_tool: String,
    // 缺失时迁移旧路径或启用预设。显式空数组表示用户已移除整组工具，重启不能重新添加。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub external_diff_tools: Option<Vec<ExternalDiffPreference>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub external_merge_tools: Option<Vec<ExternalDiffPreference>>,
    pub flat_history: bool,
    // 旧的原生偏好只记录检查器宽度。首次使用紧凑布局时从窗口宽度求中栏默认值，
    // 只有用户实际调整了分隔线才保存固定值。None 表示继续随窗口自适应。
    #[serde(default)]
    pub primary_width: Option<f64>,
    #[serde(default)]
    pub inspector_collapsed: bool,
    #[serde(default)]
    pub local_changes_diff_visible: Option<bool>,
    #[serde(default)]
    pub revision_changes_diff_visible: Option<bool>,
    #[serde(default)]
    pub hide_author: bool,
    #[serde(default)]
    pub hide_time: bool,
    #[serde(default)]
    pub local_tree: Option<bool>,
    #[serde(default)]
    pub local_staged_tree: Option<bool>,
    #[serde(default)]
    pub local_changes_push_after_commit: Option<bool>,
    #[serde(default)]
    pub local_changes_commit_message_height: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub audio_volume: Option<f64>,
    #[serde(default)]
    pub local_changes_collapsed_directories: Vec<RepositoryCollapsedDirectories>,
    #[serde(default)]
    pub repository_tab_customizations: Vec<RepositoryTabCustomization>,
}

fn default_changes_width() -> f64 {
    385.0
}

fn default_browser_width() -> f64 {
    345.0
}

fn default_dark_color_scheme() -> String {
    "lore-diff-dark".to_owned()
}

fn default_light_color_scheme() -> String {
    "lore-diff-light".to_owned()
}

/// 单个本地仓库在本地更改树视图中按暂存分区折叠的目录，路径相对仓库根目录。
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase", deny_unknown_fields)]
pub struct RepositoryCollapsedDirectories {
    pub repository_path: String,
    pub unstaged: Vec<String>,
    pub staged: Vec<String>,
}

/// NSH 与 Tauri 共用的项目标签展示覆盖。它只改变客户端显示，不能改写 Lore 仓库。
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase", deny_unknown_fields)]
pub struct RepositoryTabCustomization {
    pub repository_path: String,
    pub name: Option<String>,
    pub color: Option<String>,
    pub icon: Option<String>,
}

fn is_rgb_hex_color(value: &str) -> bool {
    let bytes = value.as_bytes();
    bytes.len() == 7 && bytes[0] == b'#' && bytes[1..].iter().all(|byte| byte.is_ascii_hexdigit())
}

fn is_valid_color_scheme_id(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 128
        && !value.contains("..")
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.' | b':'))
}

fn is_valid_repository_icon(icon: &str) -> bool {
    matches!(
        icon,
        "boxes"
            | "folder-git"
            | "code"
            | "gamepad"
            | "globe"
            | "database"
            | "package"
            | "book"
            | "palette"
            | "image"
            | "music"
            | "film"
            | "flask"
            | "cpu"
            | "terminal"
            | "rocket"
    )
}

fn valid_repository_tab_customizations(items: &[RepositoryTabCustomization]) -> bool {
    items.len() <= 256
        && items.iter().all(|item| {
            let valid_name = item.name.as_ref().is_none_or(|name| {
                !name.trim().is_empty() && name.len() <= 80 && !name.contains(['\r', '\n', '\0'])
            });
            let valid_color = item
                .color
                .as_ref()
                .is_none_or(|color| is_rgb_hex_color(color));
            let valid_icon = item
                .icon
                .as_ref()
                .is_none_or(|icon| is_valid_repository_icon(icon));
            !item.repository_path.trim().is_empty()
                && item.repository_path.len() <= 4096
                && !item.repository_path.contains('\0')
                && Path::new(&item.repository_path).is_absolute()
                && (item.name.is_some() || item.color.is_some() || item.icon.is_some())
                && valid_name
                && valid_color
                && valid_icon
        })
}

fn valid_collapsed_directories(items: &[RepositoryCollapsedDirectories]) -> bool {
    let valid_paths = |paths: &[String]| {
        paths.len() <= 4096
            && paths
                .iter()
                .all(|path| !path.is_empty() && path.len() <= 4096 && !path.contains('\0'))
    };
    items.len() <= 256
        && items.iter().all(|entry| {
            !entry.repository_path.trim().is_empty()
                && entry.repository_path.len() <= 4096
                && !entry.repository_path.contains('\0')
                && Path::new(&entry.repository_path).is_absolute()
                && valid_paths(&entry.unstaged)
                && valid_paths(&entry.staged)
        })
}

const CURRENT_CONFIG_DIR_NAME: &str = "com.arnochenfx.loreclient";
const LEGACY_TAURI_CONFIG_DIR_NAME: &str = "com.lore.client";

static LEGACY_TAURI_MIGRATED: std::sync::Once = std::sync::Once::new();

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
struct LegacyTauriWorkspaceLayout {
    sidebar_width: Option<f64>,
    inspector_width: Option<f64>,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
struct LegacyTauriDiffPreferences {
    context_lines: Option<u32>,
    diff_style: Option<String>,
    expand_full_file: Option<bool>,
    ignore_whitespace_eol: Option<bool>,
    ignore_whitespace_inline: Option<bool>,
    dark_color_scheme: Option<String>,
    light_color_scheme: Option<String>,
}

/// 旧版 Tauri 正式客户端（`com.lore.client`）的 `client-preferences.json` 只读兼容投影。
/// 未知字段自动忽略，仅提取可安全映射到当前原生客户端偏好的非敏感选项。
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
struct LegacyTauriPreferences {
    theme: Option<String>,
    language: Option<String>,
    automatically_check_for_updates: Option<bool>,
    default_identity: Option<String>,
    branch_sidebar_visible: Option<bool>,
    workspace_layout: Option<LegacyTauriWorkspaceLayout>,
    inspector_tab: Option<String>,
    local_changes_view: Option<String>,
    local_changes_staged_view: Option<String>,
    local_changes_stage_split: Option<f64>,
    local_changes_commit_message_height: Option<f64>,
    local_changes_collapsed_directories: Option<Vec<RepositoryCollapsedDirectories>>,
    local_changes_diff_visible: Option<bool>,
    revision_changes_view: Option<String>,
    revision_changes_browser_width: Option<f64>,
    revision_changes_diff_visible: Option<bool>,
    binary_diff_visible: Option<bool>,
    binary_preview_limit_mib: Option<f64>,
    revision_history_lane_mode: Option<String>,
    revision_history_show_author: Option<bool>,
    revision_history_show_time: Option<bool>,
    diff: Option<LegacyTauriDiffPreferences>,
    external_diff_tools: Option<Vec<ExternalDiffPreference>>,
    external_merge_tools: Option<Vec<ExternalDiffPreference>>,
    auth_account_bindings: Option<Vec<RepositoryAuthAccountBinding>>,
    repository_tab_customizations: Option<Vec<RepositoryTabCustomization>>,
    repository_paths: Option<Vec<String>>,
    active_repository_path: Option<String>,
}

fn convert_legacy_tauri_preferences(bytes: &[u8]) -> Option<Preferences> {
    let legacy: LegacyTauriPreferences = serde_json::from_slice(bytes).ok()?;
    let positive_finite = |value: Option<f64>, fallback: f64| match value {
        Some(n) if n.is_finite() && n > 0.0 => n,
        _ => fallback,
    };

    let theme = match legacy.theme.as_deref() {
        Some("light" | "dark" | "system") => legacy.theme.unwrap(),
        _ => "system".to_owned(),
    };
    let language = match legacy.language.as_deref() {
        Some("zh-CN" | "en-US") => legacy.language,
        _ => None,
    };
    let inspector = match legacy.inspector_tab.as_deref() {
        Some("changes" | "files") => legacy.inspector_tab.unwrap(),
        Some("tree") => "files".to_owned(),
        _ => "changes".to_owned(),
    };
    let diff = legacy.diff.unwrap_or_default();
    let split = diff.diff_style.as_deref() == Some("split");
    let tree = legacy.revision_changes_view.as_deref() != Some("flat");
    let layout = legacy.workspace_layout.unwrap_or_default();
    let last_root = legacy
        .active_repository_path
        .filter(|path| !path.trim().is_empty() && Path::new(path).is_absolute());

    let open_roots: Vec<String> = legacy
        .repository_paths
        .unwrap_or_default()
        .into_iter()
        .filter(|path| !path.trim().is_empty() && Path::new(path).is_absolute())
        .take(256)
        .collect();
    let recent_roots = open_roots.clone();

    let bindings: Vec<RepositoryAuthAccountBinding> = legacy
        .auth_account_bindings
        .unwrap_or_default()
        .into_iter()
        .filter(|b| {
            Path::new(&b.repository_path).is_absolute()
                && !b.user_id.trim().is_empty()
                && b.user_id.len() <= 512
                && !b.auth_url.trim().is_empty()
                && !b.auth_url.contains(['?', '#', '@'])
                && b.auth_url.len() <= 2048
        })
        .take(256)
        .collect();

    let stage_split = match legacy.local_changes_stage_split {
        Some(n) if n.is_finite() => n.clamp(0.10, 0.90),
        _ => 0.58,
    };
    let max_mib = (u64::MAX / (1024 * 1024)) as f64;
    let binary_limit = match legacy.binary_preview_limit_mib {
        Some(n) if n.is_finite() && (0.01..=max_mib).contains(&n) => n,
        _ => 20.0,
    };
    let context_lines = diff.context_lines.unwrap_or(3).min(100);
    let dark_color_scheme = diff
        .dark_color_scheme
        .filter(|id| is_valid_color_scheme_id(id))
        .unwrap_or_else(default_dark_color_scheme);
    let light_color_scheme = diff
        .light_color_scheme
        .filter(|id| is_valid_color_scheme_id(id))
        .unwrap_or_else(default_light_color_scheme);
    let external_diff_tools = legacy
        .external_diff_tools
        .filter(|tools| valid_tool_group(tools));
    let external_merge_tools = legacy
        .external_merge_tools
        .filter(|tools| valid_tool_group(tools));
    let local_changes_commit_message_height = legacy
        .local_changes_commit_message_height
        .filter(|h| h.is_finite() && *h > 0.0 && *h <= 2000.0);
    let local_changes_collapsed_directories = legacy
        .local_changes_collapsed_directories
        .filter(|items| valid_collapsed_directories(items))
        .unwrap_or_default();
    let repository_tab_customizations = legacy
        .repository_tab_customizations
        .filter(|items| valid_repository_tab_customizations(items))
        .unwrap_or_default();

    let preferences = Preferences {
        language,
        theme,
        sidebar: legacy.branch_sidebar_visible.unwrap_or(true),
        split,
        inspector,
        tree,
        last_root,
        sidebar_width: positive_finite(layout.sidebar_width, 224.0),
        inspector_width: positive_finite(layout.inspector_width, 620.0),
        files_width: positive_finite(legacy.revision_changes_browser_width, 220.0),
        desktop: Some(DesktopOptions {
            bindings,
            open_roots,
            recent_roots,
            view: "history".to_owned(),
            identity: legacy.default_identity.unwrap_or_default(),
            server: "lore://127.0.0.1:41337".to_owned(),
            stage_split,
            changes_width: default_changes_width(),
            browser_width: default_browser_width(),
            context_lines,
            ignore_whitespace: diff.ignore_whitespace_eol.unwrap_or(false)
                || diff.ignore_whitespace_inline.unwrap_or(false),
            ignore_whitespace_eol: diff.ignore_whitespace_eol,
            ignore_whitespace_inline: diff.ignore_whitespace_inline,
            expand_full_file: diff.expand_full_file.unwrap_or(false),
            dark_color_scheme,
            light_color_scheme,
            binary_diff: legacy.binary_diff_visible.unwrap_or(true),
            binary_limit,
            auto_check_updates: legacy.automatically_check_for_updates,
            watch: true,
            diff_tool: String::new(),
            merge_tool: String::new(),
            external_diff_tools,
            external_merge_tools,
            flat_history: legacy.revision_history_lane_mode.as_deref() != Some("graph"),
            primary_width: None,
            inspector_collapsed: false,
            local_changes_diff_visible: legacy.local_changes_diff_visible,
            revision_changes_diff_visible: legacy.revision_changes_diff_visible,
            hide_author: !legacy.revision_history_show_author.unwrap_or(true),
            hide_time: !legacy.revision_history_show_time.unwrap_or(true),
            local_tree: legacy.local_changes_view.as_deref().map(|v| v == "tree"),
            local_staged_tree: legacy
                .local_changes_staged_view
                .as_deref()
                .map(|v| v == "tree"),
            local_changes_push_after_commit: Some(true),
            local_changes_commit_message_height,
            audio_volume: None,
            local_changes_collapsed_directories,
            repository_tab_customizations,
        }),
    };

    let encoded = serde_json::to_vec(&preferences).ok()?;
    decode_preferences(&encoded).ok()
}

/// 首次启动新版客户端时，从旧版 Tauri 配置目录（`com.lore.client`）无损迁移缺失的
/// 偏好设置、作者缓存和自定义配色方案到 `com.arnochenfx.loreclient`。
/// 绝不覆盖目标目录已有文件，也绝不修改或删除旧目录数据。
fn migrate_legacy_tauri_config_in_base(base_config_dir: &Path) {
    let legacy_dir = base_config_dir.join(LEGACY_TAURI_CONFIG_DIR_NAME);
    let target_dir = base_config_dir.join(CURRENT_CONFIG_DIR_NAME);
    if !legacy_dir.is_dir() {
        return;
    }

    let target_prefs = target_dir.join("client-preferences.json");
    if !target_prefs.exists() {
        let legacy_prefs = legacy_dir.join("client-preferences.json");
        if fs::symlink_metadata(&legacy_prefs).is_ok_and(|meta| meta.file_type().is_file()) {
            if let Ok(raw) = fs::read(&legacy_prefs) {
                if let Some(converted) = convert_legacy_tauri_preferences(&raw) {
                    if let Ok(encoded) = serde_json::to_vec_pretty(&converted) {
                        if fs::create_dir_all(&target_dir).is_ok() {
                            let _ =
                                crate::atomic_file::write_file_atomically(&target_prefs, &encoded);
                        }
                    }
                }
            }
        }
    }

    let target_cache = target_dir.join("revision-author-cache.json");
    if !target_cache.exists() {
        let legacy_cache = legacy_dir.join("revision-author-cache.json");
        if fs::symlink_metadata(&legacy_cache).is_ok_and(|meta| meta.file_type().is_file()) {
            if let Ok(bytes) = fs::read(&legacy_cache) {
                if fs::create_dir_all(&target_dir).is_ok() {
                    let _ = crate::atomic_file::write_file_atomically(&target_cache, &bytes);
                }
            }
        }
    }

    let legacy_schemes = legacy_dir.join(crate::color_schemes::COLOR_SCHEMES_DIR_NAME);
    if let Ok(entries) = fs::read_dir(&legacy_schemes) {
        let target_schemes = target_dir.join(crate::color_schemes::COLOR_SCHEMES_DIR_NAME);
        for entry in entries.flatten() {
            let path = entry.path();
            let Ok(meta) = fs::symlink_metadata(&path) else {
                continue;
            };
            if !meta.file_type().is_file()
                || path.extension().and_then(|ext| ext.to_str()) != Some("json")
            {
                continue;
            }
            let destination = target_schemes.join(entry.file_name());
            if destination.exists() {
                continue;
            }
            if let Ok(bytes) = fs::read(&path) {
                if fs::create_dir_all(&target_schemes).is_ok() {
                    let _ = crate::atomic_file::write_file_atomically(&destination, &bytes);
                }
            }
        }
    }
}

fn preferences_path() -> Result<PathBuf, LoreCommandError> {
    Ok(config_directory()?.join("client-preferences.json"))
}

pub fn config_directory() -> Result<PathBuf, LoreCommandError> {
    let base = directories::BaseDirs::new()
        .map(|dirs| dirs.config_dir().to_path_buf())
        .ok_or_else(|| {
            LoreCommandError::new(
                "reader_preferences_unavailable",
                "No application configuration directory",
            )
        })?;
    LEGACY_TAURI_MIGRATED.call_once(|| migrate_legacy_tauri_config_in_base(&base));
    Ok(base.join(CURRENT_CONFIG_DIR_NAME))
}

fn decode_preferences(bytes: &[u8]) -> Result<Preferences, LoreCommandError> {
    let invalid = || {
        LoreCommandError::new(
            "reader_preferences_invalid",
            "Invalid native reader preferences",
        )
    };
    let mut value: Preferences = serde_json::from_slice(bytes).map_err(|_| invalid())?;
    // 旧版偏好文件可能持久化了已移除的 overview 标签，读取时静默迁移到 changes 保持兼容。
    if value.inspector == "overview" {
        value.inspector = "changes".to_owned();
    }
    if !matches!(value.theme.as_str(), "system" | "light" | "dark")
        || !matches!(value.inspector.as_str(), "changes" | "files")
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
    if let Some(options) = &value.desktop {
        // 与 Tauri 一致不设产品上限，只防止无穷/NaN 或 u64 字节乘法溢出。
        let max_mib = (u64::MAX / (1024 * 1024)) as f64;
        if options
            .external_diff_tools
            .as_deref()
            .is_some_and(|tools| !valid_tool_group(tools))
            || options
                .external_merge_tools
                .as_deref()
                .is_some_and(|tools| !valid_tool_group(tools))
            || options.bindings.len() > 256
            || options.bindings.iter().any(|b| {
                !Path::new(&b.repository_path).is_absolute()
                    || b.user_id.trim().is_empty()
                    || b.user_id.len() > 512
                    || b.auth_url.trim().is_empty()
                    || b.auth_url.contains(['?', '#', '@'])
                    || b.auth_url.len() > 2048
            })
            || !matches!(
                options.view.as_str(),
                "history" | "changes" | "browse" | "tools"
            )
            || options.open_roots.len() > 256
            || options.recent_roots.len() > 256
            || options
                .open_roots
                .iter()
                .chain(&options.recent_roots)
                .any(|s| !Path::new(s).is_absolute())
            || !(0.10..=0.90).contains(&options.stage_split)
            || !options.binary_limit.is_finite()
            || !(0.01..=max_mib).contains(&options.binary_limit)
            || options.context_lines > 100
            || !is_valid_color_scheme_id(&options.dark_color_scheme)
            || !is_valid_color_scheme_id(&options.light_color_scheme)
            || options
                .primary_width
                .is_some_and(|value| !value.is_finite() || value <= 0.)
            || options
                .local_changes_commit_message_height
                .is_some_and(|value| !value.is_finite() || value <= 0.0 || value > 2000.0)
            || options
                .audio_volume
                .is_some_and(|value| !value.is_finite() || !(0.0..=1.0).contains(&value))
            || !valid_collapsed_directories(&options.local_changes_collapsed_directories)
            || !valid_repository_tab_customizations(&options.repository_tab_customizations)
            || options.changes_width <= 0.
            || options.browser_width <= 0.
            || options.server.contains(['@', '?', '#'])
            || options.server.len() > 2048
        {
            return Err(invalid());
        }
    }
    Ok(value)
}

pub async fn preferences() -> Result<Option<Preferences>, LoreCommandError> {
    run_lore_task(context(None), || match fs::read(preferences_path()?) {
        Ok(bytes) => {
            let value = decode_preferences(&bytes)?;
            if let Some(desktop) = &value.desktop {
                sync_auth_account_bindings(&desktop.bindings)?;
            }
            Ok(Some(value))
        }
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
            })?;
        if let Some(desktop) = &value.desktop {
            sync_auth_account_bindings(&desktop.bindings)?;
        }
        Ok(())
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn numeric_and_boolean_status_flags_agree() {
        for value in [
            serde_json::json!(1),
            serde_json::json!(true),
            serde_json::json!("true"),
        ] {
            assert!(flag(&value));
        }
        for value in [
            serde_json::json!(0),
            serde_json::json!(false),
            serde_json::json!("false"),
            Value::Null,
        ] {
            assert!(!flag(&value));
        }
    }

    #[test]
    fn branch_projection_keeps_location_and_never_uses_zero_as_an_anchor() {
        let events = [
            serde_json::json!({"tagName":"branchListEntry","data":{"name":"main","latest":"0000","id":"x","isCurrent":true,"location":"local"}}),
            serde_json::json!({"tagName":"branchListEntry","data":{"name":"main","latest":"ab","id":"x","isCurrent":true,"location":"remote"}}),
            serde_json::json!({"tagName":"branchListEntry","data":{"name":"old","latest":"cd","id":"y","archived":true,"stack":[{"revision":"ab"},{"revision":"12"}]}}),
        ];
        let branches = parse_branches(&events).unwrap();
        assert!(branches[0].current && branches[0].latest.is_none());
        assert_ne!(branches[0].id, branches[1].id);
        assert!(branches[1].remote && !branches[1].current);
        assert_eq!(branches[2].latest.as_deref(), Some("cd"));
        assert!(branches[2].archived);
        assert_eq!(branches[2].branch_point.as_deref(), Some("ab"));
        assert!(branches[0].branch_point.is_none());
    }

    #[test]
    fn native_tool_groups_keep_argv_and_reject_duplicate_primaries_or_extra_fields() {
        let tool = ExternalDiffPreference {
            id: "diff-editor".into(),
            name: "Example Editor".into(),
            kind: "custom".into(),
            executable: "Example Editor.exe".into(),
            arguments: vec!["--diff".into(), "{before}".into(), "{after}".into()],
            primary: true,
        };
        assert!(valid_tool_group(&[]));
        assert!(valid_tool_group(std::slice::from_ref(&tool)));
        assert!(!valid_tool_group(&[tool.clone(), tool.clone()]));
        let mut encoded = serde_json::to_value(&tool).unwrap();
        let restored: ExternalDiffPreference = serde_json::from_value(encoded.clone()).unwrap();
        assert_eq!(restored.arguments, tool.arguments);
        encoded["token"] = serde_json::json!("must not persist");
        assert!(serde_json::from_value::<ExternalDiffPreference>(encoded).is_err());
        let mut invalid = tool;
        invalid.arguments.push(String::from("x\0y"));
        assert!(!valid_tool_group(&[invalid]));
    }

    #[test]
    fn desktop_layout_migrates_missing_columns_and_validates_widths() {
        let mut value = serde_json::json!({
            "language":null,"theme":"system","sidebar":false,"split":false,"inspector":"changes","tree":true,
            "lastRoot":null,"sidebarWidth":224,"inspectorWidth":620,"filesWidth":220,
            "desktop":{"openRoots":[],"recentRoots":[],"view":"history","identity":"","server":"lore://127.0.0.1:41337",
            "stageSplit":0.56,"changesWidth":380,"browserWidth":345,"contextLines":3,"ignoreWhitespace":false,
            "binaryDiff":true,"binaryLimit":20,"watch":false,"diffTool":"","mergeTool":"","flatHistory":false}
        });
        let read = |v: &Value| decode_preferences(&serde_json::to_vec(v).unwrap());
        let old = read(&value).unwrap().desktop.unwrap();
        assert!(
            old.primary_width.is_none()
                && old.audio_volume.is_none()
                && !old.hide_author
                && !old.hide_time
                && !old.inspector_collapsed
        );
        value["desktop"]["primaryWidth"] = serde_json::json!(504);
        value["desktop"]["hideAuthor"] = serde_json::json!(true);
        value["desktop"]["autoCheckUpdates"] = serde_json::json!(false);
        value["desktop"]["audioVolume"] = serde_json::json!(0.35);
        let saved = read(&value).unwrap().desktop.unwrap();
        assert_eq!(saved.primary_width, Some(504.));
        assert!(saved.hide_author);
        assert_eq!(saved.auto_check_updates, Some(false));
        assert_eq!(saved.audio_volume, Some(0.35));
        for valid in [0.0, 1.0] {
            value["desktop"]["audioVolume"] = serde_json::json!(valid);
            assert_eq!(
                read(&value).unwrap().desktop.unwrap().audio_volume,
                Some(valid)
            );
        }
        for invalid in [-0.1, 1.1] {
            value["desktop"]["audioVolume"] = serde_json::json!(invalid);
            assert!(read(&value).is_err());
        }
        value["desktop"]["audioVolume"] = serde_json::json!(0.35);
        value["desktop"]["primaryWidth"] = serde_json::json!(-1);
        assert!(read(&value).is_err());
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

    #[test]
    fn migrates_legacy_tauri_config_non_destructively() {
        let base = tempfile::tempdir().unwrap();
        let legacy = base.path().join(LEGACY_TAURI_CONFIG_DIR_NAME);
        let target = base.path().join(CURRENT_CONFIG_DIR_NAME);
        fs::create_dir_all(legacy.join(crate::color_schemes::COLOR_SCHEMES_DIR_NAME)).unwrap();

        let repo_root = base.path().join("sample-repo");
        let repo_path = repo_root.to_string_lossy().into_owned();
        let legacy_prefs = serde_json::json!({
            "version": 5,
            "theme": "dark",
            "language": "zh-CN",
            "automaticallyCheckForUpdates": false,
            "defaultIdentity": "Studio <studio@example.com>",
            "branchSidebarVisible": false,
            "workspaceLayout": { "sidebarWidth": 260, "inspectorWidth": 640 },
            "inspectorTab": "files",
            "localChangesView": "tree",
            "localChangesStagedView": "flat",
            "localChangesStageSplit": 0.62,
            "localChangesCommitMessageHeight": 120,
            "localChangesCollapsedDirectories": [
                { "repositoryPath": repo_path, "unstaged": ["assets"], "staged": [] }
            ],
            "localChangesDiffVisible": false,
            "revisionChangesView": "flat",
            "revisionChangesBrowserWidth": 280,
            "revisionChangesDiffVisible": true,
            "binaryDiffVisible": false,
            "binaryPreviewLimitMib": 32.5,
            "revisionHistoryLaneMode": "graph",
            "revisionHistoryShowAuthor": false,
            "revisionHistoryShowTime": true,
            "diff": {
                "contextLines": 5,
                "diffStyle": "split",
                "expandFullFile": true,
                "ignoreWhitespaceEol": true,
                "ignoreWhitespaceInline": false,
                "darkColorScheme": "tokyo-night",
                "lightColorScheme": "github-light"
            },
            "externalDiffTools": [{
                "id": "diff-code",
                "kind": "vscode",
                "name": "VS Code",
                "executable": "code",
                "arguments": ["--diff", "{before}", "{after}"],
                "primary": true
            }],
            "externalMergeTools": [],
            "authAccountBindings": [{
                "repositoryPath": repo_path,
                "authUrl": "https://auth.example.com",
                "userId": "user-1"
            }],
            "repositoryTabCustomizations": [{
                "repositoryPath": repo_path,
                "color": "#78a4ff",
                "icon": "gamepad"
            }],
            "repositoryPaths": [repo_path],
            "activeRepositoryPath": repo_path
        });
        let legacy_bytes = serde_json::to_vec_pretty(&legacy_prefs).unwrap();
        fs::write(legacy.join("client-preferences.json"), &legacy_bytes).unwrap();
        fs::write(
            legacy.join("revision-author-cache.json"),
            b"{\"entries\":1}",
        )
        .unwrap();
        fs::write(
            legacy
                .join(crate::color_schemes::COLOR_SCHEMES_DIR_NAME)
                .join("custom-dark.json"),
            b"{\"name\":\"Custom Dark\"}",
        )
        .unwrap();

        migrate_legacy_tauri_config_in_base(base.path());

        let migrated_raw = fs::read(target.join("client-preferences.json")).unwrap();
        let migrated = decode_preferences(&migrated_raw).unwrap();
        assert_eq!(migrated.theme, "dark");
        assert_eq!(migrated.language.as_deref(), Some("zh-CN"));
        assert!(!migrated.sidebar);
        assert!(migrated.split);
        assert_eq!(migrated.inspector, "files");
        assert!(!migrated.tree);
        assert_eq!(migrated.sidebar_width, 260.0);
        assert_eq!(migrated.inspector_width, 640.0);
        assert_eq!(migrated.files_width, 280.0);
        assert_eq!(migrated.last_root.as_deref(), Some(repo_path.as_str()));

        let desktop = migrated.desktop.unwrap();
        assert_eq!(desktop.identity, "Studio <studio@example.com>");
        assert_eq!(desktop.auto_check_updates, Some(false));
        assert_eq!(desktop.stage_split, 0.62);
        assert_eq!(desktop.context_lines, 5);
        assert!(desktop.expand_full_file);
        assert_eq!(desktop.ignore_whitespace_eol, Some(true));
        assert_eq!(desktop.ignore_whitespace_inline, Some(false));
        assert_eq!(desktop.dark_color_scheme, "tokyo-night");
        assert_eq!(desktop.light_color_scheme, "github-light");
        assert!(!desktop.binary_diff);
        assert_eq!(desktop.binary_limit, 32.5);
        assert!(!desktop.flat_history);
        assert!(desktop.hide_author);
        assert!(!desktop.hide_time);
        assert_eq!(desktop.local_tree, Some(true));
        assert_eq!(desktop.local_staged_tree, Some(false));
        assert_eq!(desktop.local_changes_diff_visible, Some(false));
        assert_eq!(desktop.revision_changes_diff_visible, Some(true));
        assert_eq!(desktop.local_changes_commit_message_height, Some(120.0));
        assert_eq!(desktop.open_roots, vec![repo_path.clone()]);
        assert_eq!(desktop.bindings.len(), 1);
        assert_eq!(desktop.external_diff_tools.as_ref().map(Vec::len), Some(1));
        assert_eq!(desktop.external_merge_tools.as_ref().map(Vec::len), Some(0));
        assert_eq!(desktop.repository_tab_customizations.len(), 1);
        assert_eq!(desktop.local_changes_collapsed_directories.len(), 1);

        // 旧版 Tauri 目录必须保持原样不被删除或改写。
        assert_eq!(
            fs::read(legacy.join("client-preferences.json")).unwrap(),
            legacy_bytes
        );
        assert_eq!(
            fs::read_to_string(target.join("revision-author-cache.json")).unwrap(),
            "{\"entries\":1}"
        );
        assert_eq!(
            fs::read_to_string(
                target
                    .join(crate::color_schemes::COLOR_SCHEMES_DIR_NAME)
                    .join("custom-dark.json")
            )
            .unwrap(),
            "{\"name\":\"Custom Dark\"}"
        );

        // 目标目录已有文件绝不能被再次迁移覆盖。
        fs::write(
            target.join("revision-author-cache.json"),
            b"{\"entries\":9}",
        )
        .unwrap();
        migrate_legacy_tauri_config_in_base(base.path());
        assert_eq!(
            fs::read_to_string(target.join("revision-author-cache.json")).unwrap(),
            "{\"entries\":9}"
        );
    }
}

/// 复核工作区文件仍位于同一合法仓库根内，且规范路径、长度与修改时间未漂移。
///
/// 供原生 PDF 缓存复用与 `build_file_preview` 共享同一套仓库相对路径与符号链接越界边界。
pub fn verify_workspace_file_stamp(
    root: &str,
    path: &str,
    stamp: &super::WorkspaceFileStamp,
) -> bool {
    let Ok(canonical_root) = validate_repository_path(root) else {
        return false;
    };
    if canonical_root != stamp.canonical_root {
        return false;
    }
    let Ok(canonical_path) = validate_workspace_file_in_root(&canonical_root, path) else {
        return false;
    };
    if canonical_path != stamp.canonical_path {
        return false;
    }
    let Ok(meta) = std::fs::metadata(&canonical_path) else {
        return false;
    };
    if !meta.is_file() || meta.len() != stamp.len {
        return false;
    }
    let Some(modified_nanos) = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_nanos())
    else {
        return false;
    };
    modified_nanos == stamp.modified_nanos
}

/// 只开放单主选区的预览，复用不可变树、越界校验、资产白名单和栅格化。
/// 不允许向脚本返回任意文件内容；像素与模型解码在宿主的后台线程内完成。
pub async fn asset(
    root: String,
    path: String,
    revision: Option<String>,
    metadata_only: bool,
    limit: f64,
) -> Result<super::LoreFilePreview, LoreCommandError> {
    let revision = revision.as_deref().map(validate_revision).transpose()?;
    let limit = crate::asset_preview::binary_preview_limit_bytes(limit.min(2048.0))?;
    run_heavy_lore_task(context(Some(&root)), &FILE_PREVIEW_READ_LANE, move || {
        build_file_preview(&root, &path, revision.as_deref(), metadata_only, limit)
    })
    .await
}
