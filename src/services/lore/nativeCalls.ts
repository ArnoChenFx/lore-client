import type {
  ConflictSession as LoreConflictSession,
  StoreLimits as NativeStoreLimits,
  ExternalDiffSide as NativeDiffSide
} from '../../types'
export interface ExternalDiffTool {
  id: string
  name: string
  executable: string
  arguments: string[]
}
export type NativeScope =
  | { action: 'info'; scope: string }
  | { action: 'create'; name: string; id?: string }
  | { action: 'rename'; id: string; name: string }
  | { action: 'archive'; id: string }
export type NativeResolution = 'resolve' | 'mine' | 'theirs' | 'unresolve' | 'restart' | 'abort'
export interface NativeMergeLabels {
  local: string
  remote: string
  base: string
  merged: string
}
/** 与 Rust 的编译期命令表逐项对应。只在服务层使用，不接受来自输入框的命令名。 */
export interface NativeCalls {
  lore_runtime_info: Record<string, never>
  lore_auth_list: Record<string, never>
  lore_auth_local_user_info: { authUrl: string; userIds: string[] }
  lore_auth_user_info: { repositoryPath: string; userIds: string[] }
  lore_auth_repository_local_user_info: { repositoryPath: string; userIds: string[] }
  lore_auth_login_interactive: { remoteUrl: string }
  lore_auth_login_with_token: { remoteUrl: string; token: string; tokenType: string; authUrl?: string | null }
  lore_auth_logout: { authUrl: string; userId: string }
  lore_auth_clear: Record<string, never>
  lore_auth_repository_contexts_refresh: { repositoryPaths: string[] }
  lore_auth_repository_binding_set: { repositoryPath: string; userId?: string | null; authUrl?: string | null }
  lore_branch_list: { repositoryPath: string; includeArchived: boolean; includeRemote: boolean }
  lore_branch_info: { repositoryPath: string; branch: string }
  lore_branch_protection_info: { repositoryPath: string; branch: string }
  lore_branch_diff: { repositoryPath: string; source: string; target: string; path?: string | null }
  lore_branch_latest_list: { repositoryPath: string; branch: string; limit?: number | null }
  lore_branch_set_protected: { repositoryPath: string; branch: string; protected: boolean }
  lore_branch_create_from: {
    repositoryPath: string
    branch: string
    sourceBranch: string
    sourceRevision: string
    previousBranch: string
    previousRevision: string
    scope?: string | null
  }
  lore_branch_reset: {
    repositoryPath: string
    branch: string
    revision: string
    expectedWorkspaceRevision: string
    expectedLatest: string
  }
  lore_scope: { repositoryPath: string; request: NativeScope }
  lore_tag_list: { repositoryPath: string }
  lore_tag_create: { repositoryPath: string; name: string; branch: string; revision: string; message: string }
  lore_tag_update: { repositoryPath: string; tagId: string; name: string; message: string }
  lore_tag_delete: { repositoryPath: string; tagId: string }
  lore_layer_list: { repositoryPath: string }
  lore_layer_list_staged: { repositoryPath: string }
  lore_layer_add: {
    repositoryPath: string
    targetPath: string
    sourceRepository: string
    sourcePath: string
    metadata?: string | null
  }
  lore_layer_remove: { repositoryPath: string; targetPath: string; sourceRepository: string; purge: boolean }
  lore_link_list: { repositoryPath: string }
  lore_link_info: { repositoryPath: string; linkPath: string }
  lore_link_list_staged: { repositoryPath: string }
  lore_link_add: {
    repositoryPath: string
    link: string
    linkPath: string
    sourcePath: string
    pin?: string | null
    disableBranching: boolean
  }
  lore_link_remove: { repositoryPath: string; linkPath: string }
  lore_link_update: { repositoryPath: string; linkPath: string; pin?: string | null }
  lore_revision_history: {
    repositoryPath: string
    limit?: number | null
    revision?: string | null
    branch?: string | null
    date?: number | null
    onlyBranch?: boolean | null
  }
  lore_metadata_list: { repositoryPath: string; scope: string; target?: string | null; revision?: string | null }
  lore_revision_info: {
    repositoryPath: string
    revision: string
    includeDelta: boolean
    includeMetadata: boolean
    repositoryId?: string | null
  }
  lore_revision_find: {
    repositoryPath: string
    metadataKey?: string | null
    metadataValue?: string | null
    revisionNumber?: number | null
  }
  lore_revision_amend: { repositoryPath: string; message: string; branch: string; expectedRevision: string }
  lore_revision_bisect: { repositoryPath: string; start: string; end: string; expectedRevision: string }
  lore_revision_restore: { repositoryPath: string; message: string; expectedRevision: string }
  lore_repository_verify: { repositoryPath: string; path?: string | null; heal?: boolean | null }
  lore_repository_verify_fragment: {
    repositoryPath: string
    hash: string
    context?: string | null
    heal?: boolean | null
  }
  lore_repository_dump: {
    repositoryPath: string
    revision?: string | null
    path?: string | null
    maxDepth?: number | null
  }
  lore_repository_instance_list: { repositoryPath: string }
  lore_repository_instance_prune: { repositoryPath: string }
  lore_repository_instance_update_path: { repositoryPath: string }
  lore_repository_instance_clone: {
    repositoryPath: string
    destinationParent: string
    directoryName: string
    allowCopy: boolean
    dryRun: boolean
  }
  lore_repository_info_remote: { serverUrl: string; repositoryName: string; userId?: string | null }
  lore_repository_gc: { repositoryPath: string }
  lore_commit: { repositoryPath: string; message: string; defaultIdentity?: string | null }
  lore_sync: {
    repositoryPath: string
    dependencyRootFiles: string[]
    dependencyTags: string[]
    dependencyRecursive: boolean
    dependencyDepthLimit: number
  }
  lore_push: { repositoryPath: string; branch?: string | null }
  lore_branch_switch: { repositoryPath: string; branch: string; revision?: string | null }
  lore_revision_checkout: { repositoryPath: string; branch: string; revision: string }
  lore_revision_cherry_pick: { repositoryPath: string; revision: string }
  lore_revision_revert: { repositoryPath: string; revision: string }
  lore_branch_merge: { repositoryPath: string; branch: string }
  lore_conflict_session: { repositoryPath: string }
  lore_conflict_action: {
    repositoryPath: string
    operation: LoreConflictSession['kind']
    action: NativeResolution
    paths: string[]
  }
  lore_write_conflict_resolution: {
    repositoryPath: string
    expectedSession: LoreConflictSession
    path: string
    expectedContent: string
    content: string
  }
  lore_branch_archive: { repositoryPath: string; branch: string; includeLayers: boolean }
  lore_open_workspace: { repositoryPath: string }
  lore_reveal_workspace_file: { repositoryPath: string; relativePath: string }
  lore_repository_probe: { directoryPath: string }
  lore_repository_initialize: {
    directoryPath: string
    repositoryName: string
    description: string
    repositoryIdentity: string
    defaultIdentity?: string | null
    useSharedStore: boolean
    sharedStorePath?: string | null
  }
  lore_repository_publish: {
    repositoryPath: string
    repositoryName: string
    description: string
    identity: string
    defaultIdentity?: string | null
    serverUrl: string
    branch: string
    userId?: string | null
  }
  lore_repository_rename: { repositoryPath: string; newName: string }
  lore_repository_list: { serverUrl: string; userId?: string | null }
  lore_shared_store_info: Record<string, never>
  lore_shared_store_create: {
    remoteUrl: string
    parentPath?: string | null
    makeDefault: boolean
    storeLimits?: NativeStoreLimits | null
  }
  lore_shared_store_set_use_automatically: { enabled: boolean }
  lore_shared_store_list: { includeInstances: boolean }
  lore_lock_file_query: { repositoryPath: string; branch: string; owner?: string | null; path?: string | null }
  lore_lock_file_status: { repositoryPath: string; branch: string; paths: string[] }
  lore_lock_file_acquire: { repositoryPath: string; branch: string; paths: string[] }
  lore_lock_file_release: { repositoryPath: string; branch: string; paths: string[] }
  lore_file_dependency_add: {
    repositoryPath: string
    sourcePath: string
    dependencyPath: string
    tags: string[]
    force: boolean
  }
  lore_file_dependency_remove: { repositoryPath: string; sourcePath: string; dependencyPath: string; tags: string[] }
  lore_file_dependency_list: {
    repositoryPath: string
    paths: string[]
    revision?: string | null
    recursive: boolean
    reverse: boolean
    tags: string[]
    depthLimit: number
  }
  lore_notification_subscribe: { repositoryPath: string }
  lore_notification_unsubscribe: { repositoryPath: string }
  lore_repository_clone: {
    serverUrl: string
    repositoryName: string
    destinationParent: string
    directoryName: string
    viewPath?: string | null
    targetRevision?: string | null
    bare: boolean
    directFileWrite: boolean
    layerRepository?: string | null
    layerMetadataKey?: string | null
    useSharedStore: boolean
    sharedStorePath?: string | null
    storeLimits?: NativeStoreLimits | null
    dependencyRootFiles: string[]
    dependencyTags: string[]
    dependencyRecursive: boolean
    dependencyDepthLimit: number
    userId?: string | null
  }
  lore_repository_config_get: { repositoryPath: string; key: string }
  lore_repository_config_update: { repositoryPath: string; identity: string; remoteUrl: string }
  lore_repository_view_get: { repositoryPath: string }
  lore_repository_view_preview: { repositoryPath: string; revision: string; content: string }
  lore_repository_view_apply: { repositoryPath: string; revision: string; content: string }
  lore_repository_status: { repositoryPath: string }
  lore_repository_status_paths: { repositoryPath: string; paths: string[] }
  lore_stage: { repositoryPath: string; paths: string[] }
  lore_stage_move: { repositoryPath: string; sourcePath: string; targetPath: string }
  lore_unstage: { repositoryPath: string; paths: string[] }
  lore_file_reset: { repositoryPath: string; paths: string[]; revision: string }
  lore_file_unmergeable_show: { repositoryPath: string; paths: string[] }
  lore_file_unmergeable_set: { repositoryPath: string; paths: string[]; decision: string }
  lore_workspace_diff: {
    repositoryPath: string
    paths: string[]
    contextLines?: number | null
    ignoreWhitespaceEol?: boolean | null
    ignoreWhitespaceInline?: boolean | null
  }
  lore_workspace_directory_entries: { repositoryPath: string; relativePath: string }
  lore_revision_files: { repositoryPath: string; revision: string }
  lore_revision_diff: {
    repositoryPath: string
    sourceRevision?: string | null
    targetRevision: string
    paths: string[]
    contextLines?: number | null
    ignoreWhitespaceEol?: boolean | null
    ignoreWhitespaceInline?: boolean | null
  }
  lore_revision_changes: { repositoryPath: string; sourceRevision?: string | null; targetRevision: string }
  lore_file_history: {
    repositoryPath: string
    path: string
    branch?: string | null
    revision?: string | null
    length?: number | null
  }
  lore_discard_workspace_files: { repositoryPath: string; paths: string[]; revision: string }
  lore_open_workspace_file: { repositoryPath: string; relativePath: string }
  lore_read_workspace_text: { repositoryPath: string; relativePath: string; maxBytes?: number | null }
  lore_read_revision_text: { repositoryPath: string; revision: string; relativePath: string; maxBytes?: number | null }
  lore_open_external_diff: {
    repositoryPath: string
    tool: ExternalDiffTool
    before: NativeDiffSide
    after: NativeDiffSide
  }
  lore_detect_external_tools: { tools: ExternalDiffTool[] }
  lore_open_external_merge: {
    repositoryPath: string
    tool: ExternalDiffTool
    path: string
    currentRevision: string
    incomingRevision: string
    labels: NativeMergeLabels
  }
  lore_write_patch_file: { destinationPath: string; patch: string; replaceExisting: boolean }
  lore_ignore_paths: { repositoryPath: string; paths: string[]; byExtension: boolean; instanceOnly?: boolean | null }
}
export const nativePolicy = {
  lore_runtime_info: 'read',
  lore_auth_list: 'read',
  lore_auth_local_user_info: 'read',
  lore_auth_user_info: 'read',
  lore_auth_repository_local_user_info: 'read',
  lore_auth_login_interactive: 'direct',
  lore_auth_login_with_token: 'direct',
  lore_auth_logout: 'confirm',
  lore_auth_clear: 'confirm',
  lore_auth_repository_contexts_refresh: 'direct',
  lore_auth_repository_binding_set: 'direct',
  lore_branch_list: 'read',
  lore_branch_info: 'read',
  lore_branch_protection_info: 'read',
  lore_branch_diff: 'read',
  lore_branch_latest_list: 'read',
  lore_branch_set_protected: 'confirm',
  lore_branch_create_from: 'confirm',
  lore_branch_reset: 'confirm',
  lore_scope: 'confirm',
  lore_tag_list: 'read',
  lore_tag_create: 'confirm',
  lore_tag_update: 'confirm',
  lore_tag_delete: 'confirm',
  lore_layer_list: 'read',
  lore_layer_list_staged: 'read',
  lore_layer_add: 'confirm',
  lore_layer_remove: 'confirm',
  lore_link_list: 'read',
  lore_link_info: 'read',
  lore_link_list_staged: 'read',
  lore_link_add: 'confirm',
  lore_link_remove: 'confirm',
  lore_link_update: 'confirm',
  lore_revision_history: 'read',
  lore_metadata_list: 'read',
  lore_revision_info: 'read',
  lore_revision_find: 'read',
  lore_revision_amend: 'confirm',
  lore_revision_bisect: 'confirm',
  lore_revision_restore: 'confirm',
  lore_repository_verify: 'confirm',
  lore_repository_verify_fragment: 'confirm',
  lore_repository_dump: 'read',
  lore_repository_instance_list: 'read',
  lore_repository_instance_prune: 'confirm',
  lore_repository_instance_update_path: 'confirm',
  lore_repository_instance_clone: 'confirm',
  lore_repository_info_remote: 'read',
  lore_repository_gc: 'confirm',
  lore_commit: 'confirm',
  lore_sync: 'confirm',
  lore_push: 'confirm',
  lore_branch_switch: 'confirm',
  lore_revision_checkout: 'confirm',
  lore_revision_cherry_pick: 'confirm',
  lore_revision_revert: 'confirm',
  lore_branch_merge: 'confirm',
  lore_conflict_session: 'read',
  lore_conflict_action: 'confirm',
  lore_write_conflict_resolution: 'confirm',
  lore_branch_archive: 'confirm',
  lore_open_workspace: 'direct',
  lore_reveal_workspace_file: 'direct',
  lore_repository_probe: 'read',
  lore_repository_initialize: 'confirm',
  lore_repository_publish: 'confirm',
  lore_repository_rename: 'confirm',
  lore_repository_list: 'read',
  lore_shared_store_info: 'read',
  lore_shared_store_create: 'confirm',
  lore_shared_store_set_use_automatically: 'confirm',
  lore_shared_store_list: 'read',
  lore_lock_file_query: 'read',
  lore_lock_file_status: 'read',
  lore_lock_file_acquire: 'confirm',
  lore_lock_file_release: 'confirm',
  lore_file_dependency_add: 'confirm',
  lore_file_dependency_remove: 'confirm',
  lore_file_dependency_list: 'read',
  lore_notification_subscribe: 'direct',
  lore_notification_unsubscribe: 'direct',
  lore_repository_clone: 'confirm',
  lore_repository_config_get: 'read',
  lore_repository_config_update: 'confirm',
  lore_repository_view_get: 'read',
  lore_repository_view_preview: 'read',
  lore_repository_view_apply: 'confirm',
  lore_repository_status: 'read',
  lore_repository_status_paths: 'read',
  lore_stage: 'direct',
  lore_stage_move: 'direct',
  lore_unstage: 'direct',
  lore_file_reset: 'confirm',
  lore_file_unmergeable_show: 'read',
  lore_file_unmergeable_set: 'confirm',
  lore_workspace_diff: 'read',
  lore_workspace_directory_entries: 'read',
  lore_revision_files: 'read',
  lore_revision_diff: 'read',
  lore_revision_changes: 'read',
  lore_file_history: 'read',
  lore_discard_workspace_files: 'confirm',
  lore_open_workspace_file: 'direct',
  lore_read_workspace_text: 'read',
  lore_read_revision_text: 'read',
  lore_open_external_diff: 'confirm',
  lore_detect_external_tools: 'read',
  lore_open_external_merge: 'confirm',
  lore_write_patch_file: 'confirm',
  lore_ignore_paths: 'confirm'
} as const satisfies Record<keyof NativeCalls, 'read' | 'direct' | 'confirm'>
