export type NavigationView = 'history' | 'changes' | 'files' | 'branches' | 'tags'
export type InspectorTab = 'changes' | 'tree'

/**
 * 跨工作区入口发出的 Revision 定位请求。
 *
 * `sequence` 让同一 Revision 的连续定位仍然产生新事件；仅存 Revision ID 会被
 * React 的相同状态值去重，用户再次点击同一分支时便无法把历史行滚回视口。
 */
export interface RevisionRevealRequest {
  revisionId: string
  sequence: number
}
export type ChangeStatus = 'modified' | 'added' | 'deleted' | 'renamed'
export type ThemePreference = 'system' | 'dark' | 'light'
export type ResolvedTheme = 'dark' | 'light'
/** 当前客户端正式支持的界面语言。 */
export type LanguagePreference = 'zh-CN' | 'en-US'
export type OperationStatus = 'running' | 'succeeded' | 'failed'
export type LoreOperationStreamPhase = 'queued' | 'running' | 'streaming' | 'succeeded' | 'failed' | 'cancelled'
/** Lore 固定版本可持久恢复的冲突操作类型；unknown 只用于异常或未来格式。 */
export type ConflictOperationKind = 'merge' | 'cherryPick' | 'revert' | 'unknown'
/** 文件级冲突动作与仓库级中止动作的稳定 IPC 语义。 */
export type ConflictAction = 'resolve' | 'mine' | 'theirs' | 'unresolve' | 'restart' | 'abort'
/** 远端连接状态；把无远端、网络不可达与认证失败分开，供恢复策略精确决策。 */
export type RepositoryRemoteState = 'local' | 'offline' | 'unauthorized' | 'online'

interface LinkPinSide {
  revision: string
  branch: string
  sourcePath: string
  flags: number
}

export interface LinkPinConflict {
  linkPath: string
  mine: LinkPinSide
  theirs: LinkPinSide
}

export type ConflictSelection = ChangeFile[] | LinkPinConflict

/**
 * 当前仓库的冲突会话。
 *
 * 类型由 Lore staged Revision 的真实元数据恢复，不依赖 React 会话状态；因此应用
 * 重启、仓库切换或外部 Lore 操作后仍能重新识别。
 */
export interface ConflictSession {
  linkConflicts?: LinkPinConflict[]
  kind: ConflictOperationKind
  /** 冲突开始时工作区附着的本地 Revision，用作外部 Merge 的 LOCAL。 */
  currentRevision: string
  stagedRevision: string
  incomingRevision?: string
}

export interface Repository {
  id: string
  name: string
  branch: string
  /** 当前 Instance 的真实 Revision 锚点；它可以早于当前 Branch 的 latest。 */
  revision: string
  path: string
  ahead: number
  behind: number
  /**
   * Lore Status 对当前工作区 Branch 的远端比较结论。
   *
   * 该状态只属于当前 Branch，不能复制给其他本地 Branch；旧 Lore 未返回比较标记时
   * 必须保持 `unknown`，不得把缺失字段解释为已经同步。
   */
  currentBranchSyncState?: BranchSyncState
  online: boolean
  /** 当前快照观察到的远端状态；`online` 保留为常用布尔投影。 */
  remoteState: RepositoryRemoteState
  color: string
  /** 仓库配置中的完整远端地址，例如 `lore://host:41337/repository`。 */
  remoteUrl?: string
  /** 从完整远端地址提取的服务器根地址，供服务器目录和后续网络操作复用。 */
  serverUrl?: string
  /** `.lore/config.toml` 中供 Lore 创建新修订时写入作者元数据的提交身份。 */
  identity?: string
  /** 当前状态快照中携带冲突标记的文件数量。 */
  conflictCount: number
  /** 当前仍需要用户处理的冲突文件数量。 */
  unresolvedConflictCount: number
}

/** 分支总览可诚实表达的远端比较状态；不包含任何按名称猜测的跟踪关系。 */
export type BranchSyncState =
  | 'synced'
  | 'ahead'
  | 'behind'
  | 'diverged'
  | 'unknown'
  | 'unavailable'
  | 'local-only'
  | 'remote'

/**
 * `.lore/config.toml` 中允许客户端编辑的稳定投影。
 *
 * Rust 适配层只会读写这两个白名单字段；Store、File 和未来 Lore 新增的配置
 * 不会经由前端 DTO 往返，避免旧客户端保存设置时覆盖未知字段。
 */
export interface RepositoryConfiguration {
  identity?: string
  remoteUrl?: string
}

/** 当前 Instance 的选择性同步规则诊断；code 由界面映射到当前语言。 */
export interface RepositoryViewDiagnostic {
  line: number
  severity: 'warning' | 'error'
  code: 'view_inclusion_starts_with_double_star' | 'view_inclusion_without_exclusion'
}

/** 当前仓库格式对应的 `.lore/view` 或旧 `.urc/view` 稳定投影。 */
export interface RepositoryView {
  path: string
  exists: boolean
  content: string
  valid: boolean
  ruleCount: number
  exclusionCount: number
  inclusionCount: number
  diagnostics: RepositoryViewDiagnostic[]
}

export type RepositoryViewImpactAction = 'materialize' | 'dematerialize'

/** View 预览中最多返回 200 个受影响文件，完整数量始终由汇总字段表达。 */
export interface RepositoryViewImpactFile {
  path: string
  size: number
  action: RepositoryViewImpactAction
}

/** 基于当前 Revision 完整文件树与真实物化状态计算的只读影响预览。 */
export interface RepositoryViewPreview {
  revision: string
  valid: boolean
  ruleCount: number
  exclusionCount: number
  inclusionCount: number
  diagnostics: RepositoryViewDiagnostic[]
  totalFiles: number
  includedFiles: number
  excludedFiles: number
  materializeFiles: number
  dematerializeFiles: number
  unchangedFiles: number
  includedBytes: number
  materializeBytes: number
  dematerializeBytes: number
  impactFiles: RepositoryViewImpactFile[]
}

/** View 文件替换与 Lore Sync 的组合结果。 */
export interface RepositoryViewApplyResult {
  preview: RepositoryViewPreview
  result: LoreOperationResult
}

/** 目录选择后的稳定探测结果；仓库子目录会解析到实际仓库根目录。 */
export interface RepositoryDirectoryProbe {
  kind: 'repository' | 'unmanaged'
  selectedPath: string
  repositoryPath?: string
}

