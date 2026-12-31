//! 仓库探测、初始化、发布、目录、共享存储、锁、依赖、通知、克隆、配置入口、View 与状态命令。
//!
//! 本模块由原 `lore_adapter.rs` 按职责机械迁移而来。共享 DTO、调度与错误语义仍由
//! 父模块统一管理，避免模块化重构改变现有 IPC 契约或 Lore 调用行为。

use super::*;
/// 探测普通目录、仓库根目录或仓库子目录，不打开 Lore Store。
pub async fn lore_repository_probe(
    operation_context: OperationContext,
    directory_path: String,
) -> Result<RepositoryDirectoryProbe, LoreCommandError> {
    run_lore_task(operation_context, move || {
        let selected_path = validate_existing_directory(&directory_path, "Selected directory")?;
        Ok(probe_repository_directory(&selected_path))
    })
    .await
}

/// 在用户明确选择的普通目录中创建离线 Lore 仓库。
///
/// 目录允许包含普通文件，Lore 会在随后扫描时把它们显示为本地更改；任何祖先已经
/// 存在 Lore 元数据时都会拒绝初始化，防止误建嵌套仓库。客户端默认身份只用于
/// 仓库创建者元数据，不会自动写回新仓库的 `identity`。
pub async fn lore_repository_initialize(
    operation_context: OperationContext,
    directory_path: String,
    repository_name: String,
    description: String,
    repository_identity: String,
    default_identity: Option<String>,
    use_shared_store: bool,
    shared_store_path: Option<String>,
) -> Result<LoreRepositoryInitializeResult, LoreCommandError> {
    run_lore_task(operation_context, move || {
        initialize_repository(
            &directory_path,
            &repository_name,
            &description,
            &repository_identity,
            default_identity.as_deref(),
            use_shared_store,
            shared_store_path,
        )
    })
    .await
}

/// 在远端创建与本地仓库同 ID 的项目，保存服务器根地址并 Push 当前分支。
///
/// 固定 Lore 版本的在线 Create 总会同时创建一个本地仓库，因此适配层把这一本地
/// 副本放在受控临时目录；原仓库只接收白名单配置更新，绝不会被 Create 覆盖。
pub async fn lore_repository_publish(
    operation_context: OperationContext,
    repository_path: String,
    repository_name: String,
    description: String,
    identity: String,
    default_identity: Option<String>,
    server_url: String,
    branch: String,
    user_id: Option<String>,
) -> Result<LoreRepositoryPublishResult, LoreCommandError> {
    let user_id = validate_optional_auth_identity(user_id)?;
    run_lore_task(operation_context, move || {
        publish_repository(
            &repository_path,
            &repository_name,
            &description,
            &identity,
            default_identity.as_deref(),
            &server_url,
            &branch,
            user_id.as_deref(),
        )
    })
    .await
}

/// 在远端重命名当前仓库，保持 Repository ID 不变（实例、Link 与 Layer 继续有效）。
pub async fn lore_repository_rename(
    operation_context: OperationContext,
    repository_path: String,
    new_name: String,
) -> Result<LoreOperationResult, LoreCommandError> {
    let new_name = validate_remote_repository_name(&new_name)?;
    run_lore_task(operation_context, move || {
        let globals = global_args(&repository_path)?;
        run_operation("repository.rename", move |callback| {
            lore::runtime().block_on(lore::repository::rename(
                globals,
                LoreRepositoryRenameArgs {
                    repository_url: LoreString::default(),
                    name: new_name.into(),
                },
                callback,
            ))
        })
    })
    .await
}

/// 读取 Lore 服务器公开的仓库目录。
///
/// 列表操作不依赖本地工作区，也不会对服务器执行写入；前端可以用它先确认
/// 服务器可达，再决定打开哪个已经克隆到本地的仓库。
pub async fn lore_repository_list(
    operation_context: OperationContext,
    server_url: String,
    user_id: Option<String>,
) -> Result<LoreOperationResult, LoreCommandError> {
    let server_url = validate_server_url(&server_url)?;
    let user_id = user_id.map(|value| value.trim().to_owned());
    if user_id.as_ref().is_some_and(|value| {
        value.is_empty() || value.len() > 512 || value.chars().any(char::is_control)
    }) {
        return Err(LoreCommandError::new(
            "auth_identity_invalid",
            "The authentication user identity is invalid",
        ));
    }
    run_lore_task(operation_context, move || {
        let globals = LoreGlobalArgs {
            identity: user_id.unwrap_or_default().into(),
            ..Default::default()
        };
        let result = run_operation("repository.list", move |callback| {
            lore::runtime().block_on(lore::repository::list(
                globals,
                LoreRepositoryListArgs {
                    url: server_url.into(),
                },
                callback,
            ))
        })?;
        if operation_requires_authentication(&result) {
            return Err(LoreCommandError::new(
                "auth_required",
                "The Lore server requires authentication",
            ));
        }
        Ok(result)
    })
    .await
}

/**
 * 认证失败会以结构化 `NotAuthenticated`（FFI 码 16）终止，同步入口返回值与
 * `Complete.status` 携带具体码；连接失败或内部错误可能只在事件消息中包含
 * 认证失败原因，因此也需检查带明确认证证据的文本。服务器目录与远端 Create
 * 共用这个边界，把它收敛为稳定 `auth_required`，
 * 让前端安全地启动交互登录并重试。
 */
pub(super) fn operation_requires_authentication(result: &LoreOperationResult) -> bool {
    super::runtime::operation_failure_indicates_unauthenticated(result.status, &result.events)
}

/// 读取设备全局配置中的 Shared Store，并补充只读磁盘占用统计。
///
/// 该命令不依赖仓库，也不会打开 Store；容量扫描在 Tauri 阻塞任务中完成，避免
/// 阻塞主线程。固定版本未返回精确去重收益，因此只报告可验证的当前占用。
pub async fn lore_shared_store_info(
    operation_context: OperationContext,
) -> Result<LoreSharedStoreInfo, LoreCommandError> {
    run_lore_task(operation_context, move || {
        let result = run_operation("shared_store.info", move |callback| {
            lore::runtime().block_on(lore::shared_store::info(
                LoreGlobalArgs::default(),
                LoreSharedStoreInfoArgs {},
                callback,
            ))
        })?;
        ensure_command_success(
            &result,
            "shared_store_info_failed",
            "Read Shared Store configuration",
        )?;
        parse_shared_store_info(&result.events)
    })
    .await
}

/// 0 沿用 Lore 默认值。IPC 以 MiB 传递大小，避免 JavaScript 大整数丢失字节精度。
#[derive(Default, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StoreLimits {
    max_size_mib: u32,
    max_capacity: u64,
}

impl StoreLimits {
    fn max_size(&self) -> u64 {
        u64::from(self.max_size_mib) * 1024 * 1024
    }
}

/// 创建并登记远端对应的设备级 Shared Store。
///
/// `parent_path` 是用户选择的既有父目录；Lore 会在其下创建按远端隔离的目录，
/// 本适配层从不传递 `force`，因此不会覆盖已有 Store。
pub async fn lore_shared_store_create(
    operation_context: OperationContext,
    remote_url: String,
    parent_path: Option<String>,
    make_default: bool,
    store_limits: Option<StoreLimits>,
) -> Result<LoreOperationResult, LoreCommandError> {
    let remote_url = validate_server_url(&remote_url)?;
    let limits = store_limits.unwrap_or_default();
    let parent_path = match parent_path.filter(|path| !path.is_empty()) {
        Some(path) => Some(display_path_without_windows_verbatim_prefix(
            &validate_existing_directory(&path, "Shared Store parent directory")?,
        )),
        None => None,
    };
    run_lore_task(operation_context, move || {
        run_operation("shared_store.create", move |callback| {
            lore::runtime().block_on(lore::shared_store::create(
                LoreGlobalArgs::default(),
                LoreSharedStoreCreateArgs {
                    remote_url: remote_url.into(),
                    path: parent_path.unwrap_or_default().into(),
                    make_default: u8::from(make_default),
                    max_size: limits.max_size(),
                    max_capacity: limits.max_capacity,
                },
                callback,
            ))
        })
    })
    .await
}

