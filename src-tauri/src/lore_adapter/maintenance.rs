//! 仓库验证、Dump、Instance、远端信息与垃圾回收命令。
//!
//! 本模块由原 `lore_adapter.rs` 按职责机械迁移而来。共享 DTO、调度与错误语义仍由
//! 父模块统一管理，避免模块化重构改变现有 IPC 契约或 Lore 调用行为。

use super::*;
/// 验证本地 Repository 状态；可限定仓库相对路径，并由明确参数启用修复。
///
/// `heal` 为 true 时 Lore 会进入写队列。前端必须先执行同一路径的只读验证并展示
/// 结果，再通过危险确认调用本入口，Rust 边界仍会重新校验路径。
#[cfg_attr(feature = "tauri-host", tauri::command)]
pub async fn lore_repository_verify(
    operation_context: OperationContext,
    repository_path: String,
    path: Option<String>,
    heal: Option<bool>,
) -> Result<LoreOperationResult, LoreCommandError> {
    let path = validate_optional_repository_relative_path(path)?;
    let heal = heal.unwrap_or(false);
    run_lore_task(operation_context, move || {
        let globals = global_args(&repository_path)?;
        run_operation(
            if heal {
                "repository.verify-heal"
            } else {
                "repository.verify"
            },
            move |callback| {
                lore::runtime().block_on(lore::repository::verify_state(
                    globals,
                    LoreRepositoryVerifyStateArgs {
                        path: path.into(),
                        heal: u8::from(heal),
                    },
                    callback,
                ))
            },
        )
    })
    .await
}

/// 验证一个明确 Fragment；hash/context 仍由 Lore 解析，长度和控制字符先在 IPC 边界拒绝。
#[cfg_attr(feature = "tauri-host", tauri::command)]
pub async fn lore_repository_verify_fragment(
    operation_context: OperationContext,
    repository_path: String,
    hash: String,
    context: Option<String>,
    heal: Option<bool>,
) -> Result<LoreOperationResult, LoreCommandError> {
    let hash = hash.trim().to_owned();
    let context = context.unwrap_or_default().trim().to_owned();
    if hash.is_empty()
        || hash.len() > 256
        || context.len() > 256
        || hash.chars().any(char::is_control)
        || context.chars().any(char::is_control)
    {
        return Err(LoreCommandError::new(
            "fragment_identifier_invalid",
            "Fragment hash or context is empty, too long, or contains control characters",
        ));
    }
    run_lore_task(operation_context, move || {
        let globals = global_args(&repository_path)?;
        run_operation("repository.verify-fragment", move |callback| {
            lore::runtime().block_on(lore::repository::verify_fragment(
                globals,
                LoreRepositoryVerifyFragmentArgs {
                    hash: hash.into(),
                    context: context.into(),
                    heal: u8::from(heal.unwrap_or(false)),
                },
                callback,
            ))
        })
    })
    .await
}

/// 输出受深度限制的 Repository State 诊断事件，不读取或返回文件内容。
#[cfg_attr(feature = "tauri-host", tauri::command)]
pub async fn lore_repository_dump(
    operation_context: OperationContext,
    repository_path: String,
    revision: Option<String>,
    path: Option<String>,
    max_depth: Option<usize>,
) -> Result<LoreOperationResult, LoreCommandError> {
    let revision = revision
        .filter(|value| !value.trim().is_empty())
        .map(|value| validate_revision(&value))
        .transpose()?;
    let path = validate_optional_repository_relative_path(path)?;
    let max_depth = max_depth.unwrap_or(4).clamp(1, 32);
    run_lore_task(operation_context, move || {
        let globals = global_args(&repository_path)?;
        run_operation("repository.dump", move |callback| {
            lore::runtime().block_on(lore::repository::dump(
                globals,
                LoreRepositoryDumpArgs {
                    revision: revision.unwrap_or_default().into(),
                    path: path.into(),
                    max_depth,
                },
                callback,
            ))
        })
    })
    .await
}

/// 列出 Lore 记录的全部本地 Instance；路径是否陈旧由 Core 自己判定。
#[cfg_attr(feature = "tauri-host", tauri::command)]
pub async fn lore_repository_instance_list(
    operation_context: OperationContext,
    repository_path: String,
) -> Result<LoreOperationResult, LoreCommandError> {
    run_lore_task(operation_context, move || {
        let globals = global_args(&repository_path)?;
        run_operation("repository.instance-list", move |callback| {
            lore::runtime().block_on(lore::repository::instance_list(
                globals,
                LoreRepositoryInstanceListArgs {},
                callback,
            ))
        })
    })
    .await
}

