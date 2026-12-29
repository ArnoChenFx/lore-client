//! 异步任务调度、重型读取收敛、全局参数、输入校验、共享存储解析与错误映射。
//!
//! 本模块由原 `lore_adapter.rs` 按职责机械迁移而来。共享 DTO、调度与错误语义仍由
//! 父模块统一管理，避免模块化重构改变现有 IPC 契约或 Lore 调用行为。

use super::*;
use tokio::task::spawn_blocking;
/// 解析单次提交的最终身份。仓库配置始终优先，默认身份只作为缺失时的兜底；
/// 两者都为空时在调用 Lore 前失败，避免再出现没有作者或依赖认证缓存的修订。
pub(super) fn resolve_commit_identity(
    repository_path: &str,
    default_identity: Option<&str>,
) -> Result<String, LoreCommandError> {
    let repository_path = validate_repository_path(repository_path)?;
    let configuration = read_repository_configuration(&repository_path)?;
    if let Some(identity) = configuration.identity {
        return normalize_identity(&identity)?.ok_or_else(|| {
            LoreCommandError::new(
                "commit_identity_missing",
                "The current commit does not have an available identity",
            )
        });
    }
    if let Some(identity) = normalize_identity(default_identity.unwrap_or_default())? {
        return Ok(identity);
    }
    Err(LoreCommandError::new(
        "commit_identity_missing",
        "No commit identity is configured; set the repository identity or the client default identity",
    ))
}

/// 为本地提交/修订消息改写解析最终 `globals`：
/// `revision.commit` 与 `revision.amend` 均为纯本地写操作，不向远端请求 JWT，
/// 因此必须按“仓库 `identity` > 客户端默认 `identity` > 绑定认证账户 `user_id` > 结构化失败”
/// 决定写入修订元数据的作者身份，避免已绑定账户的 `user_id`（如数字 ID）静默覆盖用户配置的作者名与邮箱。
pub(super) fn commit_globals(
    repository_path: &str,
    default_identity: Option<&str>,
) -> Result<LoreGlobalArgs, LoreCommandError> {
    let mut globals = global_args(repository_path)?;
    let bound_identity = globals.identity.to_string();
    let commit_identity = match resolve_commit_identity(repository_path, default_identity) {
        Ok(identity) => identity,
        Err(error) if error.code == "commit_identity_missing" && !bound_identity.is_empty() => {
            bound_identity
        }
        Err(error) => return Err(error),
    };
    globals.identity = commit_identity.into();
    Ok(globals)
}

/// 将可能较重的 Lore 调用移出 Tauri IPC 执行线程。
pub(super) async fn run_lore_task<T>(
    operation_context: OperationContext,
    task: impl FnOnce() -> Result<T, LoreCommandError> + Send + 'static,
) -> Result<T, LoreCommandError>
where
    T: Send + 'static,
{
    operation_context.validate()?;
    let join_context = operation_context.clone();
    spawn_blocking(move || {
        let context = operation_context.validate_workspace()?;
        let _scope = OperationContextScope::enter(context.clone());
        let result = task();
        if let Err(error) = &result {
            log::debug!(
                "Lore request failed requestId={:?} workspaceKey={:?} code={:?}",
                context.request_id,
                context.workspace_key,
                error.code
            );
        }
        result
    })
    .await
    .map_err(|error| {
        log::error!(
            "Lore request join failed requestId={:?} workspaceKey={:?}",
            join_context.request_id,
            join_context.workspace_key
        );
        LoreCommandError::new(
            "lore_task_join_failed",
            format!("The Lore background task did not complete: {error}"),
        )
    })?
}

/**
 * 串行执行会构造完整文件树、补丁或二进制载荷的读取。
 *
 * 普通 Lore 读仍可并行；只有已知会在 Rust、Serde 与 WebView 边界同时持有大对象的
 * 命令经过该门。前端 latest-only 队列负责淘汰中间意图，这里作为进程级最后防线，
 * 保证不同面板或未来调用方也不能把多个数百 MiB 解码峰值叠加起来。
 */
pub(super) async fn run_heavy_lore_task<T>(
    operation_context: OperationContext,
    lane: &'static HeavyReadLane,
    task: impl FnOnce() -> Result<T, LoreCommandError> + Send + 'static,
) -> Result<T, LoreCommandError>
where
    T: Send + 'static,
{
    operation_context.validate()?;
    let ticket = lane.reserve();
    let _permit = HEAVY_READ_LOCK
        .get_or_init(|| tokio::sync::Mutex::new(()))
        .lock()
        .await;

    /*
     * 同一通道只执行首个活动任务和最新等待意图。已进入 blocking pool 的任务无法
     * 安全强制取消；但所有仍在异步门外等待的旧请求可以在创建 OS 线程前结束。
     */
    if !lane.is_latest(ticket) {
        return Err(LoreCommandError::new(
            "heavy_read_superseded",
            "The heavy Lore read was superseded by a newer request",
        ));
    }

    run_lore_task(operation_context, task).await
}

/**
 * 在进入 blocking pool 前串行化通知生命周期调用。
 *
 * Subscribe 与 Unsubscribe 会进入 Lore runtime；快速切换 Repository 时，前端队列是
 * 第一层防线，此处仍作为原生边界兜底，确保异常调用方也不会让数百条阻塞线程同时
 * 等待 Lore 内部资源。
 */
pub(super) async fn run_notification_lore_task<T>(
    operation_context: OperationContext,
    task: impl FnOnce() -> Result<T, LoreCommandError> + Send + 'static,
) -> Result<T, LoreCommandError>
where
    T: Send + 'static,
{
    operation_context.validate()?;
    let notification_lock = NOTIFICATION_LIFECYCLE_LOCK.get_or_init(|| tokio::sync::Mutex::new(()));
    let _notification_guard = notification_lock.lock().await;
    run_lore_task(operation_context, task).await
}

/** 为一种重读维护单调意图序号，使异步门只放行该通道最新的等待请求。 */
pub(super) struct HeavyReadLane {
    latest_ticket: AtomicU64,
}

