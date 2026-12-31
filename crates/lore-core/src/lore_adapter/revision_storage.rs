//! 不可变 Revision Storage、Tree 遍历、Raw 内容读取、预览编码与结构化 Diff 比较。
//!
//! 本模块由原 `lore_adapter.rs` 按职责机械迁移而来。共享 DTO、调度与错误语义仍由
//! 父模块统一管理，避免模块化重构改变现有 IPC 契约或 Lore 调用行为。

use std::io::{self, Read, Seek, SeekFrom};

use super::*;
/// 为低层 Store 构造远端认证上下文。
///
/// 仓库配置中的 `identity` 是创建 Revision 时使用的作者身份；远端 Store 的
/// Token 则按设备账户绑定中的 user ID 查找。两者属于不同命名空间，不能用提交
/// 作者覆盖 `global_args` 已解析的账户，否则本地未缓存的二进制内容会在回源时
/// 失去认证，并被固定 Lore 版本折叠成 `Internal`。
pub(super) fn revision_storage_globals(
    repository_path: &Path,
) -> Result<LoreGlobalArgs, LoreCommandError> {
    let repository_path_string = display_path_without_windows_verbatim_prefix(repository_path);
    global_args(&repository_path_string)
}

/// 打开指定仓库的只读内容存储，并从事件中恢复公开的 opaque handle。
pub(super) fn open_revision_storage(repository_path: &str) -> Result<LoreStore, LoreCommandError> {
    let repository_path = validate_repository_path(repository_path)?;
    let configuration = read_repository_configuration(&repository_path)?;
    let globals = revision_storage_globals(&repository_path)?;
    let (remote_config, has_remote_config) = match configuration.remote_url {
        Some(remote_url) => (
            LoreStorageRemoteConfig {
                remote_url: remote_url.into(),
            },
            1,
        ),
        None => (LoreStorageRemoteConfig::default(), 0),
    };
    let result = run_operation("storage.open", move |callback| {
        lore::runtime().block_on(lore::storage::open::open(
            globals,
            LoreStorageOpenArgs {
                repository_path: repository_path.as_path().into(),
                remote_config,
                has_remote_config,
                ..Default::default()
            },
            callback,
        ))
    })?;
    ensure_operation_success(&result, "Open revision store")?;
    let handle_id = result
        .events
        .iter()
        .find(|event| event["tagName"] == "storageOpened")
        .and_then(|event| event["data"]["handleId"].as_u64())
        .ok_or_else(|| {
            LoreCommandError::new(
                "revision_storage_handle_missing",
                "Lore did not return a usable handle after opening the store",
            )
        })?;
    Ok(LoreStore { handle_id })
}

/// 尽力关闭 Revision Tree；主读取错误优先返回，清理失败不覆盖原始诊断。
pub(super) fn close_revision_tree(handle: LoreRevisionTree) {
    let _ = run_operation("revision_tree.close", move |callback| {
        lore::runtime().block_on(lore::revision_tree::close::close(
            LoreGlobalArgs::default(),
            LoreRevisionTreeCloseArgs {
                id: 1,
                handle,
                // 上游在回源读取远端 Revision State 时会写入 LocalImmutableStore，
                // 跳过刷盘会导致未落盘句柄被保留或丢失本地缓存；干净时 flush_stores 会直接快退。
                skip_flush: 0,
            },
            callback,
        ))
    });
}

/// 尽力关闭低层 Storage handle，防止 Inspector 反复切换 Revision 时泄漏资源。
pub(super) fn close_revision_storage(handle: LoreStore) {
    let _ = run_operation("storage.close", move |callback| {
        lore::runtime().block_on(lore::storage::close::close(
            LoreGlobalArgs::default(),
            LoreStorageCloseArgs {
                handle,
                // 保留上游安全刷盘流程，确保回源写入的本地不可变元数据落盘并正常释放文件锁。
                skip_flush: 0,
            },
            callback,
        ))
    });
}

/// 从本地 `.lore/id`（或旧 `.urc/id`）快速取得稳定 Repository ID，避免每次不可变修订读取都触发完整 Status；
/// 若本地 ID 文件不可用再回退到 `read_revision_status`。
pub(super) fn read_revision_repository_id(
    repository_path: &str,
) -> Result<String, LoreCommandError> {
    if let Ok(validated) = validate_repository_path(repository_path) {
        if let Ok(id) = repository_lifecycle::read_repository_id(&validated) {
            return Ok(id);
        }
    }
    let result = read_revision_status(repository_path)?;
    ensure_operation_success(&result, "Read repository identity")?;
    result
        .events
        .iter()
        .find(|event| event["tagName"] == "repositoryStatusRevision")
        .and_then(|event| event["data"]["repository"].as_str())
        .map(str::to_owned)
        .ok_or_else(|| {
            LoreCommandError::new(
                "repository_id_missing",
                "Lore repository status did not return a repository ID",
            )
        })
}

/// 只读修订状态检查的远端超时上限（略高于传输层 5s 连接超时，拦截远端长退避重试风暴）。
const REMOTE_REVISION_STATUS_TIMEOUT: Duration = Duration::from_secs(6);

/// 历史浏览只需要当前锚点与分支，不允许为此触发整仓工作区扫描或更新暂存状态。
pub(super) fn read_revision_status(
    repository_path: &str,
) -> Result<LoreOperationResult, LoreCommandError> {
    let globals = global_args(repository_path)?;
    let status_args = || LoreRepositoryStatusArgs {
        staged: 0,
        scan: 0,
        check_dirty: 0,
        reset: 0,
        sync_point: 0,
        revision_only: 1,
        count: 0,
        paths: LoreArray::default(),
    };
    let remote_globals = globals.clone();
    if let Some(result) = run_operation_with_timeout(
        "repository.status.revision",
        REMOTE_REVISION_STATUS_TIMEOUT,
        |callback| lore::repository::status(remote_globals, status_args(), callback),
    )? {
        return Ok(result);
    }
    log::warn!(
        "Remote repository revision status timed out after {}ms; falling back to offline status",
        REMOTE_REVISION_STATUS_TIMEOUT.as_millis()
    );
    let mut offline_globals = globals;
    offline_globals.offline = 1;
    run_operation("repository.status.revision", move |callback| {
        lore::runtime().block_on(lore::repository::status(
            offline_globals,
            status_args(),
            callback,
        ))
    })
}

/// 枚举指定 Revision 的不可变文件树。
///
/// 遍历只消费 `revisionTreeChild`，不会读取工作区目录。Link 节点作为已提交对象
/// 保留但不跨仓库递归；跨 Link 继续遍历需要重新打开目标 Revision Tree，不能把
/// 目标仓库 Node ID 错当成本仓库 Node ID。
pub(super) fn collect_revision_tree_files(
    repository_path: &str,
    revision: &str,
) -> Result<Vec<RevisionTreeFile>, LoreCommandError> {
    collect_revision_tree_files_filtered(repository_path, revision, None)
}

/// 只沿目标路径的祖先目录遍历不可变树，避免读取单个文件时枚举整个大型仓库。
pub(super) fn collect_revision_tree_files_at_paths(
    repository_path: &str,
    revision: &str,
    paths: &[String],
) -> Result<Vec<RevisionTreeFile>, LoreCommandError> {
    let requested_paths = paths.iter().map(String::as_str).collect::<BTreeSet<_>>();
    collect_revision_tree_files_filtered(repository_path, revision, Some(&requested_paths))
}

/// 判断目录是否是目标文件的祖先，或文件是否与目标路径精确相等。
pub(super) fn should_visit_revision_tree_node(
    kind: u64,
    path: &str,
    requested_paths: Option<&BTreeSet<&str>>,
) -> bool {
    let Some(requested_paths) = requested_paths else {
        return true;
    };
    match kind {
        // LoreNodeType::Directory
        // 单文件预览最常见，直接比较前缀，避免为每个兄弟目录构造一次查找字符串。
        0 if requested_paths.len() == 1 => requested_paths
            .first()
            .and_then(|target| target.strip_prefix(path))
            .is_some_and(|suffix| suffix.starts_with('/')),
        0 => {
            // 同一目录的后代在有序集合中连续。下界必须带分隔符，否则名字相近的
            // "Art.png" 可能排在 "Art/UI" 之前，遮住真正需要下钻的子树。
            let prefix = format!("{path}/");
            requested_paths
                .range(prefix.as_str()..)
                .next()
                .is_some_and(|target| target.starts_with(&prefix))
        }
        // LoreNodeType::File
        1 => requested_paths.contains(path),
        _ => false,
    }
}