/// 切换新建仓库是否自动使用已登记的 Shared Store。
pub async fn lore_shared_store_set_use_automatically(
    operation_context: OperationContext,
    enabled: bool,
) -> Result<LoreOperationResult, LoreCommandError> {
    run_lore_task(operation_context, move || {
        run_operation("shared_store.set_use_automatically", move |callback| {
            lore::runtime().block_on(lore::shared_store::set_use_automatically(
                LoreGlobalArgs::default(),
                LoreSharedStoreSetUseAutomaticallyArgs {
                    enabled: u8::from(enabled),
                },
                callback,
            ))
        })
    })
    .await
}

/**
 * 读取设备级 Shared Store 注册表，包含每个 Store 服务的仓库实例。
 *
 * Lore 0.10.0 新增 `shared_store::list`：除了默认 Store 之外，它还报告已登记的
 * 全部 Store、各自的远端与（可选）正在使用它的仓库实例 ID 与路径。`include_instances`
 * 会逐个加载 Store 去搜索实例，成本随 Store 数量增长，因此由调用方显式开启：
 * 设置页只在用户主动查看清单时读取，不进入启动路径。
 *
 * 与其余只读命令一致，事件在适配层就解析为稳定 DTO，React 不接触 Lore 事件形状。
 */
pub async fn lore_shared_store_list(
    operation_context: OperationContext,
    include_instances: bool,
) -> Result<LoreSharedStoreRegistry, LoreCommandError> {
    run_lore_task(operation_context, move || {
        let result = run_operation("shared_store.list", move |callback| {
            lore::runtime().block_on(lore::shared_store::list(
                LoreGlobalArgs::default(),
                LoreSharedStoreListArgs {
                    include_instances: u8::from(include_instances),
                },
                callback,
            ))
        })?;
        ensure_command_success(
            &result,
            "shared_store_list_failed",
            "Read Shared Store registry",
        )?;
        parse_shared_store_registry(&result.events, include_instances)
    })
    .await
}

/// 查询指定 Branch 的协作锁，可按 Owner ID 或仓库相对路径筛选。
pub async fn lore_lock_file_query(
    operation_context: OperationContext,
    repository_path: String,
    branch: String,
    owner: Option<String>,
    path: Option<String>,
) -> Result<LoreOperationResult, LoreCommandError> {
    let branch = validate_branch_name(&branch)?;
    let owner =
        validate_optional_lock_filter(owner.map(|owner| owner.trim().to_owned()), "Lock owner")?;
    let path = validate_optional_repository_relative_path(validate_optional_lock_filter(
        path,
        "Lock path",
    )?)?;
    ensure_lock_query_filters_exclusive(owner.as_deref(), &path)?;
    run_lore_task(operation_context, move || {
        let globals = global_args(&repository_path)?;
        run_operation("lock.file-query", move |callback| {
            lore::runtime().block_on(lore::lock::file_query(
                globals,
                LoreLockFileQueryArgs {
                    branch: branch.into(),
                    owner: owner.unwrap_or_default().into(),
                    path: path.into(),
                },
                callback,
            ))
        })
    })
    .await
}

/// 只查询明确路径集合的协作锁状态，供本地更改行和右侧 Diff 按需刷新。
pub async fn lore_lock_file_status(
    operation_context: OperationContext,
    repository_path: String,
    branch: String,
    paths: Vec<String>,
) -> Result<LoreOperationResult, LoreCommandError> {
    let branch = validate_branch_name(&branch)?;
    let paths = validate_repository_relative_paths(paths)?;
    /*
     * 文件锁状态只查询调用方给出的少量路径，不会构造完整 Tree、Diff 或二进制载荷。
     * 它不能进入全局重型读取通道，否则另一个仓库的新查询会把当前合法请求淘汰。
     */
    run_lore_task(operation_context, move || {
        let globals = global_args(&repository_path)?;
        run_operation("lock.file-status", move |callback| {
            lore::runtime().block_on(lore::lock::file_status(
                globals,
                LoreLockFileStatusArgs {
                    paths: to_lore_array(paths),
                    branch: branch.into(),
                },
                callback,
            ))
        })
    })
    .await
}

/// 为明确文件集合获取协作提示锁。
///
/// 固定 Lore 的锁不会阻止编辑或提交；命令名称和 DTO 保持中性，不向前端承诺
/// 强制独占。路径仍在 Rust 边界执行仓库相对校验。
pub async fn lore_lock_file_acquire(
    operation_context: OperationContext,
    repository_path: String,
    branch: String,
    paths: Vec<String>,
) -> Result<LoreOperationResult, LoreCommandError> {
    let branch = validate_branch_name(&branch)?;
    let paths = validate_repository_relative_paths(paths)?;
    run_lore_task(operation_context, move || {
        let globals = global_args(&repository_path)?;
        run_operation("lock.file-acquire", move |callback| {
            lore::runtime().block_on(lore::lock::file_acquire(
                globals,
                LoreLockFileAcquireArgs {
                    paths: to_lore_array(paths),
                    branch: branch.into(),
                },
                callback,
            ))
        })
    })
    .await
}

/// 释放当前凭据在指定 Branch 和路径上的协作锁。
///
/// Owner 留空让 Lore 使用当前已认证身份；客户端不会让 React 构造或持有 Owner ID。
pub async fn lore_lock_file_release(
    operation_context: OperationContext,
    repository_path: String,
    branch: String,
    paths: Vec<String>,
) -> Result<LoreOperationResult, LoreCommandError> {
    let branch = validate_branch_name(&branch)?;
    let paths = validate_repository_relative_paths(paths)?;
    run_lore_task(operation_context, move || {
        let globals = global_args(&repository_path)?;
        run_operation("lock.file-release", move |callback| {
            lore::runtime().block_on(lore::lock::file_release(
                globals,
                LoreLockFileReleaseArgs {
                    paths: to_lore_array(paths),
                    branch: branch.into(),
                    owner: LoreString::default(),
                    owner_id: LoreString::default(),
                },
                callback,
            ))
        })
    })
    .await
}

/// 为单个来源文件增加一条带标签的依赖边。
///
/// UI 每次提交一条边，Rust 再展开为固定 Lore 使用的并行数组。默认保留循环检测；
/// `force` 只在用户明确确认后传入，不能作为隐藏默认值。
pub async fn lore_file_dependency_add(
    operation_context: OperationContext,
    repository_path: String,
    source_path: String,
    dependency_path: String,
    tags: Vec<String>,
    force: bool,
) -> Result<LoreOperationResult, LoreCommandError> {
    let source_path = validate_repository_relative_paths(vec![source_path])?;
    let dependency_path = validate_repository_relative_paths(vec![dependency_path])?;
    let tags = validate_dependency_tags(tags)?;
    let tag_count = u32::try_from(tags.len()).map_err(|_| {
        LoreCommandError::new(
            "too_many_dependency_tags",
            "The dependency contains too many tags",
        )
    })?;
    run_lore_task(operation_context, move || {
        let globals = global_args(&repository_path)?;
        run_operation("file.dependency-add", move |callback| {
            lore::runtime().block_on(lore::dependency::dependency_add(
                globals,
                LoreFileDependencyAddArgs {
                    paths: to_lore_array(source_path),
                    dependencies: to_lore_array(dependency_path),
                    tags: to_lore_array(tags),
                    dep_counts: LoreArray::from_vec(vec![1]),
                    tag_counts: LoreArray::from_vec(vec![tag_count]),
                    force: u8::from(force),
                },
                callback,
            ))
        })
    })
    .await
}