impl HeavyReadLane {
    pub(super) const fn new() -> Self {
        Self {
            latest_ticket: AtomicU64::new(0),
        }
    }

    fn reserve(&self) -> u64 {
        self.latest_ticket.fetch_add(1, Ordering::SeqCst) + 1
    }

    fn is_latest(&self, ticket: u64) -> bool {
        self.latest_ticket.load(Ordering::SeqCst) == ticket
    }
}

/// 验证并规范化仓库路径，同时配置适合桌面客户端的短期 Store 复用。
pub(super) fn global_args(repository_path: &str) -> Result<LoreGlobalArgs, LoreCommandError> {
    let repository_path = validate_repository_path(repository_path)?;
    let identity = bound_auth_identity(&repository_path)?.unwrap_or_default();
    let repository_path = repository_path.to_string_lossy().into_owned();

    Ok(LoreGlobalArgs {
        repository_path: repository_path.clone().into(),
        working_directory: repository_path.into(),
        identity: identity.into(),
        store_keep_alive: 1,
        store_keep_alive_seconds: 30,
        ..Default::default()
    })
}

pub(super) fn validate_optional_auth_identity(
    user_id: Option<String>,
) -> Result<Option<String>, LoreCommandError> {
    let user_id = user_id.map(|value| value.trim().to_owned());
    if user_id.as_ref().is_some_and(|value| {
        value.is_empty() || value.len() > 512 || value.chars().any(char::is_control)
    }) {
        return Err(LoreCommandError::new(
            "auth_identity_invalid",
            "The authentication user identity is invalid",
        ));
    }
    Ok(user_id)
}

/**
 * 校验本地账户显示名解析请求。
 *
 * Auth URL 是 Token Store 的查找键，不能擅自改写协议或路径；用户 ID 去除空白并去重，
 * 避免同一账户的身份根条目与资源授权条目触发重复 JWT 解码。
 */
pub(super) fn validate_auth_user_info_request(
    auth_url: String,
    user_ids: Vec<String>,
) -> Result<(String, Vec<String>), LoreCommandError> {
    let auth_url = auth_url.trim().to_owned();
    if auth_url.is_empty() || auth_url.len() > 2048 || auth_url.chars().any(char::is_control) {
        return Err(LoreCommandError::new(
            "auth_endpoint_invalid",
            "The authentication endpoint is invalid",
        ));
    }

    Ok((auth_url, normalize_auth_user_ids(user_ids)?))
}

/**
 * 统一收紧本地 JWT 解析与远程 Auth 查询的用户 ID 集合。
 *
 * Revision identity 是历史中的自由文本，因此不能用窄正则先行判定
 * userId；这里只阻断控制字符和过大输入，最终是否可解析由 Auth 服务
 * 回答。上限与 Revision History 的 1,000 条上限对齐，避免 IPC 被滥用
 * 为无界批量请求。
 */
pub(super) fn normalize_auth_user_ids(
    user_ids: Vec<String>,
) -> Result<Vec<String>, LoreCommandError> {
    let mut normalized_user_ids = BTreeSet::new();
    for user_id in user_ids {
        let user_id = user_id.trim();
        if user_id.is_empty() || user_id.len() > 512 || user_id.chars().any(char::is_control) {
            return Err(LoreCommandError::new(
                "auth_identity_invalid",
                "The authentication user identity is invalid",
            ));
        }
        normalized_user_ids.insert(user_id.to_owned());
    }
    if normalized_user_ids.is_empty() {
        return Err(LoreCommandError::new(
            "auth_identity_required",
            "At least one authentication user identity is required",
        ));
    }
    if normalized_user_ids.len() > 1_000 {
        return Err(LoreCommandError::new(
            "auth_identity_limit_exceeded",
            "At most 1000 authentication user identities can be resolved at once",
        ));
    }

    Ok(normalized_user_ids.into_iter().collect())
}

pub(super) fn validate_repository_path(repository_path: &str) -> Result<PathBuf, LoreCommandError> {
    if repository_path.trim().is_empty() {
        return Err(LoreCommandError::new(
            "empty_repository_path",
            "Select a Lore repository directory",
        ));
    }

    let path = Path::new(repository_path);
    if !path.is_dir() {
        return Err(LoreCommandError::new(
            "repository_directory_missing",
            format!(
                "The repository directory does not exist or is not accessible: {}",
                path.display()
            ),
        ));
    }

    std::fs::canonicalize(path).map_err(|error| {
        LoreCommandError::new(
            "repository_path_unavailable",
            format!(
                "Failed to resolve repository directory {}: {error}",
                path.display()
            ),
        )
    })
}

/// 解析仓库自有文件的写入位置。路径或其父目录上的符号链接解析后必须仍位于仓库根目录之内；
/// 悬空链接无法确认落点，同样拒绝，否则会在链接指向的仓库外位置创建文件。
///
/// 残余竞争：本函数的检查与调用方随后的写入（`write_resolved_file_atomically` 在解析后的父目录中
/// 创建临时文件并 rename）不是原子操作。能够写入仓库目录的其他进程可以在检查之后，把某个路径组件
/// 或祖先目录替换为指向仓库外的符号链接，使写入落到仓库之外。彻底封堵需要基于文件描述符的相对写入：
/// 逐级以 `O_NOFOLLOW` 的 `openat` 打开每个组件，或在 Linux 上使用 `openat2` 并设置 `RESOLVE_BENEATH`。
/// 当前实现只拒绝写入前已经存在的链接，并接受这一残余窗口。
pub(super) fn repository_contained_write_path(
    repository_root: &Path,
    path: &Path,
) -> Result<PathBuf, LoreCommandError> {
    let root = std::fs::canonicalize(repository_root).map_err(|error| {
        LoreCommandError::new(
            "repository_path_unavailable",
            format!(
                "Failed to resolve repository directory {}: {error}",
                repository_root.display()
            ),
        )
    })?;
    let destination = match std::fs::symlink_metadata(path) {
        Ok(_) => {
            std::fs::canonicalize(path).map_err(|error| repository_file_unavailable(path, error))?
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            let (Some(parent), Some(file_name)) = (path.parent(), path.file_name()) else {
                return Err(LoreCommandError::new(
                    "repository_file_unavailable",
                    format!("The file path has no parent directory: {}", path.display()),
                ));
            };
            std::fs::canonicalize(parent)
                .map_err(|error| repository_file_unavailable(path, error))?
                .join(file_name)
        }
        Err(error) => return Err(repository_file_unavailable(path, error)),
    };
    if !destination.starts_with(&root) {
        return Err(LoreCommandError::new(
            "repository_file_outside_repository",
            format!(
                "The file resolves outside the Lore repository: {}",
                path.display()
            ),
        ));
    }
    Ok(destination)
}

