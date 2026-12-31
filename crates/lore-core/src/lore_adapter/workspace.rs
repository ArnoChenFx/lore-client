//! 工作区 Stage、Diff、文件预览、历史、丢弃、外部工具、补丁与忽略规则命令。
//!
//! 本模块由原 `lore_adapter.rs` 按职责机械迁移而来。共享 DTO、调度与错误语义仍由
//! 父模块统一管理，避免模块化重构改变现有 IPC 契约或 Lore 调用行为。

use std::collections::HashSet;

use super::*;
use crate::atomic_file::write_resolved_file_atomically;

/// 单个 Channel 消息保持在较小范围内，避免 WebView2 为大 ArrayBuffer 执行一次长时间
/// 的 fetch/复制任务。该值远高于 Tauri 的 Raw 直接执行阈值，因此仍走高效 fetch IPC，
/// 同时把每次主线程工作限制在可交互的时间片内。
const FILE_PREVIEW_STREAM_CHUNK_BYTES: usize = 256 * 1024;

/// 行内文本读取（冲突解决等）的默认大小上限。
///
/// 该预算只约束单个文件的工作区文本读取；超过上限返回结构化错误而不是截断正文，
/// 避免把大型文件的一部分误当成完整冲突内容写回。
pub(super) const DEFAULT_WORKSPACE_TEXT_LIMIT_BYTES: u64 = 2 * 1024 * 1024;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct LoreFilePreviewStreamHeader {
    byte_length: usize,
}

/// 在显式 Stage 之前清除旧客户端留下的“只有 dirty、没有真实 Stage”的 anchor。
///
/// 旧实现会让工作区扫描创建 staged anchor。直接在读路径迁移会再次产生副作用，
/// 因此只在用户已经发起 Stage 写操作时处理；一旦检测到真实 Stage、Merge 或冲突
/// 标记就保持原状，绝不以工作区最新内容重建并覆盖用户已有的待提交集合。
fn reset_legacy_dirty_only_anchor_before_stage(
    repository_path: &str,
) -> Result<(), LoreCommandError> {
    // 先用 `revision_only: 1` + `local = 1` 做零树遍历探针，确认没有 staged anchor 时立即返回，
    // 避免每次 Stage 都发起远端网络探测或遍历上万个工作区状态节点。
    let mut rev_globals = global_args(repository_path)?;
    rev_globals.local = 1;
    let rev_status = run_operation("repository.status.pre-stage-revision", move |callback| {
        lore::runtime().block_on(lore::repository::status(
            rev_globals,
            LoreRepositoryStatusArgs {
                staged: 1,
                scan: 0,
                check_dirty: 0,
                reset: 0,
                sync_point: 0,
                revision_only: 1,
                count: 0,
                paths: LoreArray::default(),
            },
            callback,
        ))
    })?;
    ensure_operation_success(&rev_status, "Inspect staged anchor before Stage")?;

    let has_staged_anchor = rev_status
        .events
        .iter()
        .find(|event| event["tagName"] == "repositoryStatusRevision")
        .and_then(|event| event["data"]["revisionStaged"].as_str())
        .is_some_and(|revision| !is_zero_hash(revision));
    if !has_staged_anchor {
        return Ok(());
    }

    let mut inspect_globals = global_args(repository_path)?;
    inspect_globals.local = 1;
    // 通过统一 run_operation_with_event_filter 直接检查三项显式标记，
    // 避免为万级状态文件分配 serde_json::Value，同时保留完整操作生命周期。
    let has_explicit_state = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let state_flag = Arc::clone(&has_explicit_state);
    let inspect_result = run_operation_with_event_filter(
        "repository.status.pre-stage-inspect",
        move |event| match event {
            LoreEvent::RepositoryStatusFile(file) => {
                if file.flag_staged != 0 || file.flag_merged != 0 || file.flag_conflict != 0 {
                    state_flag.store(true, Ordering::Relaxed);
                }
                false
            }
            _ => true,
        },
        move |callback| {
            lore::runtime().block_on(lore::repository::status(
                inspect_globals,
                LoreRepositoryStatusArgs {
                    staged: 1,
                    scan: 0,
                    check_dirty: 0,
                    reset: 0,
                    sync_point: 0,
                    revision_only: 0,
                    count: 0,
                    paths: LoreArray::default(),
                },
                callback,
            ))
        },
    )?;
    ensure_operation_success(&inspect_result, "Inspect staged state before Stage")?;

    if has_explicit_state.load(Ordering::Relaxed) {
        return Ok(());
    }

    let mut reset_globals = global_args(repository_path)?;
    reset_globals.local = 1;
    let reset = run_operation("repository.status.pre-stage-reset", move |callback| {
        lore::runtime().block_on(lore::repository::status(
            reset_globals,
            LoreRepositoryStatusArgs {
                staged: 1,
                scan: 0,
                check_dirty: 0,
                reset: 1,
                sync_point: 0,
                revision_only: 1,
                count: 0,
                paths: LoreArray::default(),
            },
            callback,
        ))
    })?;
    ensure_operation_success(&reset, "Reset legacy dirty-only staged state")
}

fn is_path_equal_or_under(path: &str, directory: &str) -> bool {
    path == directory || is_path_strictly_under(path, directory)
}

fn is_path_strictly_under(path: &str, directory: &str) -> bool {
    path.strip_prefix(directory)
        .is_some_and(|suffix| suffix.starts_with('/'))
}

/// 收集请求路径中在磁盘上已经不存在的祖先目录。
///
/// 只要某层祖先仍存在于磁盘，其上层目录也必然存在，因此立即停止向上遍历。
/// 普通修改或新增文件在这里就能直接短路，不会触发额外的 Lore Status 扫描。
fn collect_absent_ancestor_directories(
    repository_root: &Path,
    paths: &[String],
) -> BTreeSet<String> {
    let mut absent = BTreeSet::new();
    let mut present = BTreeSet::new();
    for path in paths {
        let mut current = path.as_str();
        while let Some((parent, _)) = current.rsplit_once('/') {
            if absent.contains(parent) || present.contains(parent) {
                break;
            }
            match std::fs::symlink_metadata(repository_root.join(parent)) {
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                    absent.insert(parent.to_owned());
                    current = parent;
                }
                _ => {
                    present.insert(parent.to_owned());
                    break;
                }
            }
        }
    }
    absent
}

/// 从一组目录路径中保留最高层的无重叠集合，避免重复扫描或重复传给 Stage。
fn topmost_directories(directories: &BTreeSet<String>) -> Vec<String> {
    directories
        .iter()
        .filter(|dir| {
            let mut current = dir.as_str();
            while let Some((parent, _)) = current.rsplit_once('/') {
                if directories.contains(parent) {
                    return false;
                }
                current = parent;
            }
            true
        })
        .cloned()
        .collect()
}