pub(super) fn collect_revision_tree_files_filtered(
    repository_path: &str,
    revision: &str,
    requested_paths: Option<&BTreeSet<&str>>,
) -> Result<Vec<RevisionTreeFile>, LoreCommandError> {
    let repository_id = read_revision_repository_id(repository_path)?;
    let store = open_revision_storage(repository_path)?;
    let load_args = (|| {
        Ok::<_, LoreCommandError>(LoreRevisionTreeLoadArgs {
            store,
            repository: repository_id.parse().map_err(|_| {
                LoreCommandError::new(
                    "invalid_repository_id",
                    "Lore repository status returned an invalid repository ID",
                )
            })?,
            revision_hash: revision.parse().map_err(|_| {
                LoreCommandError::new(
                    "invalid_revision_hash",
                    "The revision tree requires a complete and valid revision hash",
                )
            })?,
        })
    })();
    let load_args = match load_args {
        Ok(args) => args,
        Err(error) => {
            close_revision_storage(store);
            return Err(error);
        }
    };
    let load_result = run_operation("revision_tree.load", {
        move |callback| {
            lore::runtime().block_on(lore::revision_tree::load::load(
                LoreGlobalArgs::default(),
                load_args,
                callback,
            ))
        }
    });

    let load_result = match load_result {
        Ok(result) => result,
        Err(error) => {
            close_revision_storage(store);
            return Err(error);
        }
    };
    if let Err(error) = ensure_operation_success(&load_result, "Load revision tree") {
        close_revision_storage(store);
        return Err(error);
    }
    let tree_handle = match load_result
        .events
        .iter()
        .find(|event| event["tagName"] == "revisionTreeLoaded")
        .and_then(|event| event["data"]["handleId"].as_u64())
    {
        Some(handle_id) => LoreRevisionTree { handle_id },
        None => {
            close_revision_storage(store);
            return Err(LoreCommandError::new(
                "revision_tree_handle_missing",
                "Lore did not return a usable handle after loading the revision tree",
            ));
        }
    };

    let read_result = (|| {
        let mut next_call_id = 1u64;
        let mut pending_directories = vec![(0u32, String::new())];
        let mut files = Vec::new();

        struct DirectChild {
            name: String,
            kind: u64,
            node_id: u32,
            size: u64,
            address: String,
        }

        while let Some((parent_node_id, parent_path)) = pending_directories.pop() {
            let call_id = next_call_id;
            next_call_id += 1;
            // 通过统一 run_operation_with_event_filter 直接提取 RevisionTreeChild，
            // 省去十万级节点的 serde_json::Value 堆分配，同时保留认证检测与日志生命周期。
            let listed_repo = Arc::new(Mutex::new(None::<String>));
            let direct_children = Arc::new(Mutex::new(Vec::<DirectChild>::new()));
            let repo_slot = Arc::clone(&listed_repo);
            let child_slot = Arc::clone(&direct_children);
            let result = run_operation_with_event_filter(
                "revision_tree.list_children",
                move |event| match event {
                    LoreEvent::RevisionTreeListChildrenBegin(data) => {
                        if let Ok(mut slot) = repo_slot.lock() {
                            let repo = data.repository.to_string();
                            if !repo.is_empty() {
                                *slot = Some(repo);
                            }
                        }
                        false
                    }
                    LoreEvent::RevisionTreeChild(data) => {
                        let name = data.name.as_str();
                        if !name.is_empty() {
                            if let Ok(mut list) = child_slot.lock() {
                                list.push(DirectChild {
                                    name: name.to_owned(),
                                    kind: u64::from(data.kind),
                                    node_id: data.node_id,
                                    size: data.size,
                                    address: if data.kind == 1 {
                                        data.address.to_string()
                                    } else {
                                        String::new()
                                    },
                                });
                            }
                        }
                        false
                    }
                    _ => true,
                },
                move |callback| {
                    lore::runtime().block_on(lore::revision_tree::list_children::list_children(
                        LoreGlobalArgs::default(),
                        LoreRevisionTreeListChildrenArgs {
                            id: call_id,
                            handle: tree_handle,
                            parent_node_id,
                        },
                        callback,
                    ))
                },
            )?;
            ensure_operation_success(&result, "Enumerate revision tree")?;

            let listed_repository = listed_repo
                .lock()
                .ok()
                .and_then(|mut slot| slot.take())
                .unwrap_or_else(|| repository_id.clone());

            let children = direct_children
                .lock()
                .map(|mut list| std::mem::take(&mut *list))
                .unwrap_or_default();

            for child in children {
                let path = if parent_path.is_empty() {
                    child.name
                } else {
                    format!("{parent_path}/{}", child.name)
                };

                match child.kind {
                    // LoreNodeType::Directory
                    0 if should_visit_revision_tree_node(child.kind, &path, requested_paths) => {
                        pending_directories.push((child.node_id, path));
                    }
                    // LoreNodeType::File
                    1 if should_visit_revision_tree_node(child.kind, &path, requested_paths) => {
                        files.push(RevisionTreeFile {
                            path,
                            size: child.size,
                            address: child.address,
                            repository: listed_repository.clone(),
                        });
                    }
                    // LoreNodeType::Link 是一个已提交对象，但不是本仓库普通文件。
                    _ => {}
                }
            }
        }

        files.sort_by(|left, right| left.path.cmp(&right.path));
        Ok(files)
    })();

    close_revision_tree(tree_handle);
    close_revision_storage(store);
    read_result
}

/// 枚举指定 Revision 不可变树中位于目标目录集合下的全部非目录节点 `(path, kind)`。
///
/// 该遍历直接读取不可变 Revision Tree，不受 `.lore/view` 排除规则过滤，因此能准确识别
/// 工作区未物化的 View 排除文件或 Link 节点，防止目录删除提升误删被 View 隐藏的已提交内容。
pub(super) fn collect_revision_tree_subtree_entries(
    repository_path: &str,
    revision: &str,
    directories: &[String],
) -> Result<Vec<(String, u64)>, LoreCommandError> {
    if directories.is_empty() || is_zero_hash(revision) {
        return Ok(Vec::new());
    }
    let repository_id = read_revision_repository_id(repository_path)?;
    let store = open_revision_storage(repository_path)?;
    let load_args = (|| {
        Ok::<_, LoreCommandError>(LoreRevisionTreeLoadArgs {
            store,
            repository: repository_id.parse().map_err(|_| {
                LoreCommandError::new(
                    "invalid_repository_id",
                    "Lore repository status returned an invalid repository ID",
                )
            })?,
            revision_hash: revision.parse().map_err(|_| {
                LoreCommandError::new(
                    "invalid_revision_hash",
                    "The revision tree requires a complete and valid revision hash",
                )
            })?,
        })
    })();
    let load_args = match load_args {
        Ok(args) => args,
        Err(error) => {
            close_revision_storage(store);
            return Err(error);
        }
    };
    let load_result = run_operation("revision_tree.load", move |callback| {
        lore::runtime().block_on(lore::revision_tree::load::load(
            LoreGlobalArgs::default(),
            load_args,
            callback,
        ))
    });
    let load_result = match load_result {
        Ok(result) => result,
        Err(error) => {
            close_revision_storage(store);
            return Err(error);
        }
    };
    if let Err(error) = ensure_operation_success(&load_result, "Load revision tree") {
        close_revision_storage(store);
        return Err(error);
    }
    let tree_handle = match load_result
        .events
        .iter()
        .find(|event| event["tagName"] == "revisionTreeLoaded")
        .and_then(|event| event["data"]["handleId"].as_u64())
    {
        Some(handle_id) => LoreRevisionTree { handle_id },
        None => {
            close_revision_storage(store);
            return Err(LoreCommandError::new(
                "revision_tree_handle_missing",
                "Lore did not return a usable handle after loading the revision tree",
            ));
        }
    };

    let should_descend = |dir_path: &str| -> bool {
        directories.iter().any(|target| {
            dir_path == target
                || target
                    .strip_prefix(dir_path)
                    .is_some_and(|suffix| suffix.starts_with('/'))
                || dir_path
                    .strip_prefix(target.as_str())
                    .is_some_and(|suffix| suffix.starts_with('/'))
        })
    };
    let is_under_target = |node_path: &str| -> bool {
        directories.iter().any(|target| {
            node_path
                .strip_prefix(target.as_str())
                .is_some_and(|suffix| suffix.starts_with('/'))
        })
    };

    let read_result = (|| {
        let mut next_call_id = 1u64;
        let mut pending_directories = vec![(0u32, String::new())];
        let mut entries = Vec::new();

        while let Some((parent_node_id, parent_path)) = pending_directories.pop() {
            let call_id = next_call_id;
            next_call_id += 1;
            let direct_children = Arc::new(Mutex::new(Vec::<(String, u64, u32)>::new()));
            let child_slot = Arc::clone(&direct_children);
            let result = run_operation_with_event_filter(
                "revision_tree.list_children",
                move |event| match event {
                    LoreEvent::RevisionTreeListChildrenBegin(_) => false,
                    LoreEvent::RevisionTreeChild(data) => {
                        let name = data.name.as_str();
                        if !name.is_empty() {
                            if let Ok(mut list) = child_slot.lock() {
                                list.push((name.to_owned(), u64::from(data.kind), data.node_id));
                            }
                        }
                        false
                    }
                    _ => true,
                },
                move |callback| {
                    lore::runtime().block_on(lore::revision_tree::list_children::list_children(
                        LoreGlobalArgs::default(),
                        LoreRevisionTreeListChildrenArgs {
                            id: call_id,
                            handle: tree_handle,
                            parent_node_id,
                        },
                        callback,
                    ))
                },
            )?;
            ensure_operation_success(&result, "Enumerate revision tree")?;

            let children = direct_children
                .lock()
                .map(|mut list| std::mem::take(&mut *list))
                .unwrap_or_default();
            for (name, kind, node_id) in children {
                let path = if parent_path.is_empty() {
                    name
                } else {
                    format!("{parent_path}/{name}")
                };

                if kind == 0 {
                    if should_descend(&path) {
                        pending_directories.push((node_id, path));
                    }
                } else if is_under_target(&path) {
                    entries.push((path, kind));
                }
            }
        }
        Ok(entries)
    })();

    close_revision_tree(tree_handle);
    close_revision_storage(store);
    read_result
}