/** 原地初始化返回规范化路径和完整 Lore Create 事件。 */
export interface LoreRepositoryInitializeResult {
  repositoryPath: string
  result: LoreOperationResult
}

export type LoreRepositoryPublishFailureStage = 'remoteCreate' | 'configuration' | 'push'

/** 已有本地仓库发布到远端时三个不可伪造回滚阶段的稳定结果。 */
export interface LoreRepositoryPublishResult {
  repositoryUrl: string
  remoteCreated: boolean
  remotePreexisting: boolean
  existingRemoteName?: string
  requestedRemoteName: string
  configurationUpdated: boolean
  pushed: boolean
  createResult: LoreOperationResult
  pushResult?: LoreOperationResult
  failureStage?: LoreRepositoryPublishFailureStage
  failureCode?: string
  failureMessage?: string
}

export interface Branch {
  id: string
  name: string
  latest?: string
  current?: boolean
  remote?: boolean
  /** Lore 已归档的本地分支元数据；归档项不得混入可检出的活动分支。 */
  archived?: boolean
  /**
   * Lore Branch stack 中按新到旧排列的分支点。
   *
   * 每个分支点记录该 Branch 从哪个 Branch 的哪个 Revision 分出；Revision 检出用
   * 首个分支点限制第一父链归属，不能把 Merge 的第二父链误判为当前 Branch 历史。
   */
  branchPoints?: Array<{
    branch: string
    revision: string
  }>
  /** 只有适配层取得真实证据后才能设置为 `synced`。 */
  syncState?: BranchSyncState
  ahead?: number
  behind?: number
  author?: string
  /** Lore 固化的创建者身份，显示名补全不得覆盖此值。 */
  creatorIdentity?: string
}

export interface BranchScope {
  id: string
  name: string
  archived: boolean
}

export type ScopeRequest =
  | { action: 'info'; scope: string }
  | { action: 'create'; name: string; id?: string }
  | { action: 'rename'; name: string; id: string }
  | { action: 'archive'; id: string }

/** BranchInfo 与保护元数据合并后的稳定协作详情。 */
export interface LoreBranchInfo {
  scope?: string
  id: string
  name: string
  category: string
  latest: string
  latestRemote: string
  parent: string
  branchPoint: string
  creator: string
  created: number
  archived: boolean
  protected: boolean
}

/** 本地 LATEST 指针历史中的一条不可变 Revision。 */
export interface LoreBranchLatestEntry {
  branch: string
  revision: string
}

/** Branch Diff 中可自动合并或普通变化的文件节点。 */
export interface LoreBranchDiffChange {
  path: string
  action: string
  automerged: boolean
}

/** Branch Diff 中来源与目标两侧的冲突节点。 */
export interface LoreBranchDiffConflict {
  path: string
  source: LoreBranchDiffChange
  target: LoreBranchDiffChange
}

export interface LoreBranchDiff {
  source: string
  target: string
  changes: LoreBranchDiffChange[]
  conflicts: LoreBranchDiffConflict[]
}

/** 新分支的明确起点；界面和 Rust IPC 都不得回退到隐式当前 Revision。 */
export interface BranchCreationSource {
  kind: 'workspace' | 'branch' | 'revision'
  branch: string
  revision: string
  remote?: boolean
}

/** 新标签的精确来源；不得从选中项之外重新推断 Revision。 */
export interface TagCreationSource {
  kind: 'workspace' | 'branch' | 'revision'
  branch: string
  revision: string
}

/** 由 Lore Client 写入 Lore 仓库共享元数据的稳定标签。 */
export interface LoreTag {
  id: string
  name: string
  branch: string
  revision: string
  message: string
  createdAt: number
  updatedAt: number
}

export type RevisionBranchPointerKind = 'local' | 'remote' | 'head'

/**
 * 附着到精确 Revision 的 Branch 指针。
 *
 * Branch 名称不携带对象类型；本地与远端 Branch 甚至可以同名，因此必须把
 * `kind` 作为稳定 DTO 的一部分，不能再从 `origin/` 等显示前缀猜测颜色或语义。
 */
export interface RevisionBranchPointer {
  id: string
  name: string
  kind: RevisionBranchPointerKind
}

export interface Revision {
  id: string
  shortId: string
  title: string
  /** Revision 编号与提交时间保留原始事实，展示文案由界面按当前语言生成。 */
  revisionNumber: number
  /** Unix 纪元毫秒；null 表示历史没有有效时间。 */
  committedAt: number | null
  author: string
  /** 提交时的原始身份；作者名补全以此关联，不从可变展示名称反推。 */
  authorIdentity?: string
  /** 从提交时 identity 拆出的邮箱；只用于头像哈希，不替代历史作者文字。 */
  authorEmail?: string
  initials: string
  /** 当前精确指向该 Revision 的 Branch，以及工作区 HEAD；不表示历史归属。 */
  branchPointers: RevisionBranchPointer[]
  parentCount: number
  /**
   * Lore 历史事件按顺序返回的有效父 Revision。
   * 第一项延续当前历史方向，后续项表达额外父边；图谱 lane 和历史 Diff
   * 都必须消费这份显式拓扑，不能从分支名称或展示字段重新推断。
   */
  parentIds: string[]
  filesChanged: number
  additions: number
  deletions: number
}

/** Revision Info 的文件级父子变化。 */
export interface LoreRevisionInfoDelta {
  path: string
  /**
   * 移动/重命名时的来源路径；新增/修改/删除为空字符串。
   *
   * 来自 Lore 0.10.0 新增的 `fromPath` 字段；早期事件缺失该字段时保持空值，
   * 不得用 `path` 回填。
   */
  fromPath: string
  size: number
  action: string
  modified: boolean
  merged: boolean
  file: boolean
}

/** Revision Info 与 Metadata 事件合并后的稳定详情。 */
export interface LoreRevisionInfo {
  repository: string
  revision: string
  revisionNumber: number
  parentIds: string[]
  deltas: LoreRevisionInfoDelta[]
  metadata: Record<string, string | number | boolean>
}

/** Bisect 单步同步结果；目标哈希由写操作后的真实仓库快照提供。 */
export interface LoreRevisionBisectResult {
  startRevisionNumber: number
  targetRevisionNumber: number
  endRevisionNumber: number
  done: boolean
}