/// 从磁盘已缺失的祖先目录中选出可以一并暂存为删除的最高层目录。
///
/// 开启 Selective Sync View 时，Lore Commit 不会自动清理只因文件删除而变空的目录；
/// 但 `repository::status` 受 View 规则过滤，不会报告被 View 排除的已提交文件或 Link。
/// 因此只有当：
/// 1. 缺失目录在只读 Status 中没有任何冲突或非删除项，且其下所有未暂存叶子项都被本次操作覆盖；
/// 2. 在未受 View 过滤的不可变基线 Revision Tree 中，该目录下的每一个已提交对象都是普通文件
///    且已由已暂存删除或本次操作覆盖（绝不含被 View 隐藏的未删除文件或 Link）
/// 时，才把该目录提升为删除目标。
fn select_deleted_ancestors_for_stage(
    absent_ancestors: &BTreeSet<String>,
    status_events: &[Value],
    baseline_subtree_entries: &[(String, u64)],
    require_status_entry: bool,
    is_unstaged_leaf_covered: impl Fn(&str) -> bool,
    is_baseline_file_covered: impl Fn(&str) -> bool,
) -> Vec<String> {
    if absent_ancestors.is_empty() || status_events.iter().any(status_event_has_conflict) {
        return Vec::new();
    }

    let entries = status_events
        .iter()
        .filter(|event| {
            event.get("tagName").and_then(Value::as_str) == Some("repositoryStatusFile")
        })
        .filter_map(|event| {
            let path = event.pointer("/data/path").and_then(Value::as_str)?;
            let node_type = event.pointer("/data/type").and_then(Value::as_str)?;
            let action = event.pointer("/data/action").and_then(Value::as_str)?;
            let staged = event.pointer("/data/flagStaged").and_then(Value::as_bool) == Some(true);
            Some((path, node_type, action, staged))
        })
        .collect::<Vec<_>>();

    let mut ancestor_dirs: HashSet<&str> = HashSet::new();
    let mut staged_deleted_set: HashSet<&str> = HashSet::new();
    for &(path, node_type, action, staged) in &entries {
        if staged && action == "delete" && (node_type == "file" || node_type == "directory") {
            staged_deleted_set.insert(path);
        }
        let mut current = path;
        while let Some((parent, _)) = current.rsplit_once('/') {
            if !ancestor_dirs.insert(parent) {
                break;
            }
            current = parent;
        }
    }

    // 反向按每个条目的祖先链查表（O(depth)），将原 O(D × (E + B × S)) 嵌套扫描降为线性复杂度。
    let absent_set: HashSet<&str> = absent_ancestors.iter().map(String::as_str).collect();
    let mut has_tracked: HashSet<&str> = HashSet::with_capacity(absent_ancestors.len());
    let mut has_baseline: HashSet<&str> = HashSet::with_capacity(absent_ancestors.len());
    let mut disqualified: HashSet<&str> = HashSet::new();

    for &(path, node_type, action, staged) in &entries {
        let mut matched_any = false;
        let mut current = path;
        loop {
            if absent_set.contains(current) {
                has_tracked.insert(current);
                matched_any = true;
            }
            let Some((parent, _)) = current.rsplit_once('/') else {
                break;
            };
            current = parent;
        }
        if !matched_any {
            continue;
        }
        let entry_disqualifies = (node_type != "file" && node_type != "directory")
            || action != "delete"
            || (!staged
                && (node_type != "directory" || !ancestor_dirs.contains(path))
                && !is_unstaged_leaf_covered(path));
        if entry_disqualifies {
            let mut current = path;
            loop {
                if absent_set.contains(current) {
                    disqualified.insert(current);
                }
                let Some((parent, _)) = current.rsplit_once('/') else {
                    break;
                };
                current = parent;
            }
        }
    }

    // 核对不受 View 过滤的不可变基线树：若目录下存在任何 Link 或未被本次/已暂存覆盖的文件
    // （例如被 `.lore/view` 排除的 `*.target` 文件），拒绝提升该目录，防止静默误删。
    for (baseline_path, kind) in baseline_subtree_entries {
        let mut matched_any = false;
        let mut current = baseline_path.as_str();
        while let Some((parent, _)) = current.rsplit_once('/') {
            if absent_set.contains(parent) {
                has_baseline.insert(parent);
                matched_any = true;
            }
            current = parent;
        }
        if !matched_any {
            continue;
        }
        let covered_by_staged_delete = if staged_deleted_set.is_empty() {
            false
        } else {
            let mut probe = baseline_path.as_str();
            let mut hit = false;
            loop {
                if staged_deleted_set.contains(probe) {
                    hit = true;
                    break;
                }
                let Some((parent, _)) = probe.rsplit_once('/') else {
                    break;
                };
                probe = parent;
            }
            hit
        };
        if *kind != 1 || (!covered_by_staged_delete && !is_baseline_file_covered(baseline_path)) {
            let mut current = baseline_path.as_str();
            while let Some((parent, _)) = current.rsplit_once('/') {
                if absent_set.contains(parent) {
                    disqualified.insert(parent);
                }
                current = parent;
            }
        }
    }

    let mut promotable = BTreeSet::new();
    for directory in absent_ancestors {
        let dir = directory.as_str();
        if disqualified.contains(dir) {
            continue;
        }
        let has_evidence = if require_status_entry {
            has_tracked.contains(dir)
        } else {
            has_tracked.contains(dir) || has_baseline.contains(dir)
        };
        if has_evidence {
            promotable.insert(directory.clone());
        }
    }

    topmost_directories(&promotable)
}

/// 将可安全提升的已删除祖先目录合并进本次 Stage 路径，并移除已被该目录覆盖的子路径。
pub(super) fn resolve_deleted_ancestor_stage_paths(
    paths: Vec<String>,
    absent_ancestors: &BTreeSet<String>,
    status_events: &[Value],
    baseline_subtree_entries: &[(String, u64)],
) -> Vec<String> {
    let is_requested = |leaf: &str| {
        paths
            .iter()
            .any(|requested| is_path_equal_or_under(leaf, requested))
    };
    let promoted = select_deleted_ancestors_for_stage(
        absent_ancestors,
        status_events,
        baseline_subtree_entries,
        true,
        is_requested,
        is_requested,
    );
    if promoted.is_empty() {
        return paths;
    }

    let mut resolved = Vec::with_capacity(paths.len() + promoted.len());
    for path in paths {
        if !promoted
            .iter()
            .any(|directory| is_path_equal_or_under(&path, directory))
        {
            resolved.push(path);
        }
    }
    resolved.extend(promoted);
    resolved
}

fn read_scoped_status_and_baseline_for_absent_ancestors(
    repository_path: &str,
    absent_ancestors: &BTreeSet<String>,
) -> Option<(Vec<Value>, Vec<(String, u64)>)> {
    let globals = global_args(repository_path).ok()?;
    let validated_repository_path = lore_revision::util::path::make_absolute_from(
        globals.repository_path.as_str(),
        globals.working_directory().map(Path::new),
    )
    .ok()?;
    let topmost = topmost_directories(absent_ancestors);
    let scope_paths = topmost
        .iter()
        .cloned()
        .map(lore_revision::util::path::RelativePath::new_from_initial_path)
        .collect::<Result<Vec<_>, _>>()
        .ok()?;
    if scope_paths.is_empty() {
        return None;
    }
    let status = run_operation("repository.status.deleted_ancestors", move |callback| {
        run_read_only_repository_status(
            validated_repository_path,
            globals,
            Some(scope_paths),
            callback,
        )
    })
    .ok()?;
    if status.status != 0 {
        return None;
    }
    let baseline_revision = status
        .events
        .iter()
        .find(|event| {
            event.get("tagName").and_then(Value::as_str) == Some("repositoryStatusRevision")
        })
        .and_then(|event| event.pointer("/data/revision").and_then(Value::as_str))?;
    if is_zero_hash(baseline_revision) {
        return None;
    }
    let baseline_entries = revision_storage::collect_revision_tree_subtree_entries(
        repository_path,
        baseline_revision,
        &topmost,
    )
    .ok()?;
    Some((status.events, baseline_entries))
}

