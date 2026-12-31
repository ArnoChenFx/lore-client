//! Lore 适配层的行为、安全边界与真实仓库回归测试。
//!
//! 本模块由原 `lore_adapter.rs` 按职责机械迁移而来。共享 DTO、调度与错误语义仍由
//! 父模块统一管理，避免模块化重构改变现有 IPC 契约或 Lore 调用行为。

use super::*;
use super::{
    auth::display_library_version,
    auth::invalidate_authentication_connections_with,
    composition::{
        build_layer_add_args, build_layer_remove_args, build_link_add_args, build_link_update_args,
    },
    operations::{
        contains_conflict_markers, lore_commit, validate_conflict_resolution_preconditions,
    },
    workspace::{
        lore_ignore_paths, lore_read_revision_text, lore_revision_changes, lore_revision_files,
        lore_stage, lore_stage_move, lore_unstage, lore_workspace_diff, lore_write_patch_file,
        resolve_deleted_ancestor_stage_paths,
    },
};

const ZERO_HASH: &str = "0000000000000000000000000000000000000000000000000000000000000000";

/** 从 Commit 的稳定结构化事件中取得新 Revision，供真实仓库回归测试继续读取不可变树。 */
fn committed_revision(result: &LoreOperationResult) -> String {
    result
        .events
        .iter()
        .find(|event| event["tagName"] == "revisionCommitRevision")
        .and_then(|event| event["data"]["revision"].as_str())
        .expect("The commit event should provide the created revision")
        .to_owned()
}

#[test]
fn native_reader_browses_exact_revisions_and_never_changes_the_worktree() {
    let _scope = test_operation_scope();
    let directory = tempfile::tempdir().unwrap();
    let root = directory.path();
    let folder = root.join("Content");
    fs::create_dir(&folder).unwrap();
    let path = root.to_string_lossy().into_owned();
    let selected = folder.to_string_lossy().into_owned();
    let open = || crate::lore_adapter::test_events::block_on(reader::open(selected.clone(), 100));
    assert_eq!(open().err().unwrap().code, "reader_unmanaged");
    assert!(!root.join(".lore").exists());
    initialize_repository(
        &path,
        "reader-test",
        "Read-only browser",
        "reader-test",
        None,
        false,
        None,
    )
    .unwrap();
    let empty = open().unwrap();
    assert!(empty.entries.is_empty() && empty.head.is_none());
    assert_eq!(
        Path::new(&empty.root).canonicalize().unwrap(),
        root.canonicalize().unwrap()
    );

    // 离线测试仓库没有远端，Lore 禁止写共享标签。只在准备阶段提交两次，验证读取不覆盖工作区。
    let relative = "Content/Scene.ini";
    let commit = |body: &str, title: &str| {
        fs::write(root.join(relative), body).unwrap();
        crate::lore_adapter::test_events::block_on(lore_stage(
            test_operation_context(),
            path.clone(),
            vec![relative.to_owned()],
        ))
        .unwrap();
        committed_revision(
            &crate::lore_adapter::test_events::block_on(lore_commit(
                test_operation_context(),
                path.clone(),
                title.to_owned(),
                None,
            ))
            .unwrap(),
        )
    };
    let first = commit("exposure=1\n", "First exposure");
    let second = commit("exposure=2\n", "Second exposure");
    let branch = open().unwrap().branch;
    fs::write(root.join(relative), "uncommitted\n").unwrap();
    let snapshot = open().unwrap();
    assert_eq!(snapshot.head.as_deref(), Some(second.as_str()));
    assert_eq!(snapshot.anchor.as_deref(), Some(second.as_str()));
    assert!(snapshot
        .branches
        .iter()
        .any(|b| b.current && b.name == branch && b.latest.as_deref() == Some(second.as_str())));
    assert!(snapshot.tags.is_empty());
    assert_eq!(snapshot.entries[0].parent_ids, [first.clone()]);
    assert_eq!(snapshot.entries[1].revision, first);
    let history = crate::lore_adapter::test_events::block_on(reader::history(
        snapshot.root.clone(),
        first.clone(),
        100,
    ))
    .unwrap();
    assert_eq!(history.len(), 1);
    let changes = crate::lore_adapter::test_events::block_on(reader::changes(
        snapshot.root.clone(),
        Some(first.clone()),
        second.clone(),
    ))
    .unwrap();
    assert_eq!(changes.len(), 1);
    assert_eq!(changes[0].path, relative);
    let patch = crate::lore_adapter::test_events::block_on(reader::diff(
        snapshot.root.clone(),
        Some(first.clone()),
        second.clone(),
        relative.into(),
        None,
        None,
        None,
    ))
    .unwrap();
    assert!(patch.patch.contains("-exposure=1") && patch.patch.contains("+exposure=2"));
    assert!(!patch.binary && !patch.patch.contains("uncommitted"));
    let initial = crate::lore_adapter::test_events::block_on(reader::diff(
        snapshot.root.clone(),
        None,
        first,
        relative.into(),
        None,
        None,
        None,
    ))
    .unwrap();
    assert!(initial.patch.contains("+exposure=1"));
    for unsafe_path in ["", "../escape"] {
        let result = crate::lore_adapter::test_events::block_on(reader::diff(
            snapshot.root.clone(),
            None,
            second.clone(),
            unsafe_path.into(),
            None,
            None,
            None,
        ));
        assert_eq!(
            result.err().unwrap().code,
            "invalid_repository_relative_path"
        );
    }
    assert_eq!(
        fs::read_to_string(root.join(relative)).unwrap(),
        "uncommitted\n"
    );
    assert_eq!(open().unwrap().head.as_deref(), Some(second.as_str()));
    release_repository_cache(root).unwrap();
}