/** 文件正文是否适合文本 Diff；`unknown` 表示当前轻量阶段没有足够证据。 */
export type FileContentKind = 'text' | 'binary' | 'unknown'

/** 内容分类所依据的证据，便于区分真实探测、延迟探测和不可用现场。 */
export type FileContentClassificationSource =
  | 'empty'
  | 'bom'
  | 'signature'
  | 'utf8'
  | 'utf16'
  | 'controlBytes'
  | 'invalidEncoding'
  | 'deferred'
  | 'unavailable'
  | 'changedDuringRead'
  | 'loreDiff'

/** Rust 边界与 Lore Diff 共同产出的稳定内容分类。 */
export interface FileContentClassification {
  kind: FileContentKind
  source: FileContentClassificationSource
}

/**
 * 仓库内单个文件的稳定身份。
 *
 * 变更列表与不可变 Revision 文件树都共享这些只读字段；Stage、变更类型和行数统计
 * 不属于文件身份，必须继续由 `ChangeFile` 单独表达。
 */
export interface RepositoryFileReference {
  id: string
  path: string
  name: string
  /** 权威三态内容分类；尚未读取正文时必须明确携带 unknown，不能按扩展名猜测。 */
  contentClassification: FileContentClassification
  size?: string
}

export interface ChangeFile extends RepositoryFileReference {
  status: ChangeStatus
  staged: boolean
  additions: number
  deletions: number
  /**
   * Move/Copy 的来源路径；只有 Lore 明确返回真实来源时才存在。
   *
   * 外部 Diff 使用它读取旧版本，不能根据目标文件名猜测重命名前路径。
   */
  previousPath?: string
  conflict?: boolean
  conflictUnresolved?: boolean
}

/**
 * 指定 Revision 中的已提交文件。
 *
 * 该 DTO 不携带工作区 Stage 状态或相对父修订的变更类型，避免文件树把“已提交
 * 快照”和“本次 Revision Diff”混为一谈。
 */
export interface RevisionFile extends RepositoryFileReference {
  size: string
}

export type WorkspaceEntryKind = 'directory' | 'file'

/** 工作区单层目录列表项，用于按需展开本地文件树。 */
export interface WorkspaceDirectoryEntry {
  path: string
  name: string
  kind: WorkspaceEntryKind
  size: number
}

/** Lore `file::diff` 的稳定前端投影；`patch` 保留标准 unified diff 文本。 */
export interface WorkingTreeDiff {
  path: string
  patch: string
  action: string
  /** Move/Copy 事件携带的真实来源路径；其他动作不返回。 */
  previousPath?: string
  /** Lore unified diff marker 给出的当前文件真实内容分类。 */
  contentClassification?: FileContentClassification
}

/** 工作区与历史 Revision Diff 共用的持久化显示参数。 */
export interface DiffPreferences {
  /** Lore unified diff 的上下文行数；0 表示只显示变化行。 */
  contextLines: number
  /** Diff 视图布局：统一视图（unified）或左右分栏（split）。 */
  diffStyle: 'unified' | 'split'
  /** 展开全文：按需读取真实前后文件内容并显示所有未变化行；unified 与 split 均可用。 */
  expandFullFile: boolean
  ignoreWhitespaceEol: boolean
  ignoreWhitespaceInline: boolean
  /** 暗色模式下代码与 Diff 使用的配色方案标识（内置名或 `custom:<slug>`）。 */
  darkColorScheme: string
  /** 浅色模式下代码与 Diff 使用的配色方案标识（内置名或 `custom:<slug>`）。 */
  lightColorScheme: string
}

/** 单个经过 Rust 边界校验的自定义 VS Code / TextMate 配色方案。 */
export interface CustomColorScheme {
  id: string
  name: string
  appearance: ResolvedTheme
  fileName: string
  revision: string
  themeJson: Record<string, unknown>
}

/** 自定义配色目录中无法解析的单个文件告警。 */
export interface ColorSchemeLoadWarning {
  fileName: string
  reason: string
}

/** 读取自定义配色目录后的完整列表与告警快照。 */
export interface CustomColorSchemeListResult {
  directoryPath: string
  schemes: CustomColorScheme[]
  warnings: ColorSchemeLoadWarning[]
}

/** 外部 Diff 设置页提供的工具预设；`custom` 允许接入任意本地可执行文件。 */
export type ExternalDiffToolKind = 'none' | 'vscode' | 'cursor' | 'beyondCompare' | 'p4merge' | 'meld' | 'custom'

/**
 * 单个外部 Diff 工具配置。
 *
 * `arguments` 的每一项都会作为独立进程参数传给 Rust，不经过 Shell。支持的模板为
 * `{before}`、`{after}`、`{beforeLabel}` 与 `{afterLabel}`。
 */
export interface ExternalDiffToolPreference {
  /** 跨重启稳定的工具标识；同一预设允许存在多个不同参数实例。 */
  id: string
  kind: ExternalDiffToolKind
  name: string
  executable: string
  arguments: string[]
  primary: boolean
}

/** Merge 与 Diff 共享工具来源预设，但使用独立的四路参数模板。 */
export type ExternalMergeToolPreference = ExternalDiffToolPreference

/** Rust 按显式路径或系统 PATH 探测后返回的可启动工具。 */
export interface AvailableExternalTool {
  toolId: string
  resolvedExecutable: string
}

/** 外部 Diff 的一侧来源；工作区文件可直接使用，其他来源由 Rust 物化临时文件。 */
export interface ExternalDiffSide {
  kind: 'empty' | 'workspace' | 'revision'
  path: string
  revision?: string
  label: string
}

/** 启动外部 Diff 的稳定 IPC 请求。 */
export interface ExternalDiffRequest {
  repositoryPath: string
  tool: ExternalDiffToolPreference
  before: ExternalDiffSide
  after: ExternalDiffSide
}

/** 外部工具进程已经成功创建后的最小反馈。 */
export interface ExternalDiffLaunchResult {
  toolName: string
  processId: number
  temporaryFileCount: number
}

/** 启动四路外部 Merge 的稳定 IPC 请求。 */
export interface ExternalMergeRequest {
  repositoryPath: string
  tool: ExternalMergeToolPreference
  path: string
  currentRevision: string
  incomingRevision: string
  labels: {
    base: string
    local: string
    remote: string
    merged: string
  }
}

