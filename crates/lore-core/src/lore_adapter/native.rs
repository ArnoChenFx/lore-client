//! 原生宿主的受控写入边界。类型化命令目录和运行策略与 Tauri 入口共用底层函数。
//! Swift、WebView 或 QuickJS 无法提供任意可执行命令；路径、身份、冲突仍由 Rust 核对。
use super::*;
use std::sync::Weak;

#[derive(Clone, Copy, PartialEq, Eq)]
enum Policy {
    Read,
    Direct,
    Confirm,
}

/// 只持有在途仓库的弱引用。相同目录的别名在进入锁表前已经规范化，异步等待
/// 不占用工作线程。设备账户、未选择工作区的设置和授权使用独立的设备队列。
fn writer(path: Option<&str>) -> Arc<tokio::sync::Mutex<()>> {
    type Gate = tokio::sync::Mutex<()>;
    static GATES: OnceLock<Mutex<HashMap<String, Weak<Gate>>>> = OnceLock::new();
    let mut gates = GATES
        .get_or_init(Default::default)
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    gates.retain(|_, gate| gate.strong_count() != 0);
    let key = path.unwrap_or_default();
    if let Some(gate) = gates.get(key).and_then(Weak::upgrade) {
        return gate;
    }
    let gate = Arc::new(Gate::new(()));
    gates.insert(key.to_owned(), Arc::downgrade(&gate));
    gate
}

fn malformed() -> LoreCommandError {
    // Serde 的详细错误可能包含输入值，例如一次性令牌。此边界只回传固定诊断。
    LoreCommandError::new(
        "native_invalid_request",
        "Invalid native operation or argument",
    )
}

fn invalid_response() -> LoreCommandError {
    LoreCommandError::new(
        "native_encoding_failed",
        "Failed to encode a native response",
    )
}

fn encode<T: Serialize>(value: T) -> Result<String, LoreCommandError> {
    serde_json::to_string(&Result::<_, LoreCommandError>::Ok(value)).map_err(|_| invalid_response())
}

macro_rules! call {
    (task $cx:ident $domain:ident $op:ident ($($key:ident),*)) => {
        $domain::$op($cx, $($key),*).await?
    };
    (system $cx:ident $domain:ident $op:ident ($($key:ident),*)) => {
        run_lore_task($cx, move || $domain::$op($($key),*)).await?
    };
    (runtime $cx:ident $domain:ident $op:ident ()) => { $domain::$op() };
}

macro_rules! native_calls {
    ($( $policy:ident $kind:ident $domain:ident :: $op:ident [ $($owner:ident)? ] ( $($arg:ident : $ty:ty),* ); )+) => {
        // 直接沿用 IPC 名称，以免两种宿主各自维护命令别名。只允许白名单内的精确参数。
        #[allow(non_camel_case_types)]
        #[derive(Deserialize)]
        #[serde(tag="command",content="args",rename_all_fields="camelCase",deny_unknown_fields)]
        pub(super) enum Action {
            $( $op { $($arg:$ty),* }, )+
        }
        impl Action {
            pub(super) fn name(&self)->&'static str {
                match self { $(Self::$op{..}=>stringify!($op),)+ }
            }
            pub(super) fn policy(&self) -> Policy {
                match self { $( Self::$op{..} => Policy::$policy, )+ }
            }
            pub(super) fn root(&self) -> Option<&str> {
                match self { $( Self::$op{ $($owner,)? .. } => native_calls!(@path $($owner)?), )+ }
            }
            pub(super) async fn dispatch(self, cx:OperationContext) -> Result<String,LoreCommandError> {
                match self {
                    $( Self::$op{$($arg),*} => {
                        let value = call!($kind cx $domain $op ($($arg),*));
                        encode(value)
                    }, )+
                }
            }
        }
    };
    (@path) => { None };
    (@path $key:ident) => {Some($key.as_str())};
}

#[path = "native_calls.rs"]
mod calls;
use calls::Action;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Envelope {
    request_id: String,
    confirmed: bool,
    action: Action,
}

impl Action {
    fn enforced_policy(&self) -> Policy {
        match self {
            Self::lore_scope {
                request: ScopeRequest::Info { .. },
                ..
            }
            | Self::lore_repository_instance_clone { dry_run: true, .. }
            | Self::lore_repository_verify {
                heal: None | Some(false),
                ..
            }
            | Self::lore_repository_verify_fragment {
                heal: None | Some(false),
                ..
            } => Policy::Read,
            _ => self.policy(),
        }
    }