#[test]
fn status_omits_uncommitted_copy_removed_between_scans() {
    let _operation_scope = test_operation_scope();
    let source_name = "source-document.txt";
    let target_name = "target-document.txt";
    let unique = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .expect("System time should be later than the Unix epoch")
        .as_nanos();
    let repository_path = std::env::temp_dir().join(format!("lore-client-transient-copy-{unique}"));
    let _cleanup = TemporaryRepository::new(repository_path.clone());
    std::fs::create_dir_all(&repository_path)
        .expect("The temporary test directory should be created");
    let repository_path_string = repository_path.to_string_lossy().into_owned();

    initialize_repository(
        &repository_path_string,
        "transient-copy",
        "Transient copy status regression",
        "lore-client-test",
        None,
        false,
        None,
    )
    .expect("The temporary Lore repository should be initialized");
    std::fs::write(repository_path.join(source_name), "same contents")
        .expect("The committed source file should be created");
    crate::lore_adapter::test_events::block_on(lore_stage(
        test_operation_context(),
        repository_path_string.clone(),
        vec![source_name.to_owned()],
    ))
    .expect("The source file should be staged");
    let baseline_commit = crate::lore_adapter::test_events::block_on(lore_commit(
        test_operation_context(),
        repository_path_string.clone(),
        "Commit source file".to_owned(),
        None,
    ))
    .expect("The source file should be committed");
    let baseline_revision = committed_revision(&baseline_commit);

    let transient_directory = repository_path.join("sda");
    std::fs::create_dir_all(&transient_directory)
        .expect("The transient directory should be created");
    std::fs::copy(
        repository_path.join(source_name),
        transient_directory.join(source_name),
    )
    .expect("The transient copy should be created");
    std::fs::copy(
        repository_path.join(source_name),
        repository_path.join(target_name),
    )
    .expect("The retained copy should be created");
    let first_scan = crate::lore_adapter::test_events::block_on(lore_repository_status(
        test_operation_context(),
        repository_path_string.clone(),
    ))
    .expect("The first working-tree scan should succeed");
    let reported_staged_revision = first_scan
        .events
        .iter()
        .find(|event| {
            event.get("tagName").and_then(Value::as_str) == Some("repositoryStatusRevision")
        })
        .and_then(|event| event.pointer("/data/revisionStaged"))
        .and_then(Value::as_str)
        .expect("Status should report the staged revision identity");
    assert!(
        is_zero_hash(reported_staged_revision),
        "The scan should start without a staged revision: {reported_staged_revision}",
    );
    let state_after_scan = crate::lore_adapter::test_events::block_on(lore_repository_status(
        test_operation_context(),
        repository_path_string.clone(),
    ))
    .expect("Reading repository state after the scan should succeed");
    let persisted_staged_revision = state_after_scan
        .events
        .iter()
        .find(|event| {
            event.get("tagName").and_then(Value::as_str) == Some("repositoryStatusRevision")
        })
        .and_then(|event| event.pointer("/data/revisionStaged"))
        .and_then(Value::as_str)
        .expect("Status should report the persisted staged revision identity");
    assert!(
        is_zero_hash(persisted_staged_revision),
        "A read-only working-tree scan must not persist a staged revision: {persisted_staged_revision}",
    );

    std::fs::remove_dir_all(&transient_directory)
        .expect("The transient directory should be deleted");
    std::fs::remove_file(repository_path.join(source_name))
        .expect("The original source should be deleted");
    let result = crate::lore_adapter::test_events::block_on(lore_repository_status(
        test_operation_context(),
        repository_path_string.clone(),
    ))
    .expect("The second working-tree scan should succeed");
    let status_files = result
        .events
        .iter()
        .filter(|event| {
            event.get("tagName").and_then(Value::as_str) == Some("repositoryStatusFile")
                && event.pointer("/data/type").and_then(Value::as_str) == Some("file")
        })
        .cloned()
        .collect::<Vec<_>>();
    assert_eq!(
        status_files.len(),
        1,
        "Status must omit a transient copy that never belonged to the committed revision: {status_files:?}",
    );
    assert_eq!(status_files[0]["data"]["path"], target_name);
    assert_eq!(status_files[0]["data"]["action"], "move");
    assert_eq!(status_files[0]["data"]["fromPath"], source_name);
    crate::lore_adapter::test_events::block_on(lore_stage_move(
        test_operation_context(),
        repository_path_string.clone(),
        source_name.to_owned(),
        target_name.to_owned(),
    ))
    .expect("The move should be staged through the native move operation");
    let staged_result = crate::lore_adapter::test_events::block_on(lore_repository_status(
        test_operation_context(),
        repository_path_string.clone(),
    ))
    .expect("Status after staging the move should succeed");
    let staged_status_files = staged_result
        .events
        .iter()
        .filter(|event| {
            event.get("tagName").and_then(Value::as_str) == Some("repositoryStatusFile")
                && event.pointer("/data/type").and_then(Value::as_str) == Some("file")
        })
        .collect::<Vec<_>>();
    assert_eq!(
        staged_status_files.len(),
        1,
        "Staging both sides must retain one atomic move: {staged_status_files:?}",
    );
    assert_eq!(staged_status_files[0]["data"]["path"], target_name);
    assert_eq!(staged_status_files[0]["data"]["action"], "move");
    assert_eq!(staged_status_files[0]["data"]["fromPath"], source_name);
    assert_eq!(staged_status_files[0]["data"]["flagStaged"], true);

    /*
     * 复现真实 UI 中“旧版本先把目标单独暂存，随后扫描两个临时副本，再删除目录并
     * 重新暂存 Move”的历史状态。固定 Lore 可能把已消失副本继续报告为 Add；最终
     * Status 必须仍只保留工作区真实存在的原子移动。
     */
    crate::lore_adapter::test_events::block_on(lore_unstage(
        test_operation_context(),
        repository_path_string.clone(),
        vec![source_name.to_owned(), target_name.to_owned()],
    ))
    .expect("The move should be unstaged before reproducing stale additions");
    for directory_name in ["sda", "sdd"] {
        let directory = repository_path.join(directory_name);
        std::fs::create_dir_all(&directory)
            .expect("The transient copy directory should be created");
        std::fs::copy(
            repository_path.join(target_name),
            directory.join("transient-copy.txt"),
        )
        .expect("The transient workspace copy should be created");
    }
    /*
     * 用旧客户端的写入式 Status 主动制造受污染 staged anchor，验证升级后不仅新扫描
     * 无副作用，显式 Stage/Commit 也不会把旧 dirty-only 目录带进新 Revision。
     */
    let legacy_globals = global_args(&repository_path_string)
        .expect("The legacy status simulation should build repository globals");
    let legacy_scan = run_operation(
        "repository.status.legacy-write-simulation",
        move |callback| {
            lore::runtime().block_on(lore::repository::status(
                legacy_globals,
                LoreRepositoryStatusArgs {
                    staged: 1,
                    scan: 1,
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
    )
    .expect("The legacy write-style status simulation should succeed");
    assert_eq!(legacy_scan.status, 0);
    let legacy_persisted_state = crate::lore_adapter::test_events::block_on(
        lore_repository_status(test_operation_context(), repository_path_string.clone()),
    )
    .expect("The persisted legacy staged anchor should be readable");
    assert!(
        legacy_persisted_state
            .events
            .iter()
            .find(|event| event["tagName"] == "repositoryStatusRevision")
            .and_then(|event| event["data"]["revisionStaged"].as_str())
            .is_some_and(|revision| !is_zero_hash(revision)),
        "The regression setup must persist the legacy dirty-only staged anchor",
    );
    for directory_name in ["sda", "sdd"] {
        std::fs::remove_dir_all(repository_path.join(directory_name))
            .expect("The transient copy directory should be deleted");
    }
    crate::lore_adapter::test_events::block_on(lore_stage_move(
        test_operation_context(),
        repository_path_string.clone(),
        source_name.to_owned(),
        target_name.to_owned(),
    ))
    .expect("The exact move should be staged after deleting transient copies");
    let final_result = crate::lore_adapter::test_events::block_on(lore_repository_status(
        test_operation_context(),
        repository_path_string.clone(),
    ))
    .expect("Final status should succeed after removing transient additions");
    let final_status_files = final_result
        .events
        .iter()
        .filter(|event| {
            event.get("tagName").and_then(Value::as_str) == Some("repositoryStatusFile")
                && event.pointer("/data/type").and_then(Value::as_str) == Some("file")
        })
        .collect::<Vec<_>>();
    assert_eq!(
        final_status_files.len(),
        1,
        "Missing transient additions must not reappear after staging the move: {final_status_files:?}",
    );
    assert_eq!(final_status_files[0]["data"]["action"], "move");
    assert_eq!(final_status_files[0]["data"]["flagStaged"], true);

    let move_commit = crate::lore_adapter::test_events::block_on(lore_commit(
        test_operation_context(),
        repository_path_string.clone(),
        "Commit retained move".to_owned(),
        None,
    ))
    .expect("The staged move should commit successfully");
    let move_revision = committed_revision(&move_commit);
    let revision_changes = crate::lore_adapter::test_events::block_on(lore_revision_changes(
        test_operation_context(),
        repository_path_string.clone(),
        Some(baseline_revision),
        move_revision,
    ))
    .expect("The immutable revision changes should be readable");
    assert_eq!(
        revision_changes.len(),
        1,
        "Only the explicitly staged move may enter revision history: {revision_changes:?}",
    );
    assert_eq!(revision_changes[0].action, "move");
    assert_eq!(
        revision_changes[0].source_path.as_deref(),
        Some(source_name)
    );
    assert_eq!(revision_changes[0].path, target_name);
    assert!(
        revision_changes
            .iter()
            .all(|change| !change.path.starts_with("sda/") && !change.path.starts_with("sdd/")),
        "Transient directories must never appear in immutable revision history: {revision_changes:?}",
    );
    release_repository_cache(&repository_path)
        .expect("The cached repository context should be released before cleanup");
}

#[test]
fn commit_includes_only_explicitly_staged_files_after_read_only_scan() {
    let _operation_scope = test_operation_scope();
    let unique = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .expect("System time should be later than the Unix epoch")
        .as_nanos();
    let repository_path =
        std::env::temp_dir().join(format!("lore-client-stage-isolation-{unique}"));
    let _cleanup = TemporaryRepository::new(repository_path.clone());
    std::fs::create_dir_all(&repository_path)
        .expect("The temporary test directory should be created");
    let repository_path_string = repository_path.to_string_lossy().into_owned();

    initialize_repository(
        &repository_path_string,
        "stage-isolation",
        "Explicit stage isolation regression",
        "lore-client-test",
        None,
        false,
        None,
    )
    .expect("The temporary Lore repository should be initialized");
    std::fs::write(repository_path.join("staged.txt"), "included")
        .expect("The explicitly staged file should be created");
    std::fs::write(repository_path.join("working-only.txt"), "excluded")
        .expect("The working-tree-only file should be created");

    let scan = crate::lore_adapter::test_events::block_on(lore_repository_status(
        test_operation_context(),
        repository_path_string.clone(),
    ))
    .expect("The read-only working-tree scan should succeed");
    assert_eq!(
        scan.events
            .iter()
            .filter(|event| event["tagName"] == "repositoryStatusFile")
            .count(),
        2,
        "The read-only snapshot should display both working-tree files",
    );
    crate::lore_adapter::test_events::block_on(lore_stage(
        test_operation_context(),
        repository_path_string.clone(),
        vec!["staged.txt".to_owned()],
    ))
    .expect("The selected file should be staged");
    std::fs::write(repository_path.join("staged.txt"), "working edit")
        .expect("The staged file should be edited again in the working tree");
    let staged_status = crate::lore_adapter::test_events::block_on(lore_repository_status(
        test_operation_context(),
        repository_path_string.clone(),
    ))
    .expect("The read-only status after editing a staged path should succeed");
    let staged_path_events = staged_status
        .events
        .iter()
        .filter(|event| {
            event["tagName"] == "repositoryStatusFile" && event["data"]["path"] == "staged.txt"
        })
        .collect::<Vec<_>>();
    assert_eq!(
        staged_path_events.len(),
        1,
        "Lore Stage tracks path membership, so the selected path remains one staged change: {staged_path_events:?}",
    );
    assert_eq!(staged_path_events[0]["data"]["flagStaged"], true);
    let commit = crate::lore_adapter::test_events::block_on(lore_commit(
        test_operation_context(),
        repository_path_string.clone(),
        "Commit selected file".to_owned(),
        None,
    ))
    .expect("The explicitly staged file should commit successfully");
    let revision = committed_revision(&commit);
    let committed_paths = collect_revision_tree_files(&repository_path_string, &revision)
        .expect("The committed immutable tree should be readable")
        .into_iter()
        .map(|file| file.path)
        .collect::<Vec<_>>();
    assert_eq!(
        committed_paths,
        vec!["staged.txt"],
        "A read-only scan must not make the working-tree-only file committable",
    );
    let committed_diff = build_initial_revision_diff(
        &repository_path_string,
        &revision,
        &["staged.txt".to_owned()],
        3,
    )
    .expect("The committed file content should be readable from the immutable revision");
    let committed_patch = committed_diff
        .events
        .iter()
        .find(|event| event["tagName"] == "fileDiff" && event["data"]["path"] == "staged.txt")
        .and_then(|event| event["data"]["patch"].as_str())
        .expect("The initial revision should include a text patch");
    assert!(
        committed_patch.contains("+working edit"),
        "Lore Stage includes the path, and Commit records its latest working content: {committed_patch:?}",
    );
    assert!(
        !committed_patch.contains("working-only"),
        "An unselected working-tree path must remain outside the immutable revision: {committed_patch:?}",
    );

    release_repository_cache(&repository_path)
        .expect("The cached repository context should be released before cleanup");
}

#[test]
fn revision_asset_preview_falls_back_to_full_read_when_range_parse_fails() {
    let _operation_scope = test_operation_scope();
    let unique = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .expect("System time should be later than the Unix epoch")
        .as_nanos();
    let repository_path =
        std::env::temp_dir().join(format!("lore-client-preview-fallback-{unique}"));
    let _cleanup = TemporaryRepository::new(repository_path.clone());
    std::fs::create_dir_all(&repository_path)
        .expect("The temporary test directory should be created");
    let repository_path_string = repository_path.to_string_lossy().into_owned();

    initialize_repository(
        &repository_path_string,
        "preview-fallback",
        "Range preview fallback regression",
        "lore-client-test",
        None,
        false,
        None,
    )
    .expect("The temporary Lore repository should be initialized");
    std::fs::create_dir_all(repository_path.join("Assets"))
        .expect("The asset directory should be created");
    // 扩展名进入资产缩略图白名单，但内容不是有效 UE 包：区间缩略图解析必然失败。
    std::fs::write(
        repository_path.join("Assets/T_Invalid.uasset"),
        "not a real unreal package",
    )
    .expect("The invalid asset file should be created");
    crate::lore_adapter::test_events::block_on(lore_stage(
        test_operation_context(),
        repository_path_string.clone(),
        vec!["Assets/T_Invalid.uasset".to_owned()],
    ))
    .expect("The invalid asset should be staged");
    let commit = crate::lore_adapter::test_events::block_on(lore_commit(
        test_operation_context(),
        repository_path_string.clone(),
        "Commit invalid asset".to_owned(),
        None,
    ))
    .expect("The staged file should commit successfully");
    let revision = committed_revision(&commit);
    // 0.01 MiB 上限让该文件保持在完整正文预算内，回退整读不被大小校验拦截。
    let preview_limit =
        binary_preview_limit_bytes(0.01).expect("The fractional preview limit should be valid");

    let preview = build_file_preview(
        &repository_path_string,
        "Assets/T_Invalid.uasset",
        Some(&revision),
        false,
        preview_limit,
    )
    .expect("A failed range thumbnail read must fall back to the full read preview");

    // 区间路径失败后回退整读：完整解析同样不识别该内容，因此返回无缩略图、无
    // 结构化元数据的可用预览，而不是把区间失败误报为 TooLarge 或硬错误。
    assert!(preview.data.is_empty());
    assert!(preview.structured_preview.is_none());
    assert_eq!(
        preview.content_state,
        LoreFilePreviewContentState::Available
    );
    assert_eq!(preview.size, 25);

    let oversized = build_file_preview(
        &repository_path_string,
        "Assets/T_Invalid.uasset",
        Some(&revision),
        false,
        1,
    )
    .expect("An oversized file with invalid asset content can still use the size fallback");
    assert_eq!(
        oversized.content_state,
        LoreFilePreviewContentState::TooLarge
    );

    // 使用真实 Store 请求不存在的合法内容地址：解析器会将该 I/O 错误包装为
    // invalid_asset，适配层必须取回原始错误，且超限时不能把它当成 TooLarge 成功。
    let mut missing_file = collect_revision_tree_files(&repository_path_string, &revision)
        .unwrap()
        .pop()
        .unwrap();
    let replacement = if missing_file.address.starts_with('a') {
        "b"
    } else {
        "a"
    };
    missing_file.address.replace_range(..1, replacement);
    let interval = build_revision_large_asset_preview(
        &repository_path_string,
        &missing_file,
        Path::new("Assets/T_Invalid.uasset"),
        missing_file.path.clone(),
    );
    let error = resolve_revision_asset_preview(
        interval,
        missing_file.size,
        1,
        || panic!("A missing Store object is not a successful TooLarge preview"),
        || panic!("The full read must never exceed the size budget"),
    )
    .unwrap_err();
    assert_eq!(error.code, "storage_get_failed");

    release_repository_cache(&repository_path)
        .expect("The cached repository context should be released before cleanup");
}

#[test]
fn structural_status_does_not_guess_an_ambiguous_move_source() {
    let baseline_files = vec![
        RevisionTreeFile {
            path: "first.txt".to_owned(),
            size: 13,
            address: format!("{}-context", "a".repeat(64)),
            repository: "repository".to_owned(),
        },
        RevisionTreeFile {
            path: "second.txt".to_owned(),
            size: 13,
            address: format!("{}-context", "a".repeat(64)),
            repository: "repository".to_owned(),
        },
    ];
    let mut events = vec![
        serde_json::json!({
            "tagName": "repositoryStatusFile",
            "data": { "path": "target.txt", "type": "file", "action": "add", "size": 13 }
        }),
        serde_json::json!({
            "tagName": "repositoryStatusFile",
            "data": { "path": "first.txt", "type": "file", "action": "delete", "size": 0 }
        }),
        serde_json::json!({
            "tagName": "repositoryStatusFile",
            "data": { "path": "second.txt", "type": "file", "action": "delete", "size": 0 }
        }),
    ];
    let workspace_hashes = BTreeMap::from([("target.txt".to_owned(), "a".repeat(64))]);

    rewrite_unstaged_structural_status_events(
        &mut events,
        &baseline_files,
        &workspace_hashes,
        &BTreeSet::new(),
    );

    assert_eq!(events.len(), 3);
    assert_eq!(events[0]["data"]["action"], "add");
    assert_eq!(events[0]["data"]["fromPath"], Value::Null);
}

#[test]
fn structural_status_preserves_real_staged_changes() {
    let staged_event = serde_json::json!({
        "tagName": "repositoryStatusFile",
        "data": {
            "path": "staged.txt",
            "type": "file",
            "action": "delete",
            "flagStaged": true,
            "flagConflict": false
        }
    });
    let result = LoreOperationResult {
        request_id: test_operation_context().request_id,
        workspace_key: None,
        operation: "repository.status",
        status: 0,
        duration_ms: 0,
        events: vec![staged_event.clone()],
    };

    let normalized = normalize_unstaged_structural_status("missing-repository", result);

    assert_eq!(normalized.events, vec![staged_event]);
}

#[test]
fn staged_directory_delete_exposes_nested_files_and_allows_individual_unstage() {
    use crate::lore_adapter::test_events::block_on;
    let _scope = test_operation_scope();
    let root = tempfile::tempdir().unwrap();
    let repo = root.path().join("repo");
    std::fs::create_dir(&repo).unwrap();
    let path = repo.to_string_lossy().into_owned();
    initialize_repository(&path, "nested-delete", "", "tester", None, false, None).unwrap();
    std::fs::create_dir_all(repo.join("Assets/Art/Light")).unwrap();
    let files = ["Assets/a.txt", "Assets/Art/b.txt", "Assets/Art/Light/c.txt"];
    for file in files {
        std::fs::write(repo.join(file), file).unwrap();
    }
    std::fs::write(repo.join("README.md"), "unchanged").unwrap();
    let stage_all = || {
        assert_eq!(
            block_on(lore_stage(test_operation_context(), path.clone(), vec![]))
                .unwrap()
                .status,
            0
        )
    };
    stage_all();
    assert_eq!(
        block_on(lore_commit(
            test_operation_context(),
            path.clone(),
            "Initial".into(),
            None
        ))
        .unwrap()
        .status,
        0
    );
    std::fs::rename(repo.join("Assets"), root.path().join("removed")).unwrap();
    stage_all();
    let staged = || {
        let status = block_on(lore_repository_status(
            test_operation_context(),
            path.clone(),
        ))
        .unwrap();
        assert_eq!(status.status, 0);
        status
            .events
            .into_iter()
            .filter(|e| {
                e["tagName"] == "repositoryStatusFile"
                    && e["data"]["flagStaged"] == true
                    && e["data"]["action"] == "delete"
                    && e["data"]["type"] == "file"
            })
            .map(|e| e["data"]["path"].as_str().unwrap().to_owned())
            .collect::<BTreeSet<_>>()
    };
    assert_eq!(staged(), files.map(String::from).into());
    let result = block_on(super::workspace::lore_unstage(
        test_operation_context(),
        path.clone(),
        vec![files[1].into()],
    ))
    .unwrap();
    assert_eq!(result.status, 0, "{:?}", result.events);
    assert_eq!(staged(), [files[0].to_owned(), files[2].to_owned()].into());
}

#[test]
fn staged_directory_delete_is_replaced_by_its_deleted_files() {
    let status_event = |path: &str, node_type: &str, action: &str, staged: bool| {
        serde_json::json!({
            "tagName": "repositoryStatusFile",
            "data": { "path": path, "type": node_type, "action": action, "flagStaged": staged }
        })
    };
    let result = LoreOperationResult {
        request_id: test_operation_context().request_id,
        workspace_key: None,
        operation: "repository.status",
        status: 0,
        duration_ms: 0,
        events: vec![
            status_event("Source/A.cpp", "file", "modify", true),
            status_event("Source/Command", "directory", "delete", true),
            status_event("Source/Empty", "directory", "delete", true),
        ],
    };
    let directories = vec!["Source/Command".to_owned(), "Source/Empty".to_owned()];
    let expanded_events = vec![
        status_event("Source/Command/Relay.cpp", "file", "delete", true),
        status_event("Source/Command/Relay.h", "file", "delete", true),
        status_event("Source/CommandList.cpp", "file", "delete", true),
        status_event("Source/Command/Unstaged.cpp", "file", "delete", false),
    ];

    let merged = merge_staged_directory_deletes(result, &directories, expanded_events);

    assert_eq!(
        merged.events,
        vec![
            status_event("Source/A.cpp", "file", "modify", true),
            status_event("Source/Command/Relay.cpp", "file", "delete", true),
            status_event("Source/Command/Relay.h", "file", "delete", true),
            status_event("Source/Empty", "directory", "delete", true),
        ]
    );
}

#[test]
fn resolve_deleted_ancestor_stage_paths_promotes_only_fully_covered_deleted_directories() {
    let status_event = |path: &str, node_type: &str, action: &str, staged: bool| {
        serde_json::json!({
            "tagName": "repositoryStatusFile",
            "data": { "path": path, "type": node_type, "action": action, "flagStaged": staged }
        })
    };

    // 全部叶子删除都被覆盖时，提升到最高层缺失祖先并保留无关路径。
    let absent: BTreeSet<String> = ["Parent".to_owned(), "Parent/Child".to_owned()].into();
    let events = vec![
        status_event("Parent", "directory", "delete", false),
        status_event("Parent/Child", "directory", "delete", false),
        status_event("Parent/Child/a.txt", "file", "delete", false),
        status_event("Parent/Child/b.txt", "file", "delete", false),
    ];
    let baseline = vec![
        ("Parent/Child/a.txt".to_owned(), 1u64),
        ("Parent/Child/b.txt".to_owned(), 1u64),
    ];
    let promoted = resolve_deleted_ancestor_stage_paths(
        vec![
            "README.md".to_owned(),
            "Parent/Child/a.txt".to_owned(),
            "Parent/Child/b.txt".to_owned(),
        ],
        &absent,
        &events,
        &baseline,
    );
    assert_eq!(promoted, vec!["README.md".to_owned(), "Parent".to_owned()]);

    // 存在未覆盖的同级删除目录或文件时，只提升已完全覆盖的子目录。
    let sibling_events = vec![
        status_event("Parent", "directory", "delete", false),
        status_event("Parent/Child", "directory", "delete", false),
        status_event("Parent/Child/a.txt", "file", "delete", false),
        status_event("Parent/Binaries", "directory", "delete", false),
        status_event("Parent/Binaries/Win64", "directory", "delete", false),
    ];
    let partial = resolve_deleted_ancestor_stage_paths(
        vec!["Parent/Child/a.txt".to_owned()],
        &absent,
        &sibling_events,
        &[("Parent/Child/a.txt".to_owned(), 1u64)],
    );
    assert_eq!(partial, vec!["Parent/Child".to_owned()]);

    // 基线树存在被 View 排除的隐藏文件或 Link 时，不得提升其所在目录。
    let hidden_baseline = vec![
        ("Parent/Child/a.txt".to_owned(), 1u64),
        ("Parent/Child/excluded.target".to_owned(), 1u64),
    ];
    let guarded = resolve_deleted_ancestor_stage_paths(
        vec!["Parent/Child/a.txt".to_owned()],
        &absent,
        &[
            status_event("Parent", "directory", "delete", false),
            status_event("Parent/Child", "directory", "delete", false),
            status_event("Parent/Child/a.txt", "file", "delete", false),
        ],
        &hidden_baseline,
    );
    assert_eq!(guarded, vec!["Parent/Child/a.txt".to_owned()]);

    // 子树内存在已暂存 Add（非 Delete）时拒绝提升，避免误清未提交新增。
    let staged_add_events = vec![
        status_event("Fresh/Sub", "directory", "add", true),
        status_event("Fresh/Sub/new.txt", "file", "add", true),
    ];
    let fresh_absent: BTreeSet<String> = ["Fresh".to_owned(), "Fresh/Sub".to_owned()].into();
    let untouched = resolve_deleted_ancestor_stage_paths(
        vec!["Fresh/Sub/new.txt".to_owned()],
        &fresh_absent,
        &staged_add_events,
        &[],
    );
    assert_eq!(untouched, vec!["Fresh/Sub/new.txt".to_owned()]);

    // 存在冲突时保持原路径不变。
    let conflict_events = vec![serde_json::json!({
        "tagName": "repositoryStatusFile",
        "data": {
            "path": "Parent/Child/a.txt",
            "type": "file",
            "action": "delete",
            "flagStaged": false,
            "flagConflict": true
        }
    })];
    let conflict_result = resolve_deleted_ancestor_stage_paths(
        vec!["Parent/Child/a.txt".to_owned()],
        &absent,
        &conflict_events,
        &[("Parent/Child/a.txt".to_owned(), 1u64)],
    );
    assert_eq!(conflict_result, vec!["Parent/Child/a.txt".to_owned()]);
}

#[test]
fn staging_deleted_files_under_view_deletes_empty_parent_directories_in_one_commit() {
    use crate::lore_adapter::test_events::block_on;
    let _scope = test_operation_scope();
    let root = tempfile::tempdir().unwrap();
    let repo = root.path().join("repo");
    std::fs::create_dir(&repo).unwrap();
    let path = repo.to_string_lossy().into_owned();
    initialize_repository(&path, "view-dir-delete", "", "tester", None, false, None).unwrap();

    std::fs::create_dir_all(repo.join("Parent/Child")).unwrap();
    std::fs::write(repo.join("Parent/Child/a.txt"), "a").unwrap();
    std::fs::write(repo.join("Parent/Child/b.txt"), "b").unwrap();
    std::fs::create_dir_all(repo.join("Sequential/Sub")).unwrap();
    std::fs::write(repo.join("Sequential/Sub/one.txt"), "1").unwrap();
    std::fs::write(repo.join("Sequential/Sub/two.txt"), "2").unwrap();
    assert_eq!(
        block_on(lore_stage(test_operation_context(), path.clone(), vec![]))
            .unwrap()
            .status,
        0
    );
    assert_eq!(
        block_on(lore_commit(
            test_operation_context(),
            path.clone(),
            "Initial".into(),
            None
        ))
        .unwrap()
        .status,
        0
    );

    // 模拟含通配排除规则的 Selective Sync View，促使 Lore 仅按显式 Stage 删除目录。
    std::fs::write(
        repo.join(".lore/view"),
        "*.target\n**/Binaries/Win64/UnrealEditor*\n",
    )
    .unwrap();
    std::fs::remove_dir_all(repo.join("Parent")).unwrap();
    std::fs::remove_dir_all(repo.join("Sequential")).unwrap();

    // 批量暂存某目录下的全部删除文件。
    assert_eq!(
        block_on(lore_stage(
            test_operation_context(),
            path.clone(),
            vec![
                "Parent/Child/a.txt".to_owned(),
                "Parent/Child/b.txt".to_owned(),
            ],
        ))
        .unwrap()
        .status,
        0
    );

    // 逐个暂存另一个目录下的删除文件：先暂存一个文件时，另一个文件仍保持未暂存。
    assert_eq!(
        block_on(lore_stage(
            test_operation_context(),
            path.clone(),
            vec!["Sequential/Sub/one.txt".to_owned()],
        ))
        .unwrap()
        .status,
        0
    );
    let mid_status = block_on(lore_repository_status(
        test_operation_context(),
        path.clone(),
    ))
    .unwrap();
    assert!(mid_status.events.iter().any(|event| {
        event["tagName"] == "repositoryStatusFile"
            && event["data"]["path"] == "Sequential/Sub/two.txt"
            && event["data"]["flagStaged"] == false
    }));

    // 暂存最后一个文件时，缺失祖先目录应随之提升并一并提交删除。
    assert_eq!(
        block_on(lore_stage(
            test_operation_context(),
            path.clone(),
            vec!["Sequential/Sub/two.txt".to_owned()],
        ))
        .unwrap()
        .status,
        0
    );
    assert_eq!(
        block_on(lore_commit(
            test_operation_context(),
            path.clone(),
            "Delete both directory trees".into(),
            None
        ))
        .unwrap()
        .status,
        0
    );

    let after_commit = block_on(lore_repository_status(
        test_operation_context(),
        path.clone(),
    ))
    .unwrap();
    let remaining_changes = after_commit
        .events
        .iter()
        .filter(|event| event["tagName"] == "repositoryStatusFile")
        .collect::<Vec<_>>();
    assert!(
        remaining_changes.is_empty(),
        "No deleted folders should remain unstaged after committing all deleted files: {remaining_changes:?}"
    );
}

#[test]
fn staging_deleted_files_with_uncovered_sibling_keeps_parent_directory_unstaged() {
    use crate::lore_adapter::test_events::block_on;
    let _scope = test_operation_scope();
    let root = tempfile::tempdir().unwrap();
    let repo = root.path().join("repo");
    std::fs::create_dir(&repo).unwrap();
    let path = repo.to_string_lossy().into_owned();
    initialize_repository(&path, "sibling-dir-delete", "", "tester", None, false, None).unwrap();

    std::fs::create_dir_all(repo.join("Parent/Child")).unwrap();
    std::fs::create_dir_all(repo.join("Parent/Other")).unwrap();
    std::fs::write(repo.join("Parent/Child/a.txt"), "a").unwrap();
    std::fs::write(repo.join("Parent/Other/x.txt"), "x").unwrap();
    assert_eq!(
        block_on(lore_stage(test_operation_context(), path.clone(), vec![]))
            .unwrap()
            .status,
        0
    );
    assert_eq!(
        block_on(lore_commit(
            test_operation_context(),
            path.clone(),
            "Initial".into(),
            None
        ))
        .unwrap()
        .status,
        0
    );

    std::fs::write(repo.join(".lore/view"), "*.target\n").unwrap();
    std::fs::remove_dir_all(repo.join("Parent")).unwrap();

    assert_eq!(
        block_on(lore_stage(
            test_operation_context(),
            path.clone(),
            vec!["Parent/Child/a.txt".to_owned()],
        ))
        .unwrap()
        .status,
        0
    );
    let mid_status = block_on(lore_repository_status(
        test_operation_context(),
        path.clone(),
    ))
    .unwrap();
    assert!(mid_status.events.iter().any(|event| {
        event["tagName"] == "repositoryStatusFile"
            && event["data"]["path"] == "Parent/Other/x.txt"
            && event["data"]["flagStaged"] == false
    }));

    assert_eq!(
        block_on(lore_stage(
            test_operation_context(),
            path.clone(),
            vec!["Parent/Other/x.txt".to_owned()],
        ))
        .unwrap()
        .status,
        0
    );
    assert_eq!(
        block_on(lore_commit(
            test_operation_context(),
            path.clone(),
            "Delete Parent completely".into(),
            None
        ))
        .unwrap()
        .status,
        0
    );

    let after_commit = block_on(lore_repository_status(
        test_operation_context(),
        path.clone(),
    ))
    .unwrap();
    let remaining_changes = after_commit
        .events
        .iter()
        .filter(|event| event["tagName"] == "repositoryStatusFile")
        .collect::<Vec<_>>();
    assert!(
        remaining_changes.is_empty(),
        "Parent should be deleted once all sibling deletions are staged: {remaining_changes:?}"
    );
}

#[test]
fn staging_move_out_of_deleted_directory_under_view_deletes_empty_ancestors_in_one_commit() {
    use crate::lore_adapter::test_events::block_on;
    let _scope = test_operation_scope();
    let root = tempfile::tempdir().unwrap();
    let repo = root.path().join("repo");
    std::fs::create_dir(&repo).unwrap();
    let path = repo.to_string_lossy().into_owned();
    initialize_repository(&path, "move-dir-delete", "", "tester", None, false, None).unwrap();

    std::fs::create_dir_all(repo.join("Parent/Child")).unwrap();
    std::fs::write(repo.join("Parent/Child/a.txt"), "move-content").unwrap();
    std::fs::create_dir_all(repo.join("Moved")).unwrap();
    std::fs::write(repo.join("Moved/existing.txt"), "keep").unwrap();
    assert_eq!(
        block_on(lore_stage(test_operation_context(), path.clone(), vec![]))
            .unwrap()
            .status,
        0
    );
    assert_eq!(
        block_on(lore_commit(
            test_operation_context(),
            path.clone(),
            "Initial".into(),
            None
        ))
        .unwrap()
        .status,
        0
    );

    std::fs::write(repo.join(".lore/view"), "*.target\n").unwrap();
    std::fs::rename(repo.join("Parent/Child/a.txt"), repo.join("Moved/a.txt")).unwrap();
    std::fs::remove_dir_all(repo.join("Parent")).unwrap();

    assert_eq!(
        block_on(lore_stage_move(
            test_operation_context(),
            path.clone(),
            "Parent/Child/a.txt".to_owned(),
            "Moved/a.txt".to_owned(),
        ))
        .unwrap()
        .status,
        0
    );
    let staged_status = block_on(lore_repository_status(
        test_operation_context(),
        path.clone(),
    ))
    .unwrap();
    assert!(
        staged_status.events.iter().any(|event| {
            event["tagName"] == "repositoryStatusFile"
                && event["data"]["path"] == "Moved/a.txt"
                && event["data"]["action"] == "move"
                && event["data"]["fromPath"] == "Parent/Child/a.txt"
                && event["data"]["flagStaged"] == true
        }),
        "The atomic move must remain staged after cleaning up the empty source folders: {:?}",
        staged_status.events
    );
    assert!(
        staged_status.events.iter().any(|event| {
            event["tagName"] == "repositoryStatusFile"
                && event["data"]["path"] == "Parent/Child"
                && event["data"]["type"] == "directory"
                && event["data"]["action"] == "delete"
                && event["data"]["flagStaged"] == true
        }),
        "The emptied deleted source directory should appear in staged status: {:?}",
        staged_status.events
    );

    assert_eq!(
        block_on(lore_commit(
            test_operation_context(),
            path.clone(),
            "Move file and drop empty source directories".into(),
            None
        ))
        .unwrap()
        .status,
        0
    );
    let after_commit = block_on(lore_repository_status(
        test_operation_context(),
        path.clone(),
    ))
    .unwrap();
    let remaining_changes = after_commit
        .events
        .iter()
        .filter(|event| event["tagName"] == "repositoryStatusFile")
        .collect::<Vec<_>>();
    assert!(
        remaining_changes.is_empty(),
        "Empty deleted source directories should not remain unstaged after committing a move: {remaining_changes:?}"
    );
}

#[test]
fn staging_deleted_files_under_view_preserves_view_excluded_siblings_in_parent_directory() {
    use crate::lore_adapter::test_events::block_on;
    let _scope = test_operation_scope();
    let root = tempfile::tempdir().unwrap();
    let repo = root.path().join("repo");
    std::fs::create_dir(&repo).unwrap();
    let path = repo.to_string_lossy().into_owned();
    initialize_repository(
        &path,
        "view-excluded-preserve",
        "",
        "tester",
        None,
        false,
        None,
    )
    .unwrap();

    std::fs::create_dir_all(repo.join("Parent/Child")).unwrap();
    std::fs::create_dir_all(repo.join("Parent/Binaries")).unwrap();
    std::fs::write(repo.join("Parent/Child/visible.txt"), "visible").unwrap();
    std::fs::write(
        repo.join("Parent/Binaries/hidden.target"),
        "excluded-payload",
    )
    .unwrap();
    std::fs::write(
        repo.join("Parent/Child/also_hidden.target"),
        "excluded-child",
    )
    .unwrap();
    assert_eq!(
        block_on(lore_stage(test_operation_context(), path.clone(), vec![]))
            .unwrap()
            .status,
        0
    );
    assert_eq!(
        block_on(lore_commit(
            test_operation_context(),
            path.clone(),
            "Initial".into(),
            None
        ))
        .unwrap()
        .status,
        0
    );

    // 写入 View 规则排除 *.target 与 **/Binaries/**，随后删除本地可见目录树。
    std::fs::write(repo.join(".lore/view"), "*.target\n**/Binaries/**\n").unwrap();
    std::fs::remove_dir_all(repo.join("Parent")).unwrap();

    assert_eq!(
        block_on(lore_stage(
            test_operation_context(),
            path.clone(),
            vec!["Parent/Child/visible.txt".to_owned()],
        ))
        .unwrap()
        .status,
        0
    );
    let commit = block_on(lore_commit(
        test_operation_context(),
        path.clone(),
        "Delete visible file under view".into(),
        None,
    ))
    .unwrap();
    assert_eq!(commit.status, 0);
    let new_rev = committed_revision(&commit);
    let tree = block_on(lore_revision_files(
        test_operation_context(),
        path.clone(),
        new_rev,
    ))
    .unwrap();
    let committed_paths = tree
        .into_iter()
        .map(|file| file.path)
        .collect::<BTreeSet<_>>();
    assert!(
        !committed_paths.contains("Parent/Child/visible.txt"),
        "Deleted visible file must be removed: {committed_paths:?}"
    );
    assert!(
        committed_paths.contains("Parent/Binaries/hidden.target"),
        "View-excluded sibling file must NOT be deleted when staging a visible sibling: {committed_paths:?}"
    );
    assert!(
        committed_paths.contains("Parent/Child/also_hidden.target"),
        "View-excluded file in the same directory must NOT be deleted: {committed_paths:?}"
    );

    // 同样验证 lore_stage_move：把同目录的可见文件移走并删空本地父目录时，不得误删被 View 排除的同级文件。
    std::fs::create_dir_all(repo.join("MoveSrc/Inner")).unwrap();
    std::fs::create_dir_all(repo.join("MoveDst")).unwrap();
    std::fs::write(repo.join("MoveSrc/Inner/moved.txt"), "payload").unwrap();
    std::fs::write(repo.join("MoveSrc/Inner/secret.target"), "excluded").unwrap();
    std::fs::write(repo.join("MoveDst/keep.txt"), "keep").unwrap();
    std::fs::remove_file(repo.join(".lore/view")).unwrap();
    assert_eq!(
        block_on(lore_stage(test_operation_context(), path.clone(), vec![]))
            .unwrap()
            .status,
        0
    );
    assert_eq!(
        block_on(lore_commit(
            test_operation_context(),
            path.clone(),
            "Add MoveSrc files".into(),
            None
        ))
        .unwrap()
        .status,
        0
    );
    std::fs::write(repo.join(".lore/view"), "*.target\n").unwrap();
    std::fs::rename(
        repo.join("MoveSrc/Inner/moved.txt"),
        repo.join("MoveDst/moved.txt"),
    )
    .unwrap();
    std::fs::remove_dir_all(repo.join("MoveSrc")).unwrap();

    assert_eq!(
        block_on(lore_stage_move(
            test_operation_context(),
            path.clone(),
            "MoveSrc/Inner/moved.txt".to_owned(),
            "MoveDst/moved.txt".to_owned(),
        ))
        .unwrap()
        .status,
        0
    );
    let move_commit = block_on(lore_commit(
        test_operation_context(),
        path.clone(),
        "Move visible file under view".into(),
        None,
    ))
    .unwrap();
    assert_eq!(move_commit.status, 0);
    let move_rev = committed_revision(&move_commit);
    let move_tree = block_on(lore_revision_files(
        test_operation_context(),
        path.clone(),
        move_rev,
    ))
    .unwrap();
    let move_paths = move_tree
        .into_iter()
        .map(|file| file.path)
        .collect::<BTreeSet<_>>();
    assert!(
        move_paths.contains("MoveDst/moved.txt"),
        "Moved file must exist at destination: {move_paths:?}"
    );
    assert!(
        move_paths.contains("MoveSrc/Inner/secret.target"),
        "View-excluded file in moved source directory must NOT be deleted: {move_paths:?}"
    );
}

#[test]
fn structural_status_does_not_merge_across_stage_partitions() {
    let baseline_files = vec![RevisionTreeFile {
        path: "source.txt".to_owned(),
        size: 13,
        address: format!("{}-context", "a".repeat(64)),
        repository: "repository".to_owned(),
    }];
    let mut events = vec![
        serde_json::json!({
            "tagName": "repositoryStatusFile",
            "data": {
                "path": "source.txt",
                "type": "file",
                "action": "delete",
                "size": 0,
                "flagStaged": false
            }
        }),
        serde_json::json!({
            "tagName": "repositoryStatusFile",
            "data": {
                "path": "target.txt",
                "type": "file",
                "action": "add",
                "size": 13,
                "flagStaged": true
            }
        }),
    ];
    let workspace_hashes = BTreeMap::from([("target.txt".to_owned(), "a".repeat(64))]);

    rewrite_unstaged_structural_status_events(
        &mut events,
        &baseline_files,
        &workspace_hashes,
        &BTreeSet::new(),
    );

    assert_eq!(events.len(), 2);
    assert_eq!(events[0]["data"]["action"], "delete");
    assert_eq!(events[1]["data"]["action"], "add");
}

#[test]
fn structural_status_removes_only_missing_unstaged_additions() {
    let mut events = vec![
        serde_json::json!({
            "tagName": "repositoryStatusFile",
            "data": {
                "path": "missing-unstaged.txt",
                "type": "file",
                "action": "add",
                "flagStaged": false
            }
        }),
        serde_json::json!({
            "tagName": "repositoryStatusFile",
            "data": {
                "path": "missing-staged.txt",
                "type": "file",
                "action": "add",
                "flagStaged": true
            }
        }),
    ];
    let missing = BTreeSet::from([
        "missing-unstaged.txt".to_owned(),
        "missing-staged.txt".to_owned(),
    ]);

    rewrite_unstaged_structural_status_events(&mut events, &[], &BTreeMap::new(), &missing);

    assert_eq!(events.len(), 1);
    assert_eq!(events[0]["data"]["path"], "missing-staged.txt");
}

#[test]
fn storage_payload_capture_reassembles_fragments_without_json_values() {
    let mut item = StorageItemCapture::new(0, 0, 6);
    item.prepare(6).expect("the declared payload should fit");
    item.write_chunk(3, &[4, 5, 6]).unwrap();
    item.write_chunk(0, &[1, 2, 3]).unwrap();
    assert_eq!(item.finish().unwrap(), [1, 2, 3, 4, 5, 6]);
}

#[test]
fn storage_payload_capture_rejects_out_of_bounds_fragments() {
    let mut item = StorageItemCapture::new(0, 0, 3);
    assert!(item.write_chunk(0, &[1]).is_err());
    assert!(item.prepare(u64::MAX).is_err());
    item.prepare(3).unwrap();
    assert!(item.prepare(3).is_err());
    let error = item.write_chunk(2, &[3, 4]).unwrap_err();
    assert!(error.contains("beyond its declared content size"));
}

#[test]
fn storage_payload_does_not_treat_overlapping_chunks_as_complete() {
    let mut item = StorageItemCapture::new(0, 0, 6);
    item.prepare(6).unwrap();
    // 重复收到第 3 个字节并丢失末字节，总接收量仍是 6，不能靠简单计数判定完整。
    item.write_chunk(0, b"abc").unwrap();
    item.write_chunk(2, b"cde").unwrap();
    assert!(item.finish().is_err());
}

#[test]
fn auth_mutation_releases_every_open_repository_context() {
    let first = PathBuf::from("C:/repositories/first");
    let second = PathBuf::from("C:/repositories/second");
    let mut released = Vec::new();

    release_repository_authentication_contexts_with(
        &[first.clone(), second.clone(), first.clone()],
        |path| {
            released.push(path.to_path_buf());
            Ok(())
        },
    )
    .expect("Authentication context refresh should succeed");

    assert_eq!(
        released,
        vec![first, second],
        "Every open repository context must be released exactly once after auth changes",
    );
}

#[test]
fn auth_mutation_continues_releasing_contexts_after_one_failure() {
    let first = PathBuf::from("C:/repositories/first");
    let second = PathBuf::from("C:/repositories/second");
    let mut released = Vec::new();

    let error =
        release_repository_authentication_contexts_with(&[first.clone(), second.clone()], |path| {
            released.push(path.to_path_buf());
            if path == first {
                Err(LoreCommandError::new(
                    "repository_cache_release_failed",
                    "First repository context could not be released",
                ))
            } else {
                Ok(())
            }
        })
        .expect_err("The first release failure should still be reported");

    assert_eq!(error.code, "repository_cache_release_failed");
    assert_eq!(
        released,
        vec![first, second],
        "A failed repository must not prevent later contexts from being released",
    );
}

#[test]
fn successful_auth_mutation_invalidates_cached_transport_connections() {
    let result = LoreOperationResult {
        request_id: test_operation_context().request_id,
        workspace_key: None,
        operation: "auth.test",
        status: 0,
        duration_ms: 0,
        events: Vec::new(),
    };
    let mut invalidation_count = 0;

    invalidate_authentication_connections_with(&result, || invalidation_count += 1);

    assert_eq!(
        invalidation_count, 1,
        "A successful auth mutation must invalidate cached transport connections",
    );
}

#[test]
fn failed_logout_invalidates_connections_but_failed_login_preserves_them() {
    for (operation, expected) in [
        ("auth.logout", 1),
        ("auth.login-with-token", 0),
        ("auth.login-interactive", 0),
    ] {
        let result = LoreOperationResult {
            request_id: test_operation_context().request_id,
            workspace_key: None,
            operation,
            status: -1,
            duration_ms: 0,
            events: Vec::new(),
        };
        let mut invalidations = 0;
        invalidate_authentication_connections_with(&result, || invalidations += 1);
        assert_eq!(
            invalidations, expected,
            "Unexpected invalidation for {operation}"
        );
    }
}

#[test]
fn conflict_marker_detection_covers_all_standard_marker_lines() {
    assert!(
        contains_conflict_markers("line\n<<<<<<< HEAD\nside\n=======\nother\n>>>>>>> feature\n"),
        "A standard three-way conflict must be detected"
    );
    assert!(
        contains_conflict_markers("<<<<<<< HEAD\nbase\n||||||| merged common ancestors\nside\n"),
        "A conflict with a base marker must be detected"
    );
    assert!(
        contains_conflict_markers("=======\nother\n>>>>>>> branch\n"),
        "A conflict fragment without a start marker must still be detected"
    );
}

#[test]
fn conflict_marker_detection_accepts_clean_content() {
    assert!(
        !contains_conflict_markers("const data = {\n  provider: 'password',\n}\n"),
        "Clean content must not be treated as an unresolved conflict"
    );
    assert!(
        !contains_conflict_markers("a < b && c > d\n===== header ====\n"),
        "Non-marker lines that only look similar must stay clean"
    );
    assert!(
        !contains_conflict_markers(""),
        "Empty content must stay clean"
    );
}

#[test]
fn publish_command_rejects_invalid_authentication_identity_before_repository_access() {
    for user_id in ["".to_owned(), "user\nid".to_owned(), "x".repeat(513)] {
        let error = crate::lore_adapter::test_events::block_on(lore_repository_publish(
            test_operation_context(),
            "unused-repository".to_owned(),
            "repository".to_owned(),
            String::new(),
            "Author".to_owned(),
            None,
            "lore://127.0.0.1:41337".to_owned(),
            "main".to_owned(),
            Some(user_id),
        ))
        .expect_err("Invalid authentication identities must fail before accessing a repository");
        assert_eq!(error.code, "auth_identity_invalid");
    }
}

#[test]
fn publish_preflight_finds_the_existing_remote_by_repository_id() {
    let result = LoreOperationResult {
        request_id: test_operation_context().request_id,
        workspace_key: None,
        operation: "repository.list.publish-preflight",
        status: 0,
        duration_ms: 1,
        events: vec![serde_json::json!({
            "tagName": "repositoryListEntry",
            "data": {
                "id": "019f9ef8cecb7e43b04c954f5faa9ec8",
                "name": "test-new-repo"
            }
        })],
    };

    assert_eq!(
        find_remote_repository_name(&result, "019F9EF8CECB7E43B04C954F5FAA9EC8"),
        Some("test-new-repo")
    );
}

#[test]
fn failed_publish_preflight_does_not_claim_an_existing_remote() {
    let result = LoreOperationResult {
        request_id: test_operation_context().request_id,
        workspace_key: None,
        operation: "repository.list.publish-preflight",
        status: -1,
        duration_ms: 1,
        events: vec![serde_json::json!({
            "tagName": "repositoryListEntry",
            "data": {
                "id": "repository-id",
                "name": "project"
            }
        })],
    };

    assert_eq!(find_remote_repository_name(&result, "repository-id"), None);
}

fn branch_list_entry(location: &str, name: &str, id: &str, latest: &str) -> Value {
    serde_json::json!({
        "tagName": "branchListEntry",
        "data": {
            "location": location,
            "name": name,
            "id": id,
            "latest": latest
        }
    })
}

#[test]
fn matching_zero_branch_tips_are_recognized_before_publish_push() {
    let result = LoreOperationResult {
        request_id: test_operation_context().request_id,
        workspace_key: None,
        operation: "branch.list.publish-preflight",
        status: 0,
        duration_ms: 1,
        events: vec![
            branch_list_entry("local", "main", "branch-id", ZERO_HASH),
            branch_list_entry("remote", "main", "branch-id", ZERO_HASH),
        ],
    };

    assert!(published_branch_tips_are_zero(&result, "main"));
}

#[test]
fn nonzero_remote_branch_tip_requires_real_publish_push() {
    let result = LoreOperationResult {
        request_id: test_operation_context().request_id,
        workspace_key: None,
        operation: "branch.list.publish-preflight",
        status: 0,
        duration_ms: 1,
        events: vec![
            branch_list_entry("local", "main", "branch-id", ZERO_HASH),
            branch_list_entry("remote", "main", "branch-id", "revision-id"),
        ],
    };

    assert!(!published_branch_tips_are_zero(&result, "main"));
}

#[test]
fn failed_branch_list_does_not_skip_publish_push() {
    let result = LoreOperationResult {
        request_id: test_operation_context().request_id,
        workspace_key: None,
        operation: "branch.list.publish-preflight",
        status: -1,
        duration_ms: 1,
        events: Vec::new(),
    };

    assert!(!published_branch_tips_are_zero(&result, "main"));
}
use lore::repository::LoreRepositoryCreateArgs;
use lore::repository::LoreVfsType;
use std::time::{SystemTime, UNIX_EPOCH};

#[test]
fn auth_user_info_request_normalizes_and_deduplicates_user_ids() {
    let (auth_url, user_ids) = validate_auth_user_info_request(
        " https://auth.example.com ".to_owned(),
        vec![
            " user-2 ".to_owned(),
            "user-1".to_owned(),
            "user-2".to_owned(),
        ],
    )
    .expect("A valid Auth endpoint and user IDs must be accepted");

    assert_eq!(auth_url, "https://auth.example.com");
    assert_eq!(user_ids, vec!["user-1".to_owned(), "user-2".to_owned()]);
}

#[test]
fn auth_user_info_request_rejects_missing_or_unsafe_identity_data() {
    let missing =
        validate_auth_user_info_request("https://auth.example.com".to_owned(), Vec::new())
            .expect_err("At least one user ID must be required");
    assert_eq!(missing.code, "auth_identity_required");

    let unsafe_identity = validate_auth_user_info_request(
        "https://auth.example.com".to_owned(),
        vec!["user\n2".to_owned()],
    )
    .expect_err("Control characters must not enter an Auth identity lookup");
    assert_eq!(unsafe_identity.code, "auth_identity_invalid");
}

#[test]
fn repository_auth_user_info_request_deduplicates_candidates_and_enforces_history_limit() {
    assert_eq!(
        normalize_auth_user_ids(vec![
            " user-2 ".to_owned(),
            "Artist Team".to_owned(),
            "user-2".to_owned(),
        ])
        .expect("Revision author candidates must be normalized"),
        vec!["Artist Team".to_owned(), "user-2".to_owned()]
    );

    let error = normalize_auth_user_ids((0..=1_000).map(|index| format!("user-{index}")).collect())
        .expect_err("A single Auth request must not exceed the history limit");
    assert_eq!(error.code, "auth_identity_limit_exceeded");
}

fn revision_history_entry(
    revision: &str,
    revision_number: u64,
    parent_self: &str,
    parent_other: &str,
) -> Value {
    serde_json::json!({
        "tagName": "revisionHistoryEntry",
        "data": {
            "revision": revision,
            "revisionNumber": revision_number,
            "parent": [parent_self, parent_other]
        }
    })
}

fn revision_history_metadata(revision: &str) -> Value {
    serde_json::json!({
        "tagName": "metadata",
        "data": {
            "key": "message",
            "value": {
                "data": format!("message-{revision}")
            }
        }
    })
}

fn revision_history_result(events: Vec<Value>) -> LoreOperationResult {
    LoreOperationResult {
        request_id: test_operation_context().request_id,
        workspace_key: None,
        operation: "revision.history",
        status: 0,
        duration_ms: 1,
        events,
    }
}

#[test]
fn revision_history_uses_the_explicit_branch_tip_as_its_primary_anchor() {
    let zero = "0000000000000000000000000000000000000000000000000000000000000000";
    let mut queried_revisions = Vec::new();
    let merged =
        collect_revision_history_with(100, Some("main-tip".to_owned()), |revision, _length| {
            queried_revisions.push(revision.clone());
            Ok(revision_history_result(vec![
                revision_history_entry("main-tip", 2, "old-head", zero),
                revision_history_metadata("main-tip"),
                revision_history_entry("old-head", 1, zero, zero),
                revision_history_metadata("old-head"),
            ]))
        })
        .expect("An explicit Branch tip should produce readable history");

    assert_eq!(queried_revisions, vec![Some("main-tip".to_owned())]);
    assert_eq!(merged.entries[0].revision, "main-tip");
}

#[test]
fn shared_store_info_maps_parallel_arrays_and_container_path() {
    let separator = std::path::MAIN_SEPARATOR;
    let path = format!("{separator}device{separator}remote{separator}shared_store");
    let info = parse_shared_store_info(&[serde_json::json!({
        "tagName": "sharedStoreInfo",
        "data": {
            "useAutomatically": 1,
            "remoteUrls": ["lore://127.0.0.1:41337"],
            "paths": [path],
            "exists": [0]
        }
    })])
    .expect("Shared Store Info event should parse");

    assert!(info.use_automatically);
    assert_eq!(info.stores.len(), 1);
    assert_eq!(info.stores[0].remote_url, "lore://127.0.0.1:41337");
    assert!(info.stores[0].container_path.ends_with("remote"));
    assert!(!info.stores[0].exists);
    assert!(!info.exact_savings_available);
}

#[test]
fn shared_store_registry_passes_the_container_path_through_unchanged() {
    let separator = std::path::MAIN_SEPARATOR;
    /*
     * 注册表存的就是容器目录（Lore 读取时再自行拼 `shared_store` 子目录），
     * 适配层必须原样透传，不得再取父目录。
     */
    let container = format!("{separator}device{separator}LoreStore");
    let registry = parse_shared_store_registry(
        &[serde_json::json!({
            "tagName": "sharedStoreList",
            "data": {
                "stores": [{
                    "remoteUrl": "lore://127.0.0.1:41337",
                    "storePath": container,
                    "instancePaths": ["E:\\Worlds\\a"],
                    "instanceIds": ["instance-a"]
                }]
            }
        })],
        true,
    )
    .expect("Shared Store registry event should parse");

    assert!(registry.instances_requested);
    assert_eq!(registry.stores.len(), 1);
    assert_eq!(registry.stores[0].container_path, container);
    assert_eq!(registry.stores[0].instance_paths, vec!["E:\\Worlds\\a"]);
    assert_eq!(registry.stores[0].instance_ids, vec!["instance-a"]);
}

#[test]
fn shared_store_registry_separates_not_queried_from_no_instances() {
    /*
     * 上游无论是否搜索实例都会发送 `instancePaths` / `instanceIds`（未搜索时为空
     * 数组），因此空数组不能推断出“未查询”；该标志只能来自请求参数。
     */
    let events = [serde_json::json!({
        "tagName": "sharedStoreList",
        "data": {
            "stores": [{
                "remoteUrl": "lore://127.0.0.1:41337",
                "storePath": "/device/LoreStore",
                "instancePaths": [],
                "instanceIds": []
            }]
        }
    })];

    let not_queried = parse_shared_store_registry(&events, false).expect("registry should parse");
    assert!(!not_queried.instances_requested);
    assert!(not_queried.stores[0].instance_paths.is_empty());

    let queried = parse_shared_store_registry(&events, true).expect("registry should parse");
    assert!(queried.instances_requested);
    assert!(queried.stores[0].instance_paths.is_empty());
}

#[test]
fn shared_store_registry_requires_the_protocol_event() {
    // 缺少协议事件属于不兼容，不得伪装成空注册表。
    let error = parse_shared_store_registry(&[], false)
        .expect_err("a missing registry event must fail explicitly");
    assert_eq!(error.code, "shared_store_list_event_missing");
}

#[test]
fn shared_store_usage_counts_files_without_following_directories_outside_root() {
    let root = std::env::temp_dir().join(format!(
        "lore-client-shared-store-{}",
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("system time should be valid")
            .as_nanos()
    ));
    // 使用作用域清理夹具，即使后续扫描或断言发生 panic，也会尽力删除测试目录。
    let _cleanup = TemporaryRepository::new(root.clone());
    fs::create_dir_all(root.join("nested")).expect("temporary Store directory should exist");
    fs::write(root.join("first.fragment"), [1_u8, 2, 3])
        .expect("first Store file should be writable");
    fs::write(root.join("nested").join("second.fragment"), [4_u8, 5])
        .expect("second Store file should be writable");

    let (size_bytes, file_count, error) = scan_directory_usage(&root);

    assert_eq!(size_bytes, 5);
    assert_eq!(file_count, 2);
    assert!(error.is_none());
}

#[test]
fn shared_store_path_is_ignored_when_the_option_is_disabled() {
    assert_eq!(
        validate_shared_store_path(false, Some("missing".to_owned()))
            .expect("disabled Shared Store should not validate an unused path"),
        None
    );
}

#[test]
fn library_version_display_drops_local_build_metadata() {
    /*
     * 上游把 `{CARGO_PKG_VERSION}+{本地构建标识}` 作为 `LORE_LIBRARY_VERSION`，
     * 该标识在非官方流水线中是不可用的本地探测结果。显示层只保留发布版本，
     * 且不得回退到硬编码的上游版本号。
     */
    assert_eq!(
        display_library_version("0.10.1-nightly+0"),
        "0.10.1-nightly"
    );
    assert_eq!(display_library_version("0.10.0"), "0.10.0");
    assert_eq!(display_library_version("+0"), "+0");
}

#[test]
fn ffi_error_code_table_covers_the_relocated_code_blocks() {
    /*
     * Lore 0.10.0 按失败类别重新分配了错误码，旧编号不再成立。这里固定几个
     * 跨版本迁移中实际使用的码，避免将来只改常量而漏改展示映射。
     */
    assert_eq!(lore_error_code_name(16), Some("NotAuthenticated"));
    assert_eq!(lore_error_code_name(17), Some("NotAuthorized"));
    assert_eq!(lore_error_code_name(29), Some("NotConnected"));
    assert_eq!(lore_error_code_name(44), Some("LocalModifications"));
    assert_eq!(lore_error_code_name(51), Some("MountsBusy"));
    assert_eq!(lore_error_code_name(52), Some("LinkDivergent"));
    assert_eq!(lore_error_code_name(89), Some("RepositoryNotFound"));
    assert_eq!(lore_error_code_name(193), Some("ShutDown"));
    // v0.14.0 的发布说明点名的码：拒绝类错误 16/17、可重试的 31、root file 缺失的 82、
    // link 内路径不支持的 9、实例克隆空间不足的 118。
    assert_eq!(lore_error_code_name(9), Some("NotSupported"));
    assert_eq!(lore_error_code_name(31), Some("SlowDown"));
    assert_eq!(lore_error_code_name(82), Some("FileNotFound"));
    assert_eq!(lore_error_code_name(118), Some("Oversized"));
    // 旧编号在 0.10.0 含义已变或已废弃；未使用的新码必须保持未命名。
    assert_eq!(lore_error_code_name(1), None);
    assert_eq!(lore_error_code_name(200), None);
}

#[test]
fn lock_query_filters_reject_control_characters_without_rewriting_paths() {
    assert_eq!(
        validate_optional_lock_filter(Some("  asset  ".to_owned()), "Lock path")
            .expect("a path filter should preserve its original name"),
        Some("  asset  ".to_owned())
    );
    let error =
        validate_optional_lock_filter(Some("Content/Maps/\nSecret.umap".to_owned()), "Lock path")
            .expect_err("control characters must never enter a remote lock query");
    assert_eq!(error.code, "invalid_lock_filter");
}

#[test]
fn lock_query_allows_one_filter_but_never_owner_and_path_together() {
    // Lore v0.14.0 在询问远端之前就拒绝 owner + path 组合；客户端在 Rust 边界自己拒绝。
    assert!(ensure_lock_query_filters_exclusive(None, "").is_ok());
    assert!(ensure_lock_query_filters_exclusive(Some("user-1"), "").is_ok());
    assert!(ensure_lock_query_filters_exclusive(None, "Content/Maps/Level.umap").is_ok());
    // 空字符串等价于“没有筛选”，不能被当成一个筛选。
    assert!(ensure_lock_query_filters_exclusive(Some(""), "Content/Maps/Level.umap").is_ok());
    let error = ensure_lock_query_filters_exclusive(Some("user-1"), "Content/Maps/Level.umap")
        .expect_err("an owner and a path together are refused by the pinned Lore");
    assert_eq!(error.code, "lock_query_filters_conflict");
}

#[test]
fn dependency_tags_are_trimmed_deduplicated_and_bounded() {
    assert_eq!(
        validate_dependency_tags(vec![
            " runtime ".to_owned(),
            "runtime".to_owned(),
            "high-resolution".to_owned(),
        ])
        .expect("normal dependency tags should be accepted"),
        vec!["runtime".to_owned(), "high-resolution".to_owned()]
    );
    let error = validate_dependency_tags(vec!["invalid\nvalue".to_owned()])
        .expect_err("control characters must never enter dependency metadata");
    assert_eq!(error.code, "invalid_dependency_tag");
    assert!(validate_dependency_depth_limit(1_024).is_ok());
    assert_eq!(
        validate_dependency_depth_limit(1_025)
            .expect_err("unbounded input must be rejected")
            .code,
        "dependency_depth_limit_too_large"
    );
}

#[test]
fn merge_history_includes_secondary_parent_chain_in_topological_order() {
    const ZERO: &str = "0000000000000000000000000000000000000000000000000000000000000000";
    let mut requested_revisions = Vec::new();
    let merged = collect_revision_history_with(100, None, |revision, _length| {
        requested_revisions.push(revision.clone());
        match revision.as_deref() {
            None => Ok(revision_history_result(vec![
                serde_json::json!({
                    "tagName": "revisionHistory",
                    "data": {"repository": "repo", "branch": "main"}
                }),
                revision_history_entry("merge-4", 4, "main-3", "side-3"),
                revision_history_metadata("merge-4"),
                revision_history_entry("main-3", 3, "main-2", ZERO),
                revision_history_metadata("main-3"),
                revision_history_entry("main-2", 2, "root-1", ZERO),
                revision_history_metadata("main-2"),
                revision_history_entry("root-1", 1, ZERO, ZERO),
                revision_history_metadata("root-1"),
                serde_json::json!({"tagName": "complete", "data": {}}),
            ])),
            Some("side-3") => Ok(revision_history_result(vec![
                serde_json::json!({
                    "tagName": "revisionHistory",
                    "data": {"repository": "repo", "branch": "side"}
                }),
                revision_history_entry("side-3", 3, "side-2", ZERO),
                revision_history_metadata("side-3"),
                revision_history_entry("side-2", 2, "root-1", ZERO),
                revision_history_metadata("side-2"),
                revision_history_entry("root-1", 1, ZERO, ZERO),
                revision_history_metadata("root-1"),
                serde_json::json!({"tagName": "complete", "data": {}}),
            ])),
            Some(other) => panic!("Unexpected history query for {other}"),
        }
    })
    .expect("Merge history aggregation should succeed");

    let revisions = merged
        .entries
        .iter()
        .map(|entry| entry.revision.as_str())
        .collect::<Vec<_>>();
    assert_eq!(
        revisions,
        vec!["merge-4", "main-3", "side-3", "main-2", "side-2", "root-1"]
    );
    assert_eq!(
        requested_revisions,
        vec![None, Some("side-3".to_owned())],
        "Only missing parents should trigger an additional Lore query"
    );

    for entry in &merged.entries {
        assert_eq!(entry.message, format!("message-{}", entry.revision));
    }
    assert_eq!(
        merged.events,
        vec![serde_json::json!({"tagName": "complete", "data": {}})]
    );
}

#[test]
fn merge_history_expands_secondary_chain_when_primary_page_is_full() {
    const ZERO: &str = "0000000000000000000000000000000000000000000000000000000000000000";
    let mut requested_revisions = Vec::new();
    let merged = collect_revision_history_with(3, None, |revision, _length| {
        requested_revisions.push(revision.clone());
        match revision.as_deref() {
            None => Ok(revision_history_result(vec![
                revision_history_entry("merge-5", 5, "main-4", "side-4"),
                revision_history_metadata("merge-5"),
                revision_history_entry("main-4", 4, "main-3", ZERO),
                revision_history_metadata("main-4"),
                revision_history_entry("main-3", 3, "main-2", ZERO),
                revision_history_metadata("main-3"),
            ])),
            Some("side-4") => Ok(revision_history_result(vec![
                revision_history_entry("side-4", 4, "side-3", ZERO),
                revision_history_metadata("side-4"),
                revision_history_entry("side-3", 3, "root-1", ZERO),
                revision_history_metadata("side-3"),
            ])),
            Some(other) => panic!("Unexpected history query for {other}"),
        }
    })
    .expect("A full primary page should still expand visible merge parents");

    let revisions = merged
        .entries
        .iter()
        .map(|entry| entry.revision.as_str())
        .collect::<Vec<_>>();
    assert_eq!(revisions, vec!["merge-5", "main-4", "side-4"]);
    assert_eq!(requested_revisions, vec![None, Some("side-4".to_owned())]);
}

#[test]
fn linear_history_does_not_expand_a_truncated_primary_parent() {
    const ZERO: &str = "0000000000000000000000000000000000000000000000000000000000000000";
    let mut requested_revisions = Vec::new();
    let merged = collect_revision_history_with(3, None, |revision, _length| {
        requested_revisions.push(revision.clone());
        match revision.as_deref() {
            None => Ok(revision_history_result(vec![
                revision_history_entry("main-5", 5, "main-4", ZERO),
                revision_history_entry("main-4", 4, "main-3", ZERO),
                revision_history_entry("main-3", 3, "main-2", ZERO),
            ])),
            Some(other) => panic!("Primary parent {other} must not trigger page expansion"),
        }
    })
    .expect("Linear history should preserve the requested page");

    assert_eq!(requested_revisions, vec![None]);
    assert_eq!(merged.entries.len(), 3);
}

#[test]
fn merge_history_preserves_secondary_parent_authentication_diagnostics() {
    let diagnostics = vec![serde_json::json!({
        "tagName": "complete",
        "data": {"error": {"message": "The request does not have valid authentication credentials"}}
    })];
    let result = collect_revision_history_with(10, None, |revision, _length| {
        if revision.is_none() {
            Ok(revision_history_result(vec![
                revision_history_entry("merge", 2, "first", "second"),
                revision_history_entry("first", 1, "0", "0"),
            ]))
        } else {
            Ok(LoreOperationResult {
                request_id: test_operation_context().request_id,
                workspace_key: None,
                operation: "revision.history",
                status: 401,
                duration_ms: 7,
                events: diagnostics.clone(),
            })
        }
    })
    .expect("A secondary query failure must retain its Lore result for authentication recovery");
    assert_eq!(result.status, 401);
    assert_eq!(result.events, diagnostics);
    assert!(result.entries.is_empty());
}

#[test]
fn merge_history_reports_secondary_parent_read_failures() {
    const ZERO: &str = "0000000000000000000000000000000000000000000000000000000000000000";
    let result =
        collect_revision_history_with(100, None, |revision, _length| match revision.as_deref() {
            None => Ok(revision_history_result(vec![
                revision_history_entry("merge-2", 2, "main-1", "side-1"),
                revision_history_entry("main-1", 1, ZERO, ZERO),
            ])),
            Some("side-1") => Ok(LoreOperationResult {
                request_id: test_operation_context().request_id,
                workspace_key: None,
                operation: "revision.history",
                status: -1,
                duration_ms: 1,
                events: vec![serde_json::json!({
                    "tagName": "complete",
                    "data": {
                        "error": {
                            "message": "secondary state is unavailable"
                        }
                    }
                })],
            }),
            Some(other) => panic!("Unexpected history query for {other}"),
        })
        .expect("A secondary failure must preserve the original Lore result");

    assert_eq!(result.status, -1);
    assert!(result.entries.is_empty());
    assert_eq!(
        result.events[0]["data"]["error"]["message"],
        "secondary state is unavailable"
    );
}

#[test]
fn workspace_status_classifies_content_without_extension_hints() {
    let _operation_scope = test_operation_scope();
    let (repository_path, _cleanup) =
        create_configuration_test_repository("workspace-content-classification", "");
    std::fs::write(repository_path.join("custom-script"), "print('lore')\n")
        .expect("Extensionless UTF-8 text should be written");
    std::fs::write(repository_path.join("custom-payload"), [0_u8, 1, 2, 3])
        .expect("Extensionless binary content should be written");

    let mut events = vec![
        serde_json::json!({
            "tagName": "repositoryStatusFile",
            "data": {
                "path": "custom-script",
                "type": "file",
                "flagStaged": false
            }
        }),
        serde_json::json!({
            "tagName": "repositoryStatusFile",
            "data": {
                "path": "custom-payload",
                "type": "file",
                "flagStaged": false
            }
        }),
        serde_json::json!({
            "tagName": "repositoryStatusFile",
            "data": {
                "path": "custom-script",
                "type": "file",
                "flagStaged": true
            }
        }),
    ];

    enrich_workspace_status_content_classification(
        repository_path.to_string_lossy().as_ref(),
        &mut events,
    );

    assert_eq!(events[0]["data"]["contentClassification"]["kind"], "text");
    assert_eq!(events[0]["data"]["contentClassification"]["source"], "utf8");
    assert_eq!(events[1]["data"]["contentClassification"]["kind"], "binary");
    assert_eq!(
        events[2]["data"]["contentClassification"],
        serde_json::json!({ "kind": "unknown", "source": "deferred" })
    );
}

#[test]
fn status_sampling_reuses_the_buffer_without_reading_replacements_for_deletions() {
    let dir = tempfile::tempdir().unwrap();
    fs::write(dir.path().join("large"), vec![0; 70_000]).unwrap();
    fs::write(dir.path().join("small"), b"abc").unwrap();
    fs::write(dir.path().join("empty"), b"").unwrap();
    let mut events = [
        ("large", "modify"),
        ("small", "modify"),
        ("empty", "add"),
        ("small", "delete"),
    ]
    .map(|(path, action)| {
        serde_json::json!({
            "tagName": "repositoryStatusFile",
            "data": {"path": path, "action": action, "flagStaged": false, "type": "file"}
        })
    });
    enrich_workspace_status_content_classification(dir.path().to_str().unwrap(), &mut events);
    assert_eq!(events[0]["data"]["contentClassification"]["kind"], "binary");
    assert_eq!(events[1]["data"]["contentClassification"]["kind"], "text");
    assert_eq!(
        events[2]["data"]["contentClassification"]["source"],
        "empty"
    );
    assert_eq!(
        events[3]["data"]["contentClassification"]["source"],
        "unavailable"
    );
}

#[test]
fn workspace_text_reuses_the_prefix_and_checks_the_limit_before_classification() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("text");
    let read = |limit| {
        crate::lore_adapter::test_events::block_on(workspace::lore_read_workspace_text(
            test_operation_context(),
            dir.path().to_string_lossy().into_owned(),
            "text".to_owned(),
            Some(limit),
        ))
    };
    let content = format!("{}界end", "a".repeat(65_535));
    fs::write(&path, &content).unwrap();
    assert_eq!(read(content.len() as u64).unwrap(), content);
    fs::write(&path, b"\0\x01\0\x02").unwrap();
    assert_eq!(read(3).unwrap_err().code, "workspace_text_too_large");
    assert_eq!(read(4).unwrap_err().code, "workspace_text_unavailable");
}

#[test]
fn workspace_reads_refuse_growth_and_shrinkage_after_sampling() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("file");
    for replacement in [b"short".as_slice(), b"longer than the original".as_slice()] {
        fs::write(&path, b"original").unwrap();
        let mut file = fs::File::open(&path).unwrap();
        let mut sample = Vec::new();
        classify_file_content(&mut file, 8, &mut sample).unwrap();
        fs::write(&path, replacement).unwrap();
        assert!(complete_workspace_read(file, 8, sample).is_err());
        let reopened = fs::File::open(&path).unwrap();
        assert!(complete_workspace_read(reopened, 8, Vec::new()).is_err());
    }
}

#[test]
fn revision_content_reading_preserves_storage_item_error_detail() {
    /*
     * Lore 0.10.1 把 storage 单项失败从 `data.errorCode` 字符串枚举改为
     * `data.error` 完整明细（数字 FFI 码 + 消息）。错误提取必须保留具体
     * 单项诊断（如 PayloadNotFound），不得退化成操作级说明或泛化文案。
     */
    let result = LoreOperationResult {
        request_id: test_operation_context().request_id,
        workspace_key: None,
        operation: "storage.get",
        status: -1,
        duration_ms: 1,
        events: vec![
            serde_json::json!({
                "tagName": "storageGetItemComplete",
                "data": {
                    "id": 1,
                    "address": "0x0000",
                    "error": {
                        "errorCode": 81,
                        "message": "Payload not found"
                    }
                }
            }),
            serde_json::json!({
                "tagName": "complete",
                "data": {
                    "error": {
                        "errorCode": -1,
                        "message": "1/1 get items failed"
                    }
                }
            }),
        ],
    };

    let error = ensure_operation_success(&result, "Read revision file content")
        .expect_err("A nonzero status must map to a structured error");
    assert_eq!(error.code, "revision_tree_read_failed");
    // 单项明细优先于操作级说明，且渲染为可读的错误码名称。
    assert!(error.message.contains("PayloadNotFound"));
    assert!(error.message.contains("Payload not found"));
    assert!(!error.message.contains("1/1 get items failed"));
}

#[test]
fn revision_content_reading_ignores_successful_storage_items() {
    /*
     * 成功单项的 `error.errorCode` 是 0；错误提取不得把它误报为失败来源。
     */
    let result = LoreOperationResult {
        request_id: test_operation_context().request_id,
        workspace_key: None,
        operation: "storage.get",
        status: -1,
        duration_ms: 1,
        events: vec![
            serde_json::json!({
                "tagName": "storageGetItemComplete",
                "data": {
                    "id": 1,
                    "address": "0x1234",
                    "error": {
                        "errorCode": 0,
                        "message": ""
                    }
                }
            }),
            serde_json::json!({
                "tagName": "complete",
                "data": {
                    "error": {
                        "errorCode": -1,
                        "message": "1/1 get items failed"
                    }
                }
            }),
        ],
    };

    let error = ensure_operation_success(&result, "Read revision file content")
        .expect_err("A nonzero status must map to a structured error");
    assert!(error.message.contains("1/1 get items failed"));
}

#[test]
fn revision_text_command_rejects_invalid_revisions_before_storage() {
    let empty = crate::lore_adapter::test_events::block_on(lore_read_revision_text(
        test_operation_context(),
        "unused-repository".into(),
        "   ".into(),
        "a.txt".into(),
        None,
    ))
    .expect_err("An empty revision must be rejected before any storage access");
    assert_eq!(empty.code, "empty_revision");

    let whitespace = crate::lore_adapter::test_events::block_on(lore_read_revision_text(
        test_operation_context(),
        "unused-repository".into(),
        "abc def".into(),
        "a.txt".into(),
        None,
    ))
    .expect_err("A whitespace revision must be rejected before any storage access");
    assert_eq!(whitespace.code, "invalid_revision");
}

#[test]
fn revision_text_command_rejects_invalid_paths_before_storage() {
    let error = crate::lore_adapter::test_events::block_on(lore_read_revision_text(
        test_operation_context(),
        "unused-repository".into(),
        "abc123".into(),
        "../outside.txt".into(),
        None,
    ))
    .expect_err("A parent traversal must be rejected before any repository or storage access");
    assert_eq!(error.code, "invalid_repository_relative_path");
}

#[test]
fn revision_tree_and_text_reads_queue_independently_with_a_shared_budget() {
    let _operation_scope = test_operation_scope();
    use std::future::Future;
    use std::task::{Context, Waker};
    let unique = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .expect("System time should be later than the Unix epoch")
        .as_nanos();
    let repository_path = std::env::temp_dir().join(format!("lore-client-revision-text-{unique}"));
    let _cleanup = TemporaryRepository::new(repository_path.clone());
    std::fs::create_dir_all(&repository_path)
        .expect("The temporary test directory should be created");
    let repository_path_string = repository_path.to_string_lossy().into_owned();

    initialize_repository(
        &repository_path_string,
        "revision-text",
        "Revision text content regression",
        "lore-client-test",
        None,
        false,
        None,
    )
    .expect("The temporary Lore repository should be initialized");
    std::fs::create_dir_all(repository_path.join("Content"))
        .expect("The temporary Content directory should be created");
    std::fs::write(
        repository_path.join("Content").join("World.txt"),
        "const mode = 'dark';",
    )
    .expect("The committed text file should be created");
    crate::lore_adapter::test_events::block_on(lore_stage(
        test_operation_context(),
        repository_path_string.clone(),
        vec!["Content/World.txt".to_owned()],
    ))
    .expect("The text file should be staged");
    let commit = crate::lore_adapter::test_events::block_on(lore_commit(
        test_operation_context(),
        repository_path_string.clone(),
        "Commit the text file".to_owned(),
        None,
    ))
    .expect("The text file should be committed");
    let revision = committed_revision(&commit);

    // 占满全局预算后，实际 IPC 命令必须都留在异步队列中。较新的文本意图
    // 只取消旧文本，不得取消同一 Inspector 仍需要的完整文件树。
    let gate = HEAVY_READ_LOCK.get_or_init(|| tokio::sync::Mutex::new(()));
    let permit = crate::lore_adapter::test_events::block_on(gate.lock());
    let mut old_text = Box::pin(lore_read_revision_text(
        test_operation_context(),
        repository_path_string.clone(),
        revision.clone(),
        "Content/World.txt".to_owned(),
        None,
    ));
    let mut tree = Box::pin(lore_revision_files(
        test_operation_context(),
        repository_path_string.clone(),
        revision.clone(),
    ));
    let mut text = Box::pin(lore_read_revision_text(
        test_operation_context(),
        repository_path_string.clone(),
        revision.clone(),
        "Content/World.txt".to_owned(),
        None,
    ));
    let mut context = Context::from_waker(Waker::noop());
    assert!(old_text.as_mut().poll(&mut context).is_pending());
    assert!(tree.as_mut().poll(&mut context).is_pending());
    assert!(text.as_mut().poll(&mut context).is_pending());
    drop(permit);

    assert_eq!(
        crate::lore_adapter::test_events::block_on(old_text)
            .unwrap_err()
            .code,
        "heavy_read_superseded"
    );
    let files = crate::lore_adapter::test_events::block_on(tree)
        .expect("A newer text request must not cancel the queued file tree");
    assert_eq!(files.len(), 1);
    assert_eq!(files[0].path, "Content/World.txt");
    let content = crate::lore_adapter::test_events::block_on(text)
        .expect("Committed text must be readable from the immutable revision");
    assert_eq!(content, "const mode = 'dark';");
}

/// 打印并断言 Lore 工作区 diff 的真实 patch 格式。
///
/// Diff 展开全文依赖 Diffs 库 `parsePatchFiles` 正确解析 patch；该库对缺少
/// `---`/`+++` 文件头的裸 hunk 会返回空文件集（`files: []`），导致视图完全不渲染。
/// 这个测试锁死上游 Lore 的真实输出格式，防止适配层或上游改动破坏前端契约。
#[test]
fn workspace_diff_patch_preserves_unified_headers() {
    let _operation_scope = test_operation_scope();
    let unique = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .expect("System time should be later than the Unix epoch")
        .as_nanos();
    let repository_path = std::env::temp_dir().join(format!("lore-client-workspace-diff-{unique}"));
    let _cleanup = TemporaryRepository::new(repository_path.clone());
    std::fs::create_dir_all(&repository_path)
        .expect("The temporary test directory should be created");
    let repository_path_string = repository_path.to_string_lossy().into_owned();

    initialize_repository(
        &repository_path_string,
        "workspace-diff",
        "Workspace diff patch format regression",
        "lore-client-test",
        None,
        false,
        None,
    )
    .expect("The temporary Lore repository should be initialized");
    std::fs::create_dir_all(repository_path.join("Content"))
        .expect("The temporary Content directory should be created");
    std::fs::write(
        repository_path.join("Content").join("World.txt"),
        "const first = 1;\nconst mode = 'dark';\nconst after = 4;\nconst last = 5;",
    )
    .expect("The committed text file should be created");
    crate::lore_adapter::test_events::block_on(lore_stage(
        test_operation_context(),
        repository_path_string.clone(),
        vec!["Content/World.txt".to_owned()],
    ))
    .expect("The text file should be staged");
    let commit = crate::lore_adapter::test_events::block_on(lore_commit(
        test_operation_context(),
        repository_path_string.clone(),
        "Commit the text file".to_owned(),
        None,
    ))
    .expect("The text file should be committed");
    committed_revision(&commit);

    // 修改工作区后读取工作区 diff，验证真实 patch 头。
    std::fs::write(
        repository_path.join("Content").join("World.txt"),
        "const first = 1;\nconst mode = 'light';\nconst after = 4;\nconst last = 5;",
    )
    .expect("The working-tree file should be modified");
    let result = crate::lore_adapter::test_events::block_on(lore_workspace_diff(
        test_operation_context(),
        repository_path_string.clone(),
        vec!["Content/World.txt".to_owned()],
        Some(3),
        None,
        None,
    ))
    .expect("The workspace diff should be readable");
    let patch = result
        .events
        .iter()
        .find(|event| {
            event["tagName"] == "fileDiff" && event["data"]["path"] == "Content/World.txt"
        })
        .and_then(|event| event["data"]["patch"].as_str())
        .expect("The workspace diff should include the modified file patch");
    assert!(
        patch.starts_with("--- "),
        "Lore workspace diff must carry a --- file header so Diffs parsePatchFiles can hydrate it: {patch:?}",
    );
    assert!(
        patch.contains("@@ "),
        "Lore workspace diff must include unified hunks: {patch:?}",
    );
}

#[test]
fn completed_operation_collects_events_while_callback_is_still_dropping() {
    let _operation_scope = test_operation_scope();
    let mut retained_callback: LoreEventCallback = None;
    let result = run_operation("test.callback-drop-race", |callback| {
        /*
         * 固定 Lore 的事件转发线程会先调用 End、再唤醒等待完成的调用方，
         * callback 本身要等异步任务退出时才析构。这里精确保留这个短窗口，
         * 防止适配层再次把“事件已完整送达”误判成操作失败。
         */
        if let Some(callback_ref) = callback.as_ref() {
            callback_ref(&LoreEvent::End(Default::default()));
        }
        retained_callback = callback;
        0
    })
    .expect("A completed event stream should not require the callback to be dropped first");

    assert_eq!(result.status, 0);
    assert!(result.events.iter().any(|event| event["tagName"] == "end"));
    drop(retained_callback);
}

#[test]
fn workspace_binary_preview_returns_validated_real_file_content() {
    let _operation_scope = test_operation_scope();
    let (repository_path, _cleanup) =
        create_configuration_test_repository("workspace-binary-preview", "");
    let image_directory = repository_path.join("Content").join("Images");
    std::fs::create_dir_all(&image_directory).expect("Temporary image directory should be created");
    // PNG 文件头足以验证真实字节读取与编码链路；预览命令不负责解码图片内容，
    // 实际格式解码仍交给受限的 WebView 图片元素。
    std::fs::write(
        image_directory.join("Preview.PNG"),
        [0x89, b'P', b'N', b'G', 0x0d, 0x0a, 0x1a, 0x0a],
    )
    .expect("Temporary image should be written");

    let preview = build_file_preview(
        repository_path.to_string_lossy().as_ref(),
        "Content/Images/Preview.PNG",
        None,
        false,
        20 * 1024 * 1024,
    )
    .expect("An allowlisted workspace image should return a preview DTO");

    assert_eq!(preview.path, "Content/Images/Preview.PNG");
    assert_eq!(preview.kind, "image");
    assert_eq!(preview.mime_type, "image/png");
    assert_eq!(preview.size, 8);
    assert_eq!(
        preview.content_state,
        LoreFilePreviewContentState::Available
    );
    assert_eq!(
        preview.data,
        [0x89, b'P', b'N', b'G', 0x0d, 0x0a, 0x1a, 0x0a]
    );
}

#[test]
fn workspace_blender_preview_returns_only_embedded_thumbnail_payload() {
    let _operation_scope = test_operation_scope();
    let (repository_path, _cleanup) =
        create_configuration_test_repository("workspace-blender-thumbnail-preview", "");
    let asset_directory = repository_path.join("Art");
    std::fs::create_dir_all(&asset_directory).expect("Temporary asset directory should be created");

    // 最小旧版 Blend：1×1 `TEST` 块后跟 `ENDB`。原始专有资产不会进入 IPC，
    // `build_file_preview` 应只返回 Rust 边界重编码的 PNG 和结构化元数据。
    let mut thumbnail_body = Vec::new();
    thumbnail_body.extend_from_slice(&1u32.to_le_bytes());
    thumbnail_body.extend_from_slice(&1u32.to_le_bytes());
    thumbnail_body.extend_from_slice(&[12, 34, 56, 255]);
    let mut blend = b"BLENDER-v300".to_vec();
    for (code, body, count) in [
        (b"TEST", thumbnail_body.as_slice(), 1u32),
        (b"ENDB", &[][..], 0u32),
    ] {
        blend.extend_from_slice(code);
        blend.extend_from_slice(&(body.len() as u32).to_le_bytes());
        blend.extend_from_slice(&0u64.to_le_bytes());
        blend.extend_from_slice(&0u32.to_le_bytes());
        blend.extend_from_slice(&count.to_le_bytes());
        blend.extend_from_slice(body);
    }
    std::fs::write(asset_directory.join("Hero.blend"), &blend)
        .expect("Temporary Blend file should be written");

    let preview = build_file_preview(
        repository_path.to_string_lossy().as_ref(),
        "Art/Hero.blend",
        None,
        false,
        20 * 1024 * 1024,
    )
    .expect("A Blend TEST block should return an embedded thumbnail preview");

    assert_eq!(preview.kind, "asset");
    assert_eq!(preview.mime_type, "image/png");
    assert_eq!(preview.size, blend.len() as u64);
    assert!(preview.data.starts_with(b"\x89PNG\r\n\x1a\n"));
    assert!(preview.structured_preview.is_some());
}

#[test]
fn workspace_large_blender_preview_bypasses_full_content_limit() {
    let _operation_scope = test_operation_scope();
    let (repository_path, _cleanup) =
        create_configuration_test_repository("workspace-large-blender-thumbnail-preview", "");
    let asset_directory = repository_path.join("Art");
    std::fs::create_dir_all(&asset_directory).expect("Temporary asset directory should be created");

    let mut thumbnail_body = Vec::new();
    thumbnail_body.extend_from_slice(&1u32.to_le_bytes());
    thumbnail_body.extend_from_slice(&1u32.to_le_bytes());
    thumbnail_body.extend_from_slice(&[12, 34, 56, 255]);
    let mut blend_prefix = b"BLENDER-v300".to_vec();
    for (code, body, count) in [
        (b"TEST", thumbnail_body.as_slice(), 1u32),
        (b"ENDB", &[][..], 0u32),
    ] {
        blend_prefix.extend_from_slice(code);
        blend_prefix.extend_from_slice(&(body.len() as u32).to_le_bytes());
        blend_prefix.extend_from_slice(&0u64.to_le_bytes());
        blend_prefix.extend_from_slice(&0u32.to_le_bytes());
        blend_prefix.extend_from_slice(&count.to_le_bytes());
        blend_prefix.extend_from_slice(body);
    }

    // 通过稀疏尾部把源文件扩展到 24 MiB；随机读取器应只消费开头的头部与 TEST 块。
    let asset_path = asset_directory.join("LargeHero.blend");
    let mut asset = std::fs::File::create(&asset_path).expect("Temporary Blend file should open");
    std::io::Write::write_all(&mut asset, &blend_prefix)
        .expect("Temporary Blend prefix should be written");
    asset
        .set_len(24 * 1024 * 1024)
        .expect("Temporary Blend file should be enlarged");
    drop(asset);

    let preview = build_file_preview(
        repository_path.to_string_lossy().as_ref(),
        "Art/LargeHero.blend",
        None,
        false,
        20 * 1024 * 1024,
    )
    .expect("A large Blend TEST block should bypass the full-content limit");

    assert_eq!(preview.kind, "asset");
    assert_eq!(preview.mime_type, "image/png");
    assert_eq!(preview.size, 24 * 1024 * 1024);
    assert_eq!(
        preview.content_state,
        LoreFilePreviewContentState::Available
    );
    assert!(preview.data.starts_with(b"\x89PNG\r\n\x1a\n"));
    assert!(preview.structured_preview.is_some());
}

#[test]
fn file_preview_envelope_preserves_metadata_and_payload() {
    let payload = vec![0x89, b'P', b'N', b'G'];
    let envelope = encode_file_preview_envelope(LoreFilePreview {
        path: "Content/Images/Preview.png".to_string(),
        kind: "image",
        mime_type: "image/png",
        data: payload.clone(),
        size: payload.len() as u64,
        content_state: LoreFilePreviewContentState::Available,
        structured_preview: None,
        workspace_stamp: None,
    })
    .expect("A valid preview should be encoded into an IPC envelope");

    // 即使长度字段、JSON 或正文恰好被分到两条消息，拼合后的信封也必须完全一致。
    let bytes = envelope.chunks(256 * 1024).next().unwrap();
    assert_eq!(bytes.len(), envelope.len());
    for size in [1, 3, 4, 5, 29, bytes.len() - 2, bytes.len()] {
        assert_eq!(envelope.chunks(size).count(), bytes.len().div_ceil(size));
        assert_eq!(envelope.chunks(size).flatten().collect::<Vec<_>>(), bytes);
    }
    let envelope = bytes;
    let metadata_length = u32::from_le_bytes(
        envelope[..4]
            .try_into()
            .expect("The envelope should start with a four-byte metadata length"),
    ) as usize;
    let metadata_end = 4 + metadata_length;
    let metadata: serde_json::Value = serde_json::from_slice(&envelope[4..metadata_end])
        .expect("The envelope metadata should contain valid JSON");

    assert_eq!(metadata["path"], "Content/Images/Preview.png");
    assert_eq!(metadata["kind"], "image");
    assert_eq!(metadata["contentState"], "available");
    assert_eq!(&envelope[metadata_end..], payload.as_slice());
}

#[test]
fn disabled_workspace_binary_diff_returns_metadata_without_reading_content() {
    let _operation_scope = test_operation_scope();
    let (repository_path, _cleanup) =
        create_configuration_test_repository("workspace-disabled-binary-preview", "");
    let image_directory = repository_path.join("Content").join("Images");
    std::fs::create_dir_all(&image_directory).expect("Temporary image directory should be created");
    std::fs::write(
        image_directory.join("Preview.PNG"),
        [0x89, b'P', b'N', b'G', 0x0d, 0x0a, 0x1a, 0x0a],
    )
    .expect("Temporary image should be written");

    let preview = build_file_preview(
        repository_path.to_string_lossy().as_ref(),
        "Content/Images/Preview.PNG",
        None,
        true,
        20 * 1024 * 1024,
    )
    .expect("A disabled binary Diff should return size-only metadata");

    assert_eq!(preview.kind, "image");
    assert_eq!(preview.size, 8);
    assert_eq!(
        preview.content_state,
        LoreFilePreviewContentState::MetadataOnly
    );
    assert!(preview.data.is_empty());
    assert!(preview.structured_preview.is_none());
}

#[test]
fn oversized_workspace_asset_returns_size_metadata_without_reading_content() {
    let _operation_scope = test_operation_scope();
    let (repository_path, _cleanup) =
        create_configuration_test_repository("workspace-oversized-preview", "");
    let asset_path = repository_path.join("Content").join("World.umap");
    std::fs::create_dir_all(
        asset_path
            .parent()
            .expect("Asset should have a parent directory"),
    )
    .expect("Asset directory should be created");
    let asset = std::fs::File::create(&asset_path).expect("Oversized asset should be created");
    asset
        .set_len(24 * 1024 * 1024)
        .expect("Sparse oversized asset length should be set");

    let preview = build_file_preview(
        repository_path.to_string_lossy().as_ref(),
        "Content/World.umap",
        None,
        false,
        20 * 1024 * 1024,
    )
    .expect("An oversized allowlisted asset should return size-only metadata");

    assert_eq!(preview.size, 24 * 1024 * 1024);
    assert_eq!(preview.content_state, LoreFilePreviewContentState::TooLarge);
    assert!(preview.data.is_empty());
    assert!(preview.structured_preview.is_none());
}

#[test]
fn workspace_binary_preview_honors_the_configured_size_limit() {
    let _operation_scope = test_operation_scope();
    let (repository_path, _cleanup) =
        create_configuration_test_repository("workspace-configured-preview-limit", "");
    let image_path = repository_path.join("Content").join("Configured.png");
    std::fs::create_dir_all(
        image_path
            .parent()
            .expect("Image should have a parent directory"),
    )
    .expect("Image directory should be created");
    let image = std::fs::File::create(&image_path).expect("Preview image should be created");
    image
        .set_len(2 * 1024 * 1024)
        .expect("Sparse preview image length should be set");
    drop(image);

    let limited = build_file_preview(
        repository_path.to_string_lossy().as_ref(),
        "Content/Configured.png",
        None,
        false,
        1024 * 1024,
    )
    .expect("A file above the configured limit should return metadata");
    assert_eq!(limited.content_state, LoreFilePreviewContentState::TooLarge);
    assert!(limited.data.is_empty());

    let expanded = build_file_preview(
        repository_path.to_string_lossy().as_ref(),
        "Content/Configured.png",
        None,
        false,
        3 * 1024 * 1024,
    )
    .expect("Raising the configured limit should allow the same file to load");
    assert_eq!(
        expanded.content_state,
        LoreFilePreviewContentState::Available
    );
    assert_eq!(expanded.data.len(), 2 * 1024 * 1024);
}

#[test]
fn unsupported_workspace_binary_returns_size_metadata_without_reading_content() {
    let _operation_scope = test_operation_scope();
    let (repository_path, _cleanup) =
        create_configuration_test_repository("workspace-unsupported-preview", "");
    let binary_path = repository_path
        .join("Content")
        .join("OnlineFramework.archive");
    std::fs::create_dir_all(
        binary_path
            .parent()
            .expect("Binary file should have a parent directory"),
    )
    .expect("Binary directory should be created");
    std::fs::write(&binary_path, [0_u8; 32]).expect("Unsupported binary should be written");

    let preview = build_file_preview(
        repository_path.to_string_lossy().as_ref(),
        "Content/OnlineFramework.archive",
        None,
        false,
        20 * 1024 * 1024,
    )
    .expect("An unsupported binary should return size-only metadata");

    assert_eq!(preview.kind, "binary");
    assert_eq!(preview.mime_type, "application/octet-stream");
    assert_eq!(preview.size, 32);
    assert_eq!(
        preview.content_state,
        LoreFilePreviewContentState::Unsupported
    );
    assert!(preview.data.is_empty());
    assert!(preview.structured_preview.is_none());
}

#[test]
fn revision_storage_prefers_bound_auth_identity_over_commit_identity() {
    let _operation_scope = test_operation_scope();
    let (repository_path, _cleanup) = create_configuration_test_repository(
        "revision-storage-auth-identity",
        "identity = \"commit-author\"\nremote_url = \"lore://127.0.0.1:41337\"\n",
    );
    let binding_key = repository_binding_key(&repository_path);
    auth_account_bindings()
        .lock()
        .expect("The auth binding store should be writable")
        .insert(
            binding_key.clone(),
            BoundAuthAccount {
                auth_url: "https://auth.example.com".to_owned(),
                user_id: "remote-account".to_owned(),
            },
        );

    let globals = revision_storage_globals(&repository_path)
        .expect("The revision storage globals should be constructed");

    auth_account_bindings()
        .lock()
        .expect("The auth binding store should be writable")
        .remove(&binding_key);
    assert_eq!(globals.identity.as_str(), "remote-account");
}

#[test]
fn empty_repository_path_returns_structured_error() {
    let error = validate_repository_path("  ").expect_err("An empty path must be rejected");
    assert_eq!(error.code, "empty_repository_path");
}

#[test]
fn composition_argument_builders_preserve_safe_link_and_layer_options() {
    let layer = build_layer_add_args(
        " Content/Shared ".to_owned(),
        "repository-shared".to_owned(),
        "Assets".to_owned(),
        Some(" release ".to_owned()),
    )
    .expect("A complete Layer request should be accepted");
    assert_eq!(layer.target_path.as_str(), " Content/Shared ");
    assert_eq!(layer.source_repository.as_str(), "repository-shared");
    assert_eq!(layer.source_path.as_str(), "Assets");
    assert_eq!(
        build_link_update_args(" ".to_owned(), None)
            .unwrap()
            .link_path
            .as_str(),
        " "
    );
    assert_eq!(layer.metadata.as_str(), "release");

    let link = build_link_add_args(
        "lore://127.0.0.1:41337/tools".to_owned(),
        "Tools".to_owned(),
        "/".to_owned(),
        Some(" main ".to_owned()),
        true,
    )
    .expect("A complete Link request should be accepted");
    assert_eq!(link.link.as_str(), "lore://127.0.0.1:41337/tools");
    assert_eq!(link.link_path.as_str(), "Tools");
    assert_eq!(link.source_path.as_str(), "/");
    assert_eq!(link.pin.as_str(), "main");
    assert_eq!(link.disable_branching, 1);

    let removal = build_layer_remove_args(
        "Content/Shared".to_owned(),
        "repository-shared".to_owned(),
        true,
    )
    .expect("A selected Layer can opt into an explicit purge");
    assert_eq!(removal.purge, 1);
}

#[test]
fn composition_argument_builders_reject_missing_or_control_character_fields() {
    let empty = build_link_update_args(String::new(), None)
        .expect_err("An empty Link path must be rejected before entering Lore");
    assert_eq!(empty.code, "composition_field_required");

    let invalid = build_layer_add_args(
        "Content/\nShared".to_owned(),
        "repository-shared".to_owned(),
        "Assets".to_owned(),
        None,
    )
    .expect_err("Control characters must not enter a Lore path argument");
    assert_eq!(invalid.code, "composition_field_invalid");
}

#[test]
fn conflict_session_recovers_staged_and_incoming_revisions_from_status() {
    let events = vec![serde_json::json!({
        "tagName": "repositoryStatusRevision",
        "data": {
            "revision": "11111111",
            "revisionStaged": "22222222",
            "revisionMerged": "33333333"
        }
    })];

    assert_eq!(
        conflict_revision_ids(&events),
        Some((
            "11111111".to_owned(),
            "22222222".to_owned(),
            Some("33333333".to_owned())
        ))
    );
}

#[test]
fn conflict_kind_prefers_revision_metadata_and_detects_merge_from_second_parent() {
    let cherry_pick = vec![serde_json::json!({
        "tagName": "metadata",
        "data": { "key": "cherry-picked-from" }
    })];
    let revert = vec![serde_json::json!({
        "tagName": "metadata",
        "data": { "key": "reverted-from" }
    })];
    let merge = vec![serde_json::json!({
        "tagName": "revisionInfo",
        "data": { "parent": ["11111111", "22222222"] }
    })];

    assert_eq!(
        classify_conflict_operation(&cherry_pick, Some("33333333")),
        LoreConflictOperationKind::CherryPick,
        "Cherry-pick metadata must take precedence over a generic incoming revision"
    );
    assert_eq!(
        classify_conflict_operation(&revert, None),
        LoreConflictOperationKind::Revert
    );
    assert_eq!(
        classify_conflict_operation(&merge, None),
        LoreConflictOperationKind::Merge
    );
    assert_eq!(
        classify_conflict_operation(&[], None),
        LoreConflictOperationKind::Unknown,
        "The conflict kind must not be guessed without persisted evidence"
    );
}

#[test]
fn conflict_resolution_preconditions_reject_stale_content_and_session() {
    let expected_session = LoreConflictSession {
        kind: LoreConflictOperationKind::Merge,
        current_revision: "current".to_owned(),
        staged_revision: "staged".to_owned(),
        incoming_revision: Some("incoming".to_owned()),
        link_conflicts: Vec::new(),
    };
    let changed_session = LoreConflictSession {
        staged_revision: "new-staged".to_owned(),
        ..expected_session.clone()
    };

    let content_error = validate_conflict_resolution_preconditions(
        &expected_session,
        Some(&expected_session),
        "read-time content",
        "externally changed content",
    )
    .expect_err("Externally changed content must not be overwritten");
    assert_eq!(content_error.code, "conflict_content_changed");

    let session_error = validate_conflict_resolution_preconditions(
        &expected_session,
        Some(&changed_session),
        "same content",
        "same content",
    )
    .expect_err("A changed staged Revision must invalidate the old conflict UI");
    assert_eq!(session_error.code, "conflict_session_changed");
}

#[test]
fn conflict_file_action_rejects_empty_paths_and_abort_discards_stale_selection() {
    assert_eq!(
        validate_conflict_action_paths(LoreConflictAction::Resolve, Vec::new())
            .expect_err("A file-level conflict action must not interpret an empty set as all files")
            .code,
        "conflict_paths_required"
    );
    assert_eq!(
        validate_conflict_action_paths(
            LoreConflictAction::Abort,
            vec!["Content/Conflict.txt".to_owned()]
        )
        .expect("Abort should ignore stale frontend selection"),
        Vec::<String>::new()
    );
}

#[test]
fn commit_identity_prefers_repository_configuration_and_falls_back_to_client_default() {
    let _operation_scope = test_operation_scope();
    let (repository_path, _cleanup) = create_configuration_test_repository(
        "identity-resolution",
        "identity = \"repository@example.com\"\n",
    );

    assert_eq!(
        resolve_commit_identity(
            repository_path.to_string_lossy().as_ref(),
            Some("default@example.com"),
        )
        .unwrap(),
        "repository@example.com",
    );

    update_repository_configuration(&repository_path, "", "").unwrap();
    assert_eq!(
        resolve_commit_identity(
            repository_path.to_string_lossy().as_ref(),
            Some("default@example.com"),
        )
        .unwrap(),
        "default@example.com",
    );
    assert_eq!(
        resolve_commit_identity(repository_path.to_string_lossy().as_ref(), None)
            .expect_err("Missing repository and client identities must fail before calling Lore")
            .code,
        "commit_identity_missing",
    );
}

#[test]
fn git_style_author_and_email_pass_through_as_single_lore_identity() {
    assert_eq!(
        normalize_identity(" YourName <yourname@example.com> ")
            .unwrap()
            .as_deref(),
        Some("YourName <yourname@example.com>"),
    );
}

#[test]
fn commit_globals_prefers_configured_author_identity_over_bound_auth_user_id() {
    let _operation_scope = test_operation_scope();
    let (repository_path, _cleanup) = create_configuration_test_repository(
        "commit-globals-precedence",
        "identity = \"ArnoChen <arnochen101@gmail.com>\"\nremote_url = \"lore://127.0.0.1:41337\"\n",
    );
    let binding_key = repository_binding_key(&repository_path);
    auth_account_bindings()
        .lock()
        .expect("The auth binding store should be writable")
        .insert(
            binding_key.clone(),
            BoundAuthAccount {
                user_id: "2".to_owned(),
                auth_url: "https://auth.example.com".to_owned(),
            },
        );
    let path_str = repository_path.to_string_lossy().into_owned();

    // 1. 仓库配置了作者身份时，即使绑定了认证账户，commit 仍必须优先使用仓库身份。
    let with_repo_identity = commit_globals(&path_str, Some("Default <default@example.com>"))
        .expect("Repository identity should override bound auth user ID for local commits");
    assert_eq!(
        with_repo_identity.identity.as_str(),
        "ArnoChen <arnochen101@gmail.com>"
    );

    // 2. 仓库未配置作者身份时，优先使用客户端默认身份，而不是绑定账户的数字 user_id。
    update_repository_configuration(&repository_path, "", "lore://127.0.0.1:41337").unwrap();
    let with_default_identity = commit_globals(&path_str, Some("Default <default@example.com>"))
        .expect("Client default identity should override bound auth user ID");
    assert_eq!(
        with_default_identity.identity.as_str(),
        "Default <default@example.com>"
    );

    // 3. 仓库与客户端默认身份均留空时，才回退使用绑定的认证账户 ID。
    let fallback_to_bound = commit_globals(&path_str, None)
        .expect("Bound auth account should remain fallback when no author identity is configured");
    assert_eq!(fallback_to_bound.identity.as_str(), "2");

    // 4. 解除绑定后三者全空，必须返回 commit_identity_missing。
    auth_account_bindings()
        .lock()
        .expect("The auth binding store should be writable")
        .remove(&binding_key);
    assert_eq!(
        commit_globals(&path_str, None)
            .expect_err("Missing all identities must fail")
            .code,
        "commit_identity_missing"
    );
}

#[test]
fn repository_configuration_edit_preserves_unknown_tables_and_comments() {
    let _operation_scope = test_operation_scope();
    let (repository_path, _cleanup) = create_configuration_test_repository(
        "config-update",
        concat!(
            "# Repository comment that must be preserved\n",
            "identity = \"old@example.com\"\n",
            "remote_url = \"lore://old:41337/project\"\n\n",
            "[store]\n",
            "max_size = 2048\n",
        ),
    );

    let updated =
        update_repository_configuration(&repository_path, "new@example.com", "lore://new:41337/")
            .unwrap();
    assert_eq!(updated.identity.as_deref(), Some("new@example.com"));
    assert_eq!(updated.remote_url.as_deref(), Some("lore://new:41337"));
    let config_path = repository_path.join(".lore").join("config.toml");
    let content = std::fs::read_to_string(&config_path).unwrap();
    assert!(content.contains("# Repository comment that must be preserved"));
    assert!(content.contains("[store]"));
    assert!(content.contains("max_size = 2048"));

    let cleared = update_repository_configuration(&repository_path, "", "").unwrap();
    assert_eq!(cleared.identity, None);
    assert_eq!(cleared.remote_url, None);
    let cleared_content = std::fs::read_to_string(config_path).unwrap();
    assert!(!cleared_content.contains("identity ="));
    assert!(!cleared_content.contains("remote_url ="));
    assert!(cleared_content.contains("[store]"));
}

#[cfg(unix)]
#[test]
fn repository_configuration_write_refuses_a_link_that_leaves_the_repository() {
    let repository = tempfile::tempdir().expect("temporary repository should exist");
    let outside = tempfile::tempdir().expect("outside directory should exist");
    let outside_config = outside.path().join("config.toml");
    fs::write(&outside_config, "identity = \"outside@example.com\"\n").unwrap();
    let metadata = repository.path().join(".lore");
    fs::create_dir(&metadata).unwrap();
    std::os::unix::fs::symlink(&outside_config, metadata.join("config.toml")).unwrap();

    let error = update_repository_configuration(repository.path(), "new@example.com", "")
        .expect_err("a configuration link that leaves the repository must be refused");

    assert_eq!(error.code, "repository_file_outside_repository");
    assert_eq!(
        fs::read_to_string(&outside_config).unwrap(),
        "identity = \"outside@example.com\"\n"
    );
}

#[cfg(unix)]
#[test]
fn repository_configuration_write_refuses_a_metadata_directory_linked_outside_the_repository() {
    let repository = tempfile::tempdir().expect("temporary repository should exist");
    let outside = tempfile::tempdir().expect("outside directory should exist");
    let outside_config = outside.path().join("config.toml");
    fs::write(&outside_config, "identity = \"outside@example.com\"\n").unwrap();
    std::os::unix::fs::symlink(outside.path(), repository.path().join(".lore")).unwrap();

    let error = update_repository_configuration(repository.path(), "new@example.com", "")
        .expect_err("a metadata directory that leaves the repository must be refused");

    assert_eq!(error.code, "repository_file_outside_repository");
    assert_eq!(
        fs::read_to_string(&outside_config).unwrap(),
        "identity = \"outside@example.com\"\n"
    );
}

#[cfg(unix)]
#[test]
fn repository_configuration_write_never_creates_a_dangling_link_target_outside_the_repository() {
    let repository = tempfile::tempdir().expect("temporary repository should exist");
    let outside = tempfile::tempdir().expect("outside directory should exist");
    let missing = outside.path().join("created-by-write.toml");
    let metadata = repository.path().join(".lore");
    fs::create_dir(&metadata).unwrap();
    std::os::unix::fs::symlink(&missing, metadata.join("config.toml")).unwrap();

    let error = update_repository_configuration(repository.path(), "new@example.com", "")
        .expect_err("a dangling configuration link must not be materialized");

    assert_eq!(error.code, "repository_file_unavailable");
    assert!(!missing.exists());
}

#[cfg(unix)]
#[test]
fn repository_configuration_write_follows_links_that_stay_inside_the_repository() {
    let repository = tempfile::tempdir().expect("temporary repository should exist");
    let metadata = repository.path().join(".lore");
    fs::create_dir(&metadata).unwrap();
    let shared = metadata.join("shared.toml");
    fs::write(&shared, "identity = \"old@example.com\"\n").unwrap();
    std::os::unix::fs::symlink(&shared, metadata.join("config.toml")).unwrap();

    let updated = update_repository_configuration(repository.path(), "new@example.com", "")
        .expect("a link that stays inside the repository should be written");

    assert_eq!(updated.identity.as_deref(), Some("new@example.com"));
    assert!(fs::symlink_metadata(metadata.join("config.toml"))
        .unwrap()
        .file_type()
        .is_symlink());
    assert!(fs::read_to_string(&shared)
        .unwrap()
        .contains("identity = \"new@example.com\""));
}

#[cfg(unix)]
#[test]
fn repository_configuration_write_allows_a_metadata_directory_linked_inside_the_repository() {
    let repository = tempfile::tempdir().expect("temporary repository should exist");
    let store = repository.path().join("store");
    fs::create_dir(&store).unwrap();
    fs::write(
        store.join("config.toml"),
        "identity = \"old@example.com\"\n",
    )
    .unwrap();
    std::os::unix::fs::symlink(&store, repository.path().join(".lore")).unwrap();

    update_repository_configuration(repository.path(), "new@example.com", "")
        .expect("a metadata directory that stays inside the repository should be written");

    assert!(fs::read_to_string(store.join("config.toml"))
        .unwrap()
        .contains("identity = \"new@example.com\""));
}

#[test]
fn ignore_rules_append_to_a_regular_loreignore_file() {
    let repository = tempfile::tempdir().expect("temporary repository should exist");
    fs::write(repository.path().join(".loreignore"), "*.log\n").unwrap();

    let appended = crate::lore_adapter::test_events::block_on(lore_ignore_paths(
        test_operation_context(),
        repository.path().to_string_lossy().into_owned(),
        vec!["Content/Hero.txt".to_owned()],
        false,
        None,
    ))
    .expect("a regular ignore file inside the repository should be updated");

    assert_eq!(appended, vec!["Content/Hero.txt".to_owned()]);
    assert_eq!(
        fs::read_to_string(repository.path().join(".loreignore")).unwrap(),
        "*.log\nContent/Hero.txt\n"
    );
}

#[test]
fn ignore_append_preserves_user_formatting_and_prefers_the_active_shared_file() {
    let repository = tempfile::tempdir().unwrap();
    let legacy = repository.path().join(".urcignore");
    let primary = repository.path().join(".loreignore");
    let append = || {
        crate::lore_adapter::test_events::block_on(lore_ignore_paths(
            test_operation_context(),
            repository.path().to_string_lossy().into_owned(),
            vec![
                "Logs/a.log".to_owned(),
                "tmp/bar.tmp".to_owned(),
                "tmp/foo.tmp".to_owned(),
            ],
            true,
            None,
        ))
        .unwrap()
    };
    let original = "\u{feff}  # keep this comment  \r\n\r\n  *.log  \r\n!important.log";
    fs::write(&legacy, original).unwrap();
    assert_eq!(append(), ["*.tmp"]);
    assert!(!primary.exists());
    assert!(append().is_empty());
    let expected = format!("{original}\r\n*.tmp\r\n");
    assert_eq!(fs::read_to_string(&legacy).unwrap(), expected);

    fs::write(&primary, "# shared\n").unwrap();
    assert_eq!(append(), ["*.log", "*.tmp"]);
    assert_eq!(
        fs::read_to_string(&primary).unwrap(),
        "# shared\n*.log\n*.tmp\n"
    );
    assert_eq!(fs::read_to_string(&legacy).unwrap(), expected);
}

#[test]
fn ignore_append_keeps_utf16_byte_order_and_rejects_invalid_input_without_rewriting() {
    let repository = tempfile::tempdir().unwrap();
    let ignore = repository.path().join(".loreignore");
    let append = || {
        crate::lore_adapter::test_events::block_on(lore_ignore_paths(
            test_operation_context(),
            repository.path().to_string_lossy().into_owned(),
            vec!["Temp/a.tmp".to_owned()],
            false,
            None,
        ))
    };
    for big_endian in [true, false] {
        for bom in ["\u{feff}", ""] {
            let encode = |text: &str| {
                text.encode_utf16()
                    .flat_map(|unit| {
                        if big_endian {
                            unit.to_be_bytes()
                        } else {
                            unit.to_le_bytes()
                        }
                    })
                    .collect::<Vec<_>>()
            };
            let original = format!("{bom}# generated files\r\n*.log\r\n");
            fs::write(&ignore, encode(&original)).unwrap();
            assert_eq!(append().unwrap(), ["Temp/a.tmp"]);
            assert_eq!(
                fs::read(&ignore).unwrap(),
                encode(&format!("{original}Temp/a.tmp\r\n"))
            );
        }
    }
    fs::write(&ignore, [0xff, 0xfe, 0x41]).unwrap();
    assert_eq!(append().unwrap_err().code, "ignore_read_failed");
    assert_eq!(fs::read(&ignore).unwrap(), [0xff, 0xfe, 0x41]);
}

#[test]
fn ignore_paths_match_literal_files_without_hiding_namesakes_or_interpreting_globs() {
    for (path, unrelated) in [
        ("trace.log", "folder/trace.log"),
        ("#note.md", "note.md"),
        ("!keep.txt", "keep.txt"),
        ("Art/Hero[1].png", "Art/Hero1.png"),
        ("Files/a{b,c}", "Files/ac"),
        ("Folder/file ", "Folder/file"),
        (" Temp/report", "Temp/report"),
    ] {
        let rule = build_ignore_rules(&[path.to_owned()], false)
            .unwrap()
            .remove(0);
        let parsed = parse_repository_view(&rule);
        assert!(
            repository_view_excludes(&parsed, path),
            "{path:?}: {rule:?}"
        );
        assert!(
            !repository_view_excludes(&parsed, unrelated),
            "{unrelated:?}: {rule:?}"
        );
    }
    let rule = build_ignore_rules(&["source.x[1]".to_owned()], true)
        .unwrap()
        .remove(0);
    let parsed = parse_repository_view(&rule);
    assert!(repository_view_excludes(&parsed, "nested/other.x[1]"));
    assert!(!repository_view_excludes(&parsed, "nested/other.x1"));
}

#[test]
fn ignore_rules_reject_line_breaks_before_writing_any_part_of_a_selection() {
    let repository = tempfile::tempdir().unwrap();
    for by_extension in [false, true] {
        let error = crate::lore_adapter::test_events::block_on(lore_ignore_paths(
            test_operation_context(),
            repository.path().to_string_lossy().into_owned(),
            vec!["file.log".to_owned(), "notes.tmp\n*.bak".to_owned()],
            by_extension,
            None,
        ))
        .unwrap_err();
        assert_eq!(error.code, "ignore_path_unrepresentable");
        assert!(!repository.path().join(".loreignore").exists());
    }
}

#[test]
fn instance_ignore_rules_go_to_the_lore_directory_and_never_touch_loreignore() {
    // Lore v0.14.0 reads `<Lore directory>/ignore` as the instance's own, never-committed rules.
    let repository = tempfile::tempdir().expect("temporary repository should exist");
    fs::create_dir(repository.path().join(".lore")).unwrap();
    fs::write(
        repository.path().join(".loreignore"),
        "*.log
",
    )
    .unwrap();
    let path = repository.path().to_string_lossy().into_owned();

    let appended = crate::lore_adapter::test_events::block_on(lore_ignore_paths(
        test_operation_context(),
        path.clone(),
        vec!["Saved/Local.txt".to_owned(), "Saved/Other.txt".to_owned()],
        false,
        Some(true),
    ))
    .expect("the instance ignore file should be written inside the Lore directory");
    assert_eq!(appended, vec!["Saved/Local.txt", "Saved/Other.txt"]);
    assert_eq!(
        fs::read_to_string(repository.path().join(".lore").join("ignore")).unwrap(),
        "Saved/Local.txt
Saved/Other.txt
"
    );
    assert_eq!(
        fs::read_to_string(repository.path().join(".loreignore")).unwrap(),
        "*.log
",
        "the shared repository rules stay untouched"
    );

    // Appending is idempotent and keeps what is already there.
    let appended = crate::lore_adapter::test_events::block_on(lore_ignore_paths(
        test_operation_context(),
        path.clone(),
        vec!["Saved/Local.txt".to_owned()],
        false,
        Some(true),
    ))
    .unwrap();
    assert!(appended.is_empty());

    // An extension rule is generated the same way as for the repository file.
    crate::lore_adapter::test_events::block_on(lore_ignore_paths(
        test_operation_context(),
        path,
        vec!["Saved/a.tmp".to_owned()],
        true,
        Some(true),
    ))
    .unwrap();
    assert_eq!(
        fs::read_to_string(repository.path().join(".lore").join("ignore")).unwrap(),
        "Saved/Local.txt
Saved/Other.txt
*.tmp
"
    );
}

#[test]
fn instance_ignore_rules_use_the_legacy_urc_directory_of_an_old_repository() {
    let repository = tempfile::tempdir().expect("temporary repository should exist");
    fs::create_dir(repository.path().join(".urc")).unwrap();

    crate::lore_adapter::test_events::block_on(lore_ignore_paths(
        test_operation_context(),
        repository.path().to_string_lossy().into_owned(),
        vec!["Local.txt".to_owned()],
        false,
        Some(true),
    ))
    .expect("an old repository keeps its instance rules beside its own metadata");

    assert_eq!(
        fs::read_to_string(repository.path().join(".urc").join("ignore")).unwrap(),
        "/Local.txt\n"
    );
    assert!(
        !repository.path().join(".lore").exists(),
        "no `.lore` directory may appear beside an old `.urc` repository"
    );
}

#[test]
fn instance_ignore_rules_need_an_existing_lore_directory() {
    // Without Lore metadata there is no instance to hold rules; the repository file is not a fallback.
    let repository = tempfile::tempdir().expect("temporary repository should exist");
    let error = crate::lore_adapter::test_events::block_on(lore_ignore_paths(
        test_operation_context(),
        repository.path().to_string_lossy().into_owned(),
        vec!["Local.txt".to_owned()],
        false,
        Some(true),
    ))
    .expect_err("a directory without Lore metadata has no instance ignore file");
    assert_eq!(error.code, "repository_metadata_missing");
    assert!(!repository.path().join(".loreignore").exists());
}

#[cfg(unix)]
#[test]
fn ignore_rules_refuse_a_loreignore_link_that_leaves_the_repository() {
    let repository = tempfile::tempdir().expect("temporary repository should exist");
    let outside = tempfile::tempdir().expect("outside directory should exist");
    let outside_rules = outside.path().join("global.ignore");
    fs::write(&outside_rules, "keep\n").unwrap();
    std::os::unix::fs::symlink(&outside_rules, repository.path().join(".loreignore")).unwrap();

    let error = crate::lore_adapter::test_events::block_on(lore_ignore_paths(
        test_operation_context(),
        repository.path().to_string_lossy().into_owned(),
        vec!["Content/Hero.txt".to_owned()],
        false,
        None,
    ))
    .expect_err("an ignore file that leaves the repository must not be updated");

    assert_eq!(error.code, "repository_file_outside_repository");
    assert_eq!(fs::read_to_string(&outside_rules).unwrap(), "keep\n");
}

#[test]
fn empty_file_list_maps_to_repository_root() {
    assert_eq!(validate_stage_paths(Vec::new()).unwrap(), vec!["."]);
}

#[test]
fn explicit_file_paths_preserve_spaces_and_never_expand_empty_entries_to_root() {
    let paths = ["asset", "asset ", " asset", " ", "directory / file "]
        .map(str::to_owned)
        .to_vec();
    let stage_paths = vec![
        "asset".to_owned(),
        " asset".to_owned(),
        "directory/ file".to_owned(),
    ];
    assert_eq!(
        validate_stage_paths(stage_paths.clone()).unwrap(),
        stage_paths
    );
    for path in [
        "asset ",
        " ",
        "directory /file",
        "asset.",
        "directory/C:/file",
        "file::$DATA",
        ".lore/config",
        "LORE~1/config",
    ] {
        assert_eq!(
            validate_stage_paths(vec![path.to_owned()])
                .unwrap_err()
                .code,
            "invalid_lore_node_name",
            "{path}"
        );
    }
    assert_eq!(
        validate_repository_relative_paths(paths.clone()).unwrap(),
        paths
    );
    assert_eq!(
        validate_optional_repository_relative_path(None).unwrap(),
        ""
    );
    assert_eq!(
        validate_optional_repository_relative_path(Some(String::new())).unwrap(),
        ""
    );
    for path in &paths {
        assert_eq!(
            validate_optional_repository_relative_path(Some(path.clone())).unwrap(),
            *path
        );
    }
    for paths in [
        vec![String::new()],
        vec!["asset".to_owned(), String::new()],
        vec!["../outside".to_owned()],
        vec!["directory/../../outside".to_owned()],
        vec!["/outside".to_owned()],
    ] {
        assert!(validate_stage_paths(paths).is_err());
    }
    assert_eq!(
        validate_stage_paths(vec![".".to_owned(), "./".to_owned()]).unwrap(),
        vec![".", "."]
    );
}

#[test]
fn revision_signature_rejects_whitespace() {
    assert_eq!(
        validate_revision("  ")
            .expect_err("An empty revision must be rejected")
            .code,
        "empty_revision",
    );
    assert_eq!(
        validate_revision("abc def")
            .expect_err("A revision containing whitespace must be rejected")
            .code,
        "invalid_revision",
    );
    assert_eq!(validate_revision("c7f3a81d").unwrap(), "c7f3a81d");
}

#[test]
fn file_history_clears_branch_when_revision_is_provided() {
    assert_eq!(
        validate_file_history_start(Some("main".to_owned()), Some("abcdef1234567890".to_owned()))
            .unwrap(),
        (String::new(), "abcdef1234567890".to_owned())
    );
    assert_eq!(
        validate_file_history_start(Some("main".to_owned()), None).unwrap(),
        ("main".to_owned(), String::new())
    );
    assert_eq!(
        validate_file_history_start(None, Some("bad revision".to_owned()))
            .expect_err("An invalid revision must be rejected before calling Lore")
            .code,
        "invalid_revision"
    );
}

#[test]
fn tag_name_supports_path_semantics_and_rejects_control_characters() {
    assert_eq!(
        validate_tag_name(" release/world-1.0 ").unwrap(),
        "release/world-1.0",
    );
    assert_eq!(
        validate_tag_name("  ")
            .expect_err("An empty name must be rejected")
            .code,
        "empty_tag_name",
    );
    assert_eq!(
        validate_tag_name("release\n1.0")
            .expect_err("Newline characters must be rejected")
            .code,
        "invalid_tag_name",
    );
}

#[test]
fn tag_metadata_event_parses_string_values_and_ignores_other_keys() {
    let tag = LoreTag {
        id: "tag-stable".to_owned(),
        name: "release/1.0".to_owned(),
        branch: "main".to_owned(),
        revision: "c7f3a81d".to_owned(),
        message: "First stable release".to_owned(),
        created_at: 1,
        updated_at: 2,
    };
    let event = serde_json::json!({
        "tagName": "metadata",
        "data": {
            "key": "lore-client.tag.v1/release/1.0",
            "value": {
                "tagName": "string",
                "data": serde_json::to_string(&tag).unwrap(),
            }
        }
    });
    let parsed = parse_tag_metadata_event(&event).expect("A valid tag event should be parsed");
    assert_eq!(parsed.tag, tag);
    assert_eq!(parsed.key, "lore-client.tag.v1/release/1.0");

    let unrelated = serde_json::json!({
        "tagName": "metadata",
        "data": {
            "key": "another-tool.key",
            "value": {"tagName": "string", "data": "{}"}
        }
    });
    assert!(parse_tag_metadata_event(&unrelated).is_none());
}

#[test]
fn tag_list_deduplicates_by_stable_id_and_keeps_latest_rename() {
    let old = LoreTagRecord {
        key: "lore-client.tag.v1/release/old".to_owned(),
        tag: LoreTag {
            id: "tag-stable".to_owned(),
            name: "release/old".to_owned(),
            branch: "main".to_owned(),
            revision: "c7f3a81d".to_owned(),
            message: String::new(),
            created_at: 1,
            updated_at: 2,
        },
    };
    let mut renamed = old.clone();
    renamed.key = "lore-client.tag.v1/release/new".to_owned();
    renamed.tag.name = "release/new".to_owned();
    renamed.tag.updated_at = 3;

    let result = deduplicate_tag_records(vec![old, renamed]);
    assert_eq!(result.len(), 1);
    assert_eq!(result[0].tag.name, "release/new");
}

#[test]
fn clearing_empty_tag_keys_does_not_clear_all_repository_metadata() {
    let result = clear_tag_keys(".", Vec::new());
    assert!(
        result.is_ok(),
        "An empty array must return directly from the adapter"
    );
}

#[test]
fn file_paths_are_normalized_to_forward_slashes() {
    assert_eq!(
        validate_stage_paths(vec!["Content\\Maps\\World.umap".to_owned()]).unwrap(),
        vec!["Content/Maps/World.umap"],
    );
}

#[test]
fn file_restore_path_rejects_repository_root_escape() {
    let error = validate_repository_relative_path("../outside.txt")
        .expect_err("Parent traversal must be rejected");
    assert_eq!(error.code, "invalid_repository_relative_path");
}

#[test]
fn file_restore_path_accepts_nested_repository_relative_path() {
    let path = validate_repository_relative_path("Content/Maps/World.umap")
        .expect("A valid repository-relative path should pass validation");
    assert_eq!(path, PathBuf::from("Content/Maps/World.umap"));
}

#[test]
fn file_restore_path_accepts_and_normalizes_current_directory_prefix() {
    let path = validate_repository_relative_path("./sda.txt")
        .expect("A current-directory prefix should remain valid inside the repository");
    assert_eq!(path, PathBuf::from("sda.txt"));
}

#[test]
fn user_visible_path_removes_windows_extended_prefix() {
    assert_eq!(
        display_path_without_windows_verbatim_prefix(Path::new(r"\\?\E:\Game\Lore")),
        r"E:\Game\Lore"
    );
    assert_eq!(
        display_path_without_windows_verbatim_prefix(Path::new(r"\\?\UNC\server\share\Lore")),
        r"\\server\share\Lore"
    );
}

#[test]
fn empty_file_restore_list_returns_structured_error() {
    let error =
        validate_repository_relative_paths(Vec::new()).expect_err("An empty list must be rejected");
    assert_eq!(error.code, "empty_reset_paths");
}

#[test]
fn revision_diff_accepts_empty_path_for_complete_revision() {
    assert!(validate_optional_diff_paths(Vec::new())
        .expect("A complete revision diff should accept an empty path")
        .is_empty());
    assert_eq!(
        validate_optional_diff_paths(vec!["Content/World.ini".to_owned()]).unwrap(),
        vec!["Content/World.ini"],
    );
}

#[test]
fn targeted_revision_tree_walk_prunes_unrelated_directories_and_files() {
    let paths = BTreeSet::from([
        "Content.md",
        "Content/Characters/Hero.glb",
        "Scripts2/Main.rs",
    ]);

    assert!(should_visit_revision_tree_node(0, "Content", Some(&paths)));
    assert!(should_visit_revision_tree_node(
        0,
        "Content/Characters",
        Some(&paths)
    ));
    assert!(!should_visit_revision_tree_node(0, "Scripts", Some(&paths)));
    assert!(should_visit_revision_tree_node(
        1,
        "Content/Characters/Hero.glb",
        Some(&paths)
    ));
    assert!(!should_visit_revision_tree_node(
        1,
        "Content/Characters/Villain.glb",
        Some(&paths)
    ));
    assert!(should_visit_revision_tree_node(0, "Scripts", None));
    let one = BTreeSet::from(["Art/UI/Main.png"]);
    assert!(should_visit_revision_tree_node(0, "Art", Some(&one)));
    assert!(!should_visit_revision_tree_node(0, "Ar", Some(&one)));
}

#[test]
fn real_revision_diff_recovers_only_requested_empty_files() {
    let _operation_scope = test_operation_scope();
    let directory = tempfile::tempdir().unwrap();
    let root = directory.path();
    let path = root.to_string_lossy().into_owned();
    initialize_repository(
        &path,
        "diff-scope",
        "Scoped diff",
        "lore-client-test",
        None,
        false,
        None,
    )
    .unwrap();
    let commit = |files: &[&str], message: &str| {
        crate::lore_adapter::test_events::block_on(lore_stage(
            test_operation_context(),
            path.clone(),
            files.iter().map(|file| file.to_string()).collect(),
        ))
        .unwrap();
        committed_revision(
            &crate::lore_adapter::test_events::block_on(lore_commit(
                test_operation_context(),
                path.clone(),
                message.to_owned(),
                None,
            ))
            .unwrap(),
        )
    };
    fs::write(root.join("file.txt"), "before\n").unwrap();
    let source = commit(&["file.txt"], "Baseline");
    fs::create_dir(root.join("nested")).unwrap();
    fs::write(root.join("file.txt"), "after\n").unwrap();
    fs::write(root.join("nested/empty.txt"), "").unwrap();
    fs::write(root.join("other.txt"), "").unwrap();
    let target = commit(
        &["file.txt", "nested/empty.txt", "other.txt"],
        "Change file and add empty files",
    );
    let diff = |paths: &[&str]| {
        let result = crate::lore_adapter::test_events::block_on(workspace::lore_revision_diff(
            test_operation_context(),
            path.clone(),
            Some(source.clone()),
            target.clone(),
            paths.iter().map(|path| path.to_string()).collect(),
            None,
            None,
            None,
        ))
        .unwrap();
        result
            .events
            .iter()
            .filter(|event| event["tagName"] == "fileDiff")
            .map(|event| event["data"]["path"].as_str().unwrap().to_owned())
            .collect::<Vec<_>>()
    };
    assert_eq!(diff(&["file.txt"]), ["file.txt"]);
    let mixed = diff(&["file.txt", "nested/empty.txt"]);
    assert_eq!(mixed.len(), 2);
    assert!(mixed.iter().any(|name| name == "file.txt"));
    assert!(mixed.iter().any(|name| name == "nested/empty.txt"));
    assert_eq!(diff(&[]).len(), 3);
    release_repository_cache(root).unwrap();
}

#[test]
fn revision_diff_adds_empty_new_files_without_text_hunks() {
    let source = vec![RevisionTreeFile {
        path: "existing.txt".to_owned(),
        size: 1,
        address: String::new(),
        repository: String::new(),
    }];
    let target = vec![
        source[0].clone(),
        RevisionTreeFile {
            path: "empty.txt".to_owned(),
            size: 0,
            address: String::new(),
            repository: String::new(),
        },
    ];
    let mut events = Vec::new();

    supplement_structural_diff_events(&mut events, &source, &target, None);

    assert_eq!(
        events,
        vec![serde_json::json!({
            "tagName": "fileDiff",
            "data": {
                "path": "empty.txt",
                "patch": "",
                "action": "add"
            }
        })],
    );

    /*
     * Inspector 的单文件请求同样必须补全空文件；之前按“paths 非空”跳过扫描
     * 会让这类结构变化在右侧 Diff 中完全消失。
     */
    let mut targeted_events = Vec::new();
    supplement_structural_diff_events(
        &mut targeted_events,
        &source,
        &target,
        Some(&BTreeSet::from(["empty.txt"])),
    );
    assert_eq!(targeted_events, events);
}

#[test]
fn revision_diff_invokes_tree_loaders_only_when_paths_are_missing() {
    // 短读不会开启全局进度流，直接检查加载器才能准确区分零次调用与两次快速读取。
    let mut events = vec![serde_json::json!({"tagName":"fileDiff","data":{"path":"file.txt"}})];
    let mut paths = vec!["file.txt".to_owned()];
    complete_revision_diff(&mut events, &paths, "before", "after", |_, _| {
        panic!("a complete file patch must not load either tree")
    })
    .unwrap();
    paths.push("empty.txt".to_owned());
    for (selection, expected) in [
        (paths.as_slice(), Some(BTreeSet::from(["empty.txt"]))),
        (&[][..], None),
    ] {
        let mut visits = Vec::new();
        complete_revision_diff(
            &mut events,
            selection,
            "before",
            "after",
            |revision, missing| {
                assert_eq!(missing, expected.as_ref());
                visits.push(revision.to_owned());
                Ok(Vec::new())
            },
        )
        .unwrap();
        assert_eq!(visits, ["before", "after"]);
    }
}

#[test]
fn revision_diff_only_visits_missing_paths_and_stops_scanning_at_the_patch_body() {
    let events = vec![
        serde_json::json!({"tagName":"fileDiff", "data":{
            "path":"new.txt", "patch":"move from old.txt\nmove to new.txt\ndiff --git a/old.txt b/new.txt\n"
        }}),
        serde_json::json!({"tagName":"fileDiff", "data":{
            "path":"shown.txt", "patch":"@@ -1 +1 @@\nmove from absent.txt\n"
        }}),
        serde_json::json!({"tagName":"fileDiff", "data":{
            "path":"other.txt", "patch":"diff --git a/other.txt b/other.txt\nmove from empty.txt\n"
        }}),
    ];
    let mut paths = vec![
        "old.txt".to_owned(),
        "new.txt".to_owned(),
        "shown.txt".to_owned(),
    ];
    assert_eq!(missing_revision_diff_paths(&events, &[]), None);
    assert_eq!(
        missing_revision_diff_paths(&events, &paths),
        Some(BTreeSet::new())
    );
    paths.extend([
        "empty.txt".to_owned(),
        "absent.txt".to_owned(),
        "empty.txt".to_owned(),
    ]);
    let missing = missing_revision_diff_paths(&events, &paths).unwrap();
    assert_eq!(missing, BTreeSet::from(["absent.txt", "empty.txt"]));
    let file = |path: &str| RevisionTreeFile {
        path: path.to_owned(),
        size: 0,
        address: String::new(),
        repository: String::new(),
    };
    let mut completed = events;
    supplement_structural_diff_events(
        &mut completed,
        &[file("absent.txt")],
        &[file("empty.txt"), file("not-selected.txt")],
        Some(&missing),
    );
    assert_eq!(completed.len(), 5);
    assert_eq!(completed[3]["data"]["action"], "delete");
    assert_eq!(completed[4]["data"]["action"], "add");
    assert_eq!(completed[4]["data"]["path"], "empty.txt");
}

#[test]
fn revision_diff_supplement_reads_move_source_from_patch_header() {
    let file = |path: &str| RevisionTreeFile {
        path: path.to_owned(),
        size: 1,
        address: String::new(),
        repository: String::new(),
    };
    let source = vec![file("old.txt")];
    let target = vec![file("new.txt")];
    /*
     * 这是上游 `emit_move_diff` 真实发出的形态：`fileDiff` 事件只有
     * `path` / `patch` / `action`，来源路径只在补丁头的 `move from` 行里。
     */
    let mut events = vec![serde_json::json!({
        "tagName": "fileDiff",
        "data": {
            "path": "new.txt",
            "patch": "move from old.txt\nmove to new.txt\ndiff --git a/old.txt b/new.txt\n",
            "action": "move"
        }
    })];

    supplement_structural_diff_events(&mut events, &source, &target, None);

    // 来源路径由补丁头覆盖，集合差不得再伪造一个 Delete。
    assert_eq!(events.len(), 1);
    assert_eq!(events[0]["data"]["path"], "new.txt");
}

#[test]
fn revision_diff_supplement_keeps_binary_moves_without_hunks() {
    let file = |path: &str| RevisionTreeFile {
        path: path.to_owned(),
        size: 1,
        address: String::new(),
        repository: String::new(),
    };
    let source = vec![file("old.bin")];
    let target = vec![file("new.bin")];
    // 二进制移动仍然带补丁头，只是没有正文 hunk。
    let mut events = vec![serde_json::json!({
        "tagName": "fileDiff",
        "data": {
            "path": "new.bin",
            "patch": "move from old.bin\nmove to new.bin\nBinary files differ\n",
            "action": "move"
        }
    })];

    supplement_structural_diff_events(&mut events, &source, &target, None);

    assert_eq!(events.len(), 1);
    assert!(events
        .iter()
        .all(|event| event["data"]["path"] != "old.bin"));
}

#[test]
fn revision_diff_supplement_reports_move_source_without_a_from_path_field() {
    let file = |path: &str| RevisionTreeFile {
        path: path.to_owned(),
        size: 1,
        address: String::new(),
        repository: String::new(),
    };
    let source = vec![file("old.txt")];
    let target = vec![file("new.txt")];
    /*
     * 回归：`fileDiff` 从来没有 `fromPath` 字段（那是 Revision 差异事件与状态事件才
     * 有的）。曾一度改读该键，导致来源路径恒为空、移动被额外补出一个幽灵 Delete。
     */
    let mut events = vec![serde_json::json!({
        "tagName": "fileDiff",
        "data": {
            "path": "new.txt",
            "patch": "move from old.txt\nmove to new.txt\n",
            "action": "move",
            "fromPath": ""
        }
    })];

    supplement_structural_diff_events(&mut events, &source, &target, None);

    // 空的 fromPath 不得取代补丁头成为来源路径。
    assert_eq!(events.len(), 1);
}

#[test]
fn revision_diff_supplement_adds_delete_when_no_move_source_is_reported() {
    let file = |path: &str| RevisionTreeFile {
        path: path.to_owned(),
        size: 1,
        address: String::new(),
        repository: String::new(),
    };
    let source = vec![file("old.txt")];
    let target = vec![file("new.txt")];
    let mut events = vec![serde_json::json!({
        "tagName": "fileDiff",
        "data": {
            "path": "new.txt",
            "patch": "",
            "action": "add"
        }
    })];

    supplement_structural_diff_events(&mut events, &source, &target, None);

    // 没有来源证据时，集合差仍要补出 old.txt 的 Delete，不得静默吞掉删除。
    assert_eq!(events.len(), 2);
    assert!(events
        .iter()
        .any(|event| event["data"]["path"] == "old.txt"));
}

#[test]
fn range_get_buffer_allocates_only_the_requested_range() {
    let size = 24 * 1024 * 1024;
    for (offset, length, expected) in [
        (100, 4096, 4096),
        (size - 100, 4096, 100),
        (size - 500, 0, 500),
        (size, 1024, 0),
    ] {
        let mut item = StorageItemCapture::new(offset, length, size);
        item.prepare(size).unwrap();
        item.write_chunk(offset, &vec![7; expected]).unwrap();
        assert_eq!(item.finish().unwrap(), vec![7; expected]);
    }
    assert!(StorageItemCapture::new(size + 1, 0, size)
        .prepare(size)
        .is_err());
}

#[test]
fn range_get_chunk_writes_at_content_offset_within_the_range() {
    let mut item = StorageItemCapture::new(100, 10, 200);
    item.prepare(200).unwrap();
    assert!(item.write_chunk(90, b"abc").is_err());
    assert!(item.write_chunk(109, b"abc").is_err());
    item.write_chunk(102, b"abc").unwrap();
    item.write_chunk(100, b"01").unwrap();
    item.write_chunk(105, b"56789").unwrap();
    assert_eq!(item.finish().unwrap(), b"01abc56789");
}

#[test]
fn revision_changes_pair_repeated_moves_before_copies_and_keep_partitions_distinct() {
    let file = |path: &str, address: &str, repository: &str| RevisionTreeFile {
        path: path.to_owned(),
        size: 1,
        address: address.to_owned(),
        repository: repository.to_owned(),
    };
    let source = [
        file("a", "shared", "main"),
        file("b", "shared", "main"),
        file("c", "", "main"),
        file("z", "old", "main"),
    ];
    let target = [
        file("d", "shared", "main"),
        file("e", "shared", "main"),
        file("f", "shared", "main"),
        file("g", "shared", "other"),
        file("h", "", "main"),
        file("i", "old", "main"),
        file("z", "new", "main"),
    ];
    let changes = compare_revision_tree_files(&source, &target);
    assert_eq!(
        changes
            .iter()
            .map(|change| (
                change.path.as_str(),
                change.action,
                change.source_path.as_deref()
            ))
            .collect::<Vec<_>>(),
        [
            ("c", "delete", None),
            ("d", "move", Some("a")),
            ("e", "move", Some("b")),
            ("f", "copy", None),
            ("g", "add", None),
            ("h", "add", None),
            ("i", "copy", None),
            ("z", "modify", None),
        ]
    );
}

#[test]
fn revision_change_list_compares_only_tree_metadata_and_detects_common_actions() {
    let file = |path: &str, address: &str, size: u64| RevisionTreeFile {
        path: path.to_owned(),
        size,
        address: address.to_owned(),
        repository: "repository-id".to_owned(),
    };
    let source = vec![
        file("copy-source.txt", "copy-address", 10),
        file("deleted.txt", "deleted-address", 11),
        file("modified.txt", "old-address", 12),
        file("moved-old.txt", "moved-address", 13),
        file("unchanged.txt", "same-address", 14),
    ];
    let target = vec![
        file("added.txt", "added-address", 20),
        file("copy-new.txt", "copy-address", 10),
        file("copy-source.txt", "copy-address", 10),
        file("modified.txt", "new-address", 21),
        file("moved-new.txt", "moved-address", 13),
        file("unchanged.txt", "same-address", 14),
    ];

    assert_eq!(
        compare_revision_tree_files(&source, &target),
        vec![
            LoreRevisionChange {
                path: "added.txt".to_owned(),
                source_path: None,
                action: "add",
                size: 20,
                content_classification: FileContentClassification::deferred(),
            },
            LoreRevisionChange {
                path: "copy-new.txt".to_owned(),
                source_path: None,
                action: "copy",
                size: 10,
                content_classification: FileContentClassification::deferred(),
            },
            LoreRevisionChange {
                path: "deleted.txt".to_owned(),
                source_path: None,
                action: "delete",
                size: 11,
                content_classification: FileContentClassification::deferred(),
            },
            LoreRevisionChange {
                path: "modified.txt".to_owned(),
                source_path: None,
                action: "modify",
                size: 21,
                content_classification: FileContentClassification::deferred(),
            },
            LoreRevisionChange {
                path: "moved-new.txt".to_owned(),
                source_path: Some("moved-old.txt".to_owned()),
                action: "move",
                size: 13,
                content_classification: FileContentClassification::deferred(),
            },
        ]
    );
}

#[test]
fn root_revision_change_list_marks_the_entire_target_tree_as_added() {
    let target = vec![RevisionTreeFile {
        path: "Scenes/Main.tscn".to_owned(),
        size: 42,
        address: "content-address".to_owned(),
        repository: "repository-id".to_owned(),
    }];

    assert_eq!(
        compare_revision_tree_files(&[], &target),
        vec![LoreRevisionChange {
            path: "Scenes/Main.tscn".to_owned(),
            source_path: None,
            action: "add",
            size: 42,
            content_classification: FileContentClassification::deferred(),
        }]
    );
}

#[test]
fn initial_revision_added_text_patch_contains_complete_content() {
    let patch = build_added_file_patch("Content/World.txt", b"first\nsecond");
    assert!(patch.contains("--- /dev/null"));
    assert!(patch.contains("+++ Content/World.txt"));
    assert!(patch.contains("+first\n+second"));
    assert!(patch.contains("\\ No newline at end of file"));
}

#[test]
fn ignore_rules_are_generated_and_deduplicated_by_path_or_extension() {
    let paths = vec!["Build/Client.log".to_owned(), "Saved/Server.log".to_owned()];
    assert_eq!(
        build_ignore_rules(&paths, false).unwrap(),
        vec!["Build/Client.log", "Saved/Server.log"],
    );
    assert_eq!(build_ignore_rules(&paths, true).unwrap(), vec!["*.log"],);
}

#[test]
fn ignore_extension_rejects_files_without_extensions() {
    let error = build_ignore_rules(&["LICENSE".to_owned()], true)
        .expect_err("A file without an extension must return an explicit error");
    assert_eq!(error.code, "ignore_extension_missing");
}

#[test]
fn external_diff_arguments_replace_paths_without_shell_splitting() {
    let tool = ExternalDiffTool {
        id: "diff-test".to_owned(),
        name: "Custom Tool".to_owned(),
        executable: "custom-diff".to_owned(),
        arguments: vec![
            "--left".to_owned(),
            "{before}".to_owned(),
            "--right={after}".to_owned(),
            "{beforeLabel} → {afterLabel}".to_owned(),
        ],
    };
    let arguments = resolve_external_diff_arguments(
        &tool,
        Path::new(r"C:\Temp\before file.txt"),
        Path::new(r"C:\Temp\after & file.txt"),
        "Before",
        "After",
    )
    .unwrap();

    assert_eq!(
        arguments,
        vec![
            "--left",
            r"C:\Temp\before file.txt",
            r"--right=C:\Temp\after & file.txt",
            "Before → After",
        ]
    );
}

#[test]
fn external_diff_arguments_require_both_file_placeholders() {
    let tool = ExternalDiffTool {
        id: "diff-test".to_owned(),
        name: "Broken Tool".to_owned(),
        executable: "broken-diff".to_owned(),
        arguments: vec!["{before}".to_owned()],
    };

    let error = resolve_external_diff_arguments(
        &tool,
        Path::new("before.txt"),
        Path::new("after.txt"),
        "Before",
        "After",
    )
    .expect_err("Both file placeholders are required");
    assert_eq!(error.code, "external_diff_placeholders_missing");
}

#[test]
fn external_tool_command_name_resolves_from_supplied_path() {
    let directory = tempfile::tempdir().unwrap();
    let executable = directory.path().join("studio-diff.testexe");
    fs::write(&executable, b"test executable marker").unwrap();
    let path_value = std::env::join_paths([directory.path()]).unwrap();

    let resolved = resolve_external_executable_with(
        "studio-diff",
        Some(path_value.as_os_str()),
        &[String::new(), ".testexe".to_owned()],
    );

    assert_eq!(resolved.as_deref(), Some(executable.as_path()));
}

#[cfg(windows)]
#[test]
fn external_tool_resolution_prefers_windows_launcher_over_extensionless_shell_script() {
    let directory = tempfile::tempdir().unwrap();
    let shell_script = directory.path().join("code");
    let windows_launcher = directory.path().join("code.cmd");
    fs::write(&shell_script, b"#!/usr/bin/env sh\n").unwrap();
    fs::write(&windows_launcher, b"@echo off\r\n").unwrap();
    let path_value = std::env::join_paths([directory.path()]).unwrap();

    let resolved = resolve_external_executable_with(
        "code",
        Some(path_value.as_os_str()),
        &[".CMD".to_owned(), String::new()],
    );

    assert_eq!(
        resolved.and_then(|path| fs::canonicalize(path).ok()),
        fs::canonicalize(windows_launcher).ok(),
    );
}

#[cfg(windows)]
#[test]
fn absolute_extensionless_external_tool_path_prefers_windows_launcher() {
    let directory = tempfile::tempdir().unwrap();
    let shell_script = directory.path().join("cursor");
    let windows_launcher = directory.path().join("cursor.cmd");
    fs::write(&shell_script, b"#!/usr/bin/env sh\n").unwrap();
    fs::write(&windows_launcher, b"@echo off\r\n").unwrap();

    let resolved = resolve_external_executable_with(
        shell_script.to_string_lossy().as_ref(),
        None,
        &[".CMD".to_owned(), String::new()],
    );

    assert_eq!(
        resolved.and_then(|path| fs::canonicalize(path).ok()),
        fs::canonicalize(windows_launcher).ok(),
    );
}

#[test]
fn external_merge_arguments_require_and_replace_all_four_paths() {
    let tool = ExternalDiffTool {
        id: "merge-test".to_owned(),
        name: "Studio Merge".to_owned(),
        executable: "studio-merge".to_owned(),
        arguments: vec![
            "{remote}".to_owned(),
            "{local}".to_owned(),
            "{base}".to_owned(),
            "{merged}".to_owned(),
            "{localLabel} → {remoteLabel}".to_owned(),
        ],
    };
    let labels = ExternalMergeLabels {
        base: "Base".to_owned(),
        local: "Local".to_owned(),
        remote: "Remote".to_owned(),
        merged: "Merged".to_owned(),
    };

    let arguments = resolve_external_merge_arguments(
        &tool,
        [
            Path::new("base file.txt"),
            Path::new("local file.txt"),
            Path::new("remote file.txt"),
            Path::new("merged file.txt"),
        ],
        &labels,
    )
    .unwrap();

    assert_eq!(
        arguments,
        vec![
            "remote file.txt",
            "local file.txt",
            "base file.txt",
            "merged file.txt",
            "Local → Remote",
        ]
    );
}

#[test]
fn empty_patch_is_rejected() {
    assert_eq!(
        validate_patch_content("  ")
            .expect_err("An empty patch must be rejected")
            .code,
        "empty_patch",
    );
}

/// 补丁保存命令已改为异步，测试通过同一运行时入口驱动它。
fn save_patch(
    destination_path: String,
    patch: String,
    replace_existing: bool,
) -> Result<(), LoreCommandError> {
    crate::lore_adapter::test_events::block_on(lore_write_patch_file(
        test_operation_context(),
        destination_path,
        patch,
        replace_existing,
    ))
}

#[test]
fn patch_write_command_preserves_real_unified_diff_content() {
    let directory = tempfile::tempdir().expect("A temporary patch directory should be created");
    let destination = directory.path().join("workspace.patch");
    let patch = "--- a/Content/World.txt\n+++ b/Content/World.txt\n@@ -1 +1 @@\n-old\n+new\n";

    save_patch(
        destination.to_string_lossy().into_owned(),
        patch.to_owned(),
        false,
    )
    .expect("A patch with a valid parent directory should be written");

    assert_eq!(
        std::fs::read_to_string(destination).expect("The saved patch should be readable"),
        patch,
    );
}

#[test]
fn patch_write_command_only_targets_patch_extensions() {
    let directory = tempfile::tempdir().expect("A temporary patch directory should be created");
    let patch = "--- a/a.txt\n+++ b/a.txt\n@@ -1 +1 @@\n-old\n+new\n";

    for name in ["settings.toml", "run.sh", "authorized_keys", ".bashrc"] {
        let destination = directory.path().join(name);
        let error = save_patch(
            destination.to_string_lossy().into_owned(),
            patch.to_owned(),
            true,
        )
        .expect_err("A non-patch destination must be rejected");
        assert_eq!(error.code, "invalid_patch_destination");
        assert!(!destination.exists(), "{name} must not be created");
    }

    let uppercase = directory.path().join("WORKSPACE.DIFF");
    save_patch(
        uppercase.to_string_lossy().into_owned(),
        patch.to_owned(),
        false,
    )
    .expect("Extensions are matched case-insensitively");
    assert!(uppercase.is_file());
}

#[test]
fn patch_write_command_replaces_an_existing_file_only_when_confirmed() {
    let directory = tempfile::tempdir().expect("A temporary patch directory should be created");
    let destination = directory.path().join("unconfirmed.patch");
    let patch = "--- a/a.txt\n+++ b/a.txt\n@@ -1 +1 @@\n-old\n+new\n";
    std::fs::write(&destination, "kept by the user").expect("The existing patch should be written");

    let error = save_patch(
        destination.to_string_lossy().into_owned(),
        patch.to_owned(),
        false,
    )
    .expect_err("An unconfirmed replacement must be refused");
    assert_eq!(error.code, "patch_destination_exists");
    assert_eq!(
        std::fs::read_to_string(&destination).expect("The existing patch should be readable"),
        "kept by the user",
    );

    save_patch(
        destination.to_string_lossy().into_owned(),
        patch.to_owned(),
        true,
    )
    .expect("A confirmed replacement should be written");
    assert_eq!(
        std::fs::read_to_string(&destination).expect("The replaced patch should be readable"),
        patch,
    );
}

#[cfg(unix)]
#[test]
fn confirmed_patch_replacement_refuses_a_symlink_and_leaves_its_target_alone() {
    let directory = tempfile::tempdir().expect("A temporary patch directory should be created");
    let victim = directory.path().join("victim.bashrc");
    std::fs::write(&victim, "export KEEP=1\n").expect("The link target should be written");
    let destination = directory.path().join("review.patch");
    std::os::unix::fs::symlink(&victim, &destination).expect("The symlink should be created");

    let error = save_patch(
        destination.to_string_lossy().into_owned(),
        "--- a/x\n+++ b/x\n@@ -1 +1 @@\n-a\n+b\n".to_owned(),
        true,
    )
    .expect_err("A confirmed replacement must refuse a symlink instead of following it");
    assert_eq!(error.code, "patch_destination_is_link");
    assert_eq!(
        std::fs::read_to_string(&victim).expect("The link target should be readable"),
        "export KEEP=1\n",
    );
}

#[cfg(unix)]
#[test]
fn confirmed_patch_replacement_never_creates_a_dangling_link_target() {
    let directory = tempfile::tempdir().expect("A temporary patch directory should be created");
    let outside = directory.path().join("created-by-replace.sh");
    let destination = directory.path().join("review.diff");
    std::os::unix::fs::symlink(&outside, &destination).expect("The symlink should be created");

    let error = save_patch(
        destination.to_string_lossy().into_owned(),
        "--- a/x\n+++ b/x\n@@ -1 +1 @@\n-a\n+b\n".to_owned(),
        true,
    )
    .expect_err("A dangling link must not be replaced");
    assert_eq!(error.code, "patch_destination_is_link");
    assert!(
        !outside.exists(),
        "the replacement must not create the link's target"
    );
}

#[test]
fn server_url_validates_scheme_and_removes_trailing_slash() {
    assert_eq!(
        validate_server_url(" lore://127.0.0.1:41337/ ").unwrap(),
        "lore://127.0.0.1:41337",
    );
    assert_eq!(
        validate_server_url("lores://127.0.0.1:41337").unwrap(),
        "lores://127.0.0.1:41337",
    );
    assert!(validate_server_url("https://example.com").is_err());
    assert!(
        validate_server_url("lore://127.0.0.1:41337/world").is_err(),
        "Repository configuration must store only the server root URL",
    );
}

#[test]
fn revision_history_args_preserve_branch_date_and_only_branch_filter() {
    // `date` 是 Unix 纪元毫秒（与 Revision 时间戳同一单位）；适配置原样透传，
    // 不得做单位换算，否则阈值会偏移 1000 倍。
    let args = build_revision_history_args(
        Some("revision-123".to_owned()),
        Some("main".to_owned()),
        1_743_724_799_999,
        250,
        true,
    );

    assert_eq!(args.revision.as_str(), "revision-123");
    assert_eq!(args.branch.as_str(), "main");
    assert_eq!(args.date, 1_743_724_799_999);
    assert_eq!(args.length, 250);
    assert_eq!(args.only_branch, 1);
}

#[test]
fn diagnostic_paths_reject_absolute_and_parent_traversal_inputs() {
    assert!(validate_repository_relative_path("../outside").is_err());
    assert!(validate_repository_relative_path("/outside").is_err());
    // 盘符前缀只在 Windows 上是路径前缀；Linux 上 `C:` 只是普通文件名字符。
    #[cfg(windows)]
    assert!(validate_repository_relative_path("C:\\outside").is_err());
    assert_eq!(
        validate_repository_relative_path("Content/Maps/World.umap")
            .unwrap()
            .to_string_lossy()
            .replace('\\', "/"),
        "Content/Maps/World.umap"
    );
}

#[test]
fn remote_repository_url_rejects_path_injection() {
    assert_eq!(
        build_repository_url("lore://127.0.0.1:41337/", "world").unwrap(),
        "lore://127.0.0.1:41337/world",
    );
    assert_eq!(
        build_repository_url("lore://127.0.0.1:41337", "Epic/test-lore-repo").unwrap(),
        "lore://127.0.0.1:41337/Epic/test-lore-repo",
    );
    assert!(build_repository_url("lore://127.0.0.1:41337", "../world").is_err());
    assert!(build_repository_url("lore://127.0.0.1:41337", "Epic/../world").is_err());
    assert!(build_repository_url("lore://127.0.0.1:41337", "Epic//world").is_err());
}

#[test]
fn directory_probe_finds_repository_root_and_preserves_damaged_metadata() {
    let _operation_scope = test_operation_scope();
    let (repository_path, _cleanup) = create_configuration_test_repository("directory-probe", "");
    let nested_path = repository_path.join("Content").join("Maps");
    std::fs::create_dir_all(&nested_path)
        .expect("The repository test subdirectory should be created");

    let probe = probe_repository_directory(&nested_path);
    assert!(matches!(probe.kind, RepositoryDirectoryKind::Repository));
    assert_eq!(
        probe.repository_path.as_deref(),
        Some(display_path_without_windows_verbatim_prefix(
            &repository_path,
        ))
        .as_deref(),
    );

    /*
     * 仅存在 `.lore` 目录就必须判定为受管理目录。后续真实打开会报告配置损坏，
     * 但绝不能展示初始化入口覆盖用户的修复现场。
     */
    std::fs::remove_file(repository_path.join(".lore").join("config.toml"))
        .expect("The test configuration should be removable");
    let damaged_probe = probe_repository_directory(&nested_path);
    assert!(matches!(
        damaged_probe.kind,
        RepositoryDirectoryKind::Repository
    ));
}

#[test]
fn ordinary_nonempty_directory_can_be_initialized_without_persisting_client_identity() {
    let _operation_scope = test_operation_scope();
    let unique = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .expect("System time should be later than the Unix epoch")
        .as_nanos();
    let repository_path =
        std::env::temp_dir().join(format!("lore-client-initialize-ordinary-{unique}"));
    let _cleanup = TemporaryRepository::new(repository_path.clone());
    std::fs::create_dir_all(&repository_path)
        .expect("The ordinary test directory should be created");
    std::fs::write(repository_path.join("existing.txt"), "must be preserved")
        .expect("An existing file should be created in the directory");

    let initialized = initialize_repository(
        repository_path.to_string_lossy().as_ref(),
        "ordinary-project",
        "Ordinary directory initialization test",
        "",
        Some("client-default@example.com"),
        false,
        None,
    )
    .expect("An ordinary nonempty directory should initialize in place");

    assert_eq!(initialized.result.status, 0);
    assert!(repository_path.join(".lore").is_dir());
    assert_eq!(
        std::fs::read_to_string(repository_path.join("existing.txt")).unwrap(),
        "must be preserved",
    );
    assert_eq!(
        read_repository_configuration(&repository_path)
            .unwrap()
            .identity,
        None,
        "The client default identity must not be persisted into repository configuration",
    );
    /*
     * 初始化完成并不代表仓库已经可供客户端使用。这里继续经过“打开仓库”必经的
     * Status 边界，防止空仓库把全零 Revision 当成真实对象并在首次打开时失败。
     */
    let status = crate::lore_adapter::test_events::block_on(lore_repository_status(
        test_operation_context(),
        repository_path.to_string_lossy().into_owned(),
    ))
    .expect("A newly initialized repository should be readable immediately");
    assert_eq!(status.status, 0);
    let history = crate::lore_adapter::test_events::block_on(lore_revision_history(
        test_operation_context(),
        repository_path.to_string_lossy().into_owned(),
        Some(100),
        None,
        None,
        None,
        None,
    ))
    .expect(
        "An empty repository should expose an empty history without resolving the zero Revision",
    );
    assert_eq!(history.status, 0);
    assert!(
        history.entries.is_empty(),
        "A newly initialized repository must not invent a Revision entry"
    );
    release_repository_cache(&repository_path)
        .expect("Lore path cache should be released before test cleanup");
}

#[test]
fn native_repository_id_is_converted_to_fixed_length_hex() {
    let _operation_scope = test_operation_scope();
    let (repository_path, _cleanup) = create_configuration_test_repository("repository-id", "");
    let expected = (0_u8..16)
        .map(|byte| format!("{byte:02x}"))
        .collect::<String>();
    std::fs::write(
        repository_path.join(".lore").join("id"),
        (0_u8..16).collect::<Vec<_>>(),
    )
    .expect("The test repository ID should be written");

    assert_eq!(read_repository_id(&repository_path).unwrap(), expected);
}

#[test]
fn clone_target_and_layer_options_enforce_stable_boundaries() {
    assert_eq!(
        validate_optional_clone_target(Some(" release/1.0 ".to_owned())).unwrap(),
        "release/1.0"
    );
    assert_eq!(
        validate_optional_clone_target(Some("bad\nbranch".to_owned()))
            .expect_err("Control characters must be rejected before calling Lore")
            .code,
        "invalid_clone_target"
    );
    assert_eq!(
        validate_clone_layer(
            Some("world-lighting".to_owned()),
            Some("build-id".to_owned())
        )
        .unwrap(),
        ("world-lighting".to_owned(), "build-id".to_owned())
    );
    assert_eq!(
        validate_clone_layer(None, Some("build-id".to_owned()))
            .expect_err("A metadata key without a Layer repository must be rejected")
            .code,
        "clone_layer_repository_required"
    );
    assert_eq!(
        validate_clone_layer(Some("../world".to_owned()), None)
            .expect_err("A Layer repository must remain one safe remote name")
            .code,
        "invalid_clone_layer_repository"
    );
}

#[test]
fn bare_clone_rejects_options_that_lore_would_ignore() {
    validate_bare_clone_options(true, None, false, "", &[], &[], false, 0)
        .expect("A plain Bare Clone should remain valid");

    let direct_write_error = validate_bare_clone_options(true, None, true, "", &[], &[], false, 0)
        .expect_err("A Bare Clone must reject direct file writing");
    assert_eq!(
        direct_write_error.code,
        "clone_bare_materialization_options"
    );

    let error = validate_bare_clone_options(
        true,
        Some("C:\\views\\world.view"),
        false,
        "",
        &[],
        &[],
        false,
        0,
    )
    .expect_err("A Bare Clone must reject materialization-only options");
    assert_eq!(error.code, "clone_bare_materialization_options");

    let dependency_error = validate_bare_clone_options(
        true,
        None,
        false,
        "",
        &["Content/World.umap".to_owned()],
        &[],
        true,
        4,
    )
    .expect_err("A Bare Clone must reject dependency materialization");
    assert_eq!(dependency_error.code, "clone_bare_materialization_options");
}

#[test]
fn repository_list_authentication_error_maps_to_stable_state() {
    let result = LoreOperationResult {
        request_id: test_operation_context().request_id,
        workspace_key: None,
        operation: "repository.list",
        status: -1,
        duration_ms: 1,
        events: vec![serde_json::json!({
            "tagName": "complete",
            "data": {
                "status": -1,
                "error": {
                    "errorCode": -1,
                    "message": "Failed to list repositories: code: 'The request does not have valid authentication credentials'"
                }
            }
        })],
    };

    assert!(operation_requires_authentication(&result));
}

#[test]
fn authentication_failure_with_structured_not_authenticated_code_is_recognized() {
    // Lore 0.10.0 把错误码重排后，认证失败以结构化 FFI 码 16 终止；事件文本
    // 不再包含旧的 gRPC 认证描述，识别必须只依赖状态码。
    let result = LoreOperationResult {
        request_id: test_operation_context().request_id,
        workspace_key: None,
        operation: "repository.list",
        status: super::runtime::LORE_FFI_ERROR_NOT_AUTHENTICATED,
        duration_ms: 1,
        events: vec![serde_json::json!({
            "tagName": "complete",
            "data": {
                "status": super::runtime::LORE_FFI_ERROR_NOT_AUTHENTICATED,
                "error": {
                    "errorCode": super::runtime::LORE_FFI_ERROR_NOT_AUTHENTICATED,
                    "message": "Not authenticated"
                }
            }
        })],
    };

    assert!(operation_requires_authentication(&result));
}

#[test]
fn unrelated_structured_error_code_is_not_treated_as_authentication() {
    // RepositoryNotFound（码 89）等具体错误码不得被误判为需要认证，否则远端
    // Create 会错误地启动交互登录并可能重复创建仓库。
    let result = LoreOperationResult {
        request_id: test_operation_context().request_id,
        workspace_key: None,
        operation: "repository.create.remote",
        status: 89,
        duration_ms: 1,
        events: vec![serde_json::json!({
            "tagName": "complete",
            "data": {
                "status": 89,
                "error": {
                    "errorCode": 89,
                    "message": "Repository not found"
                }
            }
        })],
    };

    assert!(!operation_requires_authentication(&result));
}

#[test]
fn connection_stage_credential_failure_is_recognized_as_authentication() {
    // Lore 在连接建立阶段缺少可用凭据时以 NotConnected（码 29）终止，
    // 详细消息带 "Not authenticated"；这是用户真实日志中的形态，必须被识别为
    // 需要重新认证，而不是当成普通网络故障。
    let result = LoreOperationResult {
        request_id: test_operation_context().request_id,
        workspace_key: None,
        operation: "revision_tree.load",
        status: super::runtime::LORE_FFI_ERROR_NOT_CONNECTED,
        duration_ms: 1,
        events: vec![serde_json::json!({
            "tagName": "complete",
            "data": {
                "status": super::runtime::LORE_FFI_ERROR_NOT_CONNECTED,
                "error": {
                    "errorCode": super::runtime::LORE_FFI_ERROR_NOT_CONNECTED,
                    "message": "Not connected to remote: Not authenticated"
                }
            }
        })],
    };

    assert!(operation_requires_authentication(&result));
}

#[test]
fn plain_connection_refusal_is_not_treated_as_authentication() {
    // 码 29 只有在事件文本给出认证语义时才代表凭据失效；纯网络拒绝必须保持
    // offline 语义，避免服务器宕机被误报成“请重新登录”。
    let result = LoreOperationResult {
        request_id: test_operation_context().request_id,
        workspace_key: None,
        operation: "revision_tree.load",
        status: super::runtime::LORE_FFI_ERROR_NOT_CONNECTED,
        duration_ms: 1,
        events: vec![serde_json::json!({
            "tagName": "complete",
            "data": {
                "status": super::runtime::LORE_FFI_ERROR_NOT_CONNECTED,
                "error": {
                    "errorCode": super::runtime::LORE_FFI_ERROR_NOT_CONNECTED,
                    "message": "Not connected to remote: connection refused"
                }
            }
        })],
    };

    assert!(!operation_requires_authentication(&result));
}

#[test]
fn not_authorized_permission_error_is_not_treated_as_authentication() {
    // NotAuthorized 是已认证但无权限，属于账户权限问题；重新登录不会改变结果，
    // 不得触发重新认证流程。该码跨版本发生过变化，因此测试覆盖当前取值。
    let result = LoreOperationResult {
        request_id: test_operation_context().request_id,
        workspace_key: None,
        operation: "repository.list",
        status: 17,
        duration_ms: 1,
        events: vec![serde_json::json!({
            "tagName": "complete",
            "data": {
                "status": 17,
                "error": {
                    "errorCode": 17,
                    "message": "Not authorized to access repository"
                }
            }
        })],
    };

    assert!(!operation_requires_authentication(&result));
}

#[test]
fn operation_success_error_renders_known_ffi_code_name() {
    let result = LoreOperationResult {
        request_id: test_operation_context().request_id,
        workspace_key: None,
        operation: "revision_tree.child",
        status: 29,
        duration_ms: 1,
        events: vec![serde_json::json!({
            "tagName": "complete",
            "data": {
                "status": 29,
                "error": {
                    "errorCode": 29,
                    "message": "Not connected to remote: connection refused"
                }
            }
        })],
    };

    let error = ensure_operation_success(&result, "Read revision tree")
        .expect_err("A nonzero status must map to a structured error");
    assert_eq!(error.code, "revision_tree_read_failed");
    assert!(
        error.message.contains("status code 29, NotConnected"),
        "known FFI codes should render a readable name: {}",
        error.message
    );
    assert!(error.message.contains("connection refused"));
}

#[test]
fn operation_success_unknown_status_code_keeps_numeric_detail() {
    // 内部错误 -1 必须保留数字原样，绝不猜测更具体的错误语义。
    let result = LoreOperationResult {
        request_id: test_operation_context().request_id,
        workspace_key: None,
        operation: "revision_tree.child",
        status: -1,
        duration_ms: 1,
        events: vec![serde_json::json!({
            "tagName": "complete",
            "data": {
                "status": -1,
                "error": {
                    "errorCode": -1,
                    "message": "internal failure"
                }
            }
        })],
    };

    let error = ensure_operation_success(&result, "Read revision tree")
        .expect_err("A nonzero status must map to a structured error");
    assert!(error.message.contains("status code -1"));
    // 未知码不得附带任何错误名称。
    assert!(!error.message.contains("status code -1,"));
}

#[test]
fn clone_target_rejects_nonempty_directory() {
    let unique = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .expect("System time should be later than the Unix epoch")
        .as_nanos();
    let parent = std::env::temp_dir().join(format!("lore-client-clone-target-{unique}"));
    let _cleanup = TemporaryRepository::new(parent.clone());
    let destination = parent.join("world");
    std::fs::create_dir_all(&destination).expect("The test directory should be created");
    std::fs::write(destination.join("existing.txt"), "preserve")
        .expect("The test file should be written");

    let result = validate_clone_destination(parent.to_string_lossy().as_ref(), "world");
    assert!(
        result.is_err(),
        "A nonempty directory must be rejected to avoid overwriting user files"
    );
}

#[test]
fn clone_target_rejects_both_platform_path_separators() {
    let unique = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .expect("System time should be later than the Unix epoch")
        .as_nanos();
    let parent = std::env::temp_dir().join(format!("lore-client-clone-separators-{unique}"));
    let _cleanup = TemporaryRepository::new(parent.clone());
    std::fs::create_dir_all(&parent).expect("The test parent directory should be created");
    let parent = parent.to_string_lossy();

    for directory_name in ["nested/directory", r"nested\directory"] {
        let error = validate_clone_destination(parent.as_ref(), directory_name)
            .expect_err("Both Windows and Unix path separators must be rejected");
        assert_eq!(error.code, "invalid_clone_directory");
    }
}

#[test]
fn clone_target_rejects_windows_reserved_names_on_every_platform() {
    let unique = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .expect("System time should be later than the Unix epoch")
        .as_nanos();
    let parent = std::env::temp_dir().join(format!("lore-client-clone-reserved-{unique}"));
    let _cleanup = TemporaryRepository::new(parent.clone());
    std::fs::create_dir_all(&parent).expect("The test parent directory should be created");
    let parent = parent.to_string_lossy();

    for directory_name in [
        "CON",
        "nul.txt",
        "COM1",
        "LPT9.logs",
        "trailing.",
        "trailing ",
    ] {
        let error = validate_clone_destination(parent.as_ref(), directory_name)
            .expect_err("Windows reserved names must be rejected on every platform");
        assert_eq!(error.code, "invalid_clone_directory");
    }
}

#[test]
fn clone_target_accepts_a_portable_unicode_directory_name() {
    let unique = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .expect("System time should be later than the Unix epoch")
        .as_nanos();
    let parent = std::env::temp_dir().join(format!("lore-client-clone-portable-{unique}"));
    let _cleanup = TemporaryRepository::new(parent.clone());
    std::fs::create_dir_all(&parent).expect("The test parent directory should be created");

    let destination = validate_clone_destination(parent.to_string_lossy().as_ref(), "世界-project")
        .expect("A portable Unicode directory name should be accepted");
    assert_eq!(
        destination,
        std::fs::canonicalize(&parent)
            .expect("The test parent directory should be canonicalizable")
            .join("世界-project")
    );
}

#[test]
fn instance_clone_target_must_be_new_and_use_a_portable_single_level_name() {
    let unique = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .expect("System time should be later than the Unix epoch")
        .as_nanos();
    let parent = std::env::temp_dir().join(format!("lore-client-instance-clone-{unique}"));
    let _cleanup = TemporaryRepository::new(parent.clone());
    std::fs::create_dir_all(&parent).expect("The test parent directory should be created");
    std::fs::create_dir(parent.join("empty")).expect("The empty directory should be created");
    std::fs::write(parent.join("file.txt"), "preserve").expect("The test file should be written");
    let parent_text = parent.to_string_lossy();

    let destination = validate_instance_clone_destination(parent_text.as_ref(), "世界-copy")
        .expect("A fresh portable single-level name should be accepted");
    assert_eq!(
        destination,
        std::fs::canonicalize(&parent)
            .expect("The test parent directory should be canonicalizable")
            .join("世界-copy")
    );

    // Lore 自己创建目标，任何已存在的目标（包括空目录）都必须提前拒绝，这与 Clone 允许空目录不同。
    for existing in ["empty", "file.txt"] {
        let error = validate_instance_clone_destination(parent_text.as_ref(), existing)
            .expect_err("An existing destination must be refused");
        assert_eq!(
            error.code, "instance_clone_destination_exists",
            "{existing}"
        );
    }

    for name in [
        "",
        ".",
        "..",
        "nested/directory",
        r"nested\directory",
        "CON",
        "trailing.",
        "trailing ",
        "bad\nname",
    ] {
        let error = validate_instance_clone_destination(parent_text.as_ref(), name)
            .expect_err("Non-portable or multi-level names must be refused");
        assert_eq!(error.code, "invalid_instance_clone_directory", "{name:?}");
    }

    let missing_parent = parent.join("missing");
    assert!(
        validate_instance_clone_destination(missing_parent.to_string_lossy().as_ref(), "copy")
            .is_err(),
        "The parent directory must already exist"
    );
}

#[cfg(unix)]
#[test]
fn instance_clone_target_treats_a_dangling_symlink_as_existing() {
    // 上游把指向不存在位置的符号链接也算“已存在”；`Path::exists` 会跟随链接而误报不存在。
    let unique = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .expect("System time should be later than the Unix epoch")
        .as_nanos();
    let parent = std::env::temp_dir().join(format!("lore-client-instance-clone-link-{unique}"));
    let _cleanup = TemporaryRepository::new(parent.clone());
    std::fs::create_dir_all(&parent).expect("The test parent directory should be created");
    std::os::unix::fs::symlink(parent.join("nowhere"), parent.join("dangling"))
        .expect("The dangling link should be created");

    let error = validate_instance_clone_destination(parent.to_string_lossy().as_ref(), "dangling")
        .expect_err("A dangling symbolic link already occupies the destination");
    assert_eq!(error.code, "instance_clone_destination_exists");
}

#[test]
fn real_lore_repository_can_be_created_and_events_read() {
    let unique = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .expect("System time should be later than the Unix epoch")
        .as_nanos();
    let repository_path = std::env::temp_dir().join(format!("lore-client-smoke-{unique}"));
    std::fs::create_dir_all(&repository_path)
        .expect("The temporary test directory should be created");
    let operation_context = OperationContext {
        workspace_key: Some(display_path_without_windows_verbatim_prefix(
            &std::fs::canonicalize(&repository_path).unwrap(),
        )),
        ..test_operation_context()
    };
    let _operation_scope = OperationContextScope::enter(operation_context.clone());
    let _cleanup = TemporaryRepository::new(repository_path.clone());

    let globals = LoreGlobalArgs {
        repository_path: repository_path.as_path().into(),
        working_directory: repository_path.as_path().into(),
        identity: "lore-client-test".into(),
        offline: 1,
        ..Default::default()
    };
    let create_result = run_operation("repository.create", {
        let globals = globals.clone();
        move |callback| {
            lore::runtime().block_on(lore::repository::create(
                globals,
                LoreRepositoryCreateArgs {
                    repository_url: format!("lore://localhost/{unique}").into(),
                    description: "Lore Client smoke test".into(),
                    id: LoreString::default(),
                    use_shared_store: LoreSharedStoreMode::Inherit,
                    shared_store_path: LoreString::default(),
                    vfs: LoreVfsType::None,
                },
                callback,
            ))
        }
    })
    .expect("The create operation should return a structured result");
    assert_eq!(
        create_result.status, 0,
        "An offline Lore repository should be created"
    );
    assert!(
        create_result
            .events
            .iter()
            .any(|event| event["tagName"] == "repositoryCreate"),
        "The create operation should produce a repositoryCreate event",
    );

    /*
     * 创建命令会把显式 identity 保存到仓库配置。后续操作刻意不再向
     * LoreGlobalArgs 传 identity，用来验证生产客户端的 global_args 路径：
     * Lore 必须从仓库配置恢复执行身份，而不是要求每条命令重复携带作者。
     */
    let globals = LoreGlobalArgs {
        repository_path: repository_path.as_path().into(),
        working_directory: repository_path.as_path().into(),
        offline: 1,
        ..Default::default()
    };

    std::fs::write(repository_path.join("hello.txt"), "hello lore")
        .expect("The test file should be written");
    // 真实 PNG 通常会超过 Lore 的小内容内联范围，因此夹具保留 PNG 文件头并
    // 扩展到 1 MB，用来覆盖分块 Store 读取而不依赖图片解码器。
    let mut root_png_bytes = vec![0u8; 1024 * 1024];
    root_png_bytes[..8].copy_from_slice(&[0x89, b'P', b'N', b'G', 0x0d, 0x0a, 0x1a, 0x0a]);
    std::fs::write(repository_path.join("root-preview.png"), &root_png_bytes)
        .expect("The root revision test image should be written");
    let stage_result = run_operation("file.stage", {
        let globals = globals.clone();
        move |callback| {
            lore::runtime().block_on(lore::file::stage(
                globals,
                LoreFileStageArgs {
                    paths: LoreArray::from_vec(vec![
                        LoreString::from("hello.txt"),
                        LoreString::from("root-preview.png"),
                    ]),
                    case_change: 0,
                    scan: 1,
                },
                callback,
            ))
        }
    })
    .expect("The stage operation should return a structured result");
    assert_eq!(stage_result.status, 0, "A real file should be staged");

    let status_result = run_operation("repository.status", {
        let globals = globals.clone();
        move |callback| {
            lore::runtime().block_on(lore::repository::status(
                globals,
                LoreRepositoryStatusArgs {
                    staged: 1,
                    scan: 0,
                    check_dirty: 0,
                    reset: 0,
                    sync_point: 0,
                    revision_only: 0,
                    count: 1,
                    paths: LoreArray::default(),
                },
                callback,
            ))
        }
    })
    .expect("The status operation should return a structured result");
    assert_eq!(
        status_result.status, 0,
        "The real repository status should be readable"
    );
    assert!(
        status_result.events.iter().any(|event| {
            event["tagName"] == "repositoryStatusFile" && event["data"]["path"] == "hello.txt"
        }),
        "The status event should contain the real staged file",
    );

    let commit_result = run_operation("revision.commit", {
        let globals = globals.clone();
        move |callback| {
            lore::runtime().block_on(lore::revision::commit(
                globals,
                LoreRevisionCommitArgs {
                    message: "Create the branch test starting point".into(),
                    ..Default::default()
                },
                callback,
            ))
        }
    })
    .expect("The commit operation should return a structured result");
    assert_eq!(
        commit_result.status, 0,
        "A real revision should be committed"
    );
    let source_revision = commit_result
        .events
        .iter()
        .find(|event| event["tagName"] == "revisionCommitRevision")
        .and_then(|event| event["data"]["revision"].as_str())
        .expect("The commit event should provide the source revision")
        .to_owned();

    /*
     * 初始 Revision 没有父节点，生产适配层必须从不可变树读取内容并显式与
     * 空树比较，不能回退到当前工作区或返回空 Diff。
     */
    let initial_diff = build_initial_revision_diff(
        repository_path.to_string_lossy().as_ref(),
        &source_revision,
        &[],
        3,
    )
    .expect("The initial revision diff should be generated from the immutable tree");
    assert!(
        initial_diff.events.iter().any(|event| {
            event["tagName"] == "fileDiff"
                && event["data"]["path"] == "hello.txt"
                && event["data"]["patch"]
                    .as_str()
                    .is_some_and(|patch| patch.contains("+hello lore"))
        }),
        "Added text from the initial revision must appear in fileDiff",
    );

    let root_png_preview = build_file_preview(
        repository_path.to_string_lossy().as_ref(),
        "root-preview.png",
        Some(&source_revision),
        false,
        20 * 1024 * 1024,
    )
    .expect("The root revision PNG should return real preview content from the immutable store");
    assert_eq!(root_png_preview.kind, "image");
    assert_eq!(root_png_preview.mime_type, "image/png");
    assert_eq!(root_png_preview.size, root_png_bytes.len() as u64);

    /*
     * 直接覆盖生产 View 应用组合：先只保留 hello.txt，确认二进制文件从
     * 工作区撤除；再清空规则，确认 Lore 能从不可变 Store 重新物化它。
     * 这同时防止 keep-alive 让 Sync 继续使用替换前 Filter 的回归。
     */
    let selective_view_result = apply_repository_view(
        repository_path.to_string_lossy().into_owned(),
        source_revision.clone(),
        "**\n!hello.txt\n".to_owned(),
    )
    .expect("Applying a selective View should synchronize the real repository");
    assert_eq!(
        selective_view_result.result.status, 0,
        "Selective View synchronization should succeed"
    );
    assert_eq!(selective_view_result.preview.dematerialize_files, 1);
    assert!(
        repository_path.join("hello.txt").is_file(),
        "The included file should remain materialized"
    );
    assert!(
        !repository_path.join("root-preview.png").exists(),
        "The excluded file should be removed from the workspace"
    );

    let full_view_result = apply_repository_view(
        repository_path.to_string_lossy().into_owned(),
        source_revision.clone(),
        String::new(),
    )
    .expect("Clearing the View should restore full materialization");
    assert_eq!(
        full_view_result.result.status, 0,
        "Full materialization synchronization should succeed"
    );
    assert_eq!(full_view_result.preview.materialize_files, 1);
    assert!(
        repository_path.join("root-preview.png").is_file(),
        "Clearing the View should rematerialize the excluded file"
    );

    let history_result = run_operation("revision.history", {
        let globals = globals.clone();
        move |callback| {
            lore::runtime().block_on(lore::revision::history(
                globals,
                LoreRevisionHistoryArgs {
                    revision: LoreString::default(),
                    branch: LoreString::default(),
                    date: 0,
                    length: 10,
                    only_branch: 0,
                },
                callback,
            ))
        }
    })
    .expect("The history operation should return a structured result");
    assert_eq!(
        history_result.status, 0,
        "Real revision history should be readable"
    );
    assert!(
        history_result.events.iter().any(|event| {
            event["tagName"] == "metadata"
                && matches!(
                    event["data"]["key"].as_str(),
                    Some("created-by" | "committed-by")
                )
                && event["data"]["value"]["data"] == "lore-client-test"
        }),
        "A later commit without an explicit identity should use repository configuration metadata",
    );
    let raw_entry = history_result
        .events
        .iter()
        .find(|event| {
            event["tagName"] == "revisionHistoryEntry"
                && event["data"]["revision"] == source_revision
        })
        .expect("Real Lore history should include the committed revision");
    assert_eq!(
        raw_entry["data"]["parent"],
        serde_json::json!(vec!["0".repeat(64); 2]),
        "Lore encodes the root revision using two zero parent hashes"
    );
    let raw_timestamp = history_result
        .events
        .iter()
        .find(|event| event["tagName"] == "metadata" && event["data"]["key"] == "timestamp")
        .and_then(|event| event["data"]["value"]["data"].as_u64())
        .expect("Lore timestamp metadata should contain an unsigned numeric value.data");
    assert!(
        raw_timestamp >= 100_000_000_000,
        "New Lore commits should store milliseconds"
    );
    let history_dto = crate::lore_adapter::test_events::block_on(lore_revision_history(
        operation_context.clone(),
        repository_path.to_string_lossy().into_owned(),
        Some(10),
        Some(source_revision.clone()),
        None,
        None,
        None,
    ))
    .expect("The production history command should project real Lore metadata into its DTO");
    assert_eq!(history_dto.status, 0);
    assert_eq!(history_dto.request_id, operation_context.request_id);
    assert_eq!(history_dto.workspace_key, operation_context.workspace_key);
    assert_eq!(
        history_dto.entries,
        vec![LoreRevisionHistoryEntry {
            revision: source_revision.clone(),
            revision_number: raw_entry["data"]["revisionNumber"]
                .as_u64()
                .expect("Lore should emit a numeric revision number"),
            parent_ids: Vec::new(),
            message: "Create the branch test starting point".to_owned(),
            author_identity: "lore-client-test".to_owned(),
            committed_at: Some(raw_timestamp),
        }]
    );
    assert!(!history_dto.events.iter().any(|event| matches!(
        event["tagName"].as_str(),
        Some("revisionHistory" | "revisionHistoryEntry" | "metadata")
    )));
    assert_eq!(
        external_merge_ancestor_order(repository_path.to_string_lossy().as_ref(), &source_revision)
            .expect("External Merge should consume typed history entries"),
        vec![source_revision.clone()]
    );

    /*
     * 直接调用生产组合函数，覆盖“精确切换来源 → 创建分支”的真实 Lore 路径。
     * 来源与恢复锚点相同，可以同时验证当前工作区入口不会依赖前端伪造状态。
     */
    let branch_result = run_branch_create_from(
        repository_path.to_string_lossy().into_owned(),
        "feature/from-revision".to_owned(),
        "main".to_owned(),
        source_revision.clone(),
        "main".to_owned(),
        source_revision.clone(),
        String::new(),
    )
    .expect("Creating a branch from a revision should return a structured result");
    assert_eq!(branch_result.request_id, operation_context.request_id);
    assert_eq!(branch_result.workspace_key, operation_context.workspace_key);
    assert_eq!(
        branch_result.status, 0,
        "A branch should be created from a real revision"
    );
    assert!(
        ["sourceCheckout", "create"].iter().all(|phase| {
            branch_result.events.iter().any(|event| {
                event["tagName"] == "adapterOperationPhase" && event["data"]["phase"] == *phase
            })
        }),
        "The combined operation should preserve source checkout and creation stage events",
    );

    /*
     * 再用已存在名称触发创建失败，验证组合命令确实执行恢复阶段，
     * 而不是把工作区留在刚刚切换过去的来源 Branch。
     */
    let duplicate_result = run_branch_create_from(
        repository_path.to_string_lossy().into_owned(),
        "feature/from-revision".to_owned(),
        "main".to_owned(),
        source_revision.clone(),
        "feature/from-revision".to_owned(),
        source_revision.clone(),
        String::new(),
    )
    .expect("Duplicate branch creation should also return a structured result");
    assert_eq!(duplicate_result.request_id, operation_context.request_id);
    assert_eq!(
        duplicate_result.workspace_key,
        operation_context.workspace_key
    );
    assert_ne!(
        duplicate_result.status, 0,
        "Lore must reject a duplicate branch name"
    );
    assert!(
        duplicate_result.events.iter().any(|event| {
            event["tagName"] == "adapterOperationPhase" && event["data"]["phase"] == "restore"
        }),
        "A creation failure after source checkout must run the recovery stage",
    );

    /*
     * 零字节文件没有内容哈希可用于“内容发生变化”的快捷判断，但它仍然是
     * 一个明确的新增路径。这里直接覆盖生产状态扫描，避免前端为了补空文件
     * 而自行遍历工作区并与 Lore 的选择性同步规则产生分歧。
     */
    std::fs::File::create(repository_path.join("empty.txt"))
        .expect("A new empty file should be created");
    let empty_file_status = run_operation("repository.status", {
        let globals = globals.clone();
        move |callback| {
            lore::runtime().block_on(lore::repository::status(
                globals,
                LoreRepositoryStatusArgs {
                    staged: 1,
                    scan: 1,
                    check_dirty: 1,
                    reset: 0,
                    sync_point: 0,
                    revision_only: 0,
                    count: 1,
                    paths: LoreArray::default(),
                },
                callback,
            ))
        }
    })
    .expect("Empty-file status scanning should return a structured result");
    assert_eq!(
        empty_file_status.status, 0,
        "Empty-file status scanning should succeed"
    );
    assert!(
        empty_file_status.events.iter().any(|event| {
            event["tagName"] == "repositoryStatusFile"
                && event["data"]["path"] == "empty.txt"
                && event["data"]["action"] == "add"
        }),
        "The status event must preserve the newly added zero-byte file",
    );
    let committed_files =
        collect_revision_tree_files(repository_path.to_string_lossy().as_ref(), &source_revision)
            .expect("The committed file tree should be readable");
    assert!(
        committed_files.iter().any(|file| file.path == "hello.txt"),
        "The committed file must appear in the revision tree",
    );
    assert!(
        committed_files.iter().all(|file| file.path != "empty.txt"),
        "The uncommitted empty file must not appear in the revision tree",
    );

    let branch_list = run_operation("branch.list", move |callback| {
        lore::runtime().block_on(lore::branch::list(
            globals,
            LoreBranchListArgs { archived: 0 },
            callback,
        ))
    })
    .expect("Branch List should return a structured result");
    assert_eq!(
        branch_list.status, 0,
        "The created branch should be readable"
    );
    assert!(
            branch_list.events.iter().any(|event| {
                event["tagName"] == "branchListEntry"
                    && event["data"]["name"] == "feature/from-revision"
                    && event["data"]["isCurrent"] == true
            }),
            "Branch List should contain the new branch and remain attached after failed creation recovery",
        );
}

/// 测试结束时只删除本测试创建的唯一临时目录，避免污染用户工作区。
struct TemporaryRepository {
    path: PathBuf,
}

impl TemporaryRepository {
    fn new(path: PathBuf) -> Self {
        Self { path }
    }
}

impl Drop for TemporaryRepository {
    fn drop(&mut self) {
        /*
         * Lore 会缓存已打开仓库的上下文；Windows 上直接删除仍被上下文持有的数据库
         * 文件会失败。测试夹具必须先释放上下文，再容忍句柄关闭存在极短延迟。
         * 非 Lore 临时目录或尚未完成初始化的目录无需释放，直接进入删除流程即可。
         */
        if self.path.join(".lore").exists() || self.path.join(".urc").exists() {
            let _ = release_repository_cache(&self.path);
        }

        for attempt in 0..3 {
            match std::fs::remove_dir_all(&self.path) {
                Ok(()) => return,
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => return,
                Err(_) if attempt < 2 => std::thread::sleep(std::time::Duration::from_millis(25)),
                Err(_) => break,
            }
        }

        /*
         * 固定 Lore 版本在 Windows 测试进程退出前仍可能保留 Store 文件句柄。
         * 此时启动同一测试二进制中的最小清理工作进程；它不继承标准流，也不会阻塞
         * Cargo，在父测试进程释放最终句柄后只删除本夹具生成的精确路径。
         */
        #[cfg(windows)]
        if let Ok(current_executable) = std::env::current_exe() {
            let _ = std::process::Command::new(current_executable)
                .args([
                    "--exact",
                    "lore_adapter::tests::deferred_temporary_repository_cleanup_worker",
                    "--nocapture",
                ])
                .env("LORE_CLIENT_TEST_CLEANUP_PATH", &self.path)
                .stdin(std::process::Stdio::null())
                .stdout(std::process::Stdio::null())
                .stderr(std::process::Stdio::null())
                .spawn();
        }
    }
}

#[test]
fn deferred_temporary_repository_cleanup_worker() {
    let Some(path) = std::env::var_os("LORE_CLIENT_TEST_CLEANUP_PATH").map(PathBuf::from) else {
        return;
    };

    // 最长等待两分钟，覆盖完整 Rust 测试进程退出并释放 Lore 全局运行时的时间。
    for _ in 0..2_400 {
        match std::fs::remove_dir_all(&path) {
            Ok(()) => return,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return,
            Err(_) => std::thread::sleep(std::time::Duration::from_millis(50)),
        }
    }
}

/// 创建只包含 Lore 元数据目录的最小仓库，用于隔离配置读写单元测试。
fn create_configuration_test_repository(
    label: &str,
    configuration: &str,
) -> (PathBuf, TemporaryRepository) {
    let unique = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .expect("System time should be later than the Unix epoch")
        .as_nanos();
    let repository_path = std::env::temp_dir().join(format!(
        "lore-client-{label}-{}-{unique}",
        std::process::id()
    ));
    let cleanup = TemporaryRepository::new(repository_path.clone());
    let metadata_path = repository_path.join(".lore");
    std::fs::create_dir_all(&metadata_path)
        .expect("The temporary Lore metadata directory should be created");
    std::fs::write(metadata_path.join("config.toml"), configuration)
        .expect("The temporary repository configuration should be written");
    (repository_path, cleanup)
}

#[test]
fn repository_view_rules_follow_lore_ordered_exclusion_and_reinclusion_semantics() {
    let parsed = parse_repository_view(
        "# Exclude everything, then materialize one asset subtree.\n**\n!Content/Textures/\n",
    );

    assert!(repository_view_is_valid(&parsed));
    assert_eq!(parsed.rule_count, 2);
    assert_eq!(parsed.exclusion_count, 1);
    assert_eq!(parsed.inclusion_count, 1);
    assert!(repository_view_excludes(&parsed, "Docs/Guide.md"));
    assert!(!repository_view_excludes(
        &parsed,
        "Content/Textures/Sky.tga"
    ));
}

#[test]
fn repository_view_rejects_expensive_double_star_inclusion() {
    let parsed = parse_repository_view("**\n!**/Textures/**\n");

    assert!(!repository_view_is_valid(&parsed));
    assert_eq!(
        parsed.diagnostics,
        vec![LoreViewDiagnostic {
            line: 2,
            severity: "error",
            code: "view_inclusion_starts_with_double_star",
        }]
    );
}

#[test]
fn repository_view_matches_v013_gitignore_boundaries() {
    let cases = [
        ("**\n!/Engine/Content**\n", "Engine/Content/a.uasset", true),
        ("**\n!/Engine/Content\n", "Engine/Content/a.uasset", false),
        ("**\n!keep.txt\n", "nested/keep.txt", true),
        ("**\n!keep.txt\n", "keep.txt", false),
        ("**\n!!keep.txt\n", "!keep.txt", false),
        ("Cache/\n", "nested/Cache/a.bin", true),
        ("Cache/\n", "Cache", false),
        (
            "**\n!/Engine/Textures/\n",
            "Engine\\Textures\\Sky.tga",
            false,
        ),
    ];
    for (content, path, excluded) in cases {
        let parsed = parse_repository_view(content);
        assert!(repository_view_is_valid(&parsed), "{content:?}");
        assert_eq!(
            repository_view_excludes(&parsed, path),
            excluded,
            "{content:?}: {path}"
        );
    }
    for content in ["**\n!/**/Textures/**\n", "**\n!/**\n"] {
        let parsed = parse_repository_view(content);
        assert!(!repository_view_is_valid(&parsed));
        assert_eq!(parsed.diagnostics[0].line, 2);
    }
}

#[test]
fn repository_view_warns_when_inclusions_have_no_exclusion_to_override() {
    let parsed = parse_repository_view("!Content/Maps/\n");

    assert!(repository_view_is_valid(&parsed));
    assert_eq!(
        parsed.diagnostics,
        vec![LoreViewDiagnostic {
            line: 0,
            severity: "warning",
            code: "view_inclusion_without_exclusion",
        }]
    );
}

#[test]
fn repository_view_uses_the_metadata_directory_matching_the_repository_format() {
    let repository = tempfile::tempdir().expect("temporary repository should be created");
    fs::create_dir(repository.path().join(".lore"))
        .expect("current metadata directory should be created");
    fs::create_dir(repository.path().join(".urc"))
        .expect("legacy metadata directory should be created");
    fs::write(repository.path().join(".lore").join("view"), "Current/**\n")
        .expect("current view should be written");
    fs::write(repository.path().join(".urc").join("view"), "Legacy/**\n")
        .expect("legacy view should be written");

    let view = read_repository_view(repository.path()).expect("view should be read");

    assert_eq!(view.path, ".urc/view");
    assert_eq!(view.content, "Legacy/**\n");
}

/// 峰值常驻内存（KiB），仅用于手动度量；来自 Linux `/proc/self/status` 的 `VmHWM`。
fn peak_resident_kib() -> Option<u64> {
    std::fs::read_to_string("/proc/self/status")
        .ok()?
        .lines()
        .find_map(|line| line.strip_prefix("VmHWM:"))
        .and_then(|value| value.trim().trim_end_matches("kB").trim().parse().ok())
}

/// 度量大批量未暂存改动时状态查询的事件数量、IPC 体积与峰值内存。默认忽略，手动运行：
/// `cargo test measure_status_event_volume -- --ignored --nocapture`
#[test]
#[ignore]
fn measure_status_event_volume() {
    let _operation_scope = test_operation_scope();
    const FILE_COUNT: usize = 10_000;
    let unique = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .expect("System time should be later than the Unix epoch")
        .as_nanos();
    let repository_path = std::env::temp_dir().join(format!("lore-client-measure-status-{unique}"));
    let _cleanup = TemporaryRepository::new(repository_path.clone());
    std::fs::create_dir_all(&repository_path).expect("The measurement directory should be created");
    let repository_path_string = repository_path.to_string_lossy().into_owned();
    initialize_repository(
        &repository_path_string,
        "measure-status",
        "Status event volume measurement",
        "lore-client-test",
        None,
        false,
        None,
    )
    .expect("The measurement repository should be initialized");

    let directory = repository_path.join("Content");
    std::fs::create_dir_all(&directory).expect("The content directory should be created");
    let paths = (0..FILE_COUNT)
        .map(|index| format!("Content/asset-{index:05}.txt"))
        .collect::<Vec<_>>();
    for (index, path) in paths.iter().enumerate() {
        std::fs::write(repository_path.join(path), format!("original {index}"))
            .expect("The original file should be written");
    }
    crate::lore_adapter::test_events::block_on(lore_stage(
        test_operation_context(),
        repository_path_string.clone(),
        paths.clone(),
    ))
    .expect("The measurement files should be staged");
    crate::lore_adapter::test_events::block_on(lore_commit(
        test_operation_context(),
        repository_path_string.clone(),
        "Commit measurement files".to_owned(),
        None,
    ))
    .expect("The measurement files should be committed");
    for (index, path) in paths.iter().enumerate() {
        std::fs::write(repository_path.join(path), format!("changed {index}"))
            .expect("The changed file should be written");
    }

    let before_peak = peak_resident_kib();
    let started = std::time::Instant::now();
    let status = crate::lore_adapter::test_events::block_on(lore_repository_status(
        test_operation_context(),
        repository_path_string.clone(),
    ))
    .expect("The status read should succeed");
    let elapsed = started.elapsed();
    let after_peak = peak_resident_kib();
    let json_bytes = serde_json::to_vec(&status)
        .expect("The operation result should serialize")
        .len();

    let mut by_tag = std::collections::BTreeMap::<String, usize>::new();
    for event in &status.events {
        let tag = event["tagName"].as_str().unwrap_or("<none>").to_owned();
        *by_tag.entry(tag).or_default() += 1;
    }
    println!(
        "measure status: files={FILE_COUNT} events={} json_bytes={json_bytes} elapsed_ms={} peak_rss_kib_before={before_peak:?} peak_rss_kib_after={after_peak:?}",
        status.events.len(),
        elapsed.as_millis()
    );
    for (tag, count) in by_tag {
        println!("  {tag}: {count}");
    }
}

#[cfg(unix)]
#[test]
fn workspace_identity_validation_preserves_real_trailing_spaces() {
    let directory = tempfile::tempdir().unwrap();
    let ordinary = directory.path().join("Repo");
    let spaced = directory.path().join("Repo ");
    fs::create_dir_all(&ordinary).unwrap();
    fs::create_dir_all(&spaced).unwrap();
    let expected = fs::canonicalize(&spaced).unwrap();
    assert_eq!(
        validate_repository_path(spaced.to_str().unwrap()).unwrap(),
        expected
    );
    assert_eq!(
        validate_existing_directory(spaced.to_str().unwrap(), "Workspace").unwrap(),
        expected
    );
}

#[test]
fn named_ffi_codes_match_the_embedded_lore_enum() {
    use lore_revision::event::LoreErrorCode;
    for code in 1..=255 {
        let upstream = LoreErrorCode::from_ffi_code(code);
        let expected = (upstream != LoreErrorCode::Internal).then(|| format!("{upstream:?}"));
        assert_eq!(
            lore_error_code_name(code),
            expected.as_deref(),
            "code {code}"
        );
    }
}

#[test]
fn remote_list_failure_is_not_evidence_of_an_empty_remote() {
    let result = |status, events| LoreOperationResult {
        request_id: test_operation_context().request_id,
        workspace_key: None,
        operation: "branch.list",
        status,
        duration_ms: 1,
        events,
    };
    let complete = serde_json::json!({"tagName":"complete","data":{"status":0}});
    let mut local = result(
        0,
        vec![
            branch_list_entry("local", "main", "id", ZERO_HASH),
            complete.clone(),
        ],
    );
    let begin = serde_json::json!({"tagName":"branchListBegin","data":{"location":"remote"}});
    let end = serde_json::json!({"tagName":"branchListEnd","data":{"location":"remote","count":0}});
    append_remote_branches(
        &mut local,
        result(
            29,
            vec![
                begin.clone(),
                branch_list_entry("remote", "main", "id", ZERO_HASH),
            ],
        ),
    );
    assert_eq!(local.events.len(), 2);
    assert!(!published_branch_tips_are_zero(&local, "main"));
    append_remote_branches(
        &mut local,
        result(0, vec![begin.clone(), end.clone(), complete.clone()]),
    );
    assert_eq!(local.events[1..], [begin, end, complete]);
    assert_eq!(local.duration_ms, 3);
}

#[test]
fn merge_link_conflict_retains_mount_and_both_pins_from_lore() {
    use lore_revision::branch::merge::{
        LoreBranchMergeLinkPinConflictEventData, LoreLinkPinSideData,
    };
    let event = LoreEvent::BranchMergeLinkPinConflict(LoreBranchMergeLinkPinConflictEventData {
        link_path: "Content/Shared".into(),
        repository: Default::default(),
        mine: LoreLinkPinSideData {
            source_path: "Art".into(),
            ..Default::default()
        },
        theirs: LoreLinkPinSideData {
            flags: 1,
            ..Default::default()
        },
    });
    let conflicts = operations::parse_link_conflicts(&[serialize_lore_event(&event)]).unwrap();
    assert_eq!(conflicts[0].link_path, "Content/Shared");
    assert_eq!(conflicts[0].mine.source_path, "Art");
    assert_eq!(conflicts[0].theirs.flags, 1);
    assert!(operations::parse_link_conflicts(&[serde_json::json!({
        "tagName":"branchMergeLinkPinConflict", "data":{}
    })])
    .is_err());
}

#[test]
fn v016_error_codes_and_repository_name_validation_match_upstream() {
    assert_eq!(lore_error_code_name(194), Some("CallsStillRunning"));
    assert_eq!(lore_error_code_name(195), Some("ShutDownInCallback"));
    assert!(validate_repository_name("valid-repo_1.0").is_ok());
    assert!(validate_repository_name(".hidden").is_err());
    assert!(validate_remote_repository_name("team/.hidden").is_err());
    assert!(validate_remote_repository_name("team/project").is_ok());

    assert_eq!(
        workspace::parse_unmergeable_decision("unmergeable").unwrap(),
        LoreUnmergeableDecision::Unmergeable
    );
    assert_eq!(
        workspace::parse_unmergeable_decision("mergeable").unwrap(),
        LoreUnmergeableDecision::Mergeable
    );
    assert_eq!(
        workspace::parse_unmergeable_decision("auto").unwrap(),
        LoreUnmergeableDecision::Auto
    );
    assert_eq!(
        workspace::parse_unmergeable_decision("invalid")
            .unwrap_err()
            .code,
        "invalid_unmergeable_decision"
    );
}

#[test]
fn v016_file_unmergeable_roundtrip_and_revision_repository_id_validation() {
    let temp = tempfile::tempdir().unwrap();
    let repo_dir = temp.path().join("repo");
    fs::create_dir_all(&repo_dir).unwrap();
    let repo_path = repo_dir.to_string_lossy().into_owned();

    let _scope = test_operation_scope();
    let init = initialize_repository(
        &repo_path,
        "unmergeable-test",
        "",
        "Tester <t@e.co>",
        None,
        false,
        None,
    )
    .unwrap();
    assert_eq!(init.result.status, 0);

    fs::write(repo_dir.join("asset.txt"), "initial").unwrap();
    let staged = crate::lore_adapter::test_events::block_on(workspace::lore_stage(
        test_operation_context(),
        repo_path.clone(),
        vec!["asset.txt".to_owned()],
    ))
    .unwrap();
    assert_eq!(staged.status, 0);
    let committed = crate::lore_adapter::test_events::block_on(operations::lore_commit(
        test_operation_context(),
        repo_path.clone(),
        "initial commit".to_owned(),
        None,
    ))
    .unwrap();
    assert_eq!(committed.status, 0);

    let set_unmergeable =
        crate::lore_adapter::test_events::block_on(workspace::lore_file_unmergeable_set(
            test_operation_context(),
            repo_path.clone(),
            vec!["asset.txt".to_owned()],
            "unmergeable".to_owned(),
        ))
        .unwrap();
    assert_eq!(set_unmergeable.status, 0);
    let set_event = set_unmergeable
        .events
        .iter()
        .find(|event| event["tagName"] == "fileUnmergeable")
        .expect("fileUnmergeable event");
    assert_eq!(set_event["data"]["path"], "asset.txt");
    assert_eq!(set_event["data"]["unmergeable"], true);
    assert_eq!(set_event["data"]["source"], "file");

    let shown = crate::lore_adapter::test_events::block_on(workspace::lore_file_unmergeable_show(
        test_operation_context(),
        repo_path.clone(),
        vec!["asset.txt".to_owned()],
    ))
    .unwrap();
    assert_eq!(shown.status, 0);
    let show_event = shown
        .events
        .iter()
        .find(|event| event["tagName"] == "fileUnmergeable")
        .expect("fileUnmergeable event from show");
    assert_eq!(show_event["data"]["unmergeable"], true);
    assert_eq!(show_event["data"]["source"], "file");

    let reset_auto =
        crate::lore_adapter::test_events::block_on(workspace::lore_file_unmergeable_set(
            test_operation_context(),
            repo_path.clone(),
            vec!["asset.txt".to_owned()],
            "auto".to_owned(),
        ))
        .unwrap();
    assert_eq!(reset_auto.status, 0);
    let auto_event = reset_auto
        .events
        .iter()
        .find(|event| event["tagName"] == "fileUnmergeable")
        .expect("fileUnmergeable event after auto");
    assert_eq!(auto_event["data"]["unmergeable"], false);
    assert_eq!(auto_event["data"]["source"], "neither");

    let bad_repo_err = crate::lore_adapter::test_events::block_on(history::lore_revision_info(
        test_operation_context(),
        repo_path,
        "1".to_owned(),
        false,
        false,
        Some("not-a-valid-hex-id".to_owned()),
    ))
    .unwrap_err();
    assert_eq!(bad_repo_err.code, "invalid_repository_id");
}

#[test]
fn workspace_status_classification_defers_non_conflict_files_above_threshold() {
    let temp = tempfile::tempdir().unwrap();
    let repo_dir = temp.path();
    fs::write(repo_dir.join("conflict.bin"), [0u8, 1, 2, 3, 0, 4]).unwrap();
    fs::write(repo_dir.join("plain-0.txt"), "hello world").unwrap();

    let total_non_conflict = repository::MAX_EAGER_WORKSPACE_CLASSIFICATION_FILES + 2;
    let mut events = Vec::with_capacity(total_non_conflict + 1);
    events.push(serde_json::json!({
        "tagName": "repositoryStatusFile",
        "data": {
            "path": "conflict.bin",
            "type": "file",
            "action": "modify",
            "flagStaged": false,
            "flagConflict": true,
            "flagConflictUnresolved": true
        }
    }));
    for index in 0..total_non_conflict {
        events.push(serde_json::json!({
            "tagName": "repositoryStatusFile",
            "data": {
                "path": format!("plain-{index}.txt"),
                "type": "file",
                "action": "add",
                "flagStaged": false
            }
        }));
    }

    repository::enrich_workspace_status_content_classification(
        &repo_dir.to_string_lossy(),
        &mut events,
    );

    assert_eq!(
        events[0].pointer("/data/contentClassification/kind"),
        Some(&serde_json::json!("binary"))
    );
    assert_eq!(
        events[1].pointer("/data/contentClassification/kind"),
        Some(&serde_json::json!("unknown"))
    );
    assert_eq!(
        events[1].pointer("/data/contentClassification/source"),
        Some(&serde_json::json!("deferred"))
    );
}

#[test]
fn repository_status_paths_scans_only_requested_paths() {
    let _scope = test_operation_scope();
    let temp = tempfile::tempdir().unwrap();
    let repo_dir = temp.path().join("scoped-status");
    fs::create_dir_all(&repo_dir).unwrap();
    let repo_path = repo_dir.to_string_lossy().into_owned();

    let init = initialize_repository(
        &repo_path,
        "scoped-status",
        "",
        "Tester <t@e.co>",
        None,
        false,
        None,
    )
    .unwrap();
    assert_eq!(init.result.status, 0);

    fs::create_dir_all(repo_dir.join("nested")).unwrap();
    fs::write(repo_dir.join("a.txt"), "base-a").unwrap();
    fs::write(repo_dir.join("b.txt"), "base-b").unwrap();
    assert_eq!(
        crate::lore_adapter::test_events::block_on(workspace::lore_stage(
            test_operation_context(),
            repo_path.clone(),
            vec!["a.txt".to_owned(), "b.txt".to_owned()],
        ))
        .unwrap()
        .status,
        0
    );
    assert_eq!(
        crate::lore_adapter::test_events::block_on(operations::lore_commit(
            test_operation_context(),
            repo_path.clone(),
            "base".to_owned(),
            None,
        ))
        .unwrap()
        .status,
        0
    );

    fs::write(repo_dir.join("a.txt"), "changed-a").unwrap();
    fs::write(repo_dir.join("b.txt"), "changed-b").unwrap();
    fs::write(repo_dir.join("nested/c.txt"), "added-c").unwrap();
    assert_eq!(
        crate::lore_adapter::test_events::block_on(workspace::lore_stage(
            test_operation_context(),
            repo_path.clone(),
            vec!["a.txt".to_owned()],
        ))
        .unwrap()
        .status,
        0
    );

    let scoped =
        crate::lore_adapter::test_events::block_on(repository::lore_repository_status_paths(
            test_operation_context(),
            repo_path.clone(),
            vec!["a.txt".to_owned()],
        ))
        .unwrap();
    assert_eq!(scoped.status, 0);
    let rev = scoped
        .events
        .iter()
        .find(|event| event["tagName"] == "repositoryStatusRevision")
        .expect("repositoryStatusRevision event");
    let staged_rev = rev["data"]["revisionStaged"].as_str().unwrap_or_default();
    assert!(!staged_rev.is_empty() && !is_zero_hash(staged_rev));

    let file_events: Vec<_> = scoped
        .events
        .iter()
        .filter(|event| {
            event["tagName"] == "repositoryStatusFile" && event["data"]["type"] == "file"
        })
        .collect();
    assert_eq!(file_events.len(), 1);
    assert_eq!(file_events[0]["data"]["path"], "a.txt");
    assert_eq!(file_events[0]["data"]["flagStaged"], true);

    assert_eq!(
        crate::lore_adapter::test_events::block_on(workspace::lore_unstage(
            test_operation_context(),
            repo_path.clone(),
            vec!["a.txt".to_owned()],
        ))
        .unwrap()
        .status,
        0
    );

    let after_unstage =
        crate::lore_adapter::test_events::block_on(repository::lore_repository_status_paths(
            test_operation_context(),
            repo_path,
            vec!["a.txt".to_owned()],
        ))
        .unwrap();
    assert_eq!(after_unstage.status, 0);
    let unstaged_files: Vec<_> = after_unstage
        .events
        .iter()
        .filter(|event| {
            event["tagName"] == "repositoryStatusFile" && event["data"]["type"] == "file"
        })
        .collect();
    assert_eq!(unstaged_files.len(), 1);
    assert_eq!(unstaged_files[0]["data"]["path"], "a.txt");
    assert_eq!(unstaged_files[0]["data"]["flagStaged"], false);
}