/// Store 的三种读取共享一份字节收集逻辑。整读必须保留单项错误明细，区间读取
/// 必须严格交付目标区间，列表采样则允许个别对象缺失，交由真实 Diff 再判断。
#[derive(Clone, Copy, PartialEq)]
enum StorageReadKind {
    Content,
    Range,
    Sample,
}

/// 大小来自读取前已校验的不可变树。区间的 Header 同样报告完整对象大小，不能
/// 拿它代替请求长度分配缓冲，也不能允许整读因意外 Header 突破文件预览预算。
#[derive(Clone, Copy)]
struct StorageRequest {
    item: LoreStorageGetItem,
    size: u64,
}

impl StorageRequest {
    fn new(file: &RevisionTreeFile, id: u64, length: u64) -> Result<Self, LoreCommandError> {
        let partition = file.repository.parse().map_err(|_| {
            LoreCommandError::new(
                "invalid_repository_id",
                format!("Revision file {} has an invalid repository ID", file.path),
            )
        })?;
        let address = file.address.parse().map_err(|_| {
            LoreCommandError::new(
                "invalid_file_address",
                format!("Revision file {} has an invalid content address", file.path),
            )
        })?;
        Ok(Self {
            size: file.size,
            item: LoreStorageGetItem {
                id,
                partition,
                address,
                offset: 0,
                length,
                // 空 data_out 配合 streaming 直接消费回调内的叶片，避免 Lore 再组装一份正文。
                streaming: 1,
                local_cache: 0,
                data_out: lore_revision::event::LoreBytesMut::default(),
            },
        })
    }
}

/// 每个请求独立校验 Header、区间边界和实际覆盖范围。空文件的有效 Header 与
/// 从未收到 Header 必须能区分，预分配时填入的零字节也不能算作已收到的数据。
pub(super) struct StorageItemCapture {
    offset: u64,
    length: u64,
    size: u64,
    bytes: Option<Vec<u8>>,
    contiguous: usize,
    fragments: Vec<std::ops::Range<usize>>,
}

impl StorageItemCapture {
    pub(super) fn new(offset: u64, length: u64, size: u64) -> Self {
        Self {
            offset,
            length,
            size,
            bytes: None,
            contiguous: 0,
            fragments: Vec::new(),
        }
    }

    pub(super) fn prepare(&mut self, size_content: u64) -> Result<(), String> {
        if self.bytes.is_some() {
            return Err("Lore store returned a duplicate item header".to_owned());
        }
        if size_content != self.size {
            return Err(format!(
                "Store content size {size_content} differs from the revision tree size {}",
                self.size
            ));
        }
        let available = self
            .size
            .checked_sub(self.offset)
            .ok_or("Lore store range read starts past the content end")?;
        // Lore 用长度零表示从 offset 一直读到结尾。
        let requested = if self.length == 0 {
            available
        } else {
            self.length.min(available)
        };
        let size = usize::try_from(requested)
            .map_err(|_| "Lore store read exceeds this platform's size limits")?;
        let mut bytes = Vec::new();
        bytes
            .try_reserve_exact(size)
            .map_err(|_| "Failed to allocate a Lore store buffer")?;
        // Header 后保存裁到对象末尾的实际长度。正常顺序交付直接追加到保留的
        // 空间，不必先把整份资产清零一遍。仅在乱序到达时填充尚未收到的区间。
        self.length = requested;
        self.bytes = Some(bytes);
        Ok(())
    }

    pub(super) fn write_chunk(&mut self, offset: u64, bytes: &[u8]) -> Result<(), String> {
        let target = self
            .bytes
            .as_mut()
            .ok_or("Lore store returned data before its header")?;
        let start = offset
            .checked_sub(self.offset)
            .and_then(|value| usize::try_from(value).ok())
            .ok_or("Lore store chunk starts outside the requested range")?;
        let end = start
            .checked_add(bytes.len())
            .ok_or("Lore store chunk offset overflowed")?;
        if end as u64 > self.length {
            return Err("Lore store returned a chunk beyond its declared content size".to_owned());
        }
        if start == target.len() {
            target.extend_from_slice(bytes);
        } else {
            if end > target.len() {
                target.resize(end, 0);
            }
            target[start..end].copy_from_slice(bytes);
        }
        // 固定版本按偏移顺序交付，无需给每个叶片另建记录。仅在乱序时记下额外
        // 区间，结束后再检查缺口和重叠，避免按字节求和时重复分块掩盖数据丢失。
        if start == self.contiguous {
            self.contiguous = end;
        } else if !bytes.is_empty() {
            self.fragments.push(start..end);
        }
        Ok(())
    }

    pub(super) fn finish(mut self) -> Result<Vec<u8>, String> {
        let bytes = self.bytes.ok_or("Lore store did not return a header")?;
        self.fragments.sort_unstable_by_key(|range| range.start);
        for range in self.fragments {
            if range.start != self.contiguous {
                return Err("Lore store returned overlapping or incomplete chunks".to_owned());
            }
            self.contiguous = range.end;
        }
        if self.contiguous as u64 != self.length {
            return Err(format!(
                "Lore store returned {} bytes, expected {}",
                self.contiguous, self.length
            ));
        }
        Ok(bytes)
    }
}

#[derive(Default)]
struct StorageGetCapture {
    items: BTreeMap<u64, StorageItemCapture>,
    events: Vec<Value>,
    error: Option<String>,
}

impl StorageGetCapture {
    fn item(&mut self, id: u64) -> Result<&mut StorageItemCapture, String> {
        self.items
            .get_mut(&id)
            .ok_or_else(|| format!("Lore store returned an unrequested item {id}"))
    }

    fn receive(&mut self, event: &LoreEvent, kind: StorageReadKind) -> Result<(), String> {
        match event {
            LoreEvent::StorageGetHeader(data) => self.item(data.id)?.prepare(data.size_content)?,
            LoreEvent::StorageGetData(data) => {
                // SAFETY: Lore 保证借用仅在当前回调期间有效。字节直接拷贝到最终缓冲，
                // 不穿过 JSON 序列化，也不在回调结束后保存该视图。
                let bytes = unsafe { data.bytes.as_slice() };
                self.item(data.id)?.write_chunk(data.offset, bytes)?;
            }
            LoreEvent::StorageGetItemComplete(data) if data.error.error_code == 0 => {}
            _ if kind == StorageReadKind::Content => self.events.push(serialize_lore_event(event)),
            _ => {}
        }
        Ok(())
    }
}

/// 三种原始字节读取共享一次操作生命周期，捕获或校验失败时也必须关闭操作流。
struct StorageOperationStream {
    context: OperationContext,
    operation_id: String,
    started_at: Instant,
    status: Option<i32>,
    completed: bool,
    emit_events: bool,
}

impl StorageOperationStream {
    fn new(context: OperationContext) -> Self {
        Self::with_emission(context, true)
    }

    fn for_kind(context: OperationContext, kind: StorageReadKind) -> Self {
        // 内部前缀分类采样与缩略图区间探针不作为面向用户的操作流广播，避免挤占 256 槽事件队列。
        Self::with_emission(context, kind == StorageReadKind::Content)
    }

    fn with_emission(context: OperationContext, emit_events: bool) -> Self {
        let stream = Self {
            context,
            operation_id: format!(
                "lore-operation-{}",
                OPERATION_STREAM_COUNTER.fetch_add(1, Ordering::Relaxed)
            ),
            started_at: Instant::now(),
            status: None,
            completed: false,
            emit_events,
        };
        if emit_events {
            stream.emit("queued", None, None);
            stream.emit("running", None, None);
        }
        stream
    }

    fn emit(&self, phase: &'static str, status: Option<i32>, duration_ms: Option<u128>) {
        if !self.emit_events {
            return;
        }
        emit_operation_stream(LoreOperationStreamEvent {
            request_id: self.context.request_id.clone(),
            workspace_key: self.context.workspace_key.clone(),
            operation_id: self.operation_id.clone(),
            operation: "storage.get",
            phase,
            event: None,
            status,
            duration_ms,
            cancellable: false,
        });
    }