/// 从来源文件移除一条依赖边；标签为空表示移除该目标的全部标签关系。
pub async fn lore_file_dependency_remove(
    operation_context: OperationContext,
    repository_path: String,
    source_path: String,
    dependency_path: String,
    tags: Vec<String>,
) -> Result<LoreOperationResult, LoreCommandError> {
    let source_path = validate_repository_relative_paths(vec![source_path])?;
    let dependency_path = validate_repository_relative_paths(vec![dependency_path])?;
    let tags = validate_dependency_tags(tags)?;
    let tag_count = u32::try_from(tags.len()).map_err(|_| {
        LoreCommandError::new(
            "too_many_dependency_tags",
            "The dependency contains too many tags",
        )
    })?;
    run_lore_task(operation_context, move || {
        let globals = global_args(&repository_path)?;
        run_operation("file.dependency-remove", move |callback| {
            lore::runtime().block_on(lore::dependency::dependency_remove(
                globals,
                LoreFileDependencyRemoveArgs {
                    paths: to_lore_array(source_path),
                    dependencies: to_lore_array(dependency_path),
                    tags: to_lore_array(tags),
                    dep_counts: LoreArray::from_vec(vec![1]),
                    tag_counts: LoreArray::from_vec(vec![tag_count]),
                },
                callback,
            ))
        })
    })
    .await
}

/// 在精确 Revision（空值表示当前 Revision）查询依赖或反向依赖。
pub async fn lore_file_dependency_list(
    operation_context: OperationContext,
    repository_path: String,
    paths: Vec<String>,
    revision: Option<String>,
    recursive: bool,
    reverse: bool,
    tags: Vec<String>,
    depth_limit: u32,
) -> Result<LoreOperationResult, LoreCommandError> {
    let paths = validate_repository_relative_paths(paths)?;
    let revision = revision
        .filter(|value| !value.trim().is_empty())
        .map(|value| validate_revision(&value))
        .transpose()?;
    let tags = validate_dependency_tags(tags)?;
    if depth_limit > 1_024 {
        return Err(LoreCommandError::new(
            "dependency_depth_limit_too_large",
            "Dependency depth limit must not exceed 1024",
        ));
    }
    run_lore_task(operation_context, move || {
        let globals = global_args(&repository_path)?;
        run_operation("file.dependency-list", move |callback| {
            lore::runtime().block_on(lore::dependency::dependency_list(
                globals,
                LoreFileDependencyListArgs {
                    paths: to_lore_array(paths),
                    revision: revision.unwrap_or_default().into(),
                    recursive: u8::from(recursive),
                    reverse: u8::from(reverse),
                    tags: to_lore_array(tags),
                    depth_limit,
                },
                callback,
            ))
        })
    })
    .await
}

/// 订阅远端 Branch、Revision 与文件锁通知。
///
/// 固定 Lore 会在 Subscribe 返回后继续持有回调，因此该命令不能复用会等待回调
/// 释放的 `run_operation` 收集器。回调只向 WebView 发送序列化事件，不持有仓库
/// 内容、凭据或 React 状态。
pub async fn lore_notification_subscribe(
    operation_context: OperationContext,
    repository_path: String,
) -> Result<i32, LoreCommandError> {
    run_notification_lore_task(operation_context, move || {
        let normalized_path = display_path_without_windows_verbatim_prefix(
            &validate_repository_path(&repository_path)?,
        );
        let globals = global_args(&normalized_path)?;
        let callback_path = normalized_path.clone();
        let callback: LoreEventCallback = Some(Box::new(move |event: &LoreEvent| {
            emit_repository_notification(&callback_path, serialize_lore_event(event));
        }));
        Ok(lore::runtime().block_on(lore::notification::subscribe(
            globals,
            LoreNotificationSubscribeArgs {},
            callback,
        )))
    })
    .await
}

/// 真实取消当前仓库的通知订阅；固定 Lore 没有通用长操作取消 API。
pub async fn lore_notification_unsubscribe(
    operation_context: OperationContext,
    repository_path: String,
) -> Result<i32, LoreCommandError> {
    run_notification_lore_task(operation_context, move || {
        let normalized_path = display_path_without_windows_verbatim_prefix(
            &validate_repository_path(&repository_path)?,
        );
        let globals = global_args(&normalized_path)?;
        let callback: LoreEventCallback = Some(Box::new(|_event: &LoreEvent| {}));
        Ok(lore::runtime().block_on(lore::notification::unsubscribe(
            globals,
            LoreNotificationUnsubscribeArgs {},
            callback,
        )))
    })
    .await
}

/// 将服务器目录中的仓库克隆到用户明确选择的父目录。
///
/// 目标目录必须不存在或为空；适配层绝不会覆盖已有文件。Clone 失败时保留
/// Lore 已经写入的诊断现场，由用户决定检查或删除，不做隐式递归清理。
pub async fn lore_repository_clone(
    operation_context: OperationContext,
    server_url: String,
    repository_name: String,
    destination_parent: String,
    directory_name: String,
    view_path: Option<String>,
    target_revision: Option<String>,
    bare: bool,
    direct_file_write: bool,
    layer_repository: Option<String>,
    layer_metadata_key: Option<String>,
    use_shared_store: bool,
    shared_store_path: Option<String>,
    store_limits: Option<StoreLimits>,
    dependency_root_files: Vec<String>,
    dependency_tags: Vec<String>,
    dependency_recursive: bool,
    dependency_depth_limit: u32,
    user_id: Option<String>,
) -> Result<LoreCloneResult, LoreCommandError> {
    let repository_url = build_repository_url(&server_url, &repository_name)?;
    // 共享 Store 统一从 shared_store.toml 读取限制。
    let limits = store_limits
        .filter(|_| !use_shared_store)
        .unwrap_or_default();
    let destination = validate_clone_destination(&destination_parent, &directory_name)?;
    let view_path = validate_optional_file(view_path, "Selective sync rules file")?;
    let target_revision = validate_optional_clone_target(target_revision)?;
    let (layer_repository, layer_metadata_key) =
        validate_clone_layer(layer_repository, layer_metadata_key)?;
    let shared_store_path = validate_shared_store_path(use_shared_store, shared_store_path)?;
    let dependency_root_files = validate_optional_dependency_paths(dependency_root_files)?;
    let dependency_tags = validate_dependency_tags(dependency_tags)?;
    validate_dependency_depth_limit(dependency_depth_limit)?;
    let user_id = validate_optional_auth_identity(user_id)?;
    validate_bare_clone_options(
        bare,
        view_path.as_deref(),
        direct_file_write,
        &layer_repository,
        &dependency_root_files,
        &dependency_tags,
        dependency_recursive,
        dependency_depth_limit,
    )?;

    run_lore_task(operation_context, move || {
        let destination = display_path_without_windows_verbatim_prefix(&destination);
        let result_destination = destination.clone();
        let globals = LoreGlobalArgs {
            repository_path: destination.clone().into(),
            working_directory: destination.into(),
            store_keep_alive: 1,
            store_keep_alive_seconds: 15,
            identity: user_id.unwrap_or_default().into(),
            ..Default::default()
        };

        let result = run_operation("repository.clone", move |callback| {
            lore::runtime().block_on(lore::repository::clone(
                globals,
                LoreRepositoryCloneArgs {
                    repository_url: repository_url.into(),
                    revision: target_revision.into(),
                    view: view_path.unwrap_or_default().into(),
                    bare: u8::from(bare),
                    direct_file_write: u8::from(direct_file_write),
                    layer: layer_repository.into(),
                    layer_metadata: layer_metadata_key.into(),
                    // Clone 只在用户显式要求时启用共享存储；未选择时沿用机器级
                    // `use_shared_store_automatically` 配置，与上游 CLI 语义保持一致。
                    use_shared_store: if use_shared_store {
                        LoreSharedStoreMode::Enabled
                    } else {
                        LoreSharedStoreMode::Inherit
                    },
                    shared_store_path: shared_store_path.unwrap_or_default().into(),
                    max_size: limits.max_size(),
                    max_capacity: limits.max_capacity,
                    root_files: to_lore_array(dependency_root_files),
                    dependency_tags: to_lore_array(dependency_tags),
                    dependency_recursive: u8::from(dependency_recursive),
                    dependency_depth_limit,
                    ..Default::default()
                },
                callback,
            ))
        })?;
        Ok(LoreCloneResult {
            destination_path: result_destination,
            result,
        })
    })
    .await
}