    /// 先拒绝代表整个仓库的空路径，再复核真实的冲突会话。等待写锁时外部
    /// 进程仍可能更新工作区，不能把 React 或 TSX 的某次扫描作为写入许可。
    async fn preflight(&self, ctx: &OperationContext) -> Result<(), LoreCommandError> {
        let root = match self {
            Self::lore_stage {
                repository_path,
                paths,
            }
            | Self::lore_unstage {
                repository_path,
                paths,
            }
            | Self::lore_ignore_paths {
                repository_path,
                paths,
                ..
            }
            | Self::lore_discard_workspace_files {
                repository_path,
                paths,
                ..
            }
            | Self::lore_file_reset {
                repository_path,
                paths,
                ..
            }
            | Self::lore_file_unmergeable_set {
                repository_path,
                paths,
                ..
            } => {
                if paths.is_empty() {
                    return Err(malformed());
                }
                for path in paths {
                    validate_repository_relative_path(path)?;
                }
                repository_path
            }
            Self::lore_stage_move {
                repository_path, ..
            }
            | Self::lore_branch_create_from {
                repository_path, ..
            }
            | Self::lore_branch_merge {
                repository_path, ..
            }
            | Self::lore_revision_cherry_pick {
                repository_path, ..
            }
            | Self::lore_revision_revert {
                repository_path, ..
            }
            | Self::lore_revision_checkout {
                repository_path, ..
            }
            | Self::lore_branch_switch {
                repository_path, ..
            }
            | Self::lore_sync {
                repository_path, ..
            } => repository_path,
            Self::lore_commit {
                repository_path, ..
            } => {
                if let Some(session) =
                    operations::lore_conflict_session(ctx.clone(), repository_path.clone()).await?
                {
                    let status =
                        repository::lore_repository_status(ctx.clone(), repository_path.clone())
                            .await?;
                    ensure_operation_success(&status, "Verify conflict resolution")?;
                    if session.kind == LoreConflictOperationKind::Unknown
                        || !session.link_conflicts.is_empty()
                        || status.events.iter().any(|event| {
                            let flag = &event["data"]["flagConflictUnresolved"];
                            flag.as_bool() == Some(true) || flag.as_u64().is_some_and(|v| v != 0)
                        })
                    {
                        return Err(LoreCommandError::new(
                            "native_conflict_active",
                            "Unresolved conflicts prevent commit",
                        ));
                    }
                }
                return Ok(());
            }
            Self::lore_workspace_diff { paths, .. }
            | Self::lore_revision_diff { paths, .. }
            | Self::lore_repository_status_paths { paths, .. } => {
                if paths.is_empty() {
                    return Err(malformed());
                }
                return Ok(());
            }
            _ => return Ok(()),
        };
        if operations::lore_conflict_session(ctx.clone(), root.clone())
            .await?
            .is_some()
        {
            return Err(LoreCommandError::new(
                "native_conflict_active",
                "Resolve the current conflict first",
            ));
        }
        Ok(())
    }
}

async fn execute(request: Envelope) -> Result<String, LoreCommandError> {
    // 登录、克隆和初始化也能从欢迎页直接发起，请求不能依赖打开仓库的先后顺序。
    crate::initialize_lore();
    let policy = request.action.enforced_policy();
    if policy == Policy::Confirm && !request.confirmed {
        return Err(LoreCommandError::new(
            "native_confirmation_required",
            "The operation requires confirmation",
        ));
    }
    let root = request.action.root().map(str::to_owned);
    let mut context = OperationContext {
        request_id: request.request_id,
        workspace_key: None,
    };
    context.validate()?;
    if let Some(root) = root {
        let path = run_lore_task(context.clone(), move || {
            validate_existing_directory(&root, "Native workspace")
        })
        .await?;
        context.workspace_key = Some(display_path_without_windows_verbatim_prefix(&path));
    }
    let needs_write_lock = policy != Policy::Read
        && !matches!(
            request.action,
            Action::lore_open_workspace { .. }
                | Action::lore_reveal_workspace_file { .. }
                | Action::lore_open_workspace_file { .. }
                | Action::lore_notification_subscribe { .. }
                | Action::lore_notification_unsubscribe { .. }
        );
    let guard = if !needs_write_lock {
        None
    } else {
        Some(writer(context.workspace_key.as_deref()).lock_owned().await)
    };
    request.action.preflight(&context).await?;
    let name = request.action.name();
    let result = request.action.dispatch(context).await;
    // 命令执行完毕立即释放仓库写锁，不让审计日志磁盘写入阻塞下一个排队操作。
    drop(guard);
    // 日志只保留操作名和状态，不写路径、参数、认证事件或原始错误详情。
    if policy != Policy::Read || result.is_err() {
        let ok = result.is_ok();
        let _ = tokio::task::spawn_blocking(move || write_log(name, ok)).await;
    }
    result
}

