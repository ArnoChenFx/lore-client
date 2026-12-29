//! 仓库相对路径、外部 Diff/Merge、临时文件、补丁、忽略规则与 Lore 数组转换。
//!
//! 本模块由原 `lore_adapter.rs` 按职责机械迁移而来。共享 DTO、调度与错误语义仍由
//! 父模块统一管理，避免模块化重构改变现有 IPC 契约或 Lore 调用行为。

use super::*;
/// 规范化冲突动作的路径边界。
///
/// Lore 的部分路径参数把空集合解释成“全部”，因此文件级动作必须至少包含一个
/// 用户明确选择的仓库相对路径。Abort 是仓库级恢复动作，调用者传入的旧选区必须
/// 被丢弃，不能意外改变它的 Lore 语义。
pub(super) fn validate_conflict_action_paths(
    action: LoreConflictAction,
    paths: Vec<String>,
) -> Result<Vec<String>, LoreCommandError> {
    if action == LoreConflictAction::Abort {
        return Ok(Vec::new());
    }
    if paths.is_empty() {
        return Err(LoreCommandError::new(
            "conflict_paths_required",
            "A conflict file action requires at least one explicit repository-relative path",
        ));
    }
    validate_repository_relative_paths(paths)
}

/// 冲突状态查询失败属于结构化读取错误；不能把错误当作“当前没有冲突”。
pub(super) fn ensure_conflict_read_succeeded(
    result: &LoreOperationResult,
    action: &str,
) -> Result<(), LoreCommandError> {
    if result.status == 0 {
        return Ok(());
    }
    let detail = result
        .events
        .iter()
        .rev()
        .find_map(|event| event.pointer("/data/error/message").and_then(Value::as_str))
        .filter(|message| !message.trim().is_empty())
        .unwrap_or("Lore Core did not return error details");
    Err(LoreCommandError::new(
        "conflict_state_unavailable",
        format!("{action} failed (status {}): {detail}", result.status),
    ))
}

/// Stage/Unstage 的空集合明确表示全仓；非空集合不能丢弃无效项后变为全仓操作。
pub(super) fn validate_stage_paths(paths: Vec<String>) -> Result<Vec<String>, LoreCommandError> {
    if paths.is_empty() {
        return Ok(vec![".".to_owned()]);
    }
    paths
        .into_iter()
        .map(|path| {
            let normalized = path.replace('\\', "/");
            // 显式根路径只在这两个仓库级操作允许；纯空白仍是一个真实文件名。
            if !normalized.is_empty()
                && Path::new(&normalized)
                    .components()
                    .all(|component| matches!(component, std::path::Component::CurDir))
            {
                return Ok(".".to_owned());
            }
            let validated = validate_repository_relative_path(&normalized)?;
            if validated.components().any(|component| {
                let name = component.as_os_str().to_string_lossy();
                lore_revision::util::path::resolves_elsewhere(&name)
                    || lore_revision::repository::is_reserved_node_name(&name)
            }) {
                return Err(LoreCommandError::new(
                    "invalid_lore_node_name",
                    format!("Lore cannot track this file or folder name: {path}"),
                ));
            }
            Ok(validated
                .to_string_lossy()
                .replace(std::path::MAIN_SEPARATOR, "/"))
        })
        .collect()
}

/// 校验单个 Lore 仓库相对路径，禁止绝对路径、父目录跳转和平台路径前缀。
pub(super) fn validate_repository_relative_path(path: &str) -> Result<PathBuf, LoreCommandError> {
    // 文件名中的外围空白属于身份；固定 Lore 只统一路径分隔符，不会 trim。
    let normalized = path.replace('\\', "/");
    // “./文件”仍是合法的仓库相对路径。前端会优先消除该前缀，这里再做一次
    // 防御性归一化，同时绝不放宽 “../” 跳转限制。
    let normalized = normalized.trim_start_matches("./");
    let parsed = Path::new(normalized);
    let is_safe = !normalized.is_empty()
        && !parsed.is_absolute()
        && parsed
            .components()
            .all(|component| matches!(component, std::path::Component::Normal(_)));

    if !is_safe {
        return Err(LoreCommandError::new(
            "invalid_repository_relative_path",
            format!("The file path must be relative to the repository: {path}"),
        ));
    }
    Ok(parsed.to_path_buf())
}

/// 可选路径仅以缺省或空串表示不限定范围，纯空白文件名必须原样验证。
pub(super) fn validate_optional_repository_relative_path(
    path: Option<String>,
) -> Result<String, LoreCommandError> {
    match path {
        None => Ok(String::new()),
        Some(path) if path.is_empty() => Ok(String::new()),
        Some(path) => validate_repository_relative_path(&path).map(|validated| {
            validated
                .to_string_lossy()
                .replace(std::path::MAIN_SEPARATOR, "/")
        }),
    }
}