/// 读取仓库自身配置中的连接地址或作者身份。
///
/// 键白名单在适配层校验，前端不能借此读取任意配置字段；返回值继续使用
/// Lore 事件流，避免暴露上游内部配置结构。
pub async fn lore_repository_config_get(
    operation_context: OperationContext,
    repository_path: String,
    key: String,
) -> Result<LoreOperationResult, LoreCommandError> {
    let key = key.trim().to_owned();
    if key != "remote_url" && key != "identity" {
        return Err(LoreCommandError::new(
            "invalid_repository_config_key",
            format!("Reading repository configuration key {key} is not supported"),
        ));
    }

    run_lore_task(operation_context, move || {
        // 读取仓库本地 `.lore/config.toml` 字段不得混入全局绑定账户的 userId，
        // 否则 `config_get("identity")` 会把认证用户 ID（如 `2`）误当成仓库提交作者返回。
        let mut globals = global_args(&repository_path)?;
        globals.identity = LoreString::default();
        run_operation("repository.config-get", move |callback| {
            lore::runtime().block_on(lore::repository::config_get(
                globals,
                LoreRepositoryConfigGetArgs { key: key.into() },
                callback,
            ))
        })
    })
    .await
}

/// 设置或清除仓库自己的提交身份与远端地址。
///
/// Lore 固定版本只提供 `config_get`，没有程序化写接口，因此这里使用
/// `toml_edit` 仅修改两个顶层白名单键。空字符串表示删除对应键，其他未知字段、
/// 表和注释都会保留。
pub async fn lore_repository_config_update(
    operation_context: OperationContext,
    repository_path: String,
    identity: String,
    remote_url: String,
) -> Result<RepositoryConfiguration, LoreCommandError> {
    run_lore_task(operation_context, move || {
        let repository_path = validate_repository_path(&repository_path)?;
        // 先完成配置原子落盘，再释放 keep-alive RepositoryContext 与授权负缓存，
        // 避免并发只读请求在写盘前重新打开并缓存旧配置。
        let updated = update_repository_configuration(&repository_path, &identity, &remote_url)?;
        release_repository_cache(&repository_path)?;
        let bound_identity = bound_auth_identity(&repository_path)?.unwrap_or_default();
        super::auth::clear_cached_auth_refusals(&bound_identity);
        lore_revision::interface::drop_connections();
        Ok(updated)
    })
    .await
}

/// 读取当前 Instance 的选择性同步 View 和结构化诊断。
pub async fn lore_repository_view_get(
    operation_context: OperationContext,
    repository_path: String,
) -> Result<LoreRepositoryView, LoreCommandError> {
    run_lore_task(operation_context, move || {
        let repository_path = validate_repository_path(&repository_path)?;
        read_repository_view(&repository_path)
    })
    .await
}

/// 在不改写 View 或工作区的前提下预览规则对当前 Revision 的影响。
pub async fn lore_repository_view_preview(
    operation_context: OperationContext,
    repository_path: String,
    revision: String,
    content: String,
) -> Result<LoreRepositoryViewPreview, LoreCommandError> {
    let revision = validate_revision(&revision)?;
    validate_view_content_size(&content)?;
    run_lore_task(operation_context, move || {
        build_repository_view_preview(&repository_path, &revision, &content)
    })
    .await
}

/// 原子替换当前 Instance View，并通过 Lore Sync 重新协调物化文件。
///
/// 写入前会再次读取真实 Status，拒绝本地更改、Stage 和冲突状态；前端按钮门禁
/// 只负责解释原因，不能替代这个 Rust 安全边界。
pub async fn lore_repository_view_apply(
    operation_context: OperationContext,
    repository_path: String,
    revision: String,
    content: String,
) -> Result<LoreRepositoryViewApplyResult, LoreCommandError> {
    let revision = validate_revision(&revision)?;
    validate_view_content_size(&content)?;
    run_lore_task(operation_context, move || {
        apply_repository_view(repository_path, revision, content)
    })
    .await
}

/// 读取仓库状态，并对旧版本可能遗留的结构事件做保守归一化。
///
/// 旧客户端或外部 Lore 写入式扫描可能把未提交新增留在 staged state；若该路径随后
/// 在提交前被删除，后续 Status 会把它误报为 Delete。这里以当前 Revision Tree 为权威基线，
/// 只对无冲突的结构变化做精确归一化：不存在于基线的未暂存 Delete，以及磁盘已
/// 明确不存在的未暂存 Add 被剔除；唯一的“删除源内容地址 = 新增目标工作区哈希”
/// 配对在相同 Stage 分区内被提升为 Move。
/// 已暂存与未暂存事件绝不跨区合并，避免把“已暂存新增后又从工作区删除”等双层语义
/// 错误折叠；任何冲突状态则完整保留上游事件。
pub(super) fn normalize_unstaged_structural_status(
    repository_path: &str,
    mut result: LoreOperationResult,
) -> LoreOperationResult {
    if result.status != 0 || result.events.iter().any(status_event_has_conflict) {
        return result;
    }

    // 未建立 staged anchor 时，只读 Status 本身刚刚完成全新文件系统扫描，不存在旧持久化
    // staged state 遗留的“磁盘已消失的未暂存新增”幽灵条目，跳过对上万条新增的逐项 stat。
    let has_zero_staged_anchor = result
        .events
        .iter()
        .find(|event| {
            event.get("tagName").and_then(Value::as_str) == Some("repositoryStatusRevision")
        })
        .and_then(|event| {
            event
                .pointer("/data/revisionStaged")
                .and_then(Value::as_str)
        })
        .is_some_and(is_zero_hash);
    let missing_unstaged_adds = if has_zero_staged_anchor {
        BTreeSet::new()
    } else {
        collect_missing_unstaged_add_paths(repository_path, &result.events)
    };

    let deleted_paths = result
        .events
        .iter()
        .filter(|event| {
            event.get("tagName").and_then(Value::as_str) == Some("repositoryStatusFile")
                && event.pointer("/data/type").and_then(Value::as_str) == Some("file")
                && event.pointer("/data/action").and_then(Value::as_str) == Some("delete")
        })
        .filter_map(|event| event.pointer("/data/path").and_then(Value::as_str))
        .map(str::to_owned)
        .collect::<Vec<_>>();
    if deleted_paths.is_empty() {
        // 常见的纯新增和修改无需建立移动索引或重写整份事件；只在确实遇到
        // 扫描后消失的未暂存新增项时，才需要再遍历一次移除它们。
        if !missing_unstaged_adds.is_empty() {
            rewrite_unstaged_structural_status_events(
                &mut result.events,
                &[],
                &BTreeMap::new(),
                &missing_unstaged_adds,
            );
        }
        return result;
    }

    let Some(current_revision) = result
        .events
        .iter()
        .find(|event| {
            event.get("tagName").and_then(Value::as_str) == Some("repositoryStatusRevision")
        })
        .and_then(|event| event.pointer("/data/revision").and_then(Value::as_str))
        .filter(|revision| !revision.is_empty())
    else {
        return result;
    };
    let baseline_files = if is_zero_hash(current_revision) {
        Vec::new()
    } else {
        match collect_revision_tree_files_at_paths(
            repository_path,
            current_revision,
            &deleted_paths,
        ) {
            Ok(files) => files,
            Err(error) => {
                log::debug!(
                    "Skipping structural status normalization because the current revision tree could not be read: {}",
                    error.message
                );
                return result;
            }
        }
    };

    let deleted_sizes = baseline_files
        .iter()
        .map(|file| file.size)
        .collect::<BTreeSet<_>>();
    let added_candidates = result
        .events
        .iter()
        .filter(|event| {
            event.get("tagName").and_then(Value::as_str) == Some("repositoryStatusFile")
                && event.pointer("/data/type").and_then(Value::as_str) == Some("file")
                && event.pointer("/data/action").and_then(Value::as_str) == Some("add")
        })
        .filter_map(|event| {
            let path = event.pointer("/data/path").and_then(Value::as_str)?;
            let size = event.pointer("/data/size").and_then(Value::as_u64)?;
            deleted_sizes
                .contains(&size)
                .then(|| (path.to_owned(), size))
        })
        .collect::<Vec<_>>();
    let workspace_hashes = hash_workspace_status_candidates(repository_path, added_candidates);
    rewrite_unstaged_structural_status_events(
        &mut result.events,
        &baseline_files,
        &workspace_hashes,
        &missing_unstaged_adds,
    );
    result
}