fn repository_file_unavailable(path: &Path, error: std::io::Error) -> LoreCommandError {
    LoreCommandError::new(
        "repository_file_unavailable",
        format!("Failed to resolve {}: {error}", path.display()),
    )
}

pub(super) fn validate_branch_name(branch: &str) -> Result<String, LoreCommandError> {
    let branch = branch.trim();
    if branch.is_empty() {
        return Err(LoreCommandError::new(
            "empty_branch_name",
            "The branch name must not be empty",
        ));
    }
    if branch.contains(['\r', '\n']) {
        return Err(LoreCommandError::new(
            "invalid_branch_name",
            "The branch name must not contain line breaks",
        ));
    }
    Ok(branch.to_owned())
}

/// Revision 可使用完整哈希或 Lore 支持的唯一短签名，但不能携带空白行。
pub(super) fn validate_revision(revision: &str) -> Result<String, LoreCommandError> {
    let revision = revision.trim();
    if revision.is_empty() {
        return Err(LoreCommandError::new(
            "empty_revision",
            "The revision ID must not be empty",
        ));
    }
    if revision.chars().any(char::is_whitespace) {
        return Err(LoreCommandError::new(
            "invalid_revision",
            "The revision ID must not contain whitespace",
        ));
    }
    Ok(revision.to_owned())
}

/**
 * 校验文件历史的唯一起点。
 *
 * 固定 Lore 会拒绝同时提供 Revision 和 Branch。显式 Revision 优先，适用于从
 * 历史 Inspector 查询；没有 Revision 时才保留 Branch，供工作区文件历史使用。
 */
pub(super) fn validate_file_history_start(
    branch: Option<String>,
    revision: Option<String>,
) -> Result<(String, String), LoreCommandError> {
    let revision = match revision {
        Some(value) if !value.trim().is_empty() => validate_revision(&value)?,
        _ => String::new(),
    };
    let branch = if revision.is_empty() {
        branch
            .map(|value| validate_branch_name(&value))
            .transpose()?
            .unwrap_or_default()
    } else {
        String::new()
    };
    Ok((branch, revision))
}

/// 服务器只返回仓库名称，适配层在单一位置构造完整 Lore URL。
pub(super) fn build_repository_url(
    server_url: &str,
    repository_name: &str,
) -> Result<String, LoreCommandError> {
    let server_url = validate_server_url(server_url)?;
    let repository_name = validate_remote_repository_name(repository_name)?;
    Ok(format!("{server_url}/{repository_name}"))
}

/// 校验服务器目录返回的远端仓库路径。
///
/// 本地 Create 与 Clone 目标目录仍然只能使用单级名称，但部分 Lore 服务会把远端仓库
/// 组织在命名空间下，例如 `Epic/test-lore-repo`。这里逐段复用单级名称白名单，既支持
/// 该服务端语义，又拒绝空段、`.`、`..` 和任何可能改变 URL 路径层级的输入。
pub(super) fn validate_remote_repository_name(
    repository_name: &str,
) -> Result<String, LoreCommandError> {
    let repository_name = repository_name.trim();
    let valid = !repository_name.is_empty()
        && repository_name.len() <= 1_000
        && repository_name
            .split('/')
            .all(|segment| validate_repository_name(segment).is_ok());
    if !valid {
        return Err(LoreCommandError::new(
            "invalid_repository_name",
            "The repository name may contain only ASCII letters, digits, hyphens, underscores, dots, and safe slash-separated namespaces, and must not exceed 1000 bytes",
        ));
    }
    Ok(repository_name.to_owned())
}

/// 与固定 Lore `is_valid_name` 保持一致，并额外要求是单一 URL 路径段。
pub(super) fn validate_repository_name(repository_name: &str) -> Result<String, LoreCommandError> {
    let repository_name = repository_name.trim();
    let valid = !repository_name.is_empty()
        && repository_name.len() <= 1_000
        && !repository_name.starts_with('.')
        && repository_name.chars().all(|character| {
            character.is_ascii_alphanumeric() || matches!(character, '-' | '_' | '.')
        });
    if !valid {
        return Err(LoreCommandError::new(
            "invalid_repository_name",
            "The repository name may contain only ASCII letters, digits, hyphens, underscores, and dots, must not start with a dot, and must not exceed 1000 bytes",
        ));
    }
    Ok(repository_name.to_owned())
}

/// 仓库说明会进入 Lore 元数据与远端 Create 请求，限制空字符和异常尺寸。
pub(super) fn validate_repository_description(
    description: &str,
) -> Result<String, LoreCommandError> {
    let description = description.trim();
    if description.chars().count() > 4_096 {
        return Err(LoreCommandError::new(
            "repository_description_too_long",
            "The repository description must not exceed 4096 characters",
        ));
    }
    if description.contains('\0') {
        return Err(LoreCommandError::new(
            "invalid_repository_description",
            "The repository description must not contain null characters",
        ));
    }
    Ok(description.to_owned())
}