/// 清理已不存在路径对应的 Instance；前端必须先 List 并对精确陈旧集合进行确认。
#[cfg_attr(feature = "tauri-host", tauri::command)]
pub async fn lore_repository_instance_prune(
    operation_context: OperationContext,
    repository_path: String,
) -> Result<LoreOperationResult, LoreCommandError> {
    run_lore_task(operation_context, move || {
        let globals = global_args(&repository_path)?;
        run_operation("repository.instance-prune", move |callback| {
            lore::runtime().block_on(lore::repository::instance_prune(
                globals,
                LoreRepositoryInstancePruneArgs {},
                callback,
            ))
        })
    })
    .await
}

/// 把当前 Instance 的记录路径更新为当前工作目录，不允许前端指定任意替代路径。
#[cfg_attr(feature = "tauri-host", tauri::command)]
pub async fn lore_repository_instance_update_path(
    operation_context: OperationContext,
    repository_path: String,
) -> Result<LoreOperationResult, LoreCommandError> {
    run_lore_task(operation_context, move || {
        let globals = global_args(&repository_path)?;
        run_operation("repository.instance-update-path", move |callback| {
            lore::runtime().block_on(lore::repository::repository_update_path(
                globals,
                LoreRepositoryUpdatePathArgs {},
                callback,
            ))
        })
    })
    .await
}

/**
 * 把当前 Instance 克隆为同一共享 Store 上的独立 Instance（Lore v0.14.0 起可用）。
 *
 * 目标由“已存在的父目录 + 单级目录名”组合，Rust 边界拒绝已存在的目标；共享 Store、块共享能力、
 * 空间和嵌套 Instance 等检查由 Lore 完成，结果通过事件与状态码返回。
 *
 * `dry_run` 只运行不加锁的预检：Lore 发出 `repositoryInstanceCloneBegin` 说明将如何克隆（共享数据块、
 * 复制字节或不支持），不写入任何内容。`allow_copy` 为假时，无法共享数据块的克隆会在预检阶段被
 * 拒绝，状态码为 9，但 Begin 事件仍然到达。
 *
 * 真实克隆会持有源 Instance 与 Store 的锁直到完成，期间同一 Store 上的其他命令都会等待，耗时可能
 * 以分钟计；前端必须走 Repository 写队列并先让用户确认。失败时 Lore 自己清理已复制的内容。
 */
#[cfg_attr(feature = "tauri-host", tauri::command)]
pub async fn lore_repository_instance_clone(
    operation_context: OperationContext,
    repository_path: String,
    destination_parent: String,
    directory_name: String,
    allow_copy: bool,
    dry_run: bool,
) -> Result<LoreInstanceCloneResult, LoreCommandError> {
    let destination = validate_instance_clone_destination(&destination_parent, &directory_name)?;
    run_lore_task(operation_context, move || {
        let target_path = display_path_without_windows_verbatim_prefix(&destination);
        let mut globals = global_args(&repository_path)?;
        globals.dry_run = u8::from(dry_run);
        let lore_target_path = target_path.clone();
        let result = run_operation(
            if dry_run {
                "repository.instance-clone-preview"
            } else {
                "repository.instance-clone"
            },
            move |callback| {
                lore::runtime().block_on(lore::repository::instance_clone(
                    globals,
                    LoreRepositoryInstanceCloneArgs {
                        target_path: lore_target_path.into(),
                        allow_copy: u8::from(allow_copy),
                    },
                    callback,
                ))
            },
        )?;
        Ok(LoreInstanceCloneResult {
            target_path,
            result,
        })
    })
    .await
}

/// 读取 Clone 前的远端 Repository 说明、默认 Branch、创建者与创建时间。
#[cfg_attr(feature = "tauri-host", tauri::command)]
pub async fn lore_repository_info_remote(
    operation_context: OperationContext,
    server_url: String,
    repository_name: String,
    user_id: Option<String>,
) -> Result<LoreOperationResult, LoreCommandError> {
    let repository_url = build_repository_url(&server_url, &repository_name)?;
    let user_id = validate_optional_auth_identity(user_id)?;
    run_lore_task(operation_context, move || {
        let globals = LoreGlobalArgs {
            identity: user_id.unwrap_or_default().into(),
            ..Default::default()
        };
        run_operation("repository.info", move |callback| {
            lore::runtime().block_on(lore::repository::info(
                globals,
                LoreRepositoryInfoArgs {
                    repository_url: repository_url.into(),
                },
                callback,
            ))
        })
    })
    .await
}

/// 回收本地 Store 中未被引用的数据。
#[cfg_attr(feature = "tauri-host", tauri::command)]
pub async fn lore_repository_gc(
    operation_context: OperationContext,
    repository_path: String,
) -> Result<LoreOperationResult, LoreCommandError> {
    run_lore_task(operation_context, move || {
        let globals = global_args(&repository_path)?;
        run_operation("repository.gc", move |callback| {
            lore::runtime().block_on(lore::repository::gc(
                globals,
                LoreRepositoryGcArgs {},
                callback,
            ))
        })
    })
    .await
}