/// 为工作区 Status 文件事件补充稳定的内容分类。
///
/// 进程级工作区文件内容分类缓存（以规范路径为键，附带文件长度与修改时间戳校验）。
/// 2.5 秒自动轮询期间未变化的文件直接命中缓存，避免反复重读数千个未暂存文件的 64 KiB 样本。
#[derive(Clone, Copy, PartialEq, Eq)]
struct CachedClassificationEntry {
    len: u64,
    modified_nanos: u128,
    classification: FileContentClassification,
}

const MAX_CLASSIFICATION_CACHE_ENTRIES: usize = 4_096;
/// 列表阶段同步前缀采样的未暂存文件数上限。
///
/// 仓库出现数千至上万个未暂存变更（如大型游戏资产目录）时，逐项 canonicalize 并打开文件
/// 采样 64 KiB 会把单次 Status 拖慢数秒乃至数十秒；超过上限时非冲突项统一退回 `deferred`，
/// 与 `lore_revision_files` 一致，等用户选中具体文件加载真实 Diff/预览时再给出权威分类。
/// 冲突文件始终执行同步分类，确保行内冲突解决器能够准确排除二进制冲突。
pub(super) const MAX_EAGER_WORKSPACE_CLASSIFICATION_FILES: usize = 512;

fn workspace_classification_cache() -> &'static Mutex<HashMap<PathBuf, CachedClassificationEntry>> {
    static CACHE: OnceLock<Mutex<HashMap<PathBuf, CachedClassificationEntry>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

/// 切换或关闭仓库时清理该仓库在工作区分类缓存中的残留条目并收缩哈希表容量。
pub(super) fn prune_workspace_classification_cache(repository_root: &Path) {
    if let Ok(mut cache) = workspace_classification_cache().lock() {
        let before = cache.len();
        cache.retain(|path, _| !path.starts_with(repository_root));
        if cache.len() < before {
            cache.shrink_to_fit();
        }
    }
}

fn metadata_modified_nanos(metadata: &fs::Metadata) -> Option<u128> {
    metadata
        .modified()
        .ok()
        .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
        .map(|duration| duration.as_nanos())
}

/// 只有未暂存文件才能用当前工作区正文作为权威来源；Stage 内容属于独立不可变快照，
/// 直接读取同路径工作区文件会在“暂存后继续修改”时得到错误结论，因此暂存项保持
/// `unknown/deferred`，等主要选择加载真实 Lore Diff 后再收敛。
pub(super) fn enrich_workspace_status_content_classification(
    repository_path: &str,
    events: &mut [Value],
) {
    let eager_non_conflict_count = events
        .iter()
        .filter(|event| {
            event.get("tagName").and_then(Value::as_str) == Some("repositoryStatusFile")
                && event.pointer("/data/type").and_then(Value::as_str) != Some("directory")
                && event.pointer("/data/flagStaged").and_then(Value::as_bool) != Some(true)
                && event.pointer("/data/action").and_then(Value::as_str) != Some("delete")
                && !status_event_has_conflict(event)
        })
        .count();
    let defer_non_conflict_files =
        eager_non_conflict_count > MAX_EAGER_WORKSPACE_CLASSIFICATION_FILES;

    let root = std::cell::LazyCell::new(|| validate_repository_path(repository_path).ok());
    let mut sample = Vec::new();
    let unavailable =
        FileContentClassification::unknown(FileContentClassificationSource::Unavailable);
    let deferred = FileContentClassification::deferred();

    struct PendingClassification {
        event_index: usize,
        path: String,
        absolute_path: PathBuf,
        size: u64,
        modified_nanos: Option<u128>,
    }

    let mut resolved: Vec<Option<FileContentClassification>> = vec![None; events.len()];
    let mut candidates = Vec::new();

    for (index, event) in events.iter().enumerate() {
        if event.get("tagName").and_then(Value::as_str) != Some("repositoryStatusFile") {
            continue;
        }
        let is_conflict = status_event_has_conflict(event);
        let Some(data) = event.get("data").and_then(Value::as_object) else {
            continue;
        };
        if data.get("type").and_then(Value::as_str) == Some("directory") {
            continue;
        }
        if data.get("flagStaged").and_then(Value::as_bool) == Some(true) {
            resolved[index] = Some(deferred);
        } else if data.get("action").and_then(Value::as_str) == Some("delete") {
            // 删除事件对应的是基准内容。就算同名文件已重新出现，也不能拿它的
            // 内容分类替代历史文件，或为了一个预期不存在的路径发起文件系统查询。
            resolved[index] = Some(unavailable);
        } else if defer_non_conflict_files && !is_conflict {
            resolved[index] = Some(deferred);
        } else if let (Some(path), Some(root)) =
            (data.get("path").and_then(Value::as_str), root.as_ref())
        {
            match validate_workspace_file_in_root(root, path).and_then(|absolute_path| {
                let metadata = fs::metadata(&absolute_path).map_err(|error| {
                    LoreCommandError::new(
                        "workspace_content_classification_unavailable",
                        format!("Failed to inspect workspace file {path}: {error}"),
                    )
                })?;
                Ok((
                    absolute_path,
                    metadata.len(),
                    metadata_modified_nanos(&metadata),
                ))
            }) {
                Ok((absolute_path, size, modified_nanos)) => {
                    candidates.push(PendingClassification {
                        event_index: index,
                        path: path.to_owned(),
                        absolute_path,
                        size,
                        modified_nanos,
                    });
                }
                Err(error) => {
                    log::debug!(
                        "Workspace content classification unavailable for {path}: {}",
                        error.message
                    );
                    resolved[index] = Some(unavailable);
                }
            }
        } else {
            resolved[index] = Some(unavailable);
        }
    }

    // 批量查一次分类缓存，避免 512 个文件触发上千次 Mutex 加锁。
    let mut cache_misses = Vec::new();
    if !candidates.is_empty() {
        let cache_guard = workspace_classification_cache().lock().ok();
        for candidate in candidates {
            let hit = candidate.modified_nanos.and_then(|modified_nanos| {
                cache_guard
                    .as_ref()?
                    .get(&candidate.absolute_path)
                    .filter(|entry| {
                        entry.len == candidate.size && entry.modified_nanos == modified_nanos
                    })
                    .map(|entry| entry.classification)
            });
            if let Some(classification) = hit {
                resolved[candidate.event_index] = Some(classification);
            } else {
                cache_misses.push(candidate);
            }
        }
    }

    // 在锁外顺序采样未命中文件，最后一次性批量回填缓存并采用 25% 渐进淘汰而非整表清空。
    let mut new_entries = Vec::new();
    for candidate in cache_misses {
        let classification = fs::File::open(&candidate.absolute_path)
            .and_then(|mut file| classify_file_content(&mut file, candidate.size, &mut sample))
            .map_err(|error| {
                LoreCommandError::new(
                    "workspace_content_classification_unavailable",
                    format!(
                        "Failed to sample workspace file {}: {error}",
                        candidate.path
                    ),
                )
            });
        match classification {
            Ok(classified) => {
                resolved[candidate.event_index] = Some(classified);
                if let Some(modified_nanos) = candidate.modified_nanos {
                    new_entries.push((
                        candidate.absolute_path,
                        CachedClassificationEntry {
                            len: candidate.size,
                            modified_nanos,
                            classification: classified,
                        },
                    ));
                }
            }
            Err(error) => {
                log::debug!(
                    "Workspace content classification unavailable for {}: {}",
                    candidate.path,
                    error.message
                );
                resolved[candidate.event_index] = Some(unavailable);
            }
        }
    }

    if !new_entries.is_empty() {
        // 单次批量采样超过缓存总上限时仅保留尾部预算条目，确保缓存永不超界。
        if new_entries.len() > MAX_CLASSIFICATION_CACHE_ENTRIES {
            let drain_count = new_entries.len() - MAX_CLASSIFICATION_CACHE_ENTRIES;
            new_entries.drain(..drain_count);
        }
        if let Ok(mut cache) = workspace_classification_cache().lock() {
            if cache.len() + new_entries.len() > MAX_CLASSIFICATION_CACHE_ENTRIES {
                let target_keep = MAX_CLASSIFICATION_CACHE_ENTRIES
                    .saturating_sub(MAX_CLASSIFICATION_CACHE_ENTRIES / 4)
                    .saturating_sub(new_entries.len());
                if cache.len() > target_keep {
                    let remove_count = cache.len() - target_keep;
                    let mut oldest: Vec<(u128, PathBuf)> = cache
                        .iter()
                        .map(|(path, entry)| (entry.modified_nanos, path.clone()))
                        .collect();
                    oldest.sort_unstable_by_key(|(ts, _)| *ts);
                    for (_, path) in oldest.into_iter().take(remove_count) {
                        cache.remove(&path);
                    }
                }
            }
            for (path, entry) in new_entries {
                cache.insert(path, entry);
            }
        }
    }

    for (index, event) in events.iter_mut().enumerate() {
        let Some(classification) = resolved[index] else {
            continue;
        };
        let Some(data) = event.get_mut("data").and_then(Value::as_object_mut) else {
            continue;
        };
        data.insert(
            "contentClassification".to_owned(),
            serde_json::to_value(classification)
                .expect("File content classification is always serializable"),
        );
    }
}