/** 当前二进制 Diff 的稳定类别；`binary` 只承载未知格式的大小元数据，不会渲染正文。 */
export type BinaryPreviewKind =
  | 'image'
  | 'texture'
  | 'pdf'
  | 'model'
  | 'csv'
  | 'audio'
  | 'archive'
  | 'font'
  | 'asset'
  | 'binary'

/** 归档目录中的只读条目；路径只用于展示，不会回传给提取或写入命令。 */
export interface ArchivePreviewEntry {
  path: string
  kind: 'file' | 'directory'
  size: number
  compressedSize?: number
}

/** 引擎资产的稳定语义字段；`key` 在前端映射为当前语言标签。 */
export interface AssetMetadataFact {
  key: string
  value: string
}

/** Rust 对归档或专有引擎资产生成的有界结构化投影。 */
export type StructuredAssetPreview =
  | {
      type: 'archive'
      format: string
      totalEntries: number
      truncated: boolean
      entries: ArchivePreviewEntry[]
      facts: AssetMetadataFact[]
      warningCodes: string[]
    }
  | {
      type: 'assetMetadata'
      format: string
      facts: AssetMetadataFact[]
      warningCodes: string[]
    }

/**
 * 从工作区文件或不可变 Revision Store 按需读取的单个二进制预览。
 *
 * Rust 边界负责路径、类型和大小校验；Raw IPC 直接返回受控载荷，组件不接触 Lore
 * 内容地址或平台绝对路径，也不在 React 状态中保留体积膨胀约 1/3 的 Base64 字符串。
 * `asset` 的 data 只允许承载已验证并重编码的编辑器 PNG 缩略图，不会传输原始专有资产。
 */
export interface BinaryFilePreview {
  path: string
  kind: BinaryPreviewKind
  mimeType: string
  data: Uint8Array
  size: number
  /** 普通超限或格式不支持时只返回大小元数据；支持有界缩略图的大型工作区资产仍可为 `available`。 */
  contentState: 'available' | 'tooLarge' | 'unsupported' | 'metadataOnly'
  /** 只有 KTX2、归档和引擎资产携带；普通媒体继续使用受控原始载荷。 */
  structuredPreview?: StructuredAssetPreview | null
}

/** Diff 面板的二进制前后版本；新增与删除文件只会存在其中一侧。 */
export interface BinaryDiffPreview {
  before?: BinaryFilePreview
  after?: BinaryFilePreview
}

/** 文件历史事件只保存 Lore 能稳定提供的字段，展示层再关联 Revision 元数据。 */
export interface FileHistoryEntry {
  path: string
  /**
   * 移动/重命名时的来源路径；其他动作与早期 Lore 事件下为空字符串。
   * 界面必须在非空时才展示 `旧 → 新`。
   */
  fromPath: string
  revision: string
  revisionNumber: number
  parent: string[]
  size: number
  action: string
}

export interface ToastMessage {
  id: number
  title: string
  detail: string
  tone: 'success' | 'info' | 'warning'
}

export type ApplicationMode = 'tauri' | 'browser-demo'

/** Tauri 按平台解析的固定应用日志目录及有界轮转策略。 */
export interface ApplicationLogInfo {
  directoryPath: string
  activeFilePath: string
  maxFileSizeBytes: number
  retainedFileCount: number
}

export interface LoreRuntimeInfo {
  integrationMode: string
  libraryVersion: string
  sourceRevision: string
}

/** Lore 凭据存储中脱敏后的身份或资源授权条目。 */
export interface LoreAuthIdentity {
  authUrl: string
  resource: string
  userId: string
  authorizedDomains: string[]
  expiresAt?: number
  /** 登录完成事件可能提供显示名；账户列表本身不解密 Token。 */
  displayName?: string
}

/**
 * Lore Core 的事件枚举在 Rust 端使用 `tagName` 和 `data` 序列化。
 *
 * 这里刻意保留未知数据，而不是为 nightly 版本复制完整类型树。组件只消费
 * `RepositorySnapshot`，上游事件变化只会影响 `services/lore/` 中的归一化逻辑。
 */
export interface LoreEvent {
  tagName: string
  data: Record<string, unknown>
}

/** One explicitly owned workflow, potentially containing several IPC and native operations. */
export interface OperationContext {
  readonly requestId: string
  readonly workspaceKey: string | null
}

export interface LoreOperationResult extends OperationContext {
  operation: string
  status: number
  durationMs: number
  events: LoreEvent[]
}

/** 原生历史边界已解释完成的事实；消息、作者与时间不含界面本地化。 */
export interface LoreRevisionHistoryEntry {
  revision: string
  revisionNumber: number
  parentIds: string[]
  message: string
  authorIdentity: string
  committedAt: number | null
}

/** 成功条目只通过 entries 传输；events 保留诊断，失败时 entries 为空。 */
export interface LoreRevisionHistoryResult extends LoreOperationResult {
  entries: LoreRevisionHistoryEntry[]
}

/** Rust 适配层实时发出的单个操作生命周期或 Lore 事件。 */
export interface LoreOperationStreamEvent extends OperationContext {
  operationId: string
  operation: string
  phase: LoreOperationStreamPhase
  event?: LoreEvent
  status?: number
  durationMs?: number
  /** 固定 Lore 当前没有通用长操作取消 API；只有通知订阅可真实取消。 */
  cancellable: boolean
}

/** 进度主指标的计量单位：暂存数文件，提交 / 同步在总量定稿后数字节，推送数片段。 */
export type OperationProgressUnit = 'files' | 'bytes' | 'fragments'

/**
 * Rust 端归一化后的进度快照（`LoreOperationStreamEvent.event.data` 的线上形状）。
 *
 * 所有操作共用同一结构；`total` 缺省表示总量未知，界面必须按不确定进度表达。
 */
export interface OperationProgress {
  unit: OperationProgressUnit
  current: number
  total?: number
  /** 总量不会再增长；`false` 时 `total` 只是“至少”（上游仍在发现待处理内容）。 */
  totalFinal: boolean
  /** 补充指标：以字节为主指标时的文件数。 */
  files?: number
  filesTotal?: number
  /** 补充指标：以文件 / 片段为主指标时已传输的字节（推送没有可信的字节总量）。 */
  bytes?: number
  bytesTotal?: number
  /** 推送按版本分步：第几个 / 共几个。 */
  stepIndex?: number
  stepCount?: number
  /** 自操作开始的单调时钟毫秒数，由 Rust 端给出。 */
  elapsedMs: number
}