    // 回调状态与数据完整性都通过后才能发送成功终态。
    fn finish<T>(
        mut self,
        status: i32,
        collect: impl FnOnce() -> Result<T, LoreCommandError>,
    ) -> Result<T, LoreCommandError> {
        self.status = Some(status);
        let result = collect();
        self.emit(
            if status == 0 && result.is_ok() {
                "succeeded"
            } else {
                "failed"
            },
            if status == 0 && result.is_err() {
                None
            } else {
                Some(status)
            },
            Some(self.started_at.elapsed().as_millis()),
        );
        self.completed = true;
        result
    }
}

impl Drop for StorageOperationStream {
    fn drop(&mut self) {
        if !self.completed {
            self.emit(
                "failed",
                self.status.filter(|status| *status != 0),
                Some(self.started_at.elapsed().as_millis()),
            );
        }
    }
}

/// 整读、缩略图区间和批量前缀读取都走同一个 Store 回调，避免三套状态机对
/// 短读、越界和失败终态的处理发生分歧。回调只持有独立缓冲，永不借用调用栈。
fn run_storage_get_operation(
    handle: LoreStore,
    requests: Vec<StorageRequest>,
    kind: StorageReadKind,
) -> Result<BTreeMap<u64, Vec<u8>>, LoreCommandError> {
    let stream = StorageOperationStream::for_kind(current_operation_context()?, kind);
    let mut capture = StorageGetCapture::default();
    let mut items = Vec::with_capacity(requests.len());
    for StorageRequest { item, size } in requests {
        capture.items.insert(
            item.id,
            StorageItemCapture::new(item.offset, item.length, size),
        );
        items.push(item);
    }
    let capture = Arc::new(Mutex::new(capture));
    let capture_target = Arc::clone(&capture);
    let callback: LoreEventCallback = Some(Box::new(move |event: &LoreEvent| {
        if let Ok(mut target) = capture_target.lock() {
            if target.error.is_none() {
                target.error = target.receive(event, kind).err();
            }
        }
    }));
    let status = lore::runtime().block_on(lore::storage::get::get(
        LoreGlobalArgs::default(),
        LoreStorageGetArgs {
            handle,
            items: LoreArray::from_vec(items),
        },
        callback,
    ));
    finish_storage_get(stream, status, &capture, kind)
}

fn finish_storage_get(
    stream: StorageOperationStream,
    status: i32,
    capture: &Mutex<StorageGetCapture>,
    kind: StorageReadKind,
) -> Result<BTreeMap<u64, Vec<u8>>, LoreCommandError> {
    let context = stream.context.clone();
    let started_at = stream.started_at;
    stream.finish(status, || {
        let capture = {
            let mut target = capture.lock().map_err(|_| {
                LoreCommandError::new(
                    "storage_capture_poisoned",
                    "The Lore storage payload collector state is poisoned",
                )
            })?;
            std::mem::take(&mut *target)
        };
        if let Some(error) = capture.error {
            return Err(LoreCommandError::new("storage_payload_invalid", error));
        }
        if status != 0 {
            // 先报告上游的具体失败原因。所有读模式遇到未认证（status=16 或授权事件）都应统一发出 reauth 信号，
            // 不能在 Range/Sample 路径把 auth_required 静默吞成通用 storage_get_failed。
            let result = LoreOperationResult {
                request_id: context.request_id,
                workspace_key: context.workspace_key,
                operation: "storage.get",
                status,
                duration_ms: started_at.elapsed().as_millis(),
                events: capture.events,
            };
            if kind == StorageReadKind::Content || operation_requires_authentication(&result) {
                ensure_operation_success(&result, "Read revision file content")?;
            }
            return Err(LoreCommandError::new(
                "storage_get_failed",
                format!("Lore store range read failed with status {status}"),
            ));
        }
        let mut contents = BTreeMap::new();
        for (id, item) in capture.items {
            match item.finish() {
                Ok(bytes) => {
                    contents.insert(id, bytes);
                }
                // 列表仅使用完整的样本；丢失的前缀保持 deferred，不能把填充零当作二进制证据。
                Err(error) if kind == StorageReadKind::Sample => {
                    log::debug!("Skipping incomplete storage sample {id}: {error}");
                }
                Err(error) => {
                    return Err(LoreCommandError::new(
                        "storage_payload_invalid",
                        format!("Storage item {id}: {error}"),
                    ))
                }
            }
        }
        Ok(contents)
    })
}

/// 从内容寻址 Store 批量读取根修订中文本文件的真实字节。
pub(super) fn read_revision_file_contents_matching(
    repository_path: &str,
    files: &[RevisionTreeFile],
    should_read: impl Fn(&RevisionTreeFile) -> bool,
) -> Result<BTreeMap<String, Vec<u8>>, LoreCommandError> {
    let selected = files
        .iter()
        .filter(|file| should_read(file))
        .collect::<Vec<_>>();
    if selected.is_empty() {
        return Ok(BTreeMap::new());
    }
    let requests = selected
        .iter()
        .enumerate()
        .map(|(index, file)| StorageRequest::new(file, (index + 1) as u64, 0))
        .collect::<Result<Vec<_>, _>>()?;
    let store = open_revision_storage(repository_path)?;
    let result = run_storage_get_operation(store, requests, StorageReadKind::Content);
    close_revision_storage(store);
    // 请求 ID 是文件在 selected 中的一基位置。回调只允许预登记的 ID，
    // 因此无需再复制一份所有路径来建立反向映射。
    Ok(result?
        .into_iter()
        .map(|(id, bytes)| (selected[id as usize - 1].path.clone(), bytes))
        .collect())
}

/// 根 Revision 文本 Diff 使用的批量读取入口，继续维持既有二进制跳过策略。
pub(super) fn read_revision_file_contents(
    repository_path: &str,
    files: &[RevisionTreeFile],
) -> Result<BTreeMap<String, Vec<u8>>, LoreCommandError> {
    read_revision_file_contents_matching(
        repository_path,
        files,
        should_materialize_revision_content,
    )
}

/// 二进制预览只读取已经过白名单与大小验证的单个 Revision 文件。
pub(super) fn read_revision_file_content(
    repository_path: &str,
    file: &RevisionTreeFile,
) -> Result<Vec<u8>, LoreCommandError> {
    read_revision_file_contents_matching(repository_path, std::slice::from_ref(file), |_| true)?
        .remove(&file.path)
        .ok_or_else(|| {
            LoreCommandError::new(
                "revision_preview_content_missing",
                format!(
                    "Lore store did not return content for revision file {}",
                    file.path
                ),
            )
        })
}

/// Revision 列表批量采样的单文件预算。
///
/// 列表采样在单次 Store 调用中携带参与变化的文件，单文件预算低于工作区 64 KiB
/// 采样；4 KiB 已足以覆盖常见 BOM、magic、UTF-16 模式与控制字符分布。采样窗口
/// 只覆盖前缀，4–64 KiB 区间才出现 NUL/控制字符的罕见内容会在主要选择加载真实
/// Diff 后收敛为权威结论。
const REVISION_LIST_SAMPLE_BYTES: u64 = 4 * 1024;

/// 每批最多保留 256 份 4 KiB 的前缀，避免一次导入上万文件时把所有样本同时留在内存。
const REVISION_SAMPLE_BATCH_SIZE: usize = 256;

/// 文件树和变更列表都按路径排序。删除项取来源树，其他项取目标树；使用二分查找
/// 定位真正变化的文件，避免复制整份路径集合或为两棵树各建立一次索引。
pub(super) fn classify_revision_changes(
    repository_path: &str,
    source_files: &[RevisionTreeFile],
    target_files: &[RevisionTreeFile],
    changes: &mut [LoreRevisionChange],
) -> Result<(), LoreCommandError> {
    // 与工作区状态分类对齐：超大提交（如导入上万资产）跳过批量前缀采样，仅对空文件零开销标定，
    // 其余文件保持 `deferred` 并在用户点击具体文件读取真实 Diff/预览时收敛，防止历史面板卡死数秒。
    if changes.len() > MAX_EAGER_WORKSPACE_CLASSIFICATION_FILES {
        for change in changes.iter_mut() {
            if change.size == 0 {
                change.content_classification =
                    FileContentClassification::text(FileContentClassificationSource::Empty);
            }
        }
        return Ok(());
    }
    let mut store = None;
    let result = sample_revision_changes(source_files, target_files, changes, |requests| {
        // 只在第一批非空请求到来时打开 Store，后续批次复用同一只读句柄。
        let handle = match store {
            Some(handle) => handle,
            None => *store.insert(open_revision_storage(repository_path)?),
        };
        run_storage_get_operation(handle, requests, StorageReadKind::Sample)
    });
    if let Some(store) = store {
        close_revision_storage(store);
    }
    result
}