/// 完整 Status 把已暂存的整目录删除折叠为目录节点。
///
/// Lore 每次只展开一层。逐层批量读取，同层目录共享一次只读 Status。
/// 无法继续展开时保留对应目录行。如果用户同时改变了暂存区，避免拼接不同修订。
fn expand_staged_directory_deletes(
    repository_path: &str,
    validated_repository_path: PathBuf,
    mut result: LoreOperationResult,
) -> LoreOperationResult {
    if result.status != 0 {
        return result;
    }
    let mut visited = BTreeSet::new();
    loop {
        let directories = result
            .events
            .iter()
            .filter(|event| is_staged_status_event(event, "directory", "delete"))
            .filter_map(|event| event.pointer("/data/path").and_then(Value::as_str))
            .filter(|path| !path.is_empty() && visited.insert((*path).to_owned()))
            .map(str::to_owned)
            .collect::<Vec<_>>();
        if directories.is_empty() {
            return result;
        }
        let Ok(paths) = directories
            .iter()
            .map(lore_revision::util::path::RelativePath::new_from_initial_path)
            .collect::<Result<Vec<_>, _>>()
        else {
            return result;
        };
        let Ok(globals) = global_args(repository_path) else {
            return result;
        };
        let root = validated_repository_path.clone();
        let Ok(expanded) =
            run_operation("repository.status.deleted_directories", move |callback| {
                run_read_only_repository_status(root, globals, Some(paths), callback)
            })
        else {
            return result;
        };
        result.duration_ms += expanded.duration_ms;
        if expanded.status != 0
            || conflict_revision_ids(&expanded.events) != conflict_revision_ids(&result.events)
        {
            return result;
        }
        result = merge_staged_directory_deletes(result, &directories, expanded.events);
    }
}

/// 只接收所查目录的直接子节点。空目录或未返回子项的目录保留原始事件。
pub(super) fn merge_staged_directory_deletes(
    mut result: LoreOperationResult,
    directories: &[String],
    expanded_events: Vec<Value>,
) -> LoreOperationResult {
    let mut children: BTreeMap<&str, Vec<Value>> = directories
        .iter()
        .map(|path| (path.as_str(), Vec::new()))
        .collect();
    for event in expanded_events {
        if !is_staged_status_event(&event, "file", "delete")
            && !is_staged_status_event(&event, "directory", "delete")
        {
            continue;
        }
        let Some((parent, _)) = event["data"]["path"]
            .as_str()
            .and_then(|path| path.rsplit_once('/'))
        else {
            continue;
        };
        if let Some(entries) = children.get_mut(parent) {
            entries.push(event);
        }
    }
    // 普通文件直接移入结果。只有展开的目录需要拼接子列表，避免为每一行分配单元素 Vec。
    let mut merged = Vec::with_capacity(result.events.len());
    for event in result.events {
        if is_staged_status_event(&event, "directory", "delete") {
            if let Some(entries) = event["data"]["path"]
                .as_str()
                .and_then(|path| children.remove(path))
                .filter(|entries| !entries.is_empty())
            {
                merged.extend(entries);
                continue;
            }
        }
        merged.push(event);
    }
    result.events = merged;
    result
}

fn is_staged_status_event(event: &Value, node_type: &str, action: &str) -> bool {
    event.get("tagName").and_then(Value::as_str) == Some("repositoryStatusFile")
        && event.pointer("/data/type").and_then(Value::as_str) == Some(node_type)
        && event.pointer("/data/action").and_then(Value::as_str) == Some(action)
        && event.pointer("/data/flagStaged").and_then(Value::as_bool) == Some(true)
}