/** 操作中心中的流式聚合记录，保留最近阶段和轻量指标，不复制大型事件载荷。 */
export interface LoreOperationStreamRecord extends OperationContext {
  operationId: string
  operation: string
  phase: LoreOperationStreamPhase
  startedAt: number
  durationMs?: number
  eventCount: number
  lastEventTag?: string
  current?: number
  total?: number
  bytes?: number
  /** 最近一次归一化进度快照；旧事件（无 `unit`）不会产生该字段。 */
  progress?: OperationProgress
  /** 收到该快照时的墙钟时间，用于“长时间无进展”判断。 */
  progressAt?: number
  /** 主指标的平滑速率（单位 / 秒）。 */
  progressRate?: number
  cancellable: boolean
}

export interface LoreRepositoryNotification {
  repositoryPath: string
  event: LoreEvent
}

/** Clone 命令额外返回 Rust 端规范化后的目标目录。 */
export interface LoreCloneResult {
  destinationPath: string
  result: LoreOperationResult
}

/** 初始化本地仓库时对 Shared Store 的显式选择；空路径由 Lore 解析默认 Store。 */
export interface LoreRepositoryInitializeOptions {
  useSharedStore: boolean
  sharedStorePath?: string
}

/** Store 大小单位为 MiB，容量单位为片段数。0 使用 Lore 默认值。 */
export interface StoreLimits {
  maxSizeMib: number
  maxCapacity: number
}

/** Clone 中对 Shared Store 的显式选择；空路径表示使用对应远端的默认 Store。 */
export interface LoreCloneOptions {
  storeLimits?: StoreLimits
  useSharedStore: boolean
  sharedStorePath?: string
  /** 留空时由 Lore 解析默认分支的最新 Revision；也可以传 Branch 名称。 */
  revision?: string
  /** 只创建本地仓库状态与 Revision Tree，不物化工作区文件。 */
  bare?: boolean
  /*
   * 此处曾有一个 `virtually` 选项（Lore 的 split-write 虚拟克隆）。Lore 0.10.0
   * 把它换成了 `LoreVfsType` 枚举，而 SWFS 驱动尚未随上游公开发布，需要额外的
   * `swfs` 编译特性；客户端不保留一个注定失败的入口。上游驱动可用后，再由
   * 适配层按其 VFS 语义重新暴露（包括仓库的 VFS 类型归属）。
   */
  /**
   * 让 Lore 直接写入目标文件，而不是先写入临时文件再移动到目标位置。
   * 该选项会改变 Clone 物化阶段的落盘原子替换策略。
   */
  directFileWrite?: boolean
  /** Clone 时组合的远端 Layer；匹配键只在明确提供 Layer 时生效。 */
  layer?: LoreCloneLayerOptions
  dependency?: LoreDependencySelection
}

/** Clone 初始 Layer 的稳定前端参数，不暴露上游内部 Module/Path 类型。 */
export interface LoreCloneLayerOptions {
  repository: string
  metadataKey?: string
}

/** Clone 与 Sync 共用的依赖闭包选择，空根文件集合表示完整物化。 */
export interface LoreDependencySelection {
  rootFiles: string[]
  tags: string[]
  recursive: boolean
  /** 0 表示不限制深度。 */
  depthLimit: number
}

/** 一条依赖边；深度由 Lore 对当前查询的遍历结果计算。 */
export interface LoreDependencyEntry {
  path: string
  tags: string[]
  depth: number
}

/** 某个查询根文件对应的依赖或反向依赖集合。 */
export interface LoreDependencyGroup {
  path: string
  entries: LoreDependencyEntry[]
}

export interface LoreDependencyQuery {
  groups: LoreDependencyGroup[]
  reverse: boolean
  recursive: boolean
  depthLimit: number
}

/** 依赖图中的文件节点；distance 是沿当前查询方向从最近根文件计算的最短距离。 */
export interface LoreDependencyGraphNode {
  path: string
  distance: number
  root: boolean
}

/**
 * 一条精确的文件依赖边。
 *
 * 方向始终保持 Lore 的 `source → dependency` 语义；反向查询只改变遍历方向，
 * 不反转边，避免界面把“依赖者”误写成“被依赖项”。
 */
export interface LoreDependencyGraphEdge {
  sourcePath: string
  dependencyPath: string
  tags: string[]
}

/**
 * 由分层直连查询重建的稳定依赖图。
 *
 * `groups` 保留每批 Lore List 的原始直连分组，供诊断和协议回归使用；界面只消费
 * 去重后的 nodes/edges。达到 nodeLimit 时 truncated 为 true，不把有界结果伪装
 * 成完整仓库闭包。
 */
export interface LoreDependencyGraphQuery extends LoreDependencyQuery {
  revision: string
  nodes: LoreDependencyGraphNode[]
  edges: LoreDependencyGraphEdge[]
  truncated: boolean
  nodeLimit: number
}

/** 设备级 Shared Store 条目，不暴露 Store Handle 或内容地址。 */
export interface LoreSharedStoreEntry {
  remoteUrl: string
  /** Lore 返回的实际 `shared_store` 数据目录。 */
  path: string
  /** Clone 显式参数所需的 Store 容器目录。 */
  containerPath: string
  exists: boolean
  sizeBytes: number
  fileCount: number
  scanError?: string
}

/** 设备全局 Shared Store 配置与可验证的当前占用。 */
export interface LoreSharedStoreInfo {
  useAutomatically: boolean
  stores: LoreSharedStoreEntry[]
  totalSizeBytes: number
  /** 固定 Lore 版本无法重建未去重基线，因此当前始终为 false。 */
  exactSavingsAvailable: boolean
}

/**
 * Shared Store 注册表中的一项，及其正在服务的仓库实例。
 *
 * 与 `LoreSharedStoreEntry` 不同，这里的数据完全来自 Lore `shared_store list`
 * 注册表，不含客户端磁盘扫描结果。Rust 适配层直接输出该 DTO，前端不再解析事件。
 *
 * 注意字段语义差异：本接口的 `containerPath` 是 **容器目录**（创建 Store 时选择的
 * 父目录），而 `LoreSharedStoreEntry.path` 是完整数据目录。Lore 注册表存的就是
 * 容器这一层，读取时它再自行拼接 `shared_store` 子目录，因此不得再取父目录。
 */