fn promote_deleted_ancestor_stage_paths(repository_path: &str, paths: Vec<String>) -> Vec<String> {
    if paths.iter().any(|path| path == ".") {
        return paths;
    }
    let Ok(repository_root) = validate_repository_path(repository_path) else {
        return paths;
    };
    let absent_ancestors = collect_absent_ancestor_directories(&repository_root, &paths);
    if absent_ancestors.is_empty() {
        return paths;
    }
    let Some((status_events, baseline_entries)) =
        read_scoped_status_and_baseline_for_absent_ancestors(repository_path, &absent_ancestors)
    else {
        return paths;
    };
    resolve_deleted_ancestor_stage_paths(
        paths,
        &absent_ancestors,
        &status_events,
        &baseline_entries,
    )
}

/// 原生 `stage_move` 只接收单个来源和目标路径，无法在同一次调用里附带删除已空源目录。
///
/// 移动成功后单独检查缺失的源祖先目录，避免开启 View 时提交后留下待删除空目录。
fn stage_empty_deleted_ancestors_after_move(repository_path: &str, source_path: &str) {
    let Ok(repository_root) = validate_repository_path(repository_path) else {
        return;
    };
    let source_paths = [source_path.to_owned()];
    let absent_ancestors = collect_absent_ancestor_directories(&repository_root, &source_paths);
    if absent_ancestors.is_empty() {
        return;
    }
    let Some((status_events, baseline_entries)) =
        read_scoped_status_and_baseline_for_absent_ancestors(repository_path, &absent_ancestors)
    else {
        return;
    };
    let promoted = select_deleted_ancestors_for_stage(
        &absent_ancestors,
        &status_events,
        &baseline_entries,
        false,
        |leaf| is_path_strictly_under(source_path, leaf),
        |baseline_file| baseline_file == source_path,
    );
    if promoted.is_empty() {
        return;
    }
    let Ok(globals) = global_args(repository_path) else {
        return;
    };
    match run_operation("file.stage.deleted_ancestors", move |callback| {
        lore::runtime().block_on(lore::file::stage(
            globals,
            LoreFileStageArgs {
                paths: to_lore_array(promoted),
                case_change: 0,
                scan: 1,
            },
            callback,
        ))
    }) {
        Ok(result) if result.status != 0 => {
            log::debug!(
                "Skipping deleted ancestor cleanup after staging move {source_path} (status {})",
                result.status
            );
        }
        Err(error) => {
            log::debug!(
                "Skipping deleted ancestor cleanup after staging move {source_path}: {}",
                error.message
            );
        }
        Ok(_) => {}
    }
}

/// Stage 指定路径；空路径数组表示递归扫描并暂存整个仓库。
pub async fn lore_stage(
    operation_context: OperationContext,
    repository_path: String,
    paths: Vec<String>,
) -> Result<LoreOperationResult, LoreCommandError> {
    let paths = validate_stage_paths(paths)?;
    run_lore_task(operation_context, move || {
        reset_legacy_dirty_only_anchor_before_stage(&repository_path)?;
        let paths = promote_deleted_ancestor_stage_paths(&repository_path, paths);
        let globals = global_args(&repository_path)?;
        run_operation("file.stage", move |callback| {
            lore::runtime().block_on(lore::file::stage(
                globals,
                LoreFileStageArgs {
                    paths: to_lore_array(paths),
                    case_change: 0,
                    // UI 发起的 Stage 必须感知外部编辑器直接写入的文件，因此目录操作执行扫描。
                    scan: 1,
                },
                callback,
            ))
        })
    })
    .await
}

/// 把一个已经由 Status 明确确认的路径移动作为单个 Lore 变更暂存。
///
/// 普通 `file.stage([from, to])` 只能表达两个路径集合，无法保证 Lore 在来源删除与
/// 目标新增之间保留 Move 关系。这里使用固定 Lore 的原生 `stage_move`，并在 Rust
/// 边界再次校验两个仓库相对路径，防止前端旧快照越过工作区边界。
pub async fn lore_stage_move(
    operation_context: OperationContext,
    repository_path: String,
    source_path: String,
    target_path: String,
) -> Result<LoreOperationResult, LoreCommandError> {
    let paths = validate_repository_relative_paths(vec![source_path, target_path])?;
    let [source_path, target_path]: [String; 2] = paths.try_into().map_err(|_| {
        LoreCommandError::new(
            "invalid_move_paths",
            "Staging a move requires exactly one source path and one target path",
        )
    })?;
    if source_path == target_path {
        return Err(LoreCommandError::new(
            "identical_move_paths",
            "The source and target paths of a move must be different",
        ));
    }

    run_lore_task(operation_context, move || {
        reset_legacy_dirty_only_anchor_before_stage(&repository_path)?;
        let globals = global_args(&repository_path)?;
        let cleanup_source = source_path.clone();
        let result = run_operation("file.stage-move", move |callback| {
            lore::runtime().block_on(lore::file::stage_move(
                globals,
                LoreFileStageMoveArgs {
                    from_path: source_path.into(),
                    to_path: target_path.into(),
                },
                callback,
            ))
        })?;
        if result.status == 0 {
            stage_empty_deleted_ancestors_after_move(&repository_path, &cleanup_source);
        }
        Ok(result)
    })
    .await
}

/// 从待提交集合中移除指定路径；空路径数组表示全部路径。
pub async fn lore_unstage(
    operation_context: OperationContext,
    repository_path: String,
    paths: Vec<String>,
) -> Result<LoreOperationResult, LoreCommandError> {
    let paths = validate_stage_paths(paths)?;
    run_lore_task(operation_context, move || {
        let globals = global_args(&repository_path)?;
        run_operation("file.unstage", move |callback| {
            lore::runtime().block_on(lore::file::unstage(
                globals,
                LoreFileUnstageArgs {
                    paths: to_lore_array(paths),
                },
                callback,
            ))
        })
    })
    .await
}

/// 将指定文件恢复到目标 Revision。
///
/// 该操作会覆盖工作区中的对应文件，因此只接受已经过严格校验的仓库相对路径；
/// `purge` 固定关闭，避免一次文件级操作顺带删除未跟踪内容。
pub async fn lore_file_reset(
    operation_context: OperationContext,
    repository_path: String,
    paths: Vec<String>,
    revision: String,
) -> Result<LoreOperationResult, LoreCommandError> {
    let revision = revision.trim().to_owned();
    if revision.is_empty() {
        return Err(LoreCommandError::new(
            "empty_reset_revision",
            "File restoration requires a target revision",
        ));
    }

    run_lore_task(operation_context, move || {
        let globals = global_args(&repository_path)?;
        let paths = validate_repository_relative_paths(paths)?;
        run_operation("file.reset", move |callback| {
            lore::runtime().block_on(lore::file::reset(
                globals,
                LoreFileResetArgs {
                    paths: to_lore_array(paths),
                    revision: revision.into(),
                    purge: 0,
                },
                callback,
            ))
        })
    })
    .await
}