/// 找出 Lore 仍报告为未暂存 Add、但工作区文件系统已经明确返回不存在的路径。
///
/// 只接受通过仓库相对路径校验且 `symlink_metadata` 返回 NotFound 的证据。权限失败、
/// 其他 I/O 错误和仍存在的符号链接都保留原事件，避免一次只读状态修正隐藏真实变化。
fn collect_missing_unstaged_add_paths(repository_path: &str, events: &[Value]) -> BTreeSet<String> {
    events
        .iter()
        .filter(|event| {
            event.get("tagName").and_then(Value::as_str) == Some("repositoryStatusFile")
                && event.pointer("/data/type").and_then(Value::as_str) == Some("file")
                && event.pointer("/data/action").and_then(Value::as_str) == Some("add")
                && event.pointer("/data/flagStaged").and_then(Value::as_bool) != Some(true)
        })
        .filter_map(|event| event.pointer("/data/path").and_then(Value::as_str))
        .filter_map(|path| {
            let relative_path = validate_repository_relative_path(path).ok()?;
            match std::fs::symlink_metadata(Path::new(repository_path).join(relative_path)) {
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => Some(path.to_owned()),
                _ => None,
            }
        })
        .collect()
}

/// 冲突事件包含多个互斥或组合标记；任一个为真都必须跳过结构归一化。
pub(super) fn status_event_has_conflict(event: &Value) -> bool {
    event.get("tagName").and_then(Value::as_str) == Some("repositoryStatusFile")
        && [
            "flagConflict",
            "flagConflictUnresolved",
            "flagConflictAutomerged",
            "flagConflictMine",
            "flagConflictTheirs",
        ]
        .iter()
        .any(|flag| event["data"][*flag].as_bool() == Some(true))
}

/// 通过 Lore 自身的流式文件哈希读取候选目标，避免为了识别大型资产移动而把正文整体
/// 载入客户端内存。路径先经过仓库相对路径与符号链接越界校验；任一候选在扫描后发生
/// 漂移时只放弃该候选的 Move 提升，仍可继续剔除已有 Tree 证据支持的幽灵 Delete。
fn hash_workspace_status_candidates(
    repository_path: &str,
    candidates: Vec<(String, u64)>,
) -> BTreeMap<String, String> {
    if candidates.is_empty() {
        return BTreeMap::new();
    }
    let Ok(root) = validate_repository_path(repository_path) else {
        return BTreeMap::new();
    };
    let validated = candidates
        .into_iter()
        .filter_map(|(relative_path, size)| {
            match validate_workspace_file_in_root(&root, &relative_path) {
                Ok(absolute_path) => Some((relative_path, size, absolute_path)),
                Err(error) => {
                    log::debug!(
                        "Skipping workspace move hash for {relative_path}: {}",
                        error.message
                    );
                    None
                }
            }
        })
        .collect::<Vec<_>>();
    if validated.is_empty() {
        return BTreeMap::new();
    }

    let globals = match global_args(repository_path) {
        Ok(globals) => globals,
        Err(error) => {
            log::debug!(
                "Skipping workspace move hashes because repository globals are unavailable: {}",
                error.message
            );
            return BTreeMap::new();
        }
    };
    let paths = validated
        .iter()
        .map(|(_, _, path)| LoreString::from_path(path))
        .collect::<Vec<_>>();
    let hash_result = run_operation("file.hash.status-move", move |callback| {
        lore::runtime().block_on(lore::file::hash(
            globals,
            LoreFileHashArgs {
                paths: LoreArray::from_vec(paths),
            },
            callback,
        ))
    });
    let hash_result = match hash_result {
        Ok(result) if result.status == 0 => result,
        Ok(result) => {
            log::debug!(
                "Skipping workspace move hashes because Lore file hash returned status {}",
                result.status
            );
            return BTreeMap::new();
        }
        Err(error) => {
            log::debug!(
                "Skipping workspace move hashes because Lore file hash failed: {}",
                error.message
            );
            return BTreeMap::new();
        }
    };

    let hashes = hash_result
        .events
        .iter()
        .filter(|event| event.get("tagName").and_then(Value::as_str) == Some("fileHash"))
        .collect::<Vec<_>>();
    /*
     * 固定 Lore 的 File Hash 按请求数组顺序同步遍历并逐项发出事件；以相同顺序配对可
     * 避免 Windows 扩展路径在跨 FFI 序列化时出现额外前缀。大小仍需一致，防止哈希
     * 期间文件被外部编辑后把旧 Status 的目标误配成 Move。
     */
    // 若返回条数不一致，仅凭顺序已无法证明各条记录的身份。保留原始增删事件。
    if validated.len() != hashes.len() {
        return BTreeMap::new();
    }
    validated
        .into_iter()
        .zip(hashes)
        .filter_map(|((relative_path, expected_size, _), event)| {
            let size = event.pointer("/data/size").and_then(Value::as_u64)?;
            let hash = event.pointer("/data/hash").and_then(Value::as_str)?;
            (expected_size == size).then(|| (relative_path, hash.to_owned()))
        })
        .collect()
}

/// 依据已经取得的不可变 Tree 元数据与工作区内容哈希改写事件流。
///
/// 只有同一 Stage 分区内的哈希分组两端都恰好各一项时才合并 Move；一个来源对应多个
/// 同内容目标、多个同内容来源对应一个目标，或来源与目标跨 Stage 分区，都保持
/// Add/Delete，明确拒绝在有歧义时随意选择路径关系。
pub(super) fn rewrite_unstaged_structural_status_events(
    events: &mut Vec<Value>,
    baseline_files: &[RevisionTreeFile],
    workspace_hashes: &BTreeMap<String, String>,
    missing_unstaged_adds: &BTreeSet<String>,
) {
    let baseline_by_path = baseline_files
        .iter()
        .map(|file| (file.path.as_str(), file))
        .collect::<BTreeMap<_, _>>();
    let mut removed_indices = events
        .iter()
        .enumerate()
        .filter(|(_, event)| {
            if event.get("tagName").and_then(Value::as_str) != Some("repositoryStatusFile")
                || event.pointer("/data/type").and_then(Value::as_str) != Some("file")
                || event.pointer("/data/flagStaged").and_then(Value::as_bool) == Some(true)
            {
                return false;
            }
            let Some(path) = event.pointer("/data/path").and_then(Value::as_str) else {
                return false;
            };
            match event.pointer("/data/action").and_then(Value::as_str) {
                Some("delete") => !baseline_by_path.contains_key(path),
                Some("add") => missing_unstaged_adds.contains(path),
                _ => false,
            }
        })
        .map(|(index, _)| index)
        .collect::<BTreeSet<_>>();

    if !workspace_hashes.is_empty() {
        promote_unique_status_moves(
            events,
            &baseline_by_path,
            workspace_hashes,
            &mut removed_indices,
        );
    }
    if !removed_indices.is_empty() {
        let mut index = 0;
        events.retain(|_| {
            let keep = !removed_indices.contains(&index);
            index += 1;
            keep
        });
    }
}