export interface LoreSharedStoreRegistryEntry {
  remoteUrl: string
  /** Store 容器目录，也是 Clone 显式参数所需的路径。 */
  containerPath: string
  /** 使用该 Store 的仓库实例路径；未请求实例搜索时为空数组。 */
  instancePaths: string[]
  /** 与 `instancePaths` 逐项对应的仓库实例 ID。 */
  instanceIds: string[]
}

/** `shared_store list` 的稳定投影。 */
export interface LoreSharedStoreRegistry {
  stores: LoreSharedStoreRegistryEntry[]
  /**
   * 本次是否请求了仓库实例搜索，直接取自请求参数。
   *
   * 不得从 `instancePaths` 是否为空反推：Lore 无论是否搜索实例都会发送该数组，
   * 空数组同时对应“确无实例”与“未查询”，只有请求参数能区分。
   */
  instancesRequested: boolean
}

/**
 * 固定 Lore 文件锁的稳定只读投影。
 *
 * `owner` 是服务端返回的 Owner ID；账户能力可在展示时解析名称，但不得改写锁
 * 身份。该锁仅是协作提示，不代表强制独占。
 */
export interface LoreFileLock {
  path: string
  branch: string
  owner: string
  lockedAt: number
}

export interface LoreCommandError {
  code: string
  message: string
}

export interface RepositorySnapshot {
  repository: Repository
  branches: Branch[]
  revisions: Revision[]
  changes: ChangeFile[]
  tags: LoreTag[]
  conflictSession: ConflictSession | null
  loadedAt: string
}

/** 服务器目录中的只读仓库条目。 */
export interface RemoteRepository {
  id: string
  name: string
  /** Repository Info 在 Clone 前按需读取的远端描述与权限身份信息。 */
  remoteUrl?: string
  description?: string
  defaultBranch?: string
  defaultBranchId?: string
  creator?: string
  created?: number
  /** 固定 Lore 版本尚不返回这两个字段；保留可选位以兼容后续协议。 */
  permissions?: string
  targetRevision?: string
}

export type LoreMetadataScope = 'repository' | 'branch' | 'revision' | 'file'

/** Lore 元数据事件的只读稳定投影；二进制值只显示摘要，不向组件传输原始字节。 */
export interface LoreMetadataEntry {
  key: string
  type: 'address' | 'boolean' | 'binary' | 'context' | 'hash' | 'numeric' | 'string' | 'unknown'
  value: string
}

/** Lore 记录的一个本地仓库 Instance。 */
/**
 * Instance 注册记录的失效原因。
 *
 * `null` 表示注册仍然描述一个真实检出；其余取值对应 Lore `stale` 字段：
 * `path-missing`（1）路径已不存在、`superseded`（2）该路径的 `.lore/instance`
 * 指向另一个 Instance、`no-checkout`（3）该路径下读不到 `.lore/instance`；
 * `unknown` 保留未来可能出现的新原因码，不得编造语义。
 */
export type LoreRepositoryInstanceStaleness =
  | null
  | 'path-missing'
  | 'superseded'
  | 'no-checkout'
  | 'metadata-missing'
  | 'unknown'

export type LoreRepositoryInstanceVfs = 'unknown' | 'none' | 'swfs' | 'fuse' | 'unreadable'

export type LoreRepositoryInstanceMountState = 'unknown' | 'mounted' | 'notMounted'

export interface LoreRepositoryInstance {
  id: string
  path: string
  branchName: string
  branchId: string
  revision: string
  stale: LoreRepositoryInstanceStaleness
  vfsType?: LoreRepositoryInstanceVfs
  mountState?: LoreRepositoryInstanceMountState
}

/** 单文件的不可合并决策（Lore v0.16.0 `lore file unmergeable`）。 */
export type LoreFileUnmergeableDecision = 'unmergeable' | 'mergeable' | 'auto'

/** 决定文件不可合并性的来源：文件自身决策、仓库扩展名列表、均未命中或列表不可读。 */
export type LoreFileUnmergeableSource = 'neither' | 'file' | 'extensionList' | 'listUnavailable' | 'unknown'

export interface LoreFileUnmergeableEntry {
  path: string
  unmergeable: boolean
  source: LoreFileUnmergeableSource
}

/**
 * Lore 在写入任何内容之前为实例克隆决定的方式：共享源 Instance 的数据块、复制字节，或该目标不支持。
 * 无法识别的取值一律视为 `unsupported`，不能当成“共享数据块”。
 */
export type LoreInstanceCloneMethod = 'sharesBlocks' | 'copiesBytes' | 'unsupported'

/** 实例克隆的计划（`repositoryInstanceCloneBegin` 事件）。 */
export interface LoreInstanceClonePlan {
  method: LoreInstanceCloneMethod
  sourcePath: string
  targetPath: string
  /** 目标卷的文件系统与挂载点；`unsupported` 时为空。 */
  filesystem: string
  mountPoint: string
  /** “复制字节”方式需要写入的字节数与文件数；其它方式为 0。 */
  size: number
  fileCount: number
  /** 目标卷的剩余空间（字节），仅“复制字节”方式给出，否则为 0。 */
  availableSize: number
  /** 需要复制或无法克隆的原因；共享数据块时为空。 */
  reason: string
}

/** Lore 在预检阶段拒绝本次克隆时的状态码与说明。 */
export interface LoreInstanceCloneRefusal {
  status: number
  message: string
}

/**
 * 一次实例克隆预检（dry run）的结果。被拒绝时计划仍然有效，用来解释拒绝原因；
 * 连计划都没有的拒绝（本地 Store、目标非法等）作为错误抛出。
 */
export interface LoreInstanceClonePreview {
  targetPath: string
  plan: LoreInstanceClonePlan
  refusal: LoreInstanceCloneRefusal | null
}

/** 实例克隆完成后的结果（`repositoryInstanceCloneComplete` 事件）。 */
export interface LoreInstanceCloneResult {
  targetPath: string
  instanceId: string
  clonedDirectoryCount: number
  clonedEntryCount: number
  copiedFileCount: number
}

/** 实例克隆的用户输入：目标由“已存在的父目录 + 单级目录名”组合，由 Rust 端安全拼接。 */
export interface InstanceCloneRequest {
  parentDirectory: string
  directoryName: string
  /** 允许在无法共享数据块时复制文件；默认拒绝。 */
  allowCopy: boolean
}