fn sample_revision_changes(
    source_files: &[RevisionTreeFile],
    target_files: &[RevisionTreeFile],
    changes: &mut [LoreRevisionChange],
    mut read: impl FnMut(Vec<StorageRequest>) -> Result<BTreeMap<u64, Vec<u8>>, LoreCommandError>,
) -> Result<(), LoreCommandError> {
    for batch in changes.chunks_mut(REVISION_SAMPLE_BATCH_SIZE) {
        let mut requests = Vec::new();
        let mut scheduled = HashMap::new();
        let mut duplicates = Vec::new();
        for (index, change) in batch.iter_mut().enumerate() {
            if change.size == 0 {
                change.content_classification =
                    FileContentClassification::text(FileContentClassificationSource::Empty);
                continue;
            }
            let files = if change.action == "delete" {
                source_files
            } else {
                target_files
            };
            let Ok(position) = files.binary_search_by(|file| file.path.cmp(&change.path)) else {
                continue;
            };
            let file = &files[position];
            let key = (file.repository.as_str(), file.address.as_str(), file.size);
            if let Some(&first) = scheduled.get(&key) {
                duplicates.push((index, first));
                continue;
            }
            match StorageRequest::new(file, (index + 1) as u64, REVISION_LIST_SAMPLE_BYTES) {
                Ok(request) => {
                    scheduled.insert(key, index);
                    requests.push(request);
                }
                Err(error) => log::warn!("Skipping revision classification: {}", error.message),
            }
        }
        if requests.is_empty() {
            continue;
        }
        for (id, bytes) in read(requests)? {
            let change = &mut batch[id as usize - 1];
            change.content_classification =
                classify_content_sample(&bytes, change.size <= REVISION_LIST_SAMPLE_BYTES);
        }
        // 同分区、同内容、同长度的文件共用一次读取和分类，缺失样本也保持一致。
        for (index, first) in duplicates {
            batch[index].content_classification = batch[first].content_classification;
        }
    }
    Ok(())
}

/// 元数据和正文分开持有，实际发送时才拼出一个 Channel 块。这样渲染大资产时
/// 不需要先为整个 IPC 信封分配第二份等大的缓冲，前端仍按原来的字节布局解码。
pub(super) struct FilePreviewEnvelope {
    prefix: Vec<u8>,
    data: Vec<u8>,
}

impl FilePreviewEnvelope {
    pub(super) fn len(&self) -> usize {
        self.prefix.len() + self.data.len()
    }

    pub(super) fn chunks(&self, size: usize) -> impl Iterator<Item = Vec<u8>> + '_ {
        let boundary = self.prefix.len();
        (0..self.len()).step_by(size).map(move |start| {
            let end = start.saturating_add(size).min(self.len());
            let mut chunk = Vec::with_capacity(end - start);
            // 首部可能跨块，正文也可能为空。两段分别裁到当前块对应的半开区间，
            // 保持每个非末尾块恰好为 size 字节，小文件仍只发送一条 Raw 消息。
            chunk.extend_from_slice(&self.prefix[start.min(boundary)..end.min(boundary)]);
            chunk.extend_from_slice(
                &self.data[start.saturating_sub(boundary)..end.saturating_sub(boundary)],
            );
            chunk
        })
    }
}

pub(super) fn encode_file_preview_envelope(
    preview: LoreFilePreview,
) -> Result<FilePreviewEnvelope, LoreCommandError> {
    let LoreFilePreview {
        path,
        kind,
        mime_type,
        data,
        size,
        content_state,
        structured_preview,
        workspace_stamp: _,
    } = preview;
    // 先为小端 JSON 长度留出四字节，再原地写入元数据，避免二次编码或复制。
    let mut prefix = vec![0; 4];
    serde_json::to_writer(
        &mut prefix,
        &LoreFilePreviewMetadata {
            path,
            kind,
            mime_type,
            size,
            content_state,
            structured_preview,
        },
    )
    .map_err(|error| {
        LoreCommandError::new(
            "binary_preview_encode_failed",
            format!("Failed to encode binary preview metadata: {error}"),
        )
    })?;
    let metadata_length = u32::try_from(prefix.len() - 4).map_err(|_| {
        LoreCommandError::new(
            "binary_preview_encode_failed",
            "Binary preview metadata exceeded the IPC envelope limit",
        )
    })?;
    prefix[..4].copy_from_slice(&metadata_length.to_le_bytes());
    Ok(FilePreviewEnvelope { prefix, data })
}

/// 统一把工作区文件或 Revision 临时文件交给大型资产随机读取器。
fn build_large_asset_preview_from_reader(
    relative_path: &Path,
    normalized_path: String,
    size: u64,
    reader: &mut (impl std::io::Read + std::io::Seek),
) -> Result<LoreFilePreview, LoreCommandError> {
    let prepared = prepare_large_asset_preview_payload(relative_path, size, reader)
        .map_err(|error| LoreCommandError::new(error.code, error.message))?;
    Ok(LoreFilePreview {
        path: normalized_path,
        kind: "asset",
        mime_type: prepared.mime_type,
        data: prepared.data,
        size,
        content_state: LoreFilePreviewContentState::Available,
        structured_preview: prepared.structured_preview,
        workspace_stamp: None,
    })
}

/// 区间读取的最小块大小：顺序流（压缩 Blender 解压）每块才发起一次 Store 请求，
/// 随机区间（Unreal 缩略图表、TEST 块）按实际请求长度直接拉取。
const REVISION_RANGE_READ_BLOCK_BYTES: u64 = 64 * 1024;

/// 通过内容寻址 Store 的区间读取实现的 `Read + Seek` 适配器。
///
/// 每个随机读请求只拉取目标区间（至少一个最小块），远端对象也只下载触及的叶片，
/// 大型 Revision 资产因此无需物化完整对象即可提取内嵌缩略图。读取器持有打开的
/// Store handle 并在 Drop 时尽力关闭，避免逐次 open/close 放大调用开销；`size`
/// 使用树元数据作为权威边界，越过末尾的读请求直接按 EOF 处理。
pub(super) struct RevisionStoreReader {
    store: LoreStore,
    request: StorageRequest,
    size: u64,
    position: u64,
    /// 最近一次区间读取的完整结果与其起始偏移；命中时避免重复请求。
    cached: Option<(u64, Vec<u8>)>,
    /// 解析器会把 io::Error 改写成格式错误；保留 Store 原因，禁止误降级成 TooLarge。
    source_error: Option<LoreCommandError>,
}

impl RevisionStoreReader {
    pub(super) fn new(
        repository_path: &str,
        file: &RevisionTreeFile,
    ) -> Result<Self, LoreCommandError> {
        let request = StorageRequest::new(file, 1, 0)?;
        let store = open_revision_storage(repository_path)?;
        Ok(Self {
            store,
            request,
            size: file.size,
            position: 0,
            cached: None,
            source_error: None,
        })
    }

    /// 同一读取器始终对应同一不可变对象，只在创建时解析一次分区和地址。
    fn read_range(&mut self, offset: u64, length: u64) -> Result<Vec<u8>, LoreCommandError> {
        let mut request = self.request;
        request.item.offset = offset;
        request.item.length = length;
        run_storage_get_operation(self.store, vec![request], StorageReadKind::Range)?
            .remove(&request.item.id)
            .ok_or_else(|| {
                LoreCommandError::new("storage_payload_invalid", "Missing range payload")
            })
    }
}

impl Drop for RevisionStoreReader {
    fn drop(&mut self) {
        close_revision_storage(self.store);
    }
}

impl Read for RevisionStoreReader {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        if buf.is_empty() || self.position >= self.size {
            return Ok(0);
        }
        // 命中单块缓存时直接拷贝，顺序流读取不重复发起 Store 请求。
        if let Some((start, data)) = &self.cached {
            if self.position >= *start
                && self.position.saturating_sub(*start) + buf.len() as u64 <= data.len() as u64
            {
                let begin = (self.position - start) as usize;
                buf.copy_from_slice(&data[begin..begin + buf.len()]);
                self.position += buf.len() as u64;
                return Ok(buf.len());
            }
        }
        let request_start = self.position;
        let request_length = (buf.len() as u64)
            .max(REVISION_RANGE_READ_BLOCK_BYTES)
            .min(self.size - request_start);
        let data = match self.read_range(request_start, request_length) {
            Ok(data) => data,
            Err(error) => {
                let io_error = io::Error::other(error.message.clone());
                self.source_error = Some(error);
                return Err(io_error);
            }
        };
        if data.is_empty() {
            // 树元数据与存储内容不一致时按 EOF 结束，避免无限重试。
            return Ok(0);
        }
        let got = data.len().min(buf.len());
        buf[..got].copy_from_slice(&data[..got]);
        self.position = request_start + got as u64;
        self.cached = Some((request_start, data));
        Ok(got)
    }
}

impl Seek for RevisionStoreReader {
    fn seek(&mut self, pos: SeekFrom) -> io::Result<u64> {
        let new_position = match pos {
            SeekFrom::Start(offset) => offset,
            SeekFrom::Current(delta) => (self.position as i64)
                .checked_add(delta)
                .filter(|position| *position >= 0)
                .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "seek underflow"))?
                as u64,
            SeekFrom::End(delta) => (self.size as i64)
                .checked_add(delta)
                .filter(|position| *position >= 0)
                .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "seek underflow"))?
                as u64,
        };
        // 目标仍落在缓存块内时保留缓存（例如读完 magic 后回卷到 0）；否则丢弃。
        let cache_hit = self.cached.as_ref().is_some_and(|(start, data)| {
            new_position >= *start && new_position <= *start + data.len() as u64
        });
        if !cache_hit {
            self.cached = None;
        }
        self.position = new_position;
        Ok(new_position)
    }
}