/// 解析前端传入的文件级不可合并决策枚举；仅接受稳定字符串值。
pub(super) fn parse_unmergeable_decision(
    decision: &str,
) -> Result<LoreUnmergeableDecision, LoreCommandError> {
    match decision.trim() {
        "unmergeable" => Ok(LoreUnmergeableDecision::Unmergeable),
        "mergeable" => Ok(LoreUnmergeableDecision::Mergeable),
        "auto" => Ok(LoreUnmergeableDecision::Auto),
        _ => Err(LoreCommandError::new(
            "invalid_unmergeable_decision",
            "The file mergeability decision must be unmergeable, mergeable, or auto",
        )),
    }
}

/// 读取一个或多个文件在暂存修订中的不可合并状态及判定来源（文件自身或仓库扩展名列表）。
pub async fn lore_file_unmergeable_show(
    operation_context: OperationContext,
    repository_path: String,
    paths: Vec<String>,
) -> Result<LoreOperationResult, LoreCommandError> {
    run_lore_task(operation_context, move || {
        let globals = global_args(&repository_path)?;
        let paths = validate_repository_relative_paths(paths)?;
        run_operation("file.unmergeable-show", move |callback| {
            lore::runtime().block_on(lore::file::unmergeable_show(
                globals,
                LoreFileUnmergeableShowArgs {
                    paths: to_lore_array(paths),
                },
                callback,
            ))
        })
    })
    .await
}

/// 为指定文件设置独立的不可合并决策（unmergeable / mergeable / auto）并暂存到下次提交。
pub async fn lore_file_unmergeable_set(
    operation_context: OperationContext,
    repository_path: String,
    paths: Vec<String>,
    decision: String,
) -> Result<LoreOperationResult, LoreCommandError> {
    let decision = parse_unmergeable_decision(&decision)?;
    run_lore_task(operation_context, move || {
        let globals = global_args(&repository_path)?;
        let paths = validate_repository_relative_paths(paths)?;
        run_operation("file.unmergeable-set", move |callback| {
            lore::runtime().block_on(lore::file::unmergeable_set(
                globals,
                LoreFileUnmergeableSetArgs {
                    paths: to_lore_array(paths),
                    decision,
                },
                callback,
            ))
        })
    })
    .await
}

/// 读取当前锚点 Revision 与工作区文件系统之间的 unified diff。
///
/// 来源和目标 Revision 都留空是 Lore `file::diff` 的明确语义：来源使用当前实例
/// 锚点，目标使用文件系统。这样可以直接展示真实工作区内容，而不需要客户端自行
/// 读取 Store 或猜测当前 Branch latest。
pub async fn lore_workspace_diff(
    operation_context: OperationContext,
    repository_path: String,
    paths: Vec<String>,
    context_lines: Option<u32>,
    ignore_whitespace_eol: Option<bool>,
    ignore_whitespace_inline: Option<bool>,
) -> Result<LoreOperationResult, LoreCommandError> {
    run_heavy_lore_task(operation_context, &WORKSPACE_DIFF_READ_LANE, move || {
        let globals = global_args(&repository_path)?;
        let paths = validate_repository_relative_paths(paths)?;
        run_operation("file.diff", move |callback| {
            lore::runtime().block_on(lore::file::diff(
                globals,
                LoreFileDiffArgs {
                    paths: to_lore_array(paths),
                    source_revision: LoreString::default(),
                    target_revision: LoreString::default(),
                    diff3: 0,
                    context_lines: context_lines.unwrap_or(3).min(100),
                    ignore_whitespace_eol: ignore_whitespace_eol.unwrap_or(false).into(),
                    ignore_whitespace_inline: ignore_whitespace_inline.unwrap_or(false).into(),
                },
                callback,
            ))
        })
    })
    .await
}

/// 工作区本地目录项类型；前端据此决定是否显示可展开目录节点。
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum LoreWorkspaceEntryKind {
    Directory,
    File,
}

/// 工作区单层目录列表项，用于按需展开本地文件树，避免大型仓库启动时全量扫描磁盘。
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LoreWorkspaceDirectoryEntry {
    pub path: String,
    pub name: String,
    pub kind: LoreWorkspaceEntryKind,
    pub size: u64,
}

/// 同时检查直接请求和符号链接的真实目标，防止通过别名进入内部元数据目录。
fn workspace_entry_allowed(root: &std::path::Path, path: &std::path::Path) -> bool {
    let Ok(relative) = path.strip_prefix(root) else {
        return false;
    };
    let Some(first) = relative.iter().next().and_then(|part| part.to_str()) else {
        return false;
    };
    !first.eq_ignore_ascii_case(".lore") && !first.eq_ignore_ascii_case(".urc")
}

/// 读取仓库内单个目录的直接子项，隐藏根目录下的 Lore 内部元数据目录。
fn list_workspace_directory_entries(
    repository_path: &str,
    relative_path: &str,
) -> Result<Vec<LoreWorkspaceDirectoryEntry>, LoreCommandError> {
    let repository_root = validate_repository_path(repository_path)?;
    repository_metadata_directory(&repository_root)?;
    // 空串和单点才是根目录。首尾空格是文件身份的一部分，不能把“ A”误读成“A”。
    let normalized_parent = if relative_path.is_empty() || relative_path == "." {
        String::new()
    } else {
        let validated = validate_repository_relative_path(relative_path)?;
        validated
            .to_string_lossy()
            .replace(std::path::MAIN_SEPARATOR, "/")
    };

    let target_dir = if normalized_parent.is_empty() {
        repository_root.clone()
    } else {
        let requested = repository_root.join(&normalized_parent);
        if !requested.is_dir() {
            return Err(LoreCommandError::new(
                "workspace_directory_missing",
                format!(
                    "The workspace directory does not exist: {}",
                    requested.display()
                ),
            ));
        }
        let canonical = std::fs::canonicalize(&requested).map_err(|error| {
            LoreCommandError::new(
                "workspace_directory_unavailable",
                format!(
                    "Failed to resolve workspace directory {}: {error}",
                    requested.display()
                ),
            )
        })?;
        if !workspace_entry_allowed(&repository_root, &canonical)
            || !workspace_entry_allowed(&repository_root, &requested)
        {
            return Err(LoreCommandError::new(
                "workspace_directory_outside_repository",
                format!(
                    "The workspace directory resolves outside the repository: {}",
                    requested.display()
                ),
            ));
        }
        canonical
    };

    let read_dir = std::fs::read_dir(&target_dir).map_err(|error| {
        LoreCommandError::new(
            "workspace_directory_read_failed",
            format!(
                "Failed to read workspace directory {}: {error}",
                target_dir.display()
            ),
        )
    })?;

    let is_root = normalized_parent.is_empty();
    let mut entries = Vec::new();
    for entry_result in read_dir {
        let Ok(entry) = entry_result else {
            continue;
        };
        let file_name = entry.file_name();
        // IPC 和 Lore 都使用 UTF-8 路径，不能用替换字符或路径分隔符指向另一个文件。
        let Ok(name) = file_name.into_string() else {
            continue;
        };
        if name.contains('\\') {
            continue;
        }
        if is_root && (name.eq_ignore_ascii_case(".lore") || name.eq_ignore_ascii_case(".urc")) {
            continue;
        }
        // Windows 的目录枚举已携带普通条目的元数据，复用它可避免逐项重新打开路径。
        // DirEntry::metadata 不跟随符号链接，链接仍单独解析并验证最终目标。
        let Ok(mut metadata) = entry.metadata() else {
            continue;
        };
        if metadata.file_type().is_symlink() {
            let Ok(canonical) = std::fs::canonicalize(entry.path()) else {
                continue;
            };
            if !workspace_entry_allowed(&repository_root, &canonical)
                || target_dir.starts_with(&canonical)
            {
                continue;
            }
            let Ok(target) = fs::metadata(canonical) else {
                continue;
            };
            metadata = target;
        }
        let (kind, size) = if metadata.is_dir() {
            (LoreWorkspaceEntryKind::Directory, 0)
        } else if metadata.is_file() {
            (LoreWorkspaceEntryKind::File, metadata.len())
        } else {
            continue;
        };
        let path = if is_root {
            name.clone()
        } else {
            format!("{normalized_parent}/{name}")
        };
        entries.push(LoreWorkspaceDirectoryEntry {
            path,
            name,
            kind,
            size,
        });
    }

    entries.sort_by(|left, right| {
        let left_rank = matches!(left.kind, LoreWorkspaceEntryKind::File);
        let right_rank = matches!(right.kind, LoreWorkspaceEntryKind::File);
        left_rank
            .cmp(&right_rank)
            .then_with(|| {
                // 按需折叠 ASCII 字节，保持原有 UTF-8 排序和大小写相同后的原名次序。
                left.name
                    .bytes()
                    .map(|byte| byte.to_ascii_lowercase())
                    .cmp(right.name.bytes().map(|byte| byte.to_ascii_lowercase()))
            })
            .then_with(|| left.name.cmp(&right.name))
    });

    Ok(entries)
}