/** 高级诊断页显示的单条结构化事件摘要。 */
export interface LoreDiagnosticFinding {
  kind: string
  summary: string
  detail: string
  error: boolean
}

export interface LoreDiagnosticReport {
  operation: string
  durationMs: number
  findings: LoreDiagnosticFinding[]
}

/** Revision History 的稳定查询条件，不暴露 Lore Rust 参数类型。 */
export interface RevisionHistoryQuery {
  revision?: string
  branch?: string
  /**
   * 只显示早于该时刻（含当日本地日末）的 Revision，单位为**毫秒**。
   *
   * Lore 的 `LoreRevisionHistoryArgs.date` 与 Revision 元数据时间戳同为 Unix
   * 纪元毫秒；不能用秒，否则阈值会比真实时间早 1000 倍，过滤永远不会命中。
   */
  beforeDate?: number
  onlyBranch: boolean
  limit: number
}

export interface LoreLayer {
  id: string
  targetPath: string
  sourceRepository: string
  sourcePath: string
  metadata: string
  revision: string
  /** 该 Layer 内由 Lore 专用事件报告的已暂存文件数。 */
  stagedFileCount: number
}

/** 添加实例本地 Layer 所需的稳定输入，不暴露 Lore Rust Args。 */
export interface LoreLayerAddRequest {
  targetPath: string
  sourceRepository: string
  sourcePath: string
  metadata?: string
}

/** 移除实例本地 Layer；purge 会额外删除挂载目录中的未跟踪内容。 */
export interface LoreLayerRemoveRequest {
  targetPath: string
  sourceRepository: string
  purge: boolean
}

export interface LoreLink {
  id: string
  linkPath: string
  repository: string
  sourcePath: string
  branchName: string
  revision: string
  flags: number
  disableAutoFollow: boolean
  /** Link 子仓库中由 Lore 专用事件报告的已暂存文件数。 */
  stagedFileCount: number
}

/** 添加随父 Revision 版本化的 Link 所需的稳定输入。 */
export interface LoreLinkAddRequest {
  repositoryUrl: string
  linkPath: string
  sourcePath: string
  pin?: string
  disableBranching: boolean
}

/** 固定 Lore 版本的 Link Update 只支持改变 Pin。 */
export interface LoreLinkUpdateRequest {
  linkPath: string
  pin?: string
}

/** Link 自身的暂存状态；来自 Lore 0.9.0 `link info` 专用事件。 */
export type LoreLinkStagedState = 'none' | 'added' | 'removed' | 'modified'

/**
 * 单条 Link 的完整详情。
 *
 * 仅 `link info` 报告的字段（远端 Latest、Link 自身暂存状态）与列表字段并存，
 * 用于 Link 管理面板的详情弹层；字段缺失时保留空串/未知，不做前端猜测。
 */
export interface LoreLinkDetails {
  linkPath: string
  repository: string
  sourcePath: string
  branchName: string
  /** Link 是否跟随父仓库分支（true）或固定到显式分支（false）。 */
  tracking: boolean | null
  revision: string
  /** pinned branch 的远端 Latest；零哈希或不可读时为空串。 */
  remoteRevision: string
  stagedState: LoreLinkStagedState | null
  stagedFileCount: number
  disableAutoFollow: boolean
}

export interface OperationRecord extends OperationContext {
  /** 操作名称语义键；面板渲染时再翻译，避免语言切换后仍显示旧文案。 */
  labelKey: string
  /** 详情可为纯文本（路径/错误）或语义键（可随语言重译）。 */
  detail: OperationDetail
  status: OperationStatus
  /** 开始时间戳（毫秒）；展示时按当前界面语言格式化。 */
  startedAt: number
  durationMs?: number
}

/** 操作详情：纯文本与可重译文案分开，禁止把已翻译字符串长期存进会话状态。 */
export type OperationDetail =
  | { kind: 'text'; text: string }
  | { kind: 'i18n'; key: string; values?: Record<string, unknown> }

export interface WorkspaceLayout {
  sidebarWidth: number
  inspectorWidth: number
  primaryWidth?: number
}

/**
 * 本地仓库选择的 Lore 认证账户。
 *
 * 这里只保存 Token Store 的脱敏索引；原始 JWT 始终留在 Rust/Lore 凭据存储中。
 */
export interface RepositoryAuthAccountBinding {
  repositoryPath: string
  authUrl: string
  userId: string
}

/** Revision History 左侧轨道的持久化视觉投影。 */
export type RevisionHistoryLaneMode = 'topology' | 'flat'

/** 工作区标题允许持久化的受控图标标识；具体 SVG 只在 React 渲染边界映射。 */
export type RepositoryIconId =
  | 'boxes'
  | 'folder-git'
  | 'code'
  | 'gamepad'
  | 'globe'
  | 'database'
  | 'package'
  | 'book'
  | 'palette'
  | 'image'
  | 'music'
  | 'film'
  | 'flask'
  | 'cpu'
  | 'terminal'
  | 'rocket'

/**
 * 单个本地仓库 Tab 的展示覆盖。
 *
 * 路径是本地会话身份；名称、颜色和图标只影响客户端展示，不会改写 Lore 仓库配置、
 * 目录名或远端名称。所有覆盖字段都可选，便于用户分别恢复默认值。
 */
export interface RepositoryTabCustomization {
  repositoryPath: string
  name?: string
  color?: string
  icon?: RepositoryIconId
}

/** 单个本地仓库在本地更改树视图中按暂存分区折叠的目录，路径相对仓库根目录。 */
export interface RepositoryCollapsedDirectories {
  repositoryPath: string
  unstaged: string[]
  staged: string[]
}

/**
 * 桌面客户端写入应用配置目录的单一偏好文件。
 *
 * 这里集中定义所有跨重启状态，组件不得再各自写浏览器 `localStorage`。
 */