/// 用 Store 区间读取为大型 Revision 资产构建有界缩略图预览。
///
/// 只有 `supports_large_embedded_thumbnail` 白名单内的格式走这条路径；解析失败按
/// 与工作区相同的 `binary_preview_invalid_asset` 降级为元数据，不把存储错误伪装成
/// 成功。调用方必须先完成仓库相对路径与大小校验。
pub(super) fn build_revision_large_asset_preview(
    repository_path: &str,
    file: &RevisionTreeFile,
    relative_path: &Path,
    normalized_path: String,
) -> Result<LoreFilePreview, LoreCommandError> {
    let mut reader = RevisionStoreReader::new(repository_path, file)?;
    let preview = build_large_asset_preview_from_reader(
        relative_path,
        normalized_path,
        file.size,
        &mut reader,
    );
    match reader.source_error.take() {
        Some(error) => Err(error),
        None => preview,
    }
}

/// 只有格式解析失败可以降级；Store/认证/传输错误不能伪装为体积限制。
pub(super) fn resolve_revision_asset_preview(
    interval: Result<LoreFilePreview, LoreCommandError>,
    size: u64,
    preview_limit_bytes: u64,
    too_large: impl FnOnce() -> LoreFilePreview,
    read_full: impl FnOnce() -> Result<LoreFilePreview, LoreCommandError>,
) -> Result<LoreFilePreview, LoreCommandError> {
    match interval {
        Ok(preview) if !preview.data.is_empty() => Ok(preview),
        Ok(preview) => {
            if binary_preview_size_exceeded(size, preview_limit_bytes) {
                return Ok(too_large());
            }
            match read_full() {
                Ok(full) => Ok(full),
                Err(error) if error.code == "binary_preview_invalid_asset" => Ok(preview),
                Err(error) => Err(error),
            }
        }
        Err(interval_error) => {
            if binary_preview_size_exceeded(size, preview_limit_bytes) {
                return if interval_error.code == "binary_preview_invalid_asset" {
                    Ok(too_large())
                } else {
                    Err(interval_error)
                };
            }
            match read_full() {
                Ok(full) => Ok(full),
                Err(error) if error.code == "binary_preview_invalid_asset" => Err(interval_error),
                Err(error) => Err(error),
            }
        }
    }
}

/// 整读单个 Revision 文件并走完整解析；作为区间缩略图失败时的回退路径。
///
/// 完整读取后仍按预览上限二次检查，防止树元数据与真实内容不一致时绕过内存预算；
/// 回退只对不超过上限的文件执行，超限文件不因兜底而物化完整远端对象。
fn build_full_revision_preview(
    repository_path: &str,
    file: &RevisionTreeFile,
    relative_path: &Path,
    normalized_path: String,
    kind: &'static str,
    source_mime_type: &'static str,
    preview_limit_bytes: u64,
) -> Result<LoreFilePreview, LoreCommandError> {
    let bytes = read_revision_file_content(repository_path, file)?;
    ensure_binary_preview_size(bytes.len() as u64, preview_limit_bytes)?;
    // size 报告原始资产字节；纹理转码后的 PNG 只进入 Raw IPC data。
    let original_size = bytes.len() as u64;
    let prepared = prepare_file_preview_payload(relative_path, kind, source_mime_type, bytes)
        .map_err(|error| LoreCommandError::new(error.code, error.message))?;
    Ok(LoreFilePreview {
        path: normalized_path,
        kind,
        mime_type: prepared.mime_type,
        data: prepared.data,
        size: original_size,
        content_state: LoreFilePreviewContentState::Available,
        structured_preview: prepared.structured_preview,
        workspace_stamp: None,
    })
}

/// 构造单文件预览 DTO；内容在 Rust 边界内保持连续原始字节，不再生成 Base64。
pub(super) fn build_file_preview(
    repository_path: &str,
    path: &str,
    revision: Option<&str>,
    metadata_only: bool,
    preview_limit_bytes: u64,
) -> Result<LoreFilePreview, LoreCommandError> {
    let relative_path = validate_repository_relative_path(path)?;
    let normalized_path = relative_path
        .to_string_lossy()
        .replace(std::path::MAIN_SEPARATOR, "/");
    let preview_format = binary_preview_format(&relative_path);
    let (kind, source_mime_type) = preview_format.unwrap_or(("binary", "application/octet-stream"));
    /*
     * 元数据降级必须共享同一个稳定 DTO。未知格式与超限文件都不读取正文，区别只由
     * content_state 表达，前端据此显示准确原因并复用同一套大小比较布局。
     */
    let metadata_only_preview = |size, content_state| LoreFilePreview {
        path: normalized_path.clone(),
        kind,
        mime_type: source_mime_type,
        data: Vec::new(),
        size,
        content_state,
        structured_preview: None,
        workspace_stamp: None,
    };

    if let Some(revision) = revision {
        let files = collect_revision_tree_files_at_paths(
            repository_path,
            revision,
            std::slice::from_ref(&normalized_path),
        )?;
        let file = files
            .iter()
            .find(|file| file.path == normalized_path)
            .ok_or_else(|| {
                LoreCommandError::new(
                    "revision_preview_file_missing",
                    format!("File {normalized_path} does not exist in revision {revision}"),
                )
            })?;
        if metadata_only {
            return Ok(metadata_only_preview(
                file.size,
                LoreFilePreviewContentState::MetadataOnly,
            ));
        }
        if preview_format.is_none() {
            return Ok(metadata_only_preview(
                file.size,
                LoreFilePreviewContentState::Unsupported,
            ));
        }
        if supports_large_embedded_thumbnail(&relative_path) {
            /*
             * 资产格式在 Revision 侧总是优先区间缩略图读取，避免为预览物化或下载
             * 完整对象（远端冷缓存时只拉触及叶片）。区间路径只产出缩略图正文；
             * 没有内嵌缩略图的合法包仍需完整解析（GLB 模型预览等），因此在区间
             * 成功但无缩略图、或区间读取失败时都回退整读；超限文件只有格式
             * 错误可降级为元数据，不因兜底突破完整正文预算或掩盖 Store 错误。
             */
            let interval = build_revision_large_asset_preview(
                repository_path,
                file,
                &relative_path,
                normalized_path.clone(),
            );
            return resolve_revision_asset_preview(
                interval,
                file.size,
                preview_limit_bytes,
                || metadata_only_preview(file.size, LoreFilePreviewContentState::TooLarge),
                || {
                    build_full_revision_preview(
                        repository_path,
                        file,
                        &relative_path,
                        normalized_path.clone(),
                        kind,
                        source_mime_type,
                        preview_limit_bytes,
                    )
                },
            );
        }
        if binary_preview_size_exceeded(file.size, preview_limit_bytes) {
            return Ok(metadata_only_preview(
                file.size,
                LoreFilePreviewContentState::TooLarge,
            ));
        }
        return build_full_revision_preview(
            repository_path,
            file,
            &relative_path,
            normalized_path,
            kind,
            source_mime_type,
            preview_limit_bytes,
        );
    }

    let (bytes, workspace_stamp) = {
        let canonical_root = validate_repository_path(repository_path)?;
        let workspace_path = validate_workspace_file_in_root(&canonical_root, &normalized_path)?;
        let size = std::fs::metadata(&workspace_path)
            .map_err(|error| {
                LoreCommandError::new(
                    "workspace_preview_metadata_unavailable",
                    format!(
                        "Failed to read the preview file size for {}: {error}",
                        workspace_path.display()
                    ),
                )
            })?
            .len();
        if metadata_only {
            return Ok(metadata_only_preview(
                size,
                LoreFilePreviewContentState::MetadataOnly,
            ));
        }
        if preview_format.is_none() {
            return Ok(metadata_only_preview(
                size,
                LoreFilePreviewContentState::Unsupported,
            ));
        }
        if binary_preview_size_exceeded(size, preview_limit_bytes) {
            if supports_large_embedded_thumbnail(&relative_path) {
                let source = std::fs::File::open(&workspace_path).map_err(|error| {
                    LoreCommandError::new(
                        "workspace_preview_read_failed",
                        format!(
                            "Failed to open preview file {}: {error}",
                            workspace_path.display()
                        ),
                    )
                })?;
                // 读取边界以已经打开的句柄为准，避免检查路径元数据后文件并发缩放使
                // 随机读取器继续相信过期长度；这与小文件读取后的二次大小检查等价。
                let opened_size = source
                    .metadata()
                    .map_err(|error| {
                        LoreCommandError::new(
                            "workspace_preview_metadata_unavailable",
                            format!(
                                "Failed to recheck preview file size for {}: {error}",
                                workspace_path.display()
                            ),
                        )
                    })?
                    .len();
                let mut reader = std::io::BufReader::new(source);
                return match build_large_asset_preview_from_reader(
                    &relative_path,
                    normalized_path.clone(),
                    opened_size,
                    &mut reader,
                ) {
                    Ok(preview) => Ok(preview),
                    Err(error) if error.code == "binary_preview_invalid_asset" => Ok(
                        metadata_only_preview(opened_size, LoreFilePreviewContentState::TooLarge),
                    ),
                    Err(error) => Err(error),
                };
            }
            return Ok(metadata_only_preview(
                size,
                LoreFilePreviewContentState::TooLarge,
            ));
        }
        let file = fs::File::open(&workspace_path).map_err(|error| {
            LoreCommandError::new(
                "workspace_preview_read_failed",
                format!(
                    "Failed to open preview file {}: {error}",
                    workspace_path.display()
                ),
            )
        })?;
        let opened_stamp = file.metadata().ok().and_then(|meta| {
            let modified_nanos = meta
                .modified()
                .ok()?
                .duration_since(UNIX_EPOCH)
                .ok()?
                .as_nanos();
            Some((meta.len(), modified_nanos))
        });
        let bytes = complete_workspace_read(file, size, Vec::new()).map_err(|error| {
            LoreCommandError::new(
                "workspace_preview_read_failed",
                format!(
                    "Failed to read preview file {}: {error}",
                    workspace_path.display()
                ),
            )
        })?;
        // 仅当打开句柄前后文件长度与 mtime 一致且匹配已读字节数时才签发缓存指纹，杜绝读后 stat 竞态。
        let after_stamp = std::fs::metadata(&workspace_path).ok().and_then(|meta| {
            let modified_nanos = meta
                .modified()
                .ok()?
                .duration_since(UNIX_EPOCH)
                .ok()?
                .as_nanos();
            Some((meta.len(), modified_nanos))
        });
        let workspace_stamp = match (opened_stamp, after_stamp) {
            (Some((len, modified_nanos)), Some(after))
                if (len, modified_nanos) == after && len == bytes.len() as u64 =>
            {
                Some(WorkspaceFileStamp {
                    canonical_root,
                    canonical_path: workspace_path,
                    len,
                    modified_nanos,
                })
            }
            _ => None,
        };
        (bytes, workspace_stamp)
    };
    ensure_binary_preview_size(bytes.len() as u64, preview_limit_bytes)?;
    // size 报告原始资产字节；纹理转码后的 PNG 只进入 Raw IPC data。
    let original_size = bytes.len() as u64;
    let prepared = prepare_file_preview_payload(&relative_path, kind, source_mime_type, bytes)
        .map_err(|error| LoreCommandError::new(error.code, error.message))?;

    Ok(LoreFilePreview {
        path: normalized_path,
        kind,
        mime_type: prepared.mime_type,
        data: prepared.data,
        size: original_size,
        content_state: LoreFilePreviewContentState::Available,
        structured_preview: prepared.structured_preview,
        workspace_stamp,
    })
}