/// 按需列出工作区单个目录的直接子项，不加 Lore 全局锁以保证展开即时响应。
pub async fn lore_workspace_directory_entries(
    operation_context: OperationContext,
    repository_path: String,
    relative_path: String,
) -> Result<Vec<LoreWorkspaceDirectoryEntry>, LoreCommandError> {
    run_lore_task(operation_context, move || {
        list_workspace_directory_entries(&repository_path, &relative_path)
    })
    .await
}

/// 读取指定 Revision 的完整已提交文件集合。
///
/// 数据只来自不可变 Revision Tree，不扫描工作区，因此新增但未提交的文件不会
/// 混入 Inspector 文件树。目录由前端根据仓库相对路径投影，Rust 端只返回文件。
pub async fn lore_revision_files(
    operation_context: OperationContext,
    repository_path: String,
    revision: String,
) -> Result<Vec<LoreRevisionFile>, LoreCommandError> {
    let revision = validate_revision(&revision)?;
    run_heavy_lore_task(operation_context, &REVISION_FILES_READ_LANE, move || {
        collect_revision_tree_files(&repository_path, &revision).map(|files| {
            files
                .into_iter()
                .map(|file| LoreRevisionFile {
                    path: file.path,
                    size: file.size,
                    // 文件树可能包含数万文件，全量前缀采样会随文件数线性放大 Store
                    // 读取；这里保持轻量 deferred，当前主要选择的真实 Diff 会在按需
                    // 读取后给出权威 text/binary 结论。
                    content_classification: FileContentClassification::deferred(),
                })
                .collect()
        })
    })
    .await
}

/// 读取目标 Revision 相对来源 Revision 的完整 unified diff。
///
/// 普通 Revision 继续使用 Lore 原生 `file::diff`，再用两棵不可变 Revision Tree
/// 补上空文件新增/删除这种没有文本 hunk 的结构变化。根 Revision 没有父节点，
/// 此时来源为 `None`，适配层把目标树与空树比较并从 Store 读取每个文本文件内容。
pub async fn lore_revision_diff(
    operation_context: OperationContext,
    repository_path: String,
    source_revision: Option<String>,
    target_revision: String,
    paths: Vec<String>,
    context_lines: Option<u32>,
    ignore_whitespace_eol: Option<bool>,
    ignore_whitespace_inline: Option<bool>,
) -> Result<LoreOperationResult, LoreCommandError> {
    let source_revision = source_revision
        .map(|revision| validate_revision(&revision))
        .transpose()?;
    let target_revision = validate_revision(&target_revision)?;
    run_heavy_lore_task(operation_context, &REVISION_DIFF_READ_LANE, move || {
        let paths = validate_optional_diff_paths(paths)?;
        let context_lines = context_lines.unwrap_or(3).min(100);

        match source_revision {
            Some(source_revision) => {
                let globals = global_args(&repository_path)?;
                let diff_paths = paths.clone();
                let diff_source_revision = source_revision.clone();
                let diff_target_revision = target_revision.clone();
                let mut result = run_operation("file.diff.revision", move |callback| {
                    lore::runtime().block_on(lore::file::diff(
                        globals,
                        LoreFileDiffArgs {
                            paths: to_lore_array(diff_paths),
                            source_revision: diff_source_revision.into(),
                            target_revision: diff_target_revision.into(),
                            diff3: 0,
                            context_lines,
                            ignore_whitespace_eol: ignore_whitespace_eol.unwrap_or(false).into(),
                            ignore_whitespace_inline: ignore_whitespace_inline
                                .unwrap_or(false)
                                .into(),
                        },
                        callback,
                    ))
                })?;
                ensure_operation_success(&result, "Read revision diff")?;

                complete_revision_diff(
                    &mut result.events,
                    &paths,
                    &source_revision,
                    &target_revision,
                    |revision, missing| {
                        collect_revision_tree_files_filtered(&repository_path, revision, missing)
                    },
                )?;
                Ok(result)
            }
            None => build_initial_revision_diff(
                &repository_path,
                &target_revision,
                &paths,
                context_lines,
            ),
        }
    })
    .await
}

/// 读取目标 Revision 相对第一父 Revision（或空树）的轻量文件变化清单。
///
/// 与 `lore_revision_diff` 不同，该命令不读取文件内容。根 Revision 的目标树文件
/// 全部标记为新增；普通 Revision 通过路径与内容地址比较新增、删除、修改和移动。
pub async fn lore_revision_changes(
    operation_context: OperationContext,
    repository_path: String,
    source_revision: Option<String>,
    target_revision: String,
) -> Result<Vec<LoreRevisionChange>, LoreCommandError> {
    let source_revision = source_revision
        .map(|revision| validate_revision(&revision))
        .transpose()?;
    let target_revision = validate_revision(&target_revision)?;
    run_heavy_lore_task(operation_context, &REVISION_CHANGES_READ_LANE, move || {
        let target_files = collect_revision_tree_files(&repository_path, &target_revision)?;
        let source_files = source_revision
            .as_deref()
            .map(|revision| collect_revision_tree_files(&repository_path, revision))
            .transpose()?
            .unwrap_or_default();
        let mut changes = compare_revision_tree_files(&source_files, &target_files);
        // 采样只影响列表图标，读取失败时保留已完成批次，余下文件等待真实 Diff。
        if let Err(error) =
            classify_revision_changes(&repository_path, &source_files, &target_files, &mut changes)
        {
            log::warn!(
                "Revision changes classification sampling failed for {target_revision}: {}",
                error.message
            );
        }
        Ok(changes)
    })
    .await
}