/// Clone 的目标既可以是 Revision 签名，也可以是 Branch 名称。
///
/// 固定 Lore 会在远端上下文中完成最终解析，因此适配层只拒绝控制字符和异常长度，
/// 不把合法 Branch 名误判成哈希。空值继续表示默认 Branch 的最新 Revision。
pub(super) fn validate_optional_clone_target(
    target: Option<String>,
) -> Result<String, LoreCommandError> {
    let target = target.unwrap_or_default().trim().to_owned();
    if target.is_empty() {
        return Ok(String::new());
    }
    if target.len() > 1_000 || target.chars().any(char::is_control) {
        return Err(LoreCommandError::new(
            "invalid_clone_target",
            "The Clone target must not contain control characters or exceed 1000 bytes",
        ));
    }
    Ok(target)
}

/// 校验 Clone 初始 Layer 的远端仓库名与可选 Revision 匹配键。
///
/// Layer 仓库名会进入远端查询，沿用 Repository 名称白名单；Metadata Key 仅作为
/// 上游匹配键读取，不允许在没有 Layer 时单独传入，也不接受控制字符。
pub(super) fn validate_clone_layer(
    repository: Option<String>,
    metadata_key: Option<String>,
) -> Result<(String, String), LoreCommandError> {
    let repository = repository.unwrap_or_default().trim().to_owned();
    let metadata_key = metadata_key.unwrap_or_default().trim().to_owned();
    if repository.is_empty() {
        if metadata_key.is_empty() {
            return Ok((String::new(), String::new()));
        }
        return Err(LoreCommandError::new(
            "clone_layer_repository_required",
            "A Layer repository is required when a Layer metadata key is provided",
        ));
    }
    let repository = validate_repository_name(&repository).map_err(|_| {
        LoreCommandError::new(
            "invalid_clone_layer_repository",
            "The Layer repository name may contain only ASCII letters, digits, hyphens, underscores, and dots",
        )
    })?;
    if metadata_key.len() > 1_000 || metadata_key.chars().any(char::is_control) {
        return Err(LoreCommandError::new(
            "invalid_clone_layer_metadata",
            "The Layer metadata key must not contain control characters or exceed 1000 bytes",
        ));
    }
    Ok((repository, metadata_key))
}

/// Bare Clone 不物化文件，所有只影响物化结果的参数都必须为空。
///
/// 前端会在 Bare 模式下禁用并清空这些参数；Rust 仍需独立重验，避免旧客户端或
/// 手工 IPC 请求把被 Lore 静默忽略的组合伪装成已经生效。
#[allow(clippy::too_many_arguments)]
pub(super) fn validate_bare_clone_options(
    bare: bool,
    view_path: Option<&str>,
    direct_file_write: bool,
    layer_repository: &str,
    dependency_root_files: &[String],
    dependency_tags: &[String],
    dependency_recursive: bool,
    dependency_depth_limit: u32,
) -> Result<(), LoreCommandError> {
    if bare
        && (view_path.is_some()
            || direct_file_write
            || !layer_repository.is_empty()
            || !dependency_root_files.is_empty()
            || !dependency_tags.is_empty()
            || dependency_recursive
            || dependency_depth_limit != 0)
    {
        return Err(LoreCommandError::new(
            "clone_bare_materialization_options",
            "Bare Clone cannot be combined with View, Direct File I/O, Layer, or dependency materialization options",
        ));
    }
    Ok(())
}

/**
 * 目录名是否是 Windows、Linux 与 macOS 共同支持的单级可移植名称。
 *
 * `Path::components()` 只理解当前宿主的分隔符：`foo\bar` 在 Windows 是两级
 * 路径，在 Linux/macOS 却会被视为单个文件名。Clone 与实例克隆的请求都来自同一套
 * IPC，因此必须先按三个桌面目标的公共文件名子集校验，再使用原生 Path 拼接。
 */