/// 只接收结构化请求，保留服务层已使用的 Result 信封。装箱后 NSH 绑定无需跨 crate
/// 单态化每个命令的 Future，避免 MSVC 调试类型表以及每次调用的栈空间随命令数放大。
pub fn execute_json(
    json: String,
) -> std::pin::Pin<Box<dyn std::future::Future<Output = String> + Send>> {
    Box::pin(async move {
        let result = match serde_json::from_str::<Envelope>(&json) {
            Ok(request) => {
                drop(json);
                execute(request).await
            }
            Err(_) => Err(malformed()),
        };
        result.unwrap_or_else(|error| {
            serde_json::to_string(&Result::<(), _>::Err(error)).expect("serializable command error")
        })
    })
}

/// 回调线程不接触 QuickJS。只保留进度摘要、通知和短暂的设备授权提示，既不复制
/// 文件内容也不收集命令参数。消费时整体取走，满队列优先淘汰流式操作进度，保护控制事件。
static EVENTS: OnceLock<Mutex<VecDeque<Value>>> = OnceLock::new();
static HAS_EVENTS: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

pub(super) fn emit(name: &str, event: &impl Serialize) {
    let queue = EVENTS.get_or_init(Default::default);
    let Ok(payload) = serde_json::to_value(event) else {
        return;
    };
    let mut events = queue.lock().unwrap_or_else(|e| e.into_inner());
    if events.len() >= 256 {
        let index = events
            .iter()
            .position(|event| {
                event["name"] == "operation" && event["payload"]["phase"] == "streaming"
            })
            .or_else(|| events.iter().position(|event| event["name"] == "operation"))
            .unwrap_or(0);
        events.remove(index);
    }
    events.push_back(serde_json::json!({"name":name,"payload":payload}));
    HAS_EVENTS.store(true, Ordering::Release);
}

pub fn drain_events() -> String {
    // 队列为空时走无锁快路径，避免轮询线程争抢 Mutex 或反复序列化空数组。
    if !HAS_EVENTS.swap(false, Ordering::AcqRel) {
        return "[]".to_owned();
    }
    let mut queue = EVENTS
        .get_or_init(Default::default)
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    if queue.is_empty() {
        return "[]".to_owned();
    }
    let events = std::mem::take(&mut *queue);
    drop(queue);
    serde_json::to_string(&events).expect("serializable event list")
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn native_gate_serializes_by_workspace_and_releases_unused_keys() {
        let a = writer(Some("one"));
        let _lock = a.try_lock().unwrap();
        assert!(writer(Some("one")).try_lock().is_err());
        assert!(writer(Some("two")).try_lock().is_ok());
    }
    #[test]
    fn native_request_rejects_unknown_keys_and_unconfirmed_writes() {
        let parse = |cmd: Value| serde_json::from_value::<Action>(cmd);
        assert!(parse(serde_json::json!({"command":"shell","args":{}})).is_err());
        assert!(
            parse(serde_json::json!({"command":"lore_auth_list","args":{"withToken":true}}))
                .is_err()
        );
        let action=parse(serde_json::json!({"command":"lore_branch_archive","args":{"repositoryPath":"repo","branch":"dev","includeLayers":false}})).unwrap();
        assert!(action.enforced_policy() == Policy::Confirm);
    }
    #[test]
    fn event_queue_fast_path_and_control_event_protection() {
        let _ = drain_events();
        assert_eq!(drain_events(), "[]");
        emit("reauth", &serde_json::json!({"reason":"expired"}));
        for i in 0..270u32 {
            emit(
                "operation",
                &serde_json::json!({"phase":"streaming","seq":i}),
            );
        }
        let drained: Vec<Value> = serde_json::from_str(&drain_events()).unwrap();
        assert!(drained.len() <= 256);
        assert!(drained.iter().any(|item| item["name"] == "reauth"));
        assert_eq!(drain_events(), "[]");
    }
}