pub(super) fn should_materialize_revision_content(file: &RevisionTreeFile) -> bool {
    const ROOT_REVISION_CONTENT_PROBE_LIMIT: u64 = 8 * 1024 * 1024;
    // 固定 Lore Storage 只能返回完整对象，无法像工作区一样读取 64 KiB 前缀。根
    // Revision 的按需 Diff 因而只物化受控体积内容，再由真实 UTF-8 解码决定是否生成
    // patch；较大文件直接返回 marker，绝不凭扩展名绕过内存边界。
    file.size <= ROOT_REVISION_CONTENT_PROBE_LIMIT
}

/// 为根修订中的新增文本文件生成最小但完整的 unified patch。
pub(super) fn build_added_file_patch(path: &str, content: &[u8]) -> String {
    if content.is_empty() {
        return String::new();
    }
    let Ok(text) = std::str::from_utf8(content) else {
        return "Binary files differ\n".to_owned();
    };
    let line_count = text.lines().count().max(1);
    let mut patch = format!("--- /dev/null\n+++ {path}\n@@ -0,0 +1,{line_count} @@\n");
    for line in text.split_inclusive('\n') {
        patch.push('+');
        patch.push_str(line);
    }
    if !text.ends_with('\n') {
        patch.push('\n');
        patch.push_str("\\ No newline at end of file\n");
    }
    patch
}

/// 根 Revision 没有父 Revision，必须显式以空树作为来源。
pub(super) fn build_initial_revision_diff(
    repository_path: &str,
    target_revision: &str,
    paths: &[String],
    _context_lines: u32,
) -> Result<LoreOperationResult, LoreCommandError> {
    let started_at = Instant::now();
    let files = if paths.is_empty() {
        collect_revision_tree_files(repository_path, target_revision)?
    } else {
        collect_revision_tree_files_at_paths(repository_path, target_revision, paths)?
    };
    let contents = read_revision_file_contents(repository_path, &files)?;
    let events = files
        .iter()
        .map(|file| {
            let patch = contents
                .get(&file.path)
                .map(|content| build_added_file_patch(&file.path, content))
                .unwrap_or_else(|| "Binary files differ\n".to_owned());
            serde_json::json!({
                "tagName": "fileDiff",
                "data": {
                    "path": file.path,
                    "patch": patch,
                    "action": "add"
                }
            })
        })
        .collect();

    let context = current_operation_context()?;
    Ok(LoreOperationResult {
        request_id: context.request_id,
        workspace_key: context.workspace_key,
        operation: "file.diff.revision.initial",
        status: 0,
        duration_ms: started_at.elapsed().as_millis(),
        events,
    })
}

/// Lore 的 fileDiff 没有 fromPath 字段，移动来源只出现在补丁头。
/// 与前端一致，一旦进入 diff 正文就停止查找，不扫描可能很长的文件内容。
fn covered_revision_diff_paths(events: &[Value]) -> impl Iterator<Item = &str> {
    events
        .iter()
        .filter(|event| event["tagName"] == "fileDiff")
        .flat_map(|event| {
            let data = &event["data"];
            let source = data["patch"].as_str().and_then(|patch| {
                patch
                    .lines()
                    .take_while(|line| !line.starts_with("diff --git ") && !line.starts_with("@@"))
                    .find_map(|line| line.strip_prefix("move from "))
                    .filter(|path| !path.is_empty())
            });
            data["path"].as_str().into_iter().chain(source)
        })
}

/// None 表示完整 Diff，仍须比较两棵树。Some(空集) 表示显式选择的路径已
/// 全部得到结果，不能把它再传给把空列表解释为整个仓库的接口。
pub(super) fn missing_revision_diff_paths<'a>(
    events: &[Value],
    paths: &'a [String],
) -> Option<BTreeSet<&'a str>> {
    if paths.is_empty() {
        return None;
    }
    let mut missing = paths.iter().map(String::as_str).collect::<BTreeSet<_>>();
    for path in covered_revision_diff_paths(events) {
        missing.remove(path);
        if missing.is_empty() {
            break;
        }
    }
    Some(missing)
}

/// 补查范围由一次原生 Diff 的结果决定，两个端点必须使用完全相同的筛选集合。
/// 加载器只在确实需要结构证据时调用，普通单文件补丁不再打开额外的 Store。
pub(super) fn complete_revision_diff(
    events: &mut Vec<Value>,
    paths: &[String],
    source: &str,
    target: &str,
    mut read_tree: impl FnMut(
        &str,
        Option<&BTreeSet<&str>>,
    ) -> Result<Vec<RevisionTreeFile>, LoreCommandError>,
) -> Result<(), LoreCommandError> {
    let missing = missing_revision_diff_paths(events, paths);
    if missing.as_ref().is_some_and(BTreeSet::is_empty) {
        return Ok(());
    }
    let source_files = read_tree(source, missing.as_ref())?;
    let target_files = read_tree(target, missing.as_ref())?;
    supplement_structural_diff_events(events, &source_files, &target_files, missing.as_ref());
    Ok(())
}

/// 用不可变树集合差补全 Lore 因“没有文本 hunk”而省略的结构变化事件。
pub(super) fn supplement_structural_diff_events(
    events: &mut Vec<Value>,
    source_files: &[RevisionTreeFile],
    target_files: &[RevisionTreeFile],
    missing: Option<&BTreeSet<&str>>,
) {
    // 同一棵树内的路径唯一。先登记来源，再把两棵树重合的路径抵消，
    // 剩余项即结构差集；一张有序表即可稳定输出，无需同时保留三份路径集合。
    let mut candidates = source_files
        .iter()
        .map(|file| (file.path.as_str(), "delete"))
        .collect::<BTreeMap<_, _>>();
    for file in target_files {
        if candidates.remove(file.path.as_str()).is_none() {
            candidates.insert(file.path.as_str(), "add");
        }
    }
    if let Some(missing) = missing {
        candidates.retain(|path, _| missing.contains(path));
    } else if !candidates.is_empty() {
        for path in covered_revision_diff_paths(events) {
            candidates.remove(path);
        }
    }
    for (path, action) in candidates {
        events.push(serde_json::json!({
            "tagName": "fileDiff",
            "data": {
                "path": path,
                "patch": "",
                "action": action
            }
        }));
    }
}