fn is_portable_directory_name(directory_name: &str) -> bool {
    let directory_path = Path::new(directory_name);
    let is_portable_name = !directory_name.is_empty()
        && !directory_name.ends_with(['.', ' '])
        && !directory_name
            .chars()
            .any(|character| character.is_control() || r#"<>:"/\|?*"#.contains(character))
        && !is_windows_reserved_file_name(directory_name);
    let is_single_component = directory_path
        .components()
        .all(|component| matches!(component, std::path::Component::Normal(_)))
        && directory_path.components().count() == 1;
    is_portable_name && is_single_component && directory_name != "." && directory_name != ".."
}

/**
 * 校验实例克隆目标：父目录必须已存在，名称必须是单级可移植目录名，目标本身必须不存在。
 *
 * 与 Clone 目标不同，Lore 的 `instance clone` 自己创建目标目录，会拒绝任何已存在的目标，
 * 包括空目录和指向不存在位置的符号链接（上游把悬空链接也算“已存在”）。在 Rust 边界提前拒绝，
 * 错误码由客户端掌握，也不会把一个注定失败的请求排进仓库队列。嵌套在另一个 Instance 内、
 * 源 Instance 内部等情况仍由 Lore 判定。
 */
pub(super) fn validate_instance_clone_destination(
    destination_parent: &str,
    directory_name: &str,
) -> Result<PathBuf, LoreCommandError> {
    let parent =
        validate_existing_directory(destination_parent, "Instance clone parent directory")?;
    if !is_portable_directory_name(directory_name) {
        return Err(LoreCommandError::new(
            "invalid_instance_clone_directory",
            "The instance clone directory name must be a single portable folder name supported by Windows, Linux, and macOS",
        ));
    }
    let destination = parent.join(directory_name);
    // `symlink_metadata` 不跟随符号链接，悬空链接也会被识别为已存在。
    if std::fs::symlink_metadata(&destination).is_ok() {
        return Err(LoreCommandError::new(
            "instance_clone_destination_exists",
            format!(
                "The instance clone destination already exists: {}",
                display_path_without_windows_verbatim_prefix(&destination)
            ),
        ));
    }
    Ok(destination)
}

pub(super) fn validate_clone_destination(
    destination_parent: &str,
    directory_name: &str,
) -> Result<PathBuf, LoreCommandError> {
    let parent = validate_existing_directory(destination_parent, "Clone parent directory")?;
    if !is_portable_directory_name(directory_name) {
        return Err(LoreCommandError::new(
            "invalid_clone_directory",
            "The clone directory name must be a single portable folder name supported by Windows, Linux, and macOS",
        ));
    }

    let destination = parent.join(directory_name);
    if destination.exists() {
        if !destination.is_dir() {
            return Err(LoreCommandError::new(
                "clone_destination_is_file",
                format!(
                    "The clone destination exists and is not a directory: {}",
                    destination.display()
                ),
            ));
        }
        let mut entries = std::fs::read_dir(&destination).map_err(|error| {
            LoreCommandError::new(
                "clone_destination_unavailable",
                format!(
                    "Failed to inspect clone destination {}: {error}",
                    destination.display()
                ),
            )
        })?;
        if entries.next().is_some() {
            return Err(LoreCommandError::new(
                "clone_destination_not_empty",
                format!(
                    "The clone destination directory is not empty: {}",
                    destination.display()
                ),
            ));
        }
    }
    Ok(destination)
}

/// Windows 设备名即使带扩展名也不能作为普通目录名；统一拒绝可让 Clone 输入
/// 在三平台保持同一语义，并避免项目从 Linux/macOS 迁移到 Windows 后无法落盘。
pub(super) fn is_windows_reserved_file_name(file_name: &str) -> bool {
    let stem = file_name
        .split('.')
        .next()
        .unwrap_or_default()
        .to_ascii_uppercase();
    if matches!(
        stem.as_str(),
        "CON" | "PRN" | "AUX" | "NUL" | "CONIN$" | "CONOUT$"
    ) {
        return true;
    }

    let Some(suffix) = stem
        .strip_prefix("COM")
        .or_else(|| stem.strip_prefix("LPT"))
    else {
        return false;
    };
    matches!(
        suffix,
        "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9" | "¹" | "²" | "³"
    )
}

pub(super) fn validate_existing_directory(
    directory: &str,
    label: &str,
) -> Result<PathBuf, LoreCommandError> {
    let directory = Path::new(directory);
    if !directory.is_dir() {
        return Err(LoreCommandError::new(
            "directory_missing",
            format!(
                "{label} does not exist or is not accessible: {}",
                directory.display()
            ),
        ));
    }
    std::fs::canonicalize(directory).map_err(|error| {
        LoreCommandError::new(
            "directory_unavailable",
            format!("Failed to resolve {label} {}: {error}", directory.display()),
        )
    })
}

pub(super) fn validate_optional_file(
    path: Option<String>,
    label: &str,
) -> Result<Option<String>, LoreCommandError> {
    let Some(path) = path else {
        return Ok(None);
    };
    if path.is_empty() {
        return Ok(None);
    }
    let path = Path::new(&path);
    if !path.is_file() {
        return Err(LoreCommandError::new(
            "file_missing",
            format!(
                "{label} does not exist or is not accessible: {}",
                path.display()
            ),
        ));
    }
    Ok(Some(
        std::fs::canonicalize(path)
            .map_err(|error| {
                LoreCommandError::new(
                    "file_unavailable",
                    format!("Failed to resolve {label} {}: {error}", path.display()),
                )
            })?
            .to_string_lossy()
            .into_owned(),
    ))
}

/// Shared Store 显式路径是 Store 容器目录，而不是其中的
/// `shared_store/` 实际数据目录。空路径表示让 Lore 按远端查找默认 Store。
pub(super) fn validate_shared_store_path(
    use_shared_store: bool,
    shared_store_path: Option<String>,
) -> Result<Option<String>, LoreCommandError> {
    if !use_shared_store {
        return Ok(None);
    }
    let Some(path) = shared_store_path.filter(|path| !path.is_empty()) else {
        return Ok(None);
    };
    Ok(Some(display_path_without_windows_verbatim_prefix(
        &validate_existing_directory(&path, "Shared Store directory")?,
    )))
}

/// Lock 查询筛选器进入远端请求前拒绝控制字符和异常长度，保留路径的精确空白。
pub(super) fn validate_optional_lock_filter(
    value: Option<String>,
    label: &str,
) -> Result<Option<String>, LoreCommandError> {
    let value = value.unwrap_or_default();
    if value.is_empty() {
        return Ok(None);
    }
    if value.len() > 4_096 || value.chars().any(char::is_control) {
        return Err(LoreCommandError::new(
            "invalid_lock_filter",
            format!("{label} contains invalid characters or is too long"),
        ));
    }
    Ok(Some(value))
}

/// 锁查询只能按 Owner 或按路径筛选，不能同时使用。
///
/// Lore v0.14.0 起，库在询问远端之前就以 `InvalidArguments` 拒绝同时给出两者的查询（服务器
/// 本来就不回答这种组合）。在 Rust 边界提前拒绝，错误码由客户端自己掌握，前端不必再解析
/// 上游文案，也不会把一个注定失败的请求排进远端队列。
pub(super) fn ensure_lock_query_filters_exclusive(
    owner: Option<&str>,
    path: &str,
) -> Result<(), LoreCommandError> {
    if owner.is_some_and(|owner| !owner.is_empty()) && !path.is_empty() {
        return Err(LoreCommandError::new(
            "lock_query_filters_conflict",
            "A lock query can filter by owner or by path, not both",
        ));
    }
    Ok(())
}

/// 依赖标签是用户定义的精确匹配值；限制长度、数量和控制字符，避免异常 IPC
/// 数据进入仓库元数据或远端查询。
pub(super) fn validate_dependency_tags(tags: Vec<String>) -> Result<Vec<String>, LoreCommandError> {
    if tags.len() > 128 {
        return Err(LoreCommandError::new(
            "too_many_dependency_tags",
            "A dependency operation accepts at most 128 tags",
        ));
    }
    let mut normalized = Vec::with_capacity(tags.len());
    for tag in tags {
        let tag = tag.trim().to_owned();
        if tag.is_empty() {
            continue;
        }
        if tag.len() > 256 || tag.chars().any(char::is_control) {
            return Err(LoreCommandError::new(
                "invalid_dependency_tag",
                "A dependency tag contains invalid characters or is too long",
            ));
        }
        if !normalized.contains(&tag) {
            normalized.push(tag);
        }
    }
    Ok(normalized)
}

/// Clone/Sync 不填写依赖根文件时表示保持普通完整物化语义。
pub(super) fn validate_optional_dependency_paths(
    paths: Vec<String>,
) -> Result<Vec<String>, LoreCommandError> {
    if paths.is_empty() {
        Ok(Vec::new())
    } else {
        validate_repository_relative_paths(paths)
    }
}

pub(super) fn validate_dependency_depth_limit(depth_limit: u32) -> Result<(), LoreCommandError> {
    if depth_limit > 1_024 {
        Err(LoreCommandError::new(
            "dependency_depth_limit_too_large",
            "Dependency depth limit must not exceed 1024",
        ))
    } else {
        Ok(())
    }
}

/// 从 Lore 的并行数组事件构建稳定 Shared Store DTO。
///
/// 上游数组长度异常时只消费三者共同部分，避免错配远端和路径；但完全缺少 Info
/// 事件属于协议不兼容，必须明确失败，不能把它伪装成“尚未配置”。
pub(super) fn parse_shared_store_info(
    events: &[Value],
) -> Result<LoreSharedStoreInfo, LoreCommandError> {
    let data = events
        .iter()
        .find(|event| event["tagName"] == "sharedStoreInfo")
        .and_then(|event| event.get("data"))
        .ok_or_else(|| {
            LoreCommandError::new(
                "shared_store_info_event_missing",
                "Lore did not return Shared Store information",
            )
        })?;
    let remote_urls = data["remoteUrls"].as_array().cloned().unwrap_or_default();
    let paths = data["paths"].as_array().cloned().unwrap_or_default();
    let exists = data["exists"].as_array().cloned().unwrap_or_default();
    let count = remote_urls.len().min(paths.len()).min(exists.len());
    let mut stores = Vec::with_capacity(count);
    let mut total_size_bytes = 0_u64;

    for index in 0..count {
        let remote_url = remote_urls[index].as_str().unwrap_or_default().to_owned();
        let raw_path = paths[index].as_str().unwrap_or_default();
        let path = PathBuf::from(raw_path);
        let store_exists = exists[index].as_u64().unwrap_or_default() != 0;
        let (size_bytes, file_count, scan_error) = if store_exists {
            scan_directory_usage(&path)
        } else {
            (0, 0, None)
        };
        total_size_bytes = total_size_bytes.saturating_add(size_bytes);
        let container_path = path
            .parent()
            .map(display_path_without_windows_verbatim_prefix)
            .unwrap_or_default();
        stores.push(LoreSharedStoreEntry {
            remote_url,
            path: display_path_without_windows_verbatim_prefix(&path),
            container_path,
            exists: store_exists,
            size_bytes,
            file_count,
            scan_error,
        });
    }

    Ok(LoreSharedStoreInfo {
        use_automatically: data["useAutomatically"].as_u64().unwrap_or_default() != 0,
        stores,
        total_size_bytes,
        exact_savings_available: false,
    })
}

/**
 * 从 Lore `shared_store list` 事件构建稳定 Shared Store 注册表 DTO。
 *
 * 注册表值本身就是容器目录，这里只做原样透传：Lore 注册的是
 * `directory_containing_shared_store`，读取时再自行拼接 `shared_store` 子目录，
 * 多取一级父目录会得到盘符根或空串，使 Clone 路径校验失败。
 *
 * `instances_requested` 取自调用参数而不是事件：Lore 无论是否搜索实例都会发送
 * `instancePaths` / `instanceIds`（未搜索时为空数组），空数组因此无法区分
 * “确无实例”与“未查询”。
 *
 * 缺少 `sharedStoreList` 事件属于协议不兼容，必须明确失败，不得伪装成空注册表。
 */
pub(super) fn parse_shared_store_registry(
    events: &[Value],
    instances_requested: bool,
) -> Result<LoreSharedStoreRegistry, LoreCommandError> {
    let stores = events
        .iter()
        .find(|event| event["tagName"] == "sharedStoreList")
        .and_then(|event| event["data"]["stores"].as_array())
        .ok_or_else(|| {
            LoreCommandError::new(
                "shared_store_list_event_missing",
                "Lore did not return the Shared Store registry",
            )
        })?;

    Ok(LoreSharedStoreRegistry {
        stores: stores
            .iter()
            .filter_map(|store| {
                let container_path = display_path_without_windows_verbatim_prefix(Path::new(
                    store["storePath"].as_str()?,
                ));
                if container_path.is_empty() {
                    return None;
                }
                Some(LoreSharedStoreRegistryEntry {
                    remote_url: store["remoteUrl"].as_str().unwrap_or_default().to_owned(),
                    container_path,
                    instance_paths: read_lore_string_array(&store["instancePaths"]),
                    instance_ids: read_lore_string_array(&store["instanceIds"]),
                })
            })
            .collect(),
        instances_requested,
    })
}

/// 只接受非空字符串元素，保持与其它事件解析相同的降级语义。
pub(super) fn read_lore_string_array(value: &Value) -> Vec<String> {
    value
        .as_array()
        .map(|items| {
            items
                .iter()
                .filter_map(|item| item.as_str())
                .filter(|item| !item.is_empty())
                .map(str::to_owned)
                .collect()
        })
        .unwrap_or_default()
}

/// 统计 Store 当前可验证的实际磁盘占用。
///
/// 使用 `symlink_metadata` 且跳过所有符号链接，不跟随 Store 外路径；遇到权限或
/// 并发删除只返回已完成的部分统计和首个错误，管理页仍可显示其余健康 Store。
pub(super) fn scan_directory_usage(root: &Path) -> (u64, u64, Option<String>) {
    let mut directories = vec![root.to_path_buf()];
    let mut size_bytes = 0_u64;
    let mut file_count = 0_u64;
    let mut first_error = None;
    while let Some(directory) = directories.pop() {
        let entries = match fs::read_dir(&directory) {
            Ok(entries) => entries,
            Err(error) => {
                first_error.get_or_insert_with(|| {
                    format!("Failed to read {}: {error}", directory.display())
                });
                continue;
            }
        };
        for entry in entries {
            let entry = match entry {
                Ok(entry) => entry,
                Err(error) => {
                    first_error
                        .get_or_insert_with(|| format!("Failed to enumerate Store entry: {error}"));
                    continue;
                }
            };
            let metadata = match fs::symlink_metadata(entry.path()) {
                Ok(metadata) => metadata,
                Err(error) => {
                    first_error.get_or_insert_with(|| {
                        format!("Failed to read Store entry metadata: {error}")
                    });
                    continue;
                }
            };
            if metadata.file_type().is_symlink() {
                continue;
            }
            if metadata.is_dir() {
                directories.push(entry.path());
            } else if metadata.is_file() {
                file_count = file_count.saturating_add(1);
                size_bytes = size_bytes.saturating_add(metadata.len());
            }
        }
    }
    (size_bytes, file_count, first_error)
}

/// Lore Core 传输层注册的远端协议。
const SERVER_URL_SCHEMES: [&str; 6] = ["lore", "lores", "urc", "urcs", "grpc", "grpcs"];

/// 校验服务器地址的最小必要格式，并把末尾斜杠统一去除。
///
/// 更细的主机、证书和协议错误由 Lore Core 返回，这样前端能保留完整事件链。
pub(super) fn validate_server_url(server_url: &str) -> Result<String, LoreCommandError> {
    let server_url = server_url.trim().trim_end_matches('/');
    if server_url.is_empty() {
        return Err(LoreCommandError::new(
            "empty_server_url",
            "Enter a Lore server address",
        ));
    }
    let Some((_, authority)) = server_url
        .split_once("://")
        .filter(|(scheme, _)| SERVER_URL_SCHEMES.contains(scheme))
    else {
        return Err(LoreCommandError::new(
            "invalid_server_scheme",
            "The Lore server address must start with lore:// or lores://",
        ));
    };
    if server_url.chars().any(char::is_whitespace) {
        return Err(LoreCommandError::new(
            "invalid_server_url",
            "The Lore server address must not contain whitespace",
        ));
    }
    if authority.is_empty() || authority.contains('/') || server_url.len() > 4_096 {
        return Err(LoreCommandError::new(
            "invalid_server_url",
            "The Lore server address must be a server root such as lore://host:41337 and must not include a repository path",
        ));
    }
    Ok(server_url.to_owned())
}

/// 把不成功的普通 Lore 操作转换为具有能力专属错误码的结构化错误。
pub(super) fn ensure_command_success(
    result: &LoreOperationResult,
    code: &'static str,
    label: &str,
) -> Result<(), LoreCommandError> {
    if result.status == 0 {
        return Ok(());
    }
    let detail = result
        .events
        .iter()
        .rev()
        .find_map(|event| {
            event["data"]["error"]["message"]
                .as_str()
                .or_else(|| event["data"]["message"].as_str())
                .or_else(|| event["data"]["error"].as_str())
        })
        .filter(|message| !message.trim().is_empty())
        .unwrap_or("Lore did not provide additional error details");
    Err(LoreCommandError::new(
        code,
        format!("{label} failed (status code {}): {detail}", result.status),
    ))
}

/// 上游 `lore-base` 的 `NotAuthenticated` FFI 错误码。
///
/// Lore 0.10.0 把 `lore-base/src/error.rs` 的错误码按失败类别重新分块编号
/// （输入校验 3–15、认证鉴权 16–27、连接与可用性 28–39、仓库状态 40–55、
/// 已存在 56–63、未找到 79–99、配置 110–117、资源限制 118–125、生命周期 193–200）。
/// `NotAuthenticated` 是 16，名称见 `lore_error_code_name`。
pub(super) const LORE_FFI_ERROR_NOT_AUTHENTICATED: i32 = 16;

/// 上游 `lore-base` 的 `NotConnected` FFI 错误码。
///
/// Lore 在**连接建立阶段**缺少可用凭据时会直接以 `NotConnected` 终止
/// （如 Revision Diff 报 "Not connected to remote: Not authenticated"），
/// 而不是已连接后的 `NotAuthenticated`；恢复流程必须同时识别两种形态。
pub(super) const LORE_FFI_ERROR_NOT_CONNECTED: i32 = 29;

/**
 * 判定一次失败操作的错误流是否携带“凭据缺失或失效”证据。
 *
 * 识别三种形态：
 * 1. 结构化 `NotAuthenticated`（码 16），无需文本佐证；
 * 2. `NotConnected`（码 29）或内部错误（码 -1），此时必须由事件文本中的
 *    "Not authenticated" 或 gRPC 认证描述佐证，避免把服务器宕机等纯网络
 *    失败误判成需要重新登录；
 * 3. 文本匹配大小写不敏感，覆盖上游不同错误来源的大小写变体。
 *
 * `NotAuthorized`（已认证但无权限）属于账户权限问题而不是凭据失效，
 * 绝不触发重新认证流程；它的取值跨版本发生过变化，因此这里不按码判定。
 */
pub(super) fn operation_failure_indicates_unauthenticated(status: i32, events: &[Value]) -> bool {
    if status == LORE_FFI_ERROR_NOT_AUTHENTICATED {
        return true;
    }
    if status != LORE_FFI_ERROR_NOT_CONNECTED && status != -1 {
        return false;
    }
    events.iter().any(|event| {
        ["/data/error/message", "/data/message", "/data/errorInner"]
            .iter()
            .any(|pointer| {
                event
                    .pointer(pointer)
                    .and_then(Value::as_str)
                    .is_some_and(|message| {
                        let lowered = message.to_ascii_lowercase();
                        lowered.contains("not authenticated")
                            || lowered.contains("does not have valid authentication credentials")
                    })
            })
    })
}

/**
 * 上游 `lore-base/src/error.rs` 定义的稳定 FFI 错误码名称表。
 *
 * 错误码本身就是进程退出状态，上游把它们按失败类别分块编号，且**从不**为了
 * 补齐空隙而重新编号，因此这里的映射是稳定的。
 *
 * 表已整体对齐 Lore 0.10.0：旧版按“遇到顺序”分配的 1–49 已全部重排，不能继续
 * 沿用。仅供展示：未知码保持原样显示数字，绝不猜测语义。升级 Lore 时必须同步
 * 核对上游 `lore-base/src/error.rs` 的 `#[ffi_code(N)]` 分配表。
 */
pub(super) fn lore_error_code_name(code: i32) -> Option<&'static str> {
    let name = match code {
        // 输入与校验（3–15）
        3 => "InvalidArguments",
        4 => "InvalidPath",
        5 => "InvalidAddress",
        6 => "NotALink",
        7 => "NotALayer",
        8 => "InvalidNodeHierarchy",
        9 => "NotSupported",
        // 认证与鉴权（16–27）
        16 => "NotAuthenticated",
        17 => "NotAuthorized",
        18 => "TokenNotFound",
        19 => "WriteRequired",
        // 连接与可用性（28–39）
        28 => "Disconnected",
        29 => "NotConnected",
        30 => "Maintenance",
        31 => "SlowDown",
        32 => "ServiceUnavailable",
        33 => "Cancelled",
        // 仓库状态（40–55）
        40 => "NothingStaged",
        41 => "BranchAdvanced",
        42 => "Divergent",
        43 => "Conflict",
        44 => "LocalModifications",
        45 => "LockNotOwned",
        46 => "IdenticalMetadata",
        47 => "DeleteProtected",
        48 => "DeleteCurrent",
        49 => "DeleteDefault",
        // 挂载点仍被占用：虚拟克隆的 Instance move/delete 会拒绝被 shell 等进程持有的挂载。
        51 => "MountsBusy",
        52 => "LinkDivergent",
        53 => "LinkPinsDiverge",
        54 => "RepositoryRenameIncomplete",
        55 => "WouldBlock",
        // 已存在（56–63）
        56 => "AlreadyLinked",
        57 => "BranchAlreadyExists",
        58 => "RepositoryAlreadyExists",
        59 => "AlreadyExists",
        // 未找到（79–99）
        79 => "NotFound",
        80 => "AddressNotFound",
        81 => "PayloadNotFound",
        82 => "FileNotFound",
        83 => "NodeNotFound",
        84 => "LinkNotFound",
        85 => "LinkPathNotFound",
        86 => "LayerNotFound",
        87 => "BranchNotFound",
        88 => "RevisionNotFound",
        89 => "RepositoryNotFound",
        90 => "SharedStoreNotFound",
        91 => "LockNotFound",
        92 => "PluginNotFound",
        // 配置（110–117）
        110 => "MissingIdentity",
        111 => "NoRemote",
        112 => "PluginConfigError",
        113 => "PluginInitError",
        // 资源限制（118–125）
        118 => "Oversized",
        119 => "MaxHistorySearchDepth",
        120 => "InefficientCompression",
        // 库生命周期（193–200）
        193 => "ShutDown",
        194 => "CallsStillRunning",
        195 => "ShutDownInCallback",
        _ => return None,
    };
    Some(name)
}