/// 读取单个文件的真实 Lore 历史事件。
pub async fn lore_file_history(
    operation_context: OperationContext,
    repository_path: String,
    path: String,
    branch: Option<String>,
    revision: Option<String>,
    length: Option<u32>,
) -> Result<LoreOperationResult, LoreCommandError> {
    let path = validate_repository_relative_path(&path)?
        .to_string_lossy()
        .replace(std::path::MAIN_SEPARATOR, "/");
    let (branch, revision) = validate_file_history_start(branch, revision)?;

    run_lore_task(operation_context, move || {
        let globals = global_args(&repository_path)?;
        run_operation("file.history", move |callback| {
            lore::runtime().block_on(lore::file::history(
                globals,
                LoreFileHistoryArgs {
                    path: path.into(),
                    revision: revision.into(),
                    branch: branch.into(),
                    length: length.unwrap_or(100).clamp(1, 500),
                    depth: 1_000,
                },
                callback,
            ))
        })
    })
    .await
}

/// 丢弃明确选择的工作区文件变化。
///
/// 与历史文件还原使用的保守命令不同，这里打开 `purge`，使所选新增文件也能被
/// 删除。路径数组禁止为空且经过仓库相对路径校验，因此不会把未选中的未跟踪内容
/// 一并清理。
pub async fn lore_discard_workspace_files(
    operation_context: OperationContext,
    repository_path: String,
    paths: Vec<String>,
    revision: String,
) -> Result<LoreOperationResult, LoreCommandError> {
    let revision = validate_revision(&revision)?;
    run_lore_task(operation_context, move || {
        let globals = global_args(&repository_path)?;
        let paths = validate_repository_relative_paths(paths)?;
        run_operation("file.discard-workspace", move |callback| {
            lore::runtime().block_on(lore::file::reset(
                globals,
                LoreFileResetArgs {
                    paths: to_lore_array(paths),
                    revision: revision.into(),
                    purge: 1,
                },
                callback,
            ))
        })
    })
    .await
}

/// 使用系统关联应用打开仓库内的文件。
pub fn lore_open_workspace_file(
    repository_path: String,
    relative_path: String,
) -> Result<(), LoreCommandError> {
    let target_path = validate_existing_workspace_file(&repository_path, &relative_path)?;
    // 去掉 Windows `\\?\` 扩展前缀，避免 `ShellExecuteW` 与部分关联应用无法打开文件。
    let open_target = display_path_without_windows_verbatim_prefix(&target_path);
    open::that(&open_target).map_err(|error| {
        LoreCommandError::new(
            "workspace_file_open_failed",
            format!("Failed to open {open_target} with the associated system application: {error}"),
        )
    })
}

/// 有界读取工作区文本文件内容，供行内冲突解决等真实内容预览使用。
pub async fn lore_read_workspace_text(
    operation_context: OperationContext,
    repository_path: String,
    relative_path: String,
    max_bytes: Option<u64>,
) -> Result<String, LoreCommandError> {
    let limit = max_bytes
        .unwrap_or(DEFAULT_WORKSPACE_TEXT_LIMIT_BYTES)
        .min(DEFAULT_WORKSPACE_TEXT_LIMIT_BYTES);
    run_heavy_lore_task(operation_context, &WORKSPACE_TEXT_READ_LANE, move || {
        let target_path = validate_existing_workspace_file(&repository_path, &relative_path)?;
        let mut file = fs::File::open(&target_path).map_err(|error| {
            LoreCommandError::new(
                "workspace_text_classification_failed",
                format!(
                    "Failed to open workspace file {}: {error}",
                    target_path.display()
                ),
            )
        })?;
        let size = file
            .metadata()
            .map_err(|error| {
                LoreCommandError::new(
                    "workspace_text_metadata_failed",
                    format!(
                        "Failed to read workspace file size {}: {error}",
                        target_path.display()
                    ),
                )
            })?
            .len();
        if size > limit {
            return Err(LoreCommandError::new(
                "workspace_text_too_large",
                format!(
                    "File {} is {size} bytes, exceeding the inline text limit of {limit} bytes",
                    target_path.display()
                ),
            ));
        }

        // 上限先于任何正文读取；分类、补齐和解码复用同一份字节及打开的文件句柄。
        let mut sample = Vec::new();
        let classification =
            classify_file_content(&mut file, size, &mut sample).map_err(|error| {
                LoreCommandError::new(
                    "workspace_text_classification_failed",
                    format!(
                        "Failed to classify workspace file {}: {error}",
                        target_path.display()
                    ),
                )
            })?;
        if classification.kind != FileContentKind::Text {
            return Err(LoreCommandError::new(
                "workspace_text_unavailable",
                format!(
                    "File {} is not classified as text and cannot be read for inline resolution",
                    target_path.display()
                ),
            ));
        }
        let bytes = complete_workspace_read(file, size, sample).map_err(|error| {
            LoreCommandError::new(
                "workspace_text_read_failed",
                format!(
                    "Failed to read workspace file {}: {error}",
                    target_path.display()
                ),
            )
        })?;
        String::from_utf8(bytes).map_err(|error| {
            LoreCommandError::new(
                "workspace_text_decode_failed",
                format!(
                    "Failed to decode workspace file {} as UTF-8: {error}",
                    target_path.display()
                ),
            )
        })
    })
    .await
}

/// 有界读取指定不可变 Revision 中的文本文件内容，供 Diff 展开全文使用。
///
/// 先按不可变文件树校验大小上限，再读取完整对象并做 UTF-8 解码。
/// 超过上限或解码失败都返回结构化错误，不能把截断内容当成完整文本。
pub async fn lore_read_revision_text(
    operation_context: OperationContext,
    repository_path: String,
    revision: String,
    relative_path: String,
    max_bytes: Option<u64>,
) -> Result<String, LoreCommandError> {
    let revision = validate_revision(&revision)?;
    let relative_path = validate_repository_relative_paths(vec![relative_path])?
        .into_iter()
        .next()
        .expect("validated single path always yields one entry");
    let limit = max_bytes
        .unwrap_or(DEFAULT_WORKSPACE_TEXT_LIMIT_BYTES)
        .min(DEFAULT_WORKSPACE_TEXT_LIMIT_BYTES);
    run_heavy_lore_task(operation_context, &REVISION_TEXT_READ_LANE, move || {
        // 沿目标路径的祖先目录遍历不可变树，只返回精确匹配的文件，不做越界读取。
        let files = collect_revision_tree_files_at_paths(
            &repository_path,
            &revision,
            std::slice::from_ref(&relative_path),
        )?;
        let file = files
            .iter()
            .find(|file| file.path == relative_path)
            .ok_or_else(|| {
                LoreCommandError::new(
                    "revision_text_file_missing",
                    format!("The file {relative_path} does not exist in revision {revision}"),
                )
            })?;
        if file.size > limit {
            return Err(LoreCommandError::new(
                "revision_text_too_large",
                format!(
                    "File {relative_path} in revision {revision} is {} bytes, exceeding the text limit of {limit} bytes",
                    file.size
                ),
            ));
        }
        let content = read_revision_file_content(&repository_path, file)?;
        String::from_utf8(content).map_err(|_| {
            LoreCommandError::new(
                "revision_text_decode_failed",
                format!("File {relative_path} in revision {revision} is not valid UTF-8 text"),
            )
        })
    })
    .await
}
/// 使用用户配置的本地工具比较两个真实文件版本。
///
/// 工作区存在的文件直接传递真实绝对路径；空树和不可变 Revision 内容只在 Rust
/// 边界写入临时目录。进程参数不经过 Shell，临时目录会保持到工具退出后一段宽限期，
/// 兼容先启动窗口再由子进程延迟读取文件的桌面工具。
pub async fn lore_open_external_diff(
    operation_context: OperationContext,
    repository_path: String,
    tool: ExternalDiffTool,
    before: ExternalDiffSide,
    after: ExternalDiffSide,
) -> Result<ExternalDiffLaunchResult, LoreCommandError> {
    run_lore_task(operation_context, move || {
        launch_external_diff(&repository_path, tool, before, after)
    })
    .await
}