/// 只使用不可变 Revision Tree 元数据生成稳定变化清单。
///
/// 同路径内容地址变化视为修改；来源消失且目标出现视为新增/删除。若删除项和新增项
/// 拥有相同非空内容地址，则合并为目标路径上的移动。来源中仍保留相同地址时，新路径
/// 属于复制；当前稳定前端 DTO 把复制与新增都投影为 `added`。
pub(super) fn compare_revision_tree_files(
    source_files: &[RevisionTreeFile],
    target_files: &[RevisionTreeFile],
) -> Vec<LoreRevisionChange> {
    // collect_revision_tree_files 在返回前已按路径排序。按序合并可让未改变的文件
    // 直接通过，不必为两棵完整的树分别维护一份路径索引。
    debug_assert!(source_files.is_sorted_by(|a, b| a.path <= b.path));
    debug_assert!(target_files.is_sorted_by(|a, b| a.path <= b.path));
    let mut sources = source_files.iter().peekable();
    let mut deleted = Vec::new();
    let mut changes = Vec::new();
    let mut pending = HashMap::<(&str, &str), VecDeque<usize>>::new();
    let change = |file: &RevisionTreeFile, action| LoreRevisionChange {
        path: file.path.clone(),
        source_path: None,
        action,
        size: file.size,
        content_classification: FileContentClassification::deferred(),
    };

    for target in target_files {
        while let Some(source) = sources.next_if(|source| source.path < target.path) {
            deleted.push(source);
        }
        if let Some(source) = sources.next_if(|source| source.path == target.path) {
            if source.address != target.address || source.repository != target.repository {
                changes.push(change(target, "modify"));
            }
            continue;
        }

        // 只索引新增且有真实内容地址的目标。仓库也是内容键的一部分，避免跨分区误配。
        if !source_files.is_empty() && !target.address.is_empty() {
            pending
                .entry((&target.repository, &target.address))
                .or_default()
                .push_back(changes.len());
        }
        changes.push(change(target, "add"));
    }

    // 同一份内容可能先后移动到多处。来源和目标都按原路径顺序各消费一次，
    // 其余目标才按复制判断。删除项单独追加，仅在打乱路径顺序时需要重排结果。
    let mut needs_sort = false;
    for source in deleted.into_iter().chain(sources) {
        let key = (source.repository.as_str(), source.address.as_str());
        if let Some(index) = pending.get_mut(&key).and_then(VecDeque::pop_front) {
            changes[index].action = "move";
            changes[index].source_path = Some(source.path.clone());
        } else {
            changes.push(change(source, "delete"));
            needs_sort = true;
        }
    }
    for source in source_files {
        if pending.is_empty() {
            break;
        }
        let key = (source.repository.as_str(), source.address.as_str());
        if let Some(indices) = pending.remove(&key) {
            for index in indices {
                changes[index].action = "copy";
            }
        }
    }
    if needs_sort {
        changes.sort_unstable_by(|left, right| left.path.cmp(&right.path));
    }
    changes
}

#[cfg(test)]
mod storage_stream_tests {
    use super::*;

    fn assert_terminal(context: &OperationContext, phase: &str, status: Option<i32>) {
        let captured = CAPTURED_OPERATION_STREAM.lock().unwrap();
        let events = captured
            .iter()
            .filter(|event| event["requestId"] == context.request_id)
            .collect::<Vec<_>>();
        assert_eq!(
            events
                .iter()
                .map(|event| event["phase"].as_str().unwrap())
                .collect::<Vec<_>>(),
            ["queued", "running", phase]
        );
        assert!(events
            .iter()
            .all(|event| event["operationId"] == events[0]["operationId"]
                && event["workspaceKey"] == serde_json::to_value(&context.workspace_key).unwrap()));
        assert_eq!(events[2]["status"], serde_json::to_value(status).unwrap());
    }

    fn range_capture(bytes: Option<&[u8]>) -> StorageGetCapture {
        let mut item = StorageItemCapture::new(0, 2, 2);
        if let Some(bytes) = bytes {
            item.prepare(2).unwrap();
            item.write_chunk(0, bytes).unwrap();
        }
        StorageGetCapture {
            items: BTreeMap::from([(1, item)]),
            ..Default::default()
        }
    }

    #[test]
    fn range_payload_errors_emit_failed_only_after_validation() {
        for capture in [
            range_capture(None),
            range_capture(Some(&[1])),
            StorageGetCapture {
                error: Some("chunk outside the requested range".into()),
                ..Default::default()
            },
        ] {
            let context = test_operation_context();
            let result = finish_storage_get(
                StorageOperationStream::new(context.clone()),
                0,
                &Mutex::new(capture),
                StorageReadKind::Range,
            );
            assert_eq!(result.unwrap_err().code, "storage_payload_invalid");
            assert_terminal(&context, "failed", None);
        }
    }

    #[test]
    fn poisoned_storage_collector_closes_with_failure() {
        let capture = Mutex::new(StorageGetCapture::default());
        let _ = std::panic::catch_unwind(|| {
            let _guard = capture.lock().unwrap();
            panic!("poison the payload collector");
        });
        let context = test_operation_context();
        let result = finish_storage_get(
            StorageOperationStream::new(context.clone()),
            0,
            &capture,
            StorageReadKind::Range,
        );
        assert_eq!(result.unwrap_err().code, "storage_capture_poisoned");
        assert_terminal(&context, "failed", None);
    }

    #[test]
    fn valid_range_succeeds_and_lore_failure_preserves_its_status() {
        for status in [0, -7] {
            let context = test_operation_context();
            let result = finish_storage_get(
                StorageOperationStream::new(context.clone()),
                status,
                &Mutex::new(range_capture(Some(&[1, 2]))),
                StorageReadKind::Range,
            );
            if status == 0 {
                assert_eq!(result.unwrap()[&1], [1, 2]);
                assert_terminal(&context, "succeeded", Some(0));
            } else {
                assert_eq!(result.unwrap_err().code, "storage_get_failed");
                assert_terminal(&context, "failed", Some(status));
            }
        }
    }

    #[test]
    fn batch_range_items_are_buffered_and_checked_independently() {
        let context = test_operation_context();
        let mut capture = range_capture(Some(&[1, 2]));
        let mut partial = StorageItemCapture::new(4096, 4096, 8192);
        partial.prepare(8192).unwrap();
        partial.write_chunk(4100, b"b").unwrap();
        capture.items.insert(2, partial);
        assert!(capture.item(2).unwrap().write_chunk(8192, b"c").is_err());
        assert!(capture.item(3).is_err());
        let contents = finish_storage_get(
            StorageOperationStream::new(context.clone()),
            0,
            &Mutex::new(capture),
            StorageReadKind::Sample,
        )
        .unwrap();
        assert_eq!(contents, BTreeMap::from([(1, vec![1, 2])]));
        assert_terminal(&context, "succeeded", Some(0));
    }

    #[test]
    fn revision_samples_are_bounded_and_share_reads_only_for_identical_content() {
        let mut files = (0..REVISION_SAMPLE_BATCH_SIZE + 2)
            .map(|index| RevisionTreeFile {
                path: format!("{index:04}"),
                size: 3,
                address: format!("{:064x}", index + 1),
                repository: "a".repeat(32),
            })
            .collect::<Vec<_>>();
        files[1].address = files[0].address.clone();
        files[2].address = files[0].address.clone();
        files[2].repository = "b".repeat(32);
        files[3].size = 0;
        let mut changes = compare_revision_tree_files(&[], &files);
        let mut batches = Vec::new();
        sample_revision_changes(&[], &files, &mut changes, |requests| {
            batches.push(requests.len());
            assert!(requests
                .iter()
                .all(|request| request.item.length == REVISION_LIST_SAMPLE_BYTES));
            Ok(requests
                .into_iter()
                .filter_map(|request| match request.item.id {
                    1 => Some((1, b"abc".to_vec())),
                    3 => Some((3, vec![0, 1, 2])),
                    _ => None,
                })
                .collect())
        })
        .unwrap();
        assert_eq!(batches, [REVISION_SAMPLE_BATCH_SIZE - 2, 2]);
        assert_eq!(
            changes[0].content_classification.kind,
            FileContentKind::Text
        );
        assert_eq!(
            changes[1].content_classification,
            changes[0].content_classification
        );
        assert_eq!(
            changes[2].content_classification.kind,
            FileContentKind::Binary
        );
        assert_eq!(
            changes[3].content_classification.source,
            FileContentClassificationSource::Empty
        );
        assert_eq!(
            changes[4].content_classification,
            FileContentClassification::deferred()
        );
    }

    #[test]
    fn storage_unwind_emits_one_failed_terminal_without_an_invented_status() {
        for status in [0, -7] {
            let context = test_operation_context();
            let result = std::panic::catch_unwind(|| {
                StorageOperationStream::new(context.clone()).finish::<()>(status, || {
                    panic!("payload collection unwound");
                })
            });
            assert!(result.is_err());
            assert_terminal(&context, "failed", (status != 0).then_some(status));
        }
    }
}