export interface ClientPreferences {
  version: number
  theme: ThemePreference
  /** 界面语言使用稳定 BCP 47 标签，避免将来扩展语言时迁移显示名称。 */
  language: LanguagePreference
  /** 是否在正式桌面版启动完成后自动检查应用更新；手动检查始终保持可用。 */
  automaticallyCheckForUpdates: boolean
  /**
   * 仓库没有配置 `identity` 时用于单次提交的客户端默认身份。
   *
   * 空字符串表示未配置；该值只保存在客户端偏好文件，不会隐式写入仓库。
   */
  defaultIdentity: string
  /** 默认为紧凑模式。固定侧栏只影响导航展示，不改变仓库选区。 */
  branchSidebarVisible: boolean
  workspaceLayout: WorkspaceLayout
  inspectorTab: InspectorTab
  localChangesView: 'flat' | 'tree'
  localChangesStagedView: 'flat' | 'tree'
  localChangesStageSplit: number
  localChangesCommitMessageHeight: number
  localChangesCollapsedDirectories: RepositoryCollapsedDirectories[]
  /** 本地更改工作区最右侧 Diff 面板是否显示。 */
  localChangesDiffVisible: boolean
  /** Commit 时是否同时 Push 当前分支。 */
  localChangesPushAfterCommit: boolean
  revisionChangesView: 'flat' | 'tree'
  revisionChangesBrowserWidth: number
  /** Revision“变更”页签内右侧 Diff 面板是否显示。 */
  revisionChangesDiffVisible: boolean
  /** 工作区与 Revision 是否读取并显示可预览的二进制 Diff 内容。 */
  binaryDiffVisible: boolean
  /** 单个二进制文件允许读取并传入内嵌预览的最大原始体积，单位为 MiB。 */
  binaryPreviewLimitMib: number
  /** Revision History 使用完整多道父子拓扑，或仅含当前 Branch 的单道投影。 */
  revisionHistoryLaneMode: RevisionHistoryLaneMode
  /** Revision History 列表是否显示作者列。 */
  revisionHistoryShowAuthor: boolean
  /** Revision History 列表是否显示时间列。 */
  revisionHistoryShowTime: boolean
  diff: DiffPreferences
  /** 有序外部工具注册表；primary 只影响菜单排序，不绕过可执行文件探测。 */
  externalDiffTools: ExternalDiffToolPreference[]
  externalMergeTools: ExternalMergeToolPreference[]
  /** 按规范化本地路径保存的认证账户覆盖；没有条目表示由 Lore 自动选择。 */
  authAccountBindings: RepositoryAuthAccountBinding[]
  /** 按规范化本地路径保存的项目名称、Tab 颜色和工作区图标覆盖。 */
  repositoryTabCustomizations: RepositoryTabCustomization[]
  repositoryPaths: string[]
  activeRepositoryPath: string | null
}

/** 原生工作区保留修订和标签的现有 DTO，不向视图暴露 Lore 事件或句柄。 */
export interface NativeReaderBranch {
  /** 首个真实分支点本身可以作为来源，不得继续使用它更早的父修订。 */
  branchPoint?: string | null
  id: string
  name: string
  latest: string | null
  current: boolean
  remote: boolean
  archived: boolean
}
export interface NativeReaderWorkspace {
  ahead?: number
  behind?: number
  id?: string
  root: string
  branch: string
  head: string | null
  anchor: string | null
  branches: NativeReaderBranch[]
  tags: LoreTag[]
  entries: LoreRevisionHistoryEntry[]
  remoteState: 'local' | 'online' | 'unauthorized' | 'offline'
}
export interface NativeReaderFile {
  path: string
  size: number
  contentClassification: FileContentClassification
}
export interface NativeReaderChange extends NativeReaderFile {
  sourcePath: string | null
  action: 'add' | 'delete' | 'modify' | 'copy' | 'move'
}
export interface NativeReaderPatch {
  path: string
  patch: string
  binary: boolean
}
export interface NativeDesktopOptions {
  bindings: { repositoryPath: string; authUrl: string; userId: string }[]
  openRoots: string[]
  recentRoots: string[]
  view: 'history' | 'browse' | 'changes' | 'tools'
  identity: string
  server: string
  stageSplit: number
  changesWidth: number
  browserWidth: number
  contextLines: number
  ignoreWhitespace: boolean
  /** 独立的行尾/行内空白忽略开关；缺省时回退旧版 ignoreWhitespace。 */
  ignoreWhitespaceEol?: boolean
  ignoreWhitespaceInline?: boolean
  /** 文本 Diff 是否展开全文，与 Tauri DiffPreferences 对齐。 */
  expandFullFile?: boolean
  /** 暗/浅色模式下代码与 Diff 使用的配色方案标识（内置或 `custom:<slug>`）。 */
  darkColorScheme?: string
  lightColorScheme?: string
  binaryDiff: boolean
  binaryLimit: number
  /** 正式桌面版启动后是否自动检查 GitHub Releases 更新，默认 true。 */
  autoCheckUpdates?: boolean
  watch: boolean
  diffTool: string
  mergeTool: string
  /** 缺失表示尚未迁移单一路径；空数组表示用户已经移除所有工具。 */
  externalDiffTools?: ExternalDiffToolPreference[]
  externalMergeTools?: ExternalMergeToolPreference[]
  flatHistory: boolean
  /** 中栏独立记忆宽度，空值随窗口和工具栏自动对齐。历史列显隐不影响查询。 */
  primaryWidth?: number | null
  inspectorCollapsed?: boolean
  /** 与 Tauri 对齐：分别记住本地更改右侧 Diff 与修订变更右侧 Diff 的显隐状态。 */
  localChangesDiffVisible?: boolean
  revisionChangesDiffVisible?: boolean
  hideAuthor?: boolean
  hideTime?: boolean
  localTree?: boolean | null
  /** 已暂存分区独立的平铺/树视图模式；缺省时回退 localTree。 */
  localStagedTree?: boolean | null
  /** 本地提交后是否继续推送当前分支，默认 true（与 Tauri 一致）。 */
  localChangesPushAfterCommit?: boolean
  /** 本地更改提交输入框高度（像素）。 */
  localChangesCommitMessageHeight?: number
  /** 按仓库记住本地更改树中的目录折叠状态。 */
  localChangesCollapsedDirectories?: RepositoryCollapsedDirectories[]
  /** NSH 项目选择器中的显示覆盖，路径与 Tauri 共用同一稳定身份。 */
  repositoryTabCustomizations?: RepositoryTabCustomization[]
}
export interface NativeReaderPreferences {
  desktop?: NativeDesktopOptions | null
  language: 'zh-CN' | 'en-US' | null
  theme: 'light' | 'dark' | 'system'
  sidebar: boolean
  split: boolean
  inspector: 'overview' | 'changes' | 'files'
  tree: boolean
  lastRoot: string | null
  sidebarWidth: number
  inspectorWidth: number
  filesWidth: number
}