/// 探测已配置工具的显式路径或系统 PATH；失效工具不返回，前端据此隐藏菜单入口。
/// 探测会对 PATH 中的每个目录、每种扩展名做文件系统查询（Windows 上可达数千次），
/// 因此整体放到后台线程执行。
pub async fn lore_detect_external_tools(
    operation_context: OperationContext,
    tools: Vec<ExternalDiffTool>,
) -> Result<Vec<ExternalToolAvailability>, LoreCommandError> {
    run_lore_task(operation_context, move || detect_external_tools(tools)).await
}

fn detect_external_tools(
    tools: Vec<ExternalDiffTool>,
) -> Result<Vec<ExternalToolAvailability>, LoreCommandError> {
    if tools.len() > 64 {
        return Err(LoreCommandError::new(
            "external_tool_count_invalid",
            "No more than 64 external tools can be detected at once",
        ));
    }
    Ok(tools
        .into_iter()
        .filter_map(|tool| {
            resolve_external_executable(&tool.executable).map(|resolved| ExternalToolAvailability {
                tool_id: tool.id,
                resolved_executable: display_path_without_windows_verbatim_prefix(&resolved),
            })
        })
        .collect())
}

/// 为真实冲突文件启动四路外部 Merge。
pub async fn lore_open_external_merge(
    operation_context: OperationContext,
    repository_path: String,
    tool: ExternalDiffTool,
    path: String,
    current_revision: String,
    incoming_revision: String,
    labels: ExternalMergeLabels,
) -> Result<ExternalDiffLaunchResult, LoreCommandError> {
    run_lore_task(operation_context, move || {
        launch_external_merge(
            &repository_path,
            tool,
            &path,
            &current_revision,
            &incoming_revision,
            labels,
        )
    })
    .await
}

/// 把 unified patch 保存到用户通过原生对话框明确选择的位置。
///
/// 该命令能写入任意绝对路径，因此只接受 `.patch` 与 `.diff` 扩展名，与保存对话框的
/// 过滤器保持一致；这样即使 WebView 被注入脚本，也无法借此覆盖 rc 文件、配置文件等。
/// 补丁可达 10 MB，写盘放到后台线程执行，避免阻塞 WebView 所在的主线程。
/// `replace_existing` 只有在用户确认过覆盖的路径上才能为真；否则已存在的文件会被拒绝。
/// 确认覆盖时通过同目录临时文件原子替换，符号链接会被拒绝而不是跟随写入。
pub async fn lore_write_patch_file(
    operation_context: OperationContext,
    destination_path: String,
    patch: String,
    replace_existing: bool,
) -> Result<(), LoreCommandError> {
    run_lore_task(operation_context, move || {
        write_patch_file(destination_path, patch, replace_existing)
    })
    .await
}

fn write_patch_file(
    destination_path: String,
    patch: String,
    replace_existing: bool,
) -> Result<(), LoreCommandError> {
    validate_patch_content(&patch)?;
    let destination = PathBuf::from(destination_path);
    if !destination.is_absolute() || destination.file_name().is_none() {
        return Err(LoreCommandError::new(
            "invalid_patch_destination",
            "The patch destination must be an absolute path that includes a file name",
        ));
    }
    let has_patch_extension = destination
        .extension()
        .and_then(|extension| extension.to_str())
        .is_some_and(|extension| {
            extension.eq_ignore_ascii_case("patch") || extension.eq_ignore_ascii_case("diff")
        });
    if !has_patch_extension {
        return Err(LoreCommandError::new(
            "invalid_patch_destination",
            "The patch destination must end with .patch or .diff",
        ));
    }
    let parent = destination.parent().ok_or_else(|| {
        LoreCommandError::new(
            "invalid_patch_destination",
            "The patch destination has no parent directory",
        )
    })?;
    if !parent.is_dir() {
        return Err(LoreCommandError::new(
            "patch_parent_missing",
            format!(
                "The patch destination directory does not exist: {}",
                parent.display()
            ),
        ));
    }
    if replace_existing {
        reject_symbolic_link_destination(&destination)?;
        return write_resolved_file_atomically(&destination, patch.as_bytes()).map_err(|error| {
            LoreCommandError::new(
                "patch_write_failed",
                format!("Failed to save patch {}: {error}", destination.display()),
            )
        });
    }
    let mut file = std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&destination)
        .map_err(|error| {
            if error.kind() == std::io::ErrorKind::AlreadyExists {
                LoreCommandError::new(
                    "patch_destination_exists",
                    format!(
                        "A file already exists at {}; choose another name to keep it",
                        destination.display()
                    ),
                )
            } else {
                LoreCommandError::new(
                    "patch_write_failed",
                    format!("Failed to save patch {}: {error}", destination.display()),
                )
            }
        })?;
    file.write_all(patch.as_bytes()).map_err(|error| {
        LoreCommandError::new(
            "patch_write_failed",
            format!("Failed to save patch {}: {error}", destination.display()),
        )
    })
}

/// 符号链接指向的文件不是用户在保存对话框里选中的补丁位置，替换时直接拒绝。
fn reject_symbolic_link_destination(destination: &Path) -> Result<(), LoreCommandError> {
    let is_symbolic_link = std::fs::symlink_metadata(destination)
        .is_ok_and(|metadata| metadata.file_type().is_symlink());
    if is_symbolic_link {
        return Err(LoreCommandError::new(
            "patch_destination_is_link",
            format!(
                "{} is a symbolic link; choose another name to save the patch",
                destination.display()
            ),
        ));
    }
    Ok(())
}

/// 把所选路径或扩展名规则追加到 Lore 的忽略文件。
///
/// 默认写入仓库根目录的 `.loreignore`（会随提交共享）。`instance_only` 为真时改写当前 Instance
/// 自己的忽略文件：Lore v0.14.0 起会读取“当前 Lore 目录”下的 `ignore`（`.lore/ignore`，旧格式
/// 为 `.urc/ignore`），语法与 `.loreignore` 相同，只对这个工作副本生效、从不提交，且同样只作用于
/// Lore 尚未跟踪的路径。Instance 规则只能排除（`!` 行会被 Lore 跳过并告警），这里生成的规则
/// 从不起于重包含语法。
///
/// 前端只选择“按路径”或“按扩展名”以及作用域，规则文本始终由 Rust 从已校验路径生成，
/// 避免换行注入或意外写入任意过滤表达式。
pub async fn lore_ignore_paths(
    operation_context: OperationContext,
    repository_path: String,
    paths: Vec<String>,
    by_extension: bool,
    instance_only: Option<bool>,
) -> Result<Vec<String>, LoreCommandError> {
    // 与其他仓库写命令共用前端 Repository 队列和后台任务，文件同步不能阻塞 IPC 线程。
    run_lore_task(operation_context, move || {
        append_ignore_rules(
            &repository_path,
            paths,
            by_extension,
            instance_only.unwrap_or(false),
        )
    })
    .await
}