/// Windows `canonicalize` 会返回 `\\?\` 扩展路径；它适合系统调用，却不适合
/// 用户界面和持久化。UNC 路径需要还原为双反斜杠，其余路径直接移除前缀。
pub(super) fn display_path_without_windows_verbatim_prefix(path: &Path) -> String {
    let display = path.to_string_lossy();
    if let Some(unc_path) = display.strip_prefix(r"\\?\UNC\") {
        format!(r"\\{unc_path}")
    } else {
        display
            .strip_prefix(r"\\?\")
            .unwrap_or(display.as_ref())
            .to_owned()
    }
}

/// 批量校验并统一为 Lore 使用的正斜杠路径。
pub(super) fn validate_repository_relative_paths(
    paths: Vec<String>,
) -> Result<Vec<String>, LoreCommandError> {
    if paths.is_empty() {
        return Err(LoreCommandError::new(
            "empty_reset_paths",
            "Select at least one file to restore",
        ));
    }

    paths
        .into_iter()
        .map(|path| {
            validate_repository_relative_path(&path).map(|validated| {
                validated
                    .to_string_lossy()
                    .replace(std::path::MAIN_SEPARATOR, "/")
            })
        })
        .collect()
}

/// Diff 的空路径数组表示整个仓库；非空时仍复用严格的仓库相对路径校验。
pub(super) fn validate_optional_diff_paths(
    paths: Vec<String>,
) -> Result<Vec<String>, LoreCommandError> {
    if paths.is_empty() {
        Ok(Vec::new())
    } else {
        validate_repository_relative_paths(paths)
    }
}

/// 解析仓库内已存在的普通文件，并在解析符号链接后再次确认没有越过仓库根目录。
pub(super) fn validate_existing_workspace_file(
    repository_path: &str,
    relative_path: &str,
) -> Result<PathBuf, LoreCommandError> {
    let repository_path = validate_repository_path(repository_path)?;
    validate_workspace_file_in_root(&repository_path, relative_path)
}

/// 批量扫描只解析一次仓库根目录。每个目标仍须单独校验相对路径、文件类型和
/// 符号链接最终落点。调用方必须传入 validate_repository_path 返回的规范根路径。
pub(super) fn validate_workspace_file_in_root(
    repository_path: &Path,
    relative_path: &str,
) -> Result<PathBuf, LoreCommandError> {
    let relative_path = validate_repository_relative_path(relative_path)?;
    let requested_path = repository_path.join(relative_path);
    if !requested_path.is_file() {
        return Err(LoreCommandError::new(
            "workspace_file_missing",
            format!(
                "The workspace file does not exist or cannot be opened: {}",
                requested_path.display()
            ),
        ));
    }
    let target_path = std::fs::canonicalize(&requested_path).map_err(|error| {
        LoreCommandError::new(
            "workspace_file_unavailable",
            format!(
                "Failed to resolve workspace file {}: {error}",
                requested_path.display()
            ),
        )
    })?;
    if !target_path.starts_with(repository_path) {
        return Err(LoreCommandError::new(
            "workspace_file_outside_repository",
            "The target file resolves outside the Lore repository",
        ));
    }
    Ok(target_path)
}

/// 解析显式可执行文件路径或系统 PATH 中的命令名。
///
/// Windows 的命令通常省略 `.exe`，VS Code/Cursor 的命令行入口也可能是 `.cmd`；
/// 因此遵循 PATHEXT 顺序探测。返回真实文件路径后，菜单与启动阶段消费同一结论。
pub(super) fn resolve_external_executable_with(
    executable: &str,
    path_value: Option<&std::ffi::OsStr>,
    extensions: &[String],
) -> Option<PathBuf> {
    if executable.is_empty() || executable.contains(['\0', '\r', '\n']) {
        return None;
    }
    let path = Path::new(executable);
    if path.is_absolute() {
        if path.extension().is_some() {
            return path.is_file().then(|| path.to_path_buf());
        }
        return extensions
            .iter()
            .map(|extension| PathBuf::from(format!("{executable}{extension}")))
            .find(|candidate| candidate.is_file());
    }
    if path.components().count() > 1 {
        return None;
    }

    path_value
        .into_iter()
        .flat_map(|value| std::env::split_paths(value).collect::<Vec<_>>())
        .flat_map(|directory| {
            extensions
                .iter()
                .map(move |extension| directory.join(format!("{executable}{extension}")))
        })
        .find(|candidate| candidate.is_file())
}

pub(super) fn resolve_external_executable(executable: &str) -> Option<PathBuf> {
    #[cfg(windows)]
    let extensions = {
        let path = Path::new(executable);
        let configured = std::env::var_os("PATHEXT")
            .map(|value| {
                value
                    .to_string_lossy()
                    .split(';')
                    .filter(|item| !item.trim().is_empty())
                    .map(|item| item.trim().to_owned())
                    .collect::<Vec<_>>()
            })
            .unwrap_or_else(|| vec![".COM".into(), ".EXE".into(), ".BAT".into(), ".CMD".into()]);
        if path.extension().is_some() {
            vec![String::new()]
        } else {
            configured
                .into_iter()
                // Git Bash 等工具可能同时放置 `code` shell 脚本和 `code.cmd`；
                // Windows 必须先选择 PATHEXT 声明的可启动入口，最后才回退裸文件。
                .chain(std::iter::once(String::new()))
                .collect::<Vec<_>>()
        }
    };
    #[cfg(not(windows))]
    let extensions = vec![String::new()];

    resolve_external_executable_with(executable, std::env::var_os("PATH").as_deref(), &extensions)
}

/// 校验外部工具配置并生成替换后的独立参数。
pub(super) fn resolve_external_diff_arguments(
    tool: &ExternalDiffTool,
    before_path: &Path,
    after_path: &Path,
    before_label: &str,
    after_label: &str,
) -> Result<Vec<String>, LoreCommandError> {
    let tool_name = tool.name.trim();
    let executable = &tool.executable;
    if tool_name.is_empty()
        || tool_name.len() > 128
        || executable.is_empty()
        || executable.len() > 4096
        || executable.contains(['\0', '\r', '\n'])
    {
        return Err(LoreCommandError::new(
            "external_diff_tool_invalid",
            "The external Diff tool name or executable is invalid",
        ));
    }
    if tool.arguments.is_empty()
        || tool.arguments.len() > 64
        || tool
            .arguments
            .iter()
            .any(|argument| argument.len() > 4096 || argument.contains('\0'))
    {
        return Err(LoreCommandError::new(
            "external_diff_arguments_invalid",
            "The external Diff argument template is invalid",
        ));
    }

    let template = tool.arguments.join("\n");
    if !template.contains("{before}") || !template.contains("{after}") {
        return Err(LoreCommandError::new(
            "external_diff_placeholders_missing",
            "The external Diff arguments must include {before} and {after}",
        ));
    }

    let before_path = before_path.to_string_lossy();
    let after_path = after_path.to_string_lossy();
    Ok(tool
        .arguments
        .iter()
        .map(|argument| {
            argument
                .replace("{before}", before_path.as_ref())
                .replace("{after}", after_path.as_ref())
                .replace("{beforeLabel}", before_label)
                .replace("{afterLabel}", after_label)
        })
        .collect())
}

/// 在首次需要不可变/空树内容时创建单次比较专用临时目录。
pub(super) fn external_diff_temp_directory(
    directory: &mut Option<tempfile::TempDir>,
) -> Result<&tempfile::TempDir, LoreCommandError> {
    if directory.is_none() {
        *directory = Some(
            tempfile::Builder::new()
                .prefix("lore-client-external-diff-")
                .tempdir()
                .map_err(|error| {
                    LoreCommandError::new(
                        "external_diff_temp_create_failed",
                        format!("Failed to create the external Diff temporary directory: {error}"),
                    )
                })?,
        );
    }
    Ok(directory
        .as_ref()
        .expect("The external Diff temporary directory was initialized above"))
}

/// 把一侧内容解析为外部工具可直接打开的绝对路径。
pub(super) fn materialize_external_diff_side(
    repository_path: &str,
    side: &ExternalDiffSide,
    slot: &str,
    temporary_directory: &mut Option<tempfile::TempDir>,
) -> Result<(PathBuf, bool), LoreCommandError> {
    let relative_path = validate_repository_relative_path(&side.path)?;
    if side.label.len() > 512 || side.label.contains('\0') {
        return Err(LoreCommandError::new(
            "external_diff_label_invalid",
            "The external Diff side label is invalid",
        ));
    }

    if side.kind == ExternalDiffSideKind::Workspace {
        if side.revision.is_some() {
            return Err(LoreCommandError::new(
                "external_diff_side_invalid",
                "A workspace external Diff side cannot include a revision",
            ));
        }
        return validate_existing_workspace_file(repository_path, &side.path)
            .map(|path| (path, false));
    }

    let directory = external_diff_temp_directory(temporary_directory)?;
    let destination = directory.path().join(slot).join(&relative_path);
    let parent = destination.parent().ok_or_else(|| {
        LoreCommandError::new(
            "external_diff_temp_path_invalid",
            "The external Diff temporary file has no parent directory",
        )
    })?;
    fs::create_dir_all(parent).map_err(|error| {
        LoreCommandError::new(
            "external_diff_temp_create_failed",
            format!(
                "Failed to create the external Diff temporary directory {}: {error}",
                parent.display()
            ),
        )
    })?;

    let content = match side.kind {
        ExternalDiffSideKind::Empty => {
            if side.revision.is_some() {
                return Err(LoreCommandError::new(
                    "external_diff_side_invalid",
                    "An empty external Diff side cannot include a revision",
                ));
            }
            Vec::new()
        }
        ExternalDiffSideKind::Revision => {
            let revision = side.revision.as_deref().ok_or_else(|| {
                LoreCommandError::new(
                    "external_diff_revision_required",
                    "A revision external Diff side requires an exact revision",
                )
            })?;
            let revision = validate_revision(revision)?;
            let normalized_path = relative_path
                .to_string_lossy()
                .replace(std::path::MAIN_SEPARATOR, "/");
            let files = collect_revision_tree_files_at_paths(
                repository_path,
                &revision,
                std::slice::from_ref(&normalized_path),
            )?;
            let file = files
                .iter()
                .find(|file| file.path == normalized_path)
                .ok_or_else(|| {
                    LoreCommandError::new(
                        "external_diff_revision_file_missing",
                        format!("The file {normalized_path} does not exist in revision {revision}"),
                    )
                })?;
            read_revision_file_content(repository_path, file)?
        }
        ExternalDiffSideKind::Workspace => {
            unreachable!("Workspace sides return before materialization")
        }
    };

    fs::write(&destination, content).map_err(|error| {
        LoreCommandError::new(
            "external_diff_temp_write_failed",
            format!(
                "Failed to write external Diff temporary file {}: {error}",
                destination.display()
            ),
        )
    })?;
    Ok((destination, true))
}

/// 完成内容物化并启动一个不经过 Shell 的外部 Diff 进程。
pub(super) fn launch_external_diff(
    repository_path: &str,
    tool: ExternalDiffTool,
    before: ExternalDiffSide,
    after: ExternalDiffSide,
) -> Result<ExternalDiffLaunchResult, LoreCommandError> {
    let repository_root = validate_repository_path(repository_path)?;
    let mut temporary_directory = None;
    let (before_path, before_is_temporary) = materialize_external_diff_side(
        repository_path,
        &before,
        "before",
        &mut temporary_directory,
    )?;
    let (after_path, after_is_temporary) =
        materialize_external_diff_side(repository_path, &after, "after", &mut temporary_directory)?;
    let before_cli_path = PathBuf::from(display_path_without_windows_verbatim_prefix(&before_path));
    let after_cli_path = PathBuf::from(display_path_without_windows_verbatim_prefix(&after_path));
    let launch_cwd = PathBuf::from(display_path_without_windows_verbatim_prefix(
        &repository_root,
    ));
    let arguments = resolve_external_diff_arguments(
        &tool,
        &before_cli_path,
        &after_cli_path,
        &before.label,
        &after.label,
    )?;
    let tool_name = tool.name.trim().to_owned();
    let configured_executable = tool.executable.clone();
    let executable = resolve_external_executable(&configured_executable).ok_or_else(|| {
        LoreCommandError::new(
            "external_diff_executable_missing",
            format!("External Diff executable was not found: {configured_executable}"),
        )
    })?;
    let mut child = Command::new(&executable)
        .args(arguments)
        .current_dir(launch_cwd)
        .spawn()
        .map_err(|error| {
            LoreCommandError::new(
                "external_diff_launch_failed",
                format!(
                    "Failed to start external Diff tool {tool_name} ({}): {error}",
                    executable.display()
                ),
            )
        })?;
    let process_id = child.id();

    /*
     * 等待工作放在独立系统线程，不阻塞 Tauri async runtime。工具退出后再保留
     * 30 秒，兼容启动器先退出、实际窗口进程稍后才打开临时文件的常见桌面行为。
     */
    std::thread::spawn(move || {
        let _ = child.wait();
        if temporary_directory.is_some() {
            std::thread::sleep(Duration::from_secs(30));
        }
        drop(temporary_directory);
    });

    Ok(ExternalDiffLaunchResult {
        tool_name,
        process_id,
        temporary_file_count: u8::from(before_is_temporary) + u8::from(after_is_temporary),
    })
}

/// 读取一个 Revision 起点的显式父拓扑，并保留从近到远的稳定顺序。
pub(super) fn external_merge_ancestor_order(
    repository_path: &str,
    start_revision: &str,
) -> Result<Vec<String>, LoreCommandError> {
    let repository_path = repository_path.to_owned();
    let LoreRevisionHistoryResult {
        request_id,
        workspace_key,
        operation,
        status,
        duration_ms,
        events,
        entries,
    } = collect_revision_history_with(
        1_000,
        Some(validate_revision(start_revision)?),
        move |revision, length| {
            let globals = global_args(&repository_path)?;
            run_operation("external.merge.history", move |callback| {
                lore::runtime().block_on(lore::revision::history(
                    globals,
                    build_revision_history_args(revision, None, 0, length, false),
                    callback,
                ))
            })
        },
    )?;
    ensure_operation_success(
        &LoreOperationResult {
            request_id,
            workspace_key,
            operation,
            status,
            duration_ms,
            events,
        },
        "Read external Merge revision history",
    )?;
    Ok(entries.into_iter().map(|entry| entry.revision).collect())
}

/// 使用两侧真实历史寻找最近共同祖先；找不到时让 BASE 显式退化为空文件。
pub(super) fn external_merge_base(
    repository_path: &str,
    local_revision: &str,
    remote_revision: &str,
) -> Result<Option<String>, LoreCommandError> {
    let remote_ancestors = external_merge_ancestor_order(repository_path, remote_revision)?
        .into_iter()
        .collect::<BTreeSet<_>>();
    Ok(
        external_merge_ancestor_order(repository_path, local_revision)?
            .into_iter()
            .find(|revision| remote_ancestors.contains(revision)),
    )
}

/// 把 Merge 的历史版本写入独立临时槽；该 Revision 不含文件时使用同名空文件。
pub(super) fn materialize_external_merge_revision(
    repository_path: &str,
    revision: Option<&str>,
    relative_path: &Path,
    slot: &str,
    temporary_directory: &mut Option<tempfile::TempDir>,
) -> Result<PathBuf, LoreCommandError> {
    let directory = external_diff_temp_directory(temporary_directory)?;
    let destination = directory.path().join(slot).join(relative_path);
    let parent = destination.parent().ok_or_else(|| {
        LoreCommandError::new(
            "external_merge_temp_path_invalid",
            "The external Merge temporary file has no parent directory",
        )
    })?;
    fs::create_dir_all(parent).map_err(|error| {
        LoreCommandError::new(
            "external_merge_temp_create_failed",
            format!(
                "Failed to create external Merge temporary directory {}: {error}",
                parent.display()
            ),
        )
    })?;

    let content = if let Some(revision) = revision {
        let revision = validate_revision(revision)?;
        let normalized_path = relative_path
            .to_string_lossy()
            .replace(std::path::MAIN_SEPARATOR, "/");
        collect_revision_tree_files_at_paths(
            repository_path,
            &revision,
            std::slice::from_ref(&normalized_path),
        )?
        .iter()
        .find(|file| file.path == normalized_path)
        .map(|file| read_revision_file_content(repository_path, file))
        .transpose()?
        .unwrap_or_default()
    } else {
        Vec::new()
    };
    fs::write(&destination, content).map_err(|error| {
        LoreCommandError::new(
            "external_merge_temp_write_failed",
            format!(
                "Failed to write external Merge temporary file {}: {error}",
                destination.display()
            ),
        )
    })?;
    Ok(destination)
}

pub(super) fn resolve_external_merge_arguments(
    tool: &ExternalDiffTool,
    paths: [&Path; 4],
    labels: &ExternalMergeLabels,
) -> Result<Vec<String>, LoreCommandError> {
    let template = tool.arguments.join("\n");
    for placeholder in ["{base}", "{local}", "{remote}", "{merged}"] {
        if !template.contains(placeholder) {
            return Err(LoreCommandError::new(
                "external_merge_placeholders_missing",
                "External Merge arguments must include {base}, {local}, {remote}, and {merged}",
            ));
        }
    }
    if tool.name.trim().is_empty()
        || tool.name.len() > 128
        || tool.arguments.is_empty()
        || tool.arguments.len() > 64
        || tool
            .arguments
            .iter()
            .any(|argument| argument.len() > 4096 || argument.contains('\0'))
    {
        return Err(LoreCommandError::new(
            "external_merge_tool_invalid",
            "The external Merge tool configuration is invalid",
        ));
    }
    let [base, local, remote, merged] = paths.map(|path| path.to_string_lossy());
    Ok(tool
        .arguments
        .iter()
        .map(|argument| {
            argument
                .replace("{base}", base.as_ref())
                .replace("{local}", local.as_ref())
                .replace("{remote}", remote.as_ref())
                .replace("{merged}", merged.as_ref())
                .replace("{baseLabel}", &labels.base)
                .replace("{localLabel}", &labels.local)
                .replace("{remoteLabel}", &labels.remote)
                .replace("{mergedLabel}", &labels.merged)
        })
        .collect())
}

/// 启动四路 Merge；历史三侧始终临时物化，结果侧优先直接使用真实工作区文件。
pub(super) fn launch_external_merge(
    repository_path: &str,
    tool: ExternalDiffTool,
    path: &str,
    current_revision: &str,
    incoming_revision: &str,
    labels: ExternalMergeLabels,
) -> Result<ExternalDiffLaunchResult, LoreCommandError> {
    let repository_root = validate_repository_path(repository_path)?;
    let relative_path = validate_repository_relative_path(path)?;
    let current_revision = validate_revision(current_revision)?;
    let incoming_revision = validate_revision(incoming_revision)?;
    let base_revision =
        external_merge_base(repository_path, &current_revision, &incoming_revision)?;
    let mut temporary_directory = None;
    let base = materialize_external_merge_revision(
        repository_path,
        base_revision.as_deref(),
        &relative_path,
        "base",
        &mut temporary_directory,
    )?;
    let local = materialize_external_merge_revision(
        repository_path,
        Some(&current_revision),
        &relative_path,
        "local",
        &mut temporary_directory,
    )?;
    let remote = materialize_external_merge_revision(
        repository_path,
        Some(&incoming_revision),
        &relative_path,
        "remote",
        &mut temporary_directory,
    )?;

    let requested_merged = repository_root.join(&relative_path);
    let (merged, copy_back_target) = if requested_merged.is_file() {
        (
            validate_existing_workspace_file(repository_path, path)?,
            None,
        )
    } else {
        let merged = materialize_external_merge_revision(
            repository_path,
            None,
            &relative_path,
            "merged",
            &mut temporary_directory,
        )?;
        (merged, Some(requested_merged))
    };
    let base_cli = PathBuf::from(display_path_without_windows_verbatim_prefix(&base));
    let local_cli = PathBuf::from(display_path_without_windows_verbatim_prefix(&local));
    let remote_cli = PathBuf::from(display_path_without_windows_verbatim_prefix(&remote));
    let merged_cli = PathBuf::from(display_path_without_windows_verbatim_prefix(&merged));
    let launch_cwd = PathBuf::from(display_path_without_windows_verbatim_prefix(
        &repository_root,
    ));
    let arguments = resolve_external_merge_arguments(
        &tool,
        [&base_cli, &local_cli, &remote_cli, &merged_cli],
        &labels,
    )?;
    let executable = resolve_external_executable(&tool.executable).ok_or_else(|| {
        LoreCommandError::new(
            "external_merge_executable_missing",
            format!(
                "External Merge executable was not found: {}",
                tool.executable
            ),
        )
    })?;
    let tool_name = tool.name.trim().to_owned();
    let copy_back_needed = copy_back_target.is_some();
    let copy_back_root = repository_root.clone();
    let mut child = Command::new(&executable)
        .args(arguments)
        .current_dir(&launch_cwd)
        .spawn()
        .map_err(|error| {
            LoreCommandError::new(
                "external_merge_launch_failed",
                format!(
                    "Failed to start external Merge tool {tool_name} ({}): {error}",
                    executable.display()
                ),
            )
        })?;
    let process_id = child.id();

    std::thread::spawn(move || {
        let succeeded = child.wait().is_ok_and(|status| status.success());
        if succeeded {
            if let Some(target) = copy_back_target {
                /*
                 * 工具启动时工作区没有该文件，按需求先使用临时 MERGED。退出后仅在
                 * 目标仍不存在时回写，避免覆盖合并期间由其他进程新建的真实内容。
                 */
                let _ = copy_back_merged_result(&merged, &target, &copy_back_root);
            }
        }
        std::thread::sleep(Duration::from_secs(30));
        drop(temporary_directory);
    });

    Ok(ExternalDiffLaunchResult {
        tool_name,
        process_id,
        temporary_file_count: 3 + u8::from(copy_back_needed),
    })
}

/// 把外部 Merge 的临时 MERGED 回写到工作区中原本不存在的目标文件。
///
/// 任何写入或建目录之前，都要确认目标位置及其已存在的祖先解析后仍位于仓库内；目标
/// 路径上存在的任何条目（包括指向仓库外的悬空符号链接）都视为已占用，不覆盖。检查之后、
/// 写入之前出现的同名条目同样不会被覆盖，因为最终文件是独占创建的。返回 `true` 表示已经写入。
pub(super) fn copy_back_merged_result(
    merged: &Path,
    target: &Path,
    repository_root: &Path,
) -> std::io::Result<bool> {
    if fs::symlink_metadata(target).is_ok() {
        return Ok(false);
    }
    let (Some(parent), Some(file_name)) = (target.parent(), target.file_name()) else {
        return Ok(false);
    };
    let mut existing_ancestor = parent;
    while !existing_ancestor.exists() {
        match existing_ancestor.parent() {
            Some(next) => existing_ancestor = next,
            None => return Ok(false),
        }
    }
    if !fs::canonicalize(existing_ancestor)?.starts_with(repository_root) {
        return Ok(false);
    }

    fs::create_dir_all(parent)?;
    let canonical_parent = fs::canonicalize(parent)?;
    if !canonical_parent.starts_with(repository_root) {
        return Ok(false);
    }
    create_merged_copy(merged, &canonical_parent.join(file_name))
}

/// 以独占方式创建 `destination` 并复制 MERGED 内容与权限，语义与 `fs::copy` 一致，但已有
/// 条目（含符号链接）只会返回 `false`，不会被截断或跟随。复制中途失败时删除半成品。
fn create_merged_copy(merged: &Path, destination: &Path) -> std::io::Result<bool> {
    let mut source = fs::File::open(merged)?;
    let mut created = match fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(destination)
    {
        Ok(file) => file,
        Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => return Ok(false),
        Err(error) => return Err(error),
    };
    let copied = (|| -> std::io::Result<()> {
        std::io::copy(&mut source, &mut created)?;
        created.set_permissions(source.metadata()?.permissions())
    })();
    drop(created);
    if let Err(error) = copied {
        let _ = fs::remove_file(destination);
        return Err(error);
    }
    Ok(true)
}

/// 限制通过 IPC 传入的补丁大小，避免意外把超大二进制内容复制到内存或磁盘。
pub(super) fn validate_patch_content(patch: &str) -> Result<(), LoreCommandError> {
    const MAX_PATCH_BYTES: usize = 10 * 1024 * 1024;
    if patch.trim().is_empty() {
        return Err(LoreCommandError::new(
            "empty_patch",
            "The current selection has no exportable text differences",
        ));
    }
    if patch.len() > MAX_PATCH_BYTES {
        return Err(LoreCommandError::new(
            "patch_too_large",
            "The patch exceeds 10 MB; reduce the file selection",
        ));
    }
    Ok(())
}

/// 从安全仓库路径生成 `.loreignore` 规则，扩展名模式会自动去重。
pub(super) fn build_ignore_rules(
    paths: &[String],
    by_extension: bool,
) -> Result<Vec<String>, LoreCommandError> {
    let mut rules = Vec::new();
    let mut seen = std::collections::HashSet::new();
    for path in paths {
        // 路径合法不代表可以直接作为过滤文件的一行。Unix 文件名允许换行；
        // 规则格式无法表示这种路径，必须在整批写入前拒绝，不能生成第二条规则。
        if path.contains(['\r', '\n', '\0']) {
            return Err(LoreCommandError::new(
                "ignore_path_unrepresentable",
                "An ignore rule cannot represent a path containing a line break or NUL",
            ));
        }
        let (prefix, literal) = if by_extension {
            let extension = Path::new(path)
                .extension()
                .and_then(|value| value.to_str())
                .filter(|value| !value.is_empty())
                .ok_or_else(|| {
                    LoreCommandError::new(
                        "ignore_extension_missing",
                        format!("The file has no extension that can be ignored: {path}"),
                    )
                })?;
            ("*.", extension)
        } else {
            // 单个名字会匹配任意目录。按路径操作时锚定根文件，同时避免 # 和 !
            // 开头的文件名被解释为注释或重新包含规则。
            let anchored = !path.contains('/')
                || path.starts_with(['#', '!'])
                || path.starts_with(char::is_whitespace);
            (if anchored { "/" } else { "" }, path.as_str())
        };
        if !seen.insert(literal) {
            continue;
        }
        let mut rule = String::with_capacity(prefix.len() + literal.len());
        rule.push_str(prefix);
        for (index, ch) in literal.char_indices() {
            // Lore 会 trim 整行。用字符类保护最后的空白，其余 glob 特殊字符按字面量匹配。
            if ch.is_whitespace() && index + ch.len_utf8() == literal.len() {
                rule.extend(['[', ch, ']']);
            } else {
                if matches!(ch, '*' | '?' | '[' | ']' | '{' | '}' | '\\') {
                    rule.push('\\');
                }
                rule.push(ch);
            }
        }
        rules.push(rule);
    }
    Ok(rules)
}

pub(super) fn to_lore_array(paths: Vec<String>) -> LoreArray<LoreString> {
    LoreArray::from_vec(paths.into_iter().map(LoreString::from).collect())
}

#[cfg(test)]
mod copy_back_tests {
    use super::*;

    /// 返回 (仓库根, 仓库外的兄弟目录, 临时 MERGED 文件)。两个目录都是规范路径。
    fn fixture() -> (tempfile::TempDir, PathBuf, PathBuf, PathBuf) {
        let sandbox = tempfile::tempdir().expect("sandbox should exist");
        let repository = sandbox.path().join("repository");
        let outside = sandbox.path().join("outside");
        fs::create_dir_all(&repository).unwrap();
        fs::create_dir_all(&outside).unwrap();
        let repository = fs::canonicalize(&repository).unwrap();
        let outside = fs::canonicalize(&outside).unwrap();
        let merged = sandbox.path().join("merged.txt");
        fs::write(&merged, "merged content").unwrap();
        (sandbox, repository, outside, merged)
    }

    #[test]
    fn copies_into_a_missing_nested_target_inside_the_repository() {
        let (_sandbox, repository, _outside, merged) = fixture();
        let target = repository.join("Content").join("Hero.txt");

        let copied = copy_back_merged_result(&merged, &target, &repository).unwrap();

        assert!(copied);
        assert_eq!(fs::read_to_string(&target).unwrap(), "merged content");
    }

    #[test]
    fn never_overwrites_an_existing_workspace_file() {
        let (_sandbox, repository, _outside, merged) = fixture();
        let target = repository.join("Hero.txt");
        fs::write(&target, "created while the tool was open").unwrap();

        let copied = copy_back_merged_result(&merged, &target, &repository).unwrap();

        assert!(!copied);
        assert_eq!(
            fs::read_to_string(&target).unwrap(),
            "created while the tool was open"
        );
    }

    #[cfg(unix)]
    #[test]
    fn does_not_write_through_a_dangling_symlink_pointing_outside() {
        let (_sandbox, repository, outside, merged) = fixture();
        let escape = outside.join("escaped.txt");
        let target = repository.join("Hero.txt");
        std::os::unix::fs::symlink(&escape, &target).unwrap();

        let copied = copy_back_merged_result(&merged, &target, &repository).unwrap();

        assert!(!copied);
        assert!(
            !escape.exists(),
            "the dangling link target must not be created"
        );
    }

    #[cfg(unix)]
    #[test]
    fn does_not_create_directories_through_a_symlinked_parent_outside_the_repository() {
        let (_sandbox, repository, outside, merged) = fixture();
        std::os::unix::fs::symlink(&outside, repository.join("linked")).unwrap();
        let target = repository.join("linked").join("deep").join("Hero.txt");

        let copied = copy_back_merged_result(&merged, &target, &repository).unwrap();

        assert!(!copied);
        assert!(
            !outside.join("deep").exists(),
            "no directory may be created outside the repository"
        );
    }

    #[test]
    fn exclusive_create_refuses_an_entry_that_appeared_after_the_existence_check() {
        let (_sandbox, repository, _outside, merged) = fixture();
        let target = repository.join("Hero.txt");
        fs::write(&target, "created after the existence check").unwrap();

        let copied = create_merged_copy(&merged, &target).unwrap();

        assert!(!copied);
        assert_eq!(
            fs::read_to_string(&target).unwrap(),
            "created after the existence check"
        );
    }

    #[cfg(unix)]
    #[test]
    fn exclusive_create_does_not_follow_a_link_that_appeared_after_the_existence_check() {
        let (_sandbox, repository, outside, merged) = fixture();
        let escape = outside.join("escaped.txt");
        let target = repository.join("Hero.txt");
        std::os::unix::fs::symlink(&escape, &target).unwrap();

        let copied = create_merged_copy(&merged, &target).unwrap();

        assert!(!copied);
        assert!(!escape.exists(), "the link target must not be created");
        assert!(fs::symlink_metadata(&target)
            .unwrap()
            .file_type()
            .is_symlink());
    }

    #[cfg(unix)]
    #[test]
    fn copied_result_keeps_the_permission_bits_of_the_merged_file() {
        use std::os::unix::fs::PermissionsExt;

        let (_sandbox, repository, _outside, merged) = fixture();
        fs::set_permissions(&merged, fs::Permissions::from_mode(0o750)).unwrap();
        let target = repository.join("Hero.txt");

        assert!(copy_back_merged_result(&merged, &target, &repository).unwrap());

        assert_eq!(
            fs::metadata(&target).unwrap().permissions().mode() & 0o777,
            0o750
        );
    }
}