fn log_directory() -> Result<PathBuf, LoreCommandError> {
    let path = reader::config_directory()?.join("logs");
    fs::create_dir_all(&path).map_err(|_| {
        LoreCommandError::new("native_log_unavailable", "Cannot create log directory")
    })?;
    Ok(path)
}

fn write_log(command: &str, handled: bool) -> std::io::Result<()> {
    static LOCK: Mutex<()> = Mutex::new(());
    let _lock = LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let directory =
        log_directory().map_err(|_| std::io::Error::other("Unable to open native logs"))?;
    let path = directory.join("lore-native.log");
    if fs::metadata(&path).is_ok_and(|meta| meta.len() > 2 * 1024 * 1024) {
        let previous = directory.join("lore-native.previous.log");
        if previous.exists() {
            fs::remove_file(&previous)?
        }
        fs::rename(&path, previous)?;
    }
    let mut file = OpenOptions::new().create(true).append(true).open(path)?;
    writeln!(
        file,
        "{} operation={} handled={}",
        unix_time_millis().unwrap_or_default(),
        command,
        handled
    )
}

/// 只允许固定的设备操作，UI 不能自行选择要打开的 URL 或缓存存放位置。
pub fn device(command: &str, json: &str) -> Result<String, LoreCommandError> {
    use crate::{application_links, color_schemes, revision_author_cache as authors};
    let error =
        |_: String| LoreCommandError::new("native_link_failed", "Could not open the project link");
    match command {
        "application_log_info" => {
            let directory = log_directory()?;
            let path = directory.join("lore-native.log");
            let size = fs::metadata(&path).map(|m| m.len()).unwrap_or(0);
            // 与 Tauri ApplicationLogInfo 字段对齐，同时保留旧字段避免既有读取方退化。
            encode(serde_json::json!({
                "directoryPath": directory,
                "activeFilePath": path,
                "maxFileSizeBytes": 2 * 1024 * 1024u64,
                "retainedFileCount": 2u32,
                "directory": directory,
                "file": path,
                "size": size,
            }))
        }
        "application_log_open_directory" => encode(
            open::that(log_directory()?)
                .map_err(|_| LoreCommandError::new("native_log_unavailable", "Cannot open logs"))?,
        ),
        "application_open_project_repository" => {
            encode(application_links::application_open_project_repository().map_err(error)?)
        }
        "application_open_project_releases" => {
            encode(application_links::application_open_project_releases().map_err(error)?)
        }
        "color_schemes_list" => {
            let directory = reader::config_directory()?.join(color_schemes::COLOR_SCHEMES_DIR_NAME);
            encode(color_schemes::list_color_schemes_in_dir(&directory)?)
        }
        "color_schemes_import" => {
            let (source_path,): (String,) = serde_json::from_str(json).map_err(|_| malformed())?;
            let directory = reader::config_directory()?.join(color_schemes::COLOR_SCHEMES_DIR_NAME);
            encode(color_schemes::import_color_scheme_to_dir(
                &directory,
                Path::new(&source_path),
            )?)
        }
        "color_schemes_delete" => {
            let (id,): (String,) = serde_json::from_str(json).map_err(|_| malformed())?;
            let directory = reader::config_directory()?.join(color_schemes::COLOR_SCHEMES_DIR_NAME);
            encode(color_schemes::delete_color_scheme_in_dir(&directory, &id)?)
        }
        "color_schemes_open_directory" => {
            let directory = reader::config_directory()?.join(color_schemes::COLOR_SCHEMES_DIR_NAME);
            encode(color_schemes::open_color_schemes_dir(&directory)?)
        }
        "lore_revision_author_cache_get" => {
            let (repository, ids) = serde_json::from_str(json).map_err(|_| malformed())?;
            encode(authors::lore_revision_author_cache_get(repository, ids)?)
        }
        "lore_revision_author_cache_store" => {
            let (repository, entries) = serde_json::from_str(json).map_err(|_| malformed())?;
            encode(authors::lore_revision_author_cache_store(
                repository, entries,
            )?)
        }
        _ => Err(malformed()),
    }
}