fn append_ignore_rules(
    repository_path: &str,
    paths: Vec<String>,
    by_extension: bool,
    instance_only: bool,
) -> Result<Vec<String>, LoreCommandError> {
    let repository_path = validate_repository_path(repository_path)?;
    let paths = validate_repository_relative_paths(paths)?;
    let rules = build_ignore_rules(&paths, by_extension)?;
    let ignore_target = if instance_only {
        // 按仓库格式选 `.lore` 或旧 `.urc`，不在旧仓库旁边创建新目录。
        repository_metadata_directory(&repository_path)?.join("ignore")
    } else {
        // 与 Lore 的 load_filter 一致：.loreignore 不存在才使用旧 .urcignore。
        // 不能在旧文件旁边创建新文件，否则原有规则会整份失效。悬空链接和权限错误
        // 仍交由下面的仓库边界校验处理，不能当作文件不存在绕开。
        let primary = repository_path.join(".loreignore");
        let legacy = repository_path.join(".urcignore");
        if fs::symlink_metadata(&primary)
            .is_err_and(|error| error.kind() == std::io::ErrorKind::NotFound)
            && !fs::symlink_metadata(&legacy)
                .is_err_and(|error| error.kind() == std::io::ErrorKind::NotFound)
        {
            legacy
        } else {
            primary
        }
    };
    let ignore_path = repository_contained_write_path(&repository_path, &ignore_target)?;
    // 已存在的忽略文件可能包含用户手写规则，读取失败时必须停止，不能把异常误判为空文件后覆盖。
    let mut existing = match fs::read(&ignore_path) {
        Ok(content) => content,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Vec::new(),
        Err(error) => {
            return Err(LoreCommandError::new(
                "ignore_read_failed",
                format!("Failed to read {}: {error}", ignore_path.display()),
            ))
        }
    };
    let text =
        lore_revision::util::encoding::decode_text_for_parsing(&existing).map_err(|error| {
            LoreCommandError::new(
                "ignore_read_failed",
                format!("Failed to decode {}: {error}", ignore_path.display()),
            )
        })?;
    // 只用修剪后的视图做去重，原始字节保留注释、缩进、BOM、空行和混合换行。
    let existing_rules = text
        .lines()
        .map(str::trim)
        .collect::<std::collections::HashSet<_>>();
    let appended = rules
        .into_iter()
        .filter(|rule| !existing_rules.contains(rule.as_str()))
        .collect::<Vec<_>>();
    if appended.is_empty() {
        return Ok(appended);
    }

    let newline = if text
        .split_once('\n')
        .is_some_and(|(line, _)| line.ends_with('\r'))
    {
        "\r\n"
    } else {
        "\n"
    };
    let mut suffix = String::new();
    if !text.is_empty() && !text.ends_with('\n') {
        suffix.push_str(newline);
    }
    for rule in &appended {
        suffix.push_str(rule);
        suffix.push_str(newline);
    }
    // Lore 的严格解码器支持有无 BOM 的 UTF-8 和 UTF-16。只对新增部分转码，
    // 无 BOM 的 UTF-16 通过与原始字节对照确认端序，不能把 UTF-8 追加到 UTF-16 文件。
    let utf8 = existing
        .strip_prefix(&[0xef, 0xbb, 0xbf])
        .unwrap_or(&existing);
    if utf8 == text.as_bytes() {
        existing.extend_from_slice(suffix.as_bytes());
    } else {
        let little_endian = existing.starts_with(&[0xff, 0xfe])
            || existing
                .iter()
                .copied()
                .eq(text.encode_utf16().flat_map(u16::to_le_bytes));
        let encode = if little_endian {
            u16::to_le_bytes
        } else {
            u16::to_be_bytes
        };
        existing.extend(suffix.encode_utf16().flat_map(encode));
    }
    write_resolved_file_atomically(&ignore_path, &existing).map_err(|error| {
        LoreCommandError::new(
            "ignore_write_failed",
            format!("Failed to update {}: {error}", ignore_path.display()),
        )
    })?;
    Ok(appended)
}

#[cfg(test)]
mod workspace_directory_tests {
    use super::*;

    #[test]
    fn list_workspace_directory_entries_hides_lore_metadata_and_sorts_directories_first() {
        let directory = tempfile::tempdir().unwrap();
        let root = directory.path();
        std::fs::create_dir_all(root.join(".lore")).expect("create .lore");
        std::fs::create_dir_all(root.join(".urc")).expect("create .urc");
        std::fs::create_dir_all(root.join("Content/UI")).expect("create Content/UI");
        std::fs::create_dir_all(root.join("assets")).expect("create assets");
        std::fs::write(root.join(".loreignore"), "*.tmp\n").expect("write .loreignore");
        std::fs::write(root.join("README.md"), "hello").expect("write README.md");
        std::fs::write(root.join("Content/UI/Main.txt"), "ui").expect("write nested file");

        let root_str = root.to_string_lossy().to_string();
        let top = list_workspace_directory_entries(&root_str, "").expect("list root");
        assert_eq!(
            top.iter()
                .map(|entry| (entry.name.as_str(), entry.kind))
                .collect::<Vec<_>>(),
            vec![
                ("assets", LoreWorkspaceEntryKind::Directory),
                ("Content", LoreWorkspaceEntryKind::Directory),
                (".loreignore", LoreWorkspaceEntryKind::File),
                ("README.md", LoreWorkspaceEntryKind::File),
            ]
        );
        assert_eq!(top[3].size, 5);

        let nested =
            list_workspace_directory_entries(&root_str, "Content/UI").expect("list nested");
        assert_eq!(nested.len(), 1);
        assert_eq!(nested[0].path, "Content/UI/Main.txt");
        assert_eq!(nested[0].size, 2);

        let traversal = list_workspace_directory_entries(&root_str, "../outside");
        assert!(traversal.is_err());

        assert!(list_workspace_directory_entries(&root_str, ".lore").is_err());
        assert!(list_workspace_directory_entries(&root_str, ".urc").is_err());
    }

    #[test]
    fn workspace_directories_keep_leading_whitespace_and_reject_unrelated_folders() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().to_str().unwrap();
        assert!(list_workspace_directory_entries(path, "").is_err());
        std::fs::create_dir(root.path().join(".lore")).unwrap();
        std::fs::create_dir(root.path().join(" A")).unwrap();
        std::fs::create_dir(root.path().join("A")).unwrap();
        std::fs::write(root.path().join(" A/item.txt"), b"ok").unwrap();
        let entries = list_workspace_directory_entries(path, " A").unwrap();
        assert_eq!(entries[0].path, " A/item.txt");
        assert!(list_workspace_directory_entries(path, "A")
            .unwrap()
            .is_empty());
    }

    #[cfg(unix)]
    #[test]
    fn workspace_tree_omits_links_to_ancestors_metadata_and_external_directories() {
        let root = tempfile::tempdir().unwrap();
        let external = tempfile::tempdir().unwrap();
        let metadata = root.path().join(".lore");
        std::fs::create_dir(&metadata).unwrap();
        for (name, target) in [
            ("cycle", root.path()),
            ("alias", metadata.as_path()),
            ("external", external.path()),
        ] {
            std::os::unix::fs::symlink(target, root.path().join(name)).unwrap();
            assert!(list_workspace_directory_entries(root.path().to_str().unwrap(), name).is_err());
        }
        assert!(
            list_workspace_directory_entries(root.path().to_str().unwrap(), "")
                .unwrap()
                .is_empty()
        );
    }
}