/// 把 Lore 终止状态码渲染为可读描述；已知 FFI 码附加名称，未知码保持旧格式。
pub(super) fn describe_status_code(status: i32) -> String {
    match lore_error_code_name(status) {
        Some(name) => format!("status code {status}, {name}"),
        None => format!("status code {status}"),
    }
}

/// 把非零 Lore 状态统一转换为结构化命令错误。
///
/// 低层 Revision Tree 与 Storage 接口会把具体失败写入事件流；客户端命令仍需要
/// 一个稳定错误码，避免调用方把“返回了事件”误判成读取成功。
pub(super) fn ensure_operation_success(
    result: &LoreOperationResult,
    label: &str,
) -> Result<(), LoreCommandError> {
    if result.status == 0 {
        return Ok(());
    }

    /*
     * Lore 0.10.1 起批量 Storage 接口把单项失败改为完整错误明细
     * `storageGetItemComplete.data.error = { errorCode, message, traceLocations }`，
     * 0.10.0 及以前是 `data.errorCode` 字符串枚举；操作级说明仍在
     * `complete.data.error.message`，它们都不一定额外发送 `error` 事件。
     * 这里按“具体单项错误 → 操作级说明 → 旧 error 事件”的顺序提取，避免再次
     * 把 PayloadNotFound 等可诊断信息抹成“未提供额外错误信息”。
     */
    let item_error = result.events.iter().find_map(|event| {
        // 单项失败：数字 FFI 码 + 上游消息。0 表示成功项，跳过。
        let detail = event["data"]["error"].as_object()?;
        let error_code = detail.get("errorCode")?.as_i64()?;
        if error_code == 0 {
            return None;
        }
        let name = lore_error_code_name(error_code as i32);
        let message = detail
            .get("message")
            .and_then(|value| value.as_str())
            .filter(|message| !message.trim().is_empty());
        Some(match (name, message) {
            (Some(name), Some(message)) => format!("{name}: {message}"),
            (Some(name), None) => name.to_owned(),
            (None, Some(message)) => message.to_owned(),
            (None, None) => format!("Lore error code {error_code}"),
        })
    });
    let operation_error = result.events.iter().find_map(|event| {
        event["data"]["error"]["message"]
            .as_str()
            .or_else(|| event["data"]["message"].as_str())
            .or_else(|| event["data"]["error"].as_str())
    });
    let detail = item_error
        .or_else(|| operation_error.map(str::to_owned))
        .unwrap_or_else(|| "Lore did not provide additional error details".to_owned());
    Err(LoreCommandError::new(
        "revision_tree_read_failed",
        format!(
            "{label} failed ({}): {detail}",
            describe_status_code(result.status)
        ),
    ))
}