/// Status 与修订树对比的语义不同，工作区只接受唯一配对。键存在但值为 None
/// 表示有多个候选，后续条目不能恢复其唯一性。只记录下标，无需复制每一条路径和哈希。
fn promote_unique_status_moves(
    events: &mut [Value],
    baseline_by_path: &BTreeMap<&str, &RevisionTreeFile>,
    workspace_hashes: &BTreeMap<String, String>,
    removed_indices: &mut BTreeSet<usize>,
) {
    let mut deleted_by_content = HashMap::<(&str, u64, bool), Option<usize>>::new();
    let mut added_by_content = HashMap::<(&str, u64, bool), Option<usize>>::new();
    for (index, event) in events.iter().enumerate() {
        if removed_indices.contains(&index)
            || event.get("tagName").and_then(Value::as_str) != Some("repositoryStatusFile")
            || event.pointer("/data/type").and_then(Value::as_str) != Some("file")
        {
            continue;
        }
        let Some(path) = event.pointer("/data/path").and_then(Value::as_str) else {
            continue;
        };
        let staged = event.pointer("/data/flagStaged").and_then(Value::as_bool) == Some(true);
        match event.pointer("/data/action").and_then(Value::as_str) {
            Some("delete") => {
                let Some(file) = baseline_by_path.get(path) else {
                    continue;
                };
                let Some((hash, _)) = file.address.split_once('-') else {
                    continue;
                };
                if hash.len() != 64 || hash.bytes().all(|byte| byte == b'0') {
                    continue;
                }
                deleted_by_content
                    .entry((hash, file.size, staged))
                    .and_modify(|index| *index = None)
                    .or_insert(Some(index));
            }
            Some("add") => {
                let Some(hash) = workspace_hashes.get(path) else {
                    continue;
                };
                let Some(size) = event.pointer("/data/size").and_then(Value::as_u64) else {
                    continue;
                };
                added_by_content
                    .entry((hash, size, staged))
                    .and_modify(|index| *index = None)
                    .or_insert(Some(index));
            }
            _ => {}
        }
    }
    for (content, deleted) in deleted_by_content {
        let (Some(deleted_index), Some(&Some(added_index))) =
            (deleted, added_by_content.get(&content))
        else {
            continue;
        };
        let source_path = events[deleted_index]["data"]["path"].clone();
        let Some(data) = events[added_index]
            .get_mut("data")
            .and_then(Value::as_object_mut)
        else {
            continue;
        };
        data.insert("action".to_owned(), Value::String("move".to_owned()));
        data.insert("fromPath".to_owned(), source_path);
        removed_indices.insert(deleted_index);
    }
}

/// 在 Lore 的只读 RepositoryContext 中执行完整 Status 扫描。
///
/// 顶层 `lore::repository::status` 会在 `scan` 或 `check_dirty` 开启时自动选择写调用，
/// 但固定 Lore 没有公开“扫描但不持久化”的 FFI 参数。底层 Status 已经把持久化严格
/// 绑定到 `RepositoryWriteToken`，因此这里重建最小公开执行边界：继续使用绑定账户、
/// Lore EventDispatcher、结构化错误与 End/Complete 生命周期，只把仓库访问模式固定为
/// `ReadOnly`。扫描产生的临时 dirty 标记随内存 State 释放，不会写回 staged anchor。
pub(super) fn run_read_only_repository_status(
    repository_path: PathBuf,
    mut globals: LoreGlobalArgs,
    paths: Option<Vec<lore_revision::util::path::RelativePath>>,
    callback: LoreEventCallback,
) -> i32 {
    // 工作区变更扫描不消费远端 latest、父分支 sync point 与全仓文件总数，
    // 强制关闭远端探针与额外计数遍历，避免每次暂存/轮询触发网络往返与双倍整树扫描。
    globals.local = 1;
    let execution = Arc::new(lore_revision::interface::ExecutionContext::new_client(
        globals,
        lore_revision::relay::EventDispatcher::new(callback),
    ));
    let scoped_execution = execution.clone();

    lore::runtime().block_on(
        lore_revision::runtime::LORE_CONTEXT.scope(execution, async move {
            let repository = match lore_revision::repository::load_and_connect(
                &repository_path,
                lore_revision::repository::RepositoryAccess::ReadOnly,
            )
            .await
            {
                Ok(repository) => repository,
                Err(error) => {
                    return scoped_execution
                        .dispatcher
                        .complete_result::<(), _>(Err(error))
                        .await;
                }
            };

            // 与顶层 `lore::call::post_command_cleanup` 一致，为只读 Status 续租 Store keep-alive，
            // 避免 15 秒窗口过期后每次后台轮询反复冷加载并立即销毁整个 ImmutableStore/MutableStore。
            let keep_alive_repo = repository.clone();
            let result = lore_revision::repository::status::status_boxed(
                repository,
                paths,
                lore_revision::repository::status::StatusOptions {
                    staged: true,
                    /*
                     * 仓库快照必须同时包含 staged 路径与当前文件系统差异。若按旧
                     * `scan=false` 只返回已持久化节点，后台远端刷新会用残缺快照
                     * 覆盖仍然存在的本地变化。只读上下文保证完整扫描不会序列化。
                     */
                    scan: true,
                    check_dirty: false,
                    reset: false,
                    sync_point: false,
                    revision_only: false,
                    count: false,
                },
            )
            .await;
            if let Some(duration) = scoped_execution.globals().store_keep_alive_duration() {
                keep_alive_repo.spawn_keep_alive(duration);
            }
            drop(keep_alive_repo);
            scoped_execution.dispatcher.complete_result(result).await
        }),
    )
}

fn read_repository_status_sync(
    repository_path: &str,
    scoped_paths: Option<Vec<lore_revision::util::path::RelativePath>>,
) -> Result<LoreOperationResult, LoreCommandError> {
    let globals = global_args(repository_path)?;
    /*
     * 必须与 Lore 顶层调用使用同一套路径清理。Windows `canonicalize` 产生的
     * `\\?\` 路径和 Lore 清理后的普通路径若同时作为 RepositoryLock 键，会让
     * 同一进程尝试再次取得自己的 OS 文件锁，直到旧 Flush 释放才恢复。
     */
    let validated_repository_path = lore_revision::util::path::make_absolute_from(
        globals.repository_path.as_str(),
        globals.working_directory().map(Path::new),
    )
    .map_err(|error| {
        LoreCommandError::new(
            "repository_path_unavailable",
            format!("Failed to normalize repository path for read-only status: {error}"),
        )
    })?;
    let directory_status_path = validated_repository_path.clone();
    let operation_name = if scoped_paths.is_some() {
        "repository.status.paths"
    } else {
        "repository.status"
    };
    let result = run_operation(operation_name, move |callback| {
        /*
         * Lore 顶层 `repository::status(scan=1)` 会主动取得写令牌，并把扫描得到的
         * Dirty flags 序列化到 staged anchor。工作区查看不应改变待提交树，因此
         * 这里直接复用 Lore 的只读调用边界和底层 Status 实现：完整扫描仍使用
         * Lore 自身的 Filter、Layer、Link 与内容比较规则，但只读 RepositoryContext
         * 没有写令牌，Status 结束时无法持久化临时 dirty state。
         */
        run_read_only_repository_status(validated_repository_path, globals, scoped_paths, callback)
    })?;
    let result = expand_staged_directory_deletes(repository_path, directory_status_path, result);
    let mut result = normalize_unstaged_structural_status(repository_path, result);
    enrich_workspace_status_content_classification(repository_path, &mut result.events);
    Ok(result)
}

pub async fn lore_repository_status(
    operation_context: OperationContext,
    repository_path: String,
) -> Result<LoreOperationResult, LoreCommandError> {
    run_lore_task(operation_context, move || {
        read_repository_status_sync(&repository_path, None)
    })
    .await
}

/// 按显式仓库相对路径列表执行只读局部 Status 扫描。
///
/// 用于大仓库暂存/取消暂存少量文件后的增量状态回读：只扫描受影响路径并保留真实
/// `repositoryStatusRevision` 与文件事件，避免为单个文件重扫上万未变目录。
pub async fn lore_repository_status_paths(
    operation_context: OperationContext,
    repository_path: String,
    paths: Vec<String>,
) -> Result<LoreOperationResult, LoreCommandError> {
    let paths = validate_repository_relative_paths(paths)?;
    let relative_paths = paths
        .into_iter()
        .map(lore_revision::util::path::RelativePath::new_from_initial_path)
        .collect::<Result<Vec<_>, _>>()
        .map_err(|error| {
            LoreCommandError::new(
                "invalid_status_paths",
                format!("Invalid scoped status path: {error}"),
            )
        })?;
    run_lore_task(operation_context, move || {
        read_repository_status_sync(&repository_path, Some(relative_paths))
    })
    .await
}
