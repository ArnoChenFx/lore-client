import { Text, View, Scroll, signal, computed, token } from 'nsh'
import { FileDialog } from 'nsh/desktop'

import { fieldsFor, formAction, publicFields } from '../features/native-reader/forms'
import { nativePolicy } from '../services/lore/nativeCalls'
import { type ActionSpec, type Command, type NativeResult } from '../services/lore/nativeGateway'
import { readInstanceId, readString, isRecord } from '../services/lore/utils'
import { Caption, Choice, SegmentControl } from '../settings/Shared'
import { FieldInput, Check } from '../ui/controls'
import { Icon } from '../ui/Glyph'
import { Action, Hint, Note, reason, type UI } from '../ui/ui'
import { useRead } from '../views/Preview'
import { type Form, type Field, type Values, type Word, failure } from './desk'

function describeValue(value: unknown): string {
  if (value == null) return '—'
  if (typeof value === 'string') return value
  if (typeof value === 'object')
    return JSON.stringify(
      value,
      (key, v: unknown): unknown => (/token|authorization|password|secret|cookie/i.test(key) ? undefined : v),
      2
    ).slice(0, 12000)
  return typeof value === 'number' || typeof value === 'boolean' ? String(value) : '—'
}

/** 结果中的数组通常是 Lore 的小型集合。用一行可复制文本承载它，避免把每个字节
 * 误渲染成独立字段，尤其是 InstanceId 的 16 字节 JSON 表示。 */
function describeArray(value: unknown[]): string {
  if (value.length === 16 && value.every((item) => typeof item === 'number' && Number.isInteger(item))) {
    const id = readInstanceId({ data: value })
    if (id) return id
  }
  return '[' + value.map((item) => describeValue(item).replaceAll('\n', ' ')).join(', ') + ']'
}

export function Details(p: { ui: UI; values: Values }) {
  return (
    <View class="gap-2">
      <Each of={publicFields(p.values)} key="index">
        {(pair) => (
          <View class="gap-2 flex-row">
            <Text style={{ width: 146, color: token('muted-foreground'), fontSize: 12 }}>
              {p.ui.field(pair()[0] as Field)}
            </Text>
            <Text style={{ flex: 1, userSelect: 'text', fontSize: 13, color: token('foreground') }}>
              {describeValue(pair()[1])}
            </Text>
          </View>
        )}
      </Each>
    </View>
  )
}

export function ResultRows(p: { ui: UI; command: Command; result: NativeResult; server?: string }) {
  const { desk, word, command } = p.ui
  const entries = computed(() => {
    if (p.command === 'lore_repository_list')
      return p.result.events
        .filter((event) => event.tagName === 'repositoryListEntry' && readString(event.data.name))
        .map((event) => event.data)
        .sort((a, b) => readString(a.name).localeCompare(readString(b.name)))
    const rows = p.result.events.filter((e) => {
      // VerifyStateEnd 包含修复后的 staged state，是用户需要看到的最终摘要。
      // 其他 begin/end 事件只表示流进度，继续隐藏以免把进度协议当成业务结果。
      if (p.command === 'lore_repository_verify' && e.tagName === 'repositoryVerifyStateEnd') return true
      return (
        !['begin', 'end', 'complete', 'authUrl', 'authPending'].includes(e.tagName) &&
        !e.tagName.toLowerCase().endsWith('begin') &&
        !e.tagName.toLowerCase().endsWith('end')
      )
    })
    if (rows.length) return rows.map((e) => e.data)
    if (p.result.events.length) return []
    const value = p.result.value
    const values = Array.isArray(value) ? value : value == null ? [] : [value]
    return values.map((item): Values => (isRecord(item) ? item : { value: item }))
  })
  return (
    <View class="gap-2">
      <If when={!entries().length}>
        <Note text={word('empty')} />
      </If>
      <Each of={entries().slice(0, 200)} key="index">
        {(row) => (
          <View class="border-border py-2 gap-2 border-b">
            <If when={p.command === 'lore_repository_list'} else={<ResultCard ui={p.ui} record={row()} />}>
              <View class="gap-2 flex-row items-center">
                <Text class="text-foreground text-sm flex-1">{readString(row().name)}</Text>
                <Action
                  id={'remote-' + readString(row().name)}
                  label={word('clone')}
                  onPress={() =>
                    desk.form('lore_repository_clone', {
                      repositoryName: row().name,
                      serverUrl: p.server ?? desk.options().server,
                      directoryName: row().name
                    })
                  }
                />
                <Action
                  id="remote-info"
                  label={command('lore_repository_info_remote')}
                  onPress={() =>
                    desk.form('lore_repository_info_remote', {
                      repositoryName: row().name,
                      serverUrl: p.server ?? desk.options().server
                    })
                  }
                />
              </View>
            </If>
            <If when={typeof row().revision === 'string' && !!row().revision}>
              <View class="flex-row">
                <Action
                  id={'locate-' + readString(row().revision)}
                  label={word('history')}
                  onPress={() => {
                    desk.popup.set(null)
                    desk.activate('history')
                    void p.ui.controller.browse(readString(row().revision))
                  }}
                />
              </View>
            </If>
          </View>
        )}
      </Each>
    </View>
  )
}

export function BranchCreateForm(p: { ui: UI; form: Form }) {
  const { desk, t, word, state } = p.ui
  const spec = p.form
  const ws = () => state().workspace
  const sourceBranch = signal(readString(spec.values.sourceBranch))
  const sourceRevision = readString(spec.values.sourceRevision)
  const branch = signal(readString(spec.values.branch))
  const scope = signal(readString(spec.values.scope))
  const validation = signal('')
  const sourceFixed = spec.fixed.includes('sourceBranch') && Boolean(readString(spec.values.sourceBranch).trim())
  const sourceHint = () => {
    const current = ws()
    if (current && sourceRevision === current.head && sourceBranch().trim() === current.branch) {
      return t('createFromTheCurrentWorkspaceRevision')
    }
    return t('createFromTheSelectedRevision')
  }
  async function submit() {
    if (desk.busy() || desk.root() !== spec.root) return
    const trimmedBranch = branch().trim()
    const trimmedSource = sourceBranch().trim()
    if (!trimmedBranch || !trimmedSource || !sourceRevision) {
      validation.set('native_invalid_request')
      return
    }
    let action: ActionSpec
    try {
      action = formAction(
        'lore_branch_create_from',
        {
          ...spec.values,
          branch: trimmedBranch,
          sourceBranch: trimmedSource,
          sourceRevision,
          scope: scope().trim() || undefined
        },
        ws()
      )
    } catch {
      validation.set('native_invalid_request')
      return
    }
    desk.popup.set(null)
    // 创建分支弹窗已完整展示起点分支、修订与附着影响，直接提交不再套第二层确认框。
    await desk.run(action, true, spec.root)
  }
  return (
    <View testID="branch-create-dialog">
      <View style={{ padding: 18, gap: 16 }}>
        <View
          testID="branch-create-source"
          class="gap-3 flex-row items-center"
          style={{
            paddingHorizontal: 14,
            paddingVertical: 12,
            borderWidth: 1,
            borderColor: token('border'),
            borderRadius: 6,
            backgroundColor: token('subtle')
          }}
        >
          <View
            class="items-center justify-center"
            style={{
              width: 32,
              height: 32,
              borderRadius: 5,
              borderWidth: 1,
              borderColor: token('border'),
              backgroundColor: token('background'),
              flexShrink: 0
            }}
          >
            <Icon name="git-branch" size={15} />
          </View>
          <View class="flex-1" style={{ gap: 2, minWidth: 0 }}>
            <Text style={{ fontSize: 10, color: token('muted-foreground') }}>{t('sourceBranch')}</Text>
            <Text class="text-foreground text-xs font-semibold" style={{ numberOfLines: 1, userSelect: 'text' }}>
              {sourceBranch().trim() || '—'}
            </Text>
            <Text style={{ fontSize: 11, color: token('muted-foreground'), numberOfLines: 1 }}>{sourceHint()}</Text>
          </View>
          <View
            class="items-end"
            style={{ gap: 3, flexShrink: 0, paddingLeft: 12, borderLeftWidth: 1, borderColor: token('lineSoft') }}
          >
            <Text style={{ fontSize: 10, color: token('muted-foreground') }}>{t('sourceRevision')}</Text>
            <View
              tooltip={<Hint text={sourceRevision} />}
              style={{
                paddingHorizontal: 7,
                paddingVertical: 2,
                borderRadius: 4,
                borderWidth: 1,
                borderColor: token('border'),
                backgroundColor: token('background')
              }}
            >
              <Text style={{ fontSize: 11, fontFamily: 'monospace', color: token('brand'), userSelect: 'text' }}>
                {sourceRevision ? sourceRevision.slice(0, 8) : '—'}
              </Text>
            </View>
          </View>
        </View>

        <If when={!sourceFixed}>
          <View style={{ gap: 5 }}>
            <Caption text={t('sourceBranch')} strong />
            <FieldInput
              id="field-sourceBranch"
              label={t('sourceBranch')}
              value={sourceBranch()}
              set={(v) => {
                sourceBranch.set(v)
                validation.set('')
              }}
            />
          </View>
        </If>

        <View style={{ gap: 5 }}>
          <Caption text={t('branchName')} strong />
          <FieldInput
            id="field-branch"
            label={t('branchName')}
            placeholder="feature/scene-streaming"
            value={branch()}
            set={(v) => {
              branch.set(v)
              validation.set('')
            }}
            submit={() => void submit()}
          />
          <Caption text={t('creationWorkspaceAttachNewBranch_02b4')} muted />
        </View>

        <View style={{ gap: 5 }}>
          <Caption text={t('branchScope')} strong />
          <FieldInput
            id="field-scope"
            label={t('branchScope')}
            placeholder={t('branchScopeInherit')}
            value={scope()}
            set={(v) => {
              scope.set(v)
              validation.set('')
            }}
            mono
            submit={() => void submit()}
          />
          <Caption text={t('branchScopeHint')} muted />
        </View>

        <If when={validation()}>
          <Text style={{ fontSize: 12, color: token('destructive') }}>{word('required') + ' · ' + validation()}</Text>
        </If>
      </View>

      <View
        class="gap-2 flex-row items-center justify-end"
        style={{
          paddingHorizontal: 18,
          paddingVertical: 12,
          borderTopWidth: 1,
          borderColor: token('border'),
          backgroundColor: token('subtle')
        }}
      >
        <Action id="cancel-form" label={word('cancel')} onPress={() => desk.popup.set(null)} />
        <Action
          id="submit-form"
          primary
          glyph="plus"
          label={t('createBranch')}
          disabled={!!desk.busy() || !branch().trim() || !sourceBranch().trim()}
          onPress={() => void submit()}
        />
      </View>
    </View>
  )
}

export function TagForm(p: { ui: UI; form: Form }) {
  const { desk, t, word, state } = p.ui
  const spec = p.form
  const editing = spec.command === 'lore_tag_update'
  const ws = () => state().workspace
  const existingTag = () => (editing ? ws()?.tags.find((item) => item.id === readString(spec.values.tagId)) : undefined)
  const branch = signal(readString(spec.values.branch) || existingTag()?.branch || '')
  const revision = () => readString(spec.values.revision) || existingTag()?.revision || ''
  const name = signal(readString(spec.values.name))
  const message = signal(readString(spec.values.message))
  const validation = signal('')
  const branchFixed = editing || (spec.fixed.includes('branch') && Boolean(readString(spec.values.branch).trim()))
  const sourceHint = () => {
    if (editing) return t('editingMoveTagTargetRevision_ff41')
    const current = ws()
    if (current && revision() === current.head && branch().trim() === current.branch) {
      return t('currentWorkspaceRevision')
    }
    return t('selectedHistoricalRevision')
  }
  async function submit() {
    if (desk.busy() || desk.root() !== spec.root) return
    const trimmedName = name().trim()
    const trimmedBranch = branch().trim()
    if (!trimmedName || (!editing && (!trimmedBranch || !revision()))) {
      validation.set('native_invalid_request')
      return
    }
    let action: ActionSpec
    try {
      action = formAction(
        spec.command,
        editing
          ? { ...spec.values, name: trimmedName, message: message().trim() }
          : {
              ...spec.values,
              name: trimmedName,
              branch: trimmedBranch,
              revision: revision(),
              message: message().trim()
            },
        ws()
      )
    } catch {
      validation.set('native_invalid_request')
      return
    }
    desk.popup.set(null)
    // 创建/修改标签弹窗已清晰呈现目标修订与远端共享元数据说明，直接提交不再套第二层确认框。
    await desk.run(action, true, spec.root)
  }
  return (
    <View testID="tag-form-dialog">
      <View style={{ padding: 18, gap: 16 }}>
        <View
          testID="tag-target-source"
          class="gap-3 flex-row items-center"
          style={{
            paddingHorizontal: 14,
            paddingVertical: 12,
            borderWidth: 1,
            borderColor: token('border'),
            borderRadius: 6,
            backgroundColor: token('subtle')
          }}
        >
          <View
            class="items-center justify-center"
            style={{
              width: 32,
              height: 32,
              borderRadius: 5,
              borderWidth: 1,
              borderColor: token('border'),
              backgroundColor: token('background'),
              flexShrink: 0
            }}
          >
            <Icon name="tags" size={15} />
          </View>
          <View class="flex-1" style={{ gap: 2, minWidth: 0 }}>
            <Text style={{ fontSize: 10, color: token('muted-foreground') }}>{t('targetBranch')}</Text>
            <View class="gap-1.5 flex-row items-center">
              <Icon name="git-branch" size={12} tone="muted-foreground" />
              <Text class="text-foreground text-xs font-semibold" style={{ numberOfLines: 1, userSelect: 'text' }}>
                {branch().trim() || '—'}
              </Text>
            </View>
            <Text style={{ fontSize: 11, color: token('muted-foreground'), numberOfLines: 1 }}>{sourceHint()}</Text>
          </View>
          <View
            class="items-end"
            style={{ gap: 3, flexShrink: 0, paddingLeft: 12, borderLeftWidth: 1, borderColor: token('lineSoft') }}
          >
            <Text style={{ fontSize: 10, color: token('muted-foreground') }}>{t('targetRevision')}</Text>
            <View
              tooltip={<Hint text={revision()} />}
              style={{
                paddingHorizontal: 7,
                paddingVertical: 2,
                borderRadius: 4,
                borderWidth: 1,
                borderColor: token('border'),
                backgroundColor: token('background')
              }}
            >
              <Text style={{ fontSize: 11, fontFamily: 'monospace', color: token('brand'), userSelect: 'text' }}>
                {revision() ? revision().slice(0, 8) : '—'}
              </Text>
            </View>
          </View>
        </View>

        <If when={!branchFixed}>
          <View style={{ gap: 5 }}>
            <Caption text={t('targetBranch')} strong />
            <FieldInput
              id="field-branch"
              label={t('targetBranch')}
              value={branch()}
              set={(v) => {
                branch.set(v)
                validation.set('')
              }}
            />
          </View>
        </If>

        <View style={{ gap: 5 }}>
          <Caption text={t('tagName')} strong />
          <FieldInput
            id="field-name"
            label={t('tagName')}
            placeholder="release/meridian-1.0"
            maxLength={128}
            value={name()}
            set={(v) => {
              name.set(v)
              validation.set('')
            }}
            submit={() => void submit()}
          />
          <Caption text={t('supportsChineseCharactersSlashesDots_a63d')} muted />
        </View>

        <View style={{ gap: 5 }}>
          <Caption text={t('description')} strong />
          <FieldInput
            id="field-message"
            label={t('description')}
            placeholder={t('describeReleaseScopeReviewConclusion_a6b3')}
            multi
            height={96}
            maxLength={4096}
            value={message()}
            set={(v) => message.set(v)}
          />
        </View>

        <View
          class="gap-2.5 flex-row items-start"
          style={{
            paddingHorizontal: 12,
            paddingVertical: 10,
            borderWidth: 1,
            borderColor: token('border'),
            borderRadius: 5,
            backgroundColor: token('background')
          }}
        >
          <View style={{ paddingTop: 2 }}>
            <Icon name="tags" size={14} tone="muted-foreground" />
          </View>
          <View class="flex-1" style={{ gap: 2, minWidth: 0 }}>
            <Caption text={t('writeLoreRepositorySharedMetadata')} strong />
            <Caption text={t('operationRequiresOnlineServerOther_2a36')} muted />
          </View>
        </View>

        <If when={validation()}>
          <Text style={{ fontSize: 12, color: token('destructive') }}>{word('required') + ' · ' + validation()}</Text>
        </If>
      </View>

      <View
        class="gap-2 flex-row items-center justify-end"
        style={{
          paddingHorizontal: 18,
          paddingVertical: 12,
          borderTopWidth: 1,
          borderColor: token('border'),
          backgroundColor: token('subtle')
        }}
      >
        <Action id="cancel-form" label={word('cancel')} onPress={() => desk.popup.set(null)} />
        <Action
          id="submit-form"
          primary
          glyph={editing ? 'save' : 'tags'}
          label={t(editing ? 'saveChanges' : 'createTag')}
          disabled={!!desk.busy() || !name().trim() || (!editing && !branch().trim())}
          onPress={() => void submit()}
        />
      </View>
    </View>
  )
}

function normalizePathList(raw: unknown): string[] {
  if (Array.isArray(raw)) {
    return raw.map((item) => (typeof item === 'string' ? item.trim() : '')).filter(Boolean)
  }
  if (typeof raw === 'string') {
    return raw
      .split(/\r?\n/)
      .map((item) => item.trim())
      .filter(Boolean)
  }
  return []
}

function TargetFilesCard(p: { id: string; paths: string[]; header: string }) {
  const rows = () => (
    <Each of={p.paths} key="index">
      {(filePath) => (
        <View
          class="gap-2 flex-row items-center"
          style={{
            minHeight: 30,
            paddingHorizontal: 12,
            paddingVertical: 5,
            borderBottomWidth: 1,
            borderColor: token('lineSoft')
          }}
        >
          <Icon name="file" size={13} tone="muted-foreground" />
          <Text
            style={{
              flex: 1,
              fontSize: 12,
              fontFamily: 'monospace',
              color: token('foreground'),
              numberOfLines: 1,
              textOverflow: 'ellipsis-start',
              userSelect: 'text'
            }}
          >
            {filePath()}
          </Text>
        </View>
      )}
    </Each>
  )
  return (
    <View
      testID={p.id}
      style={{
        borderWidth: 1,
        borderColor: token('border'),
        borderRadius: 6,
        overflow: 'hidden',
        backgroundColor: token('subtle')
      }}
    >
      <View
        class="gap-2 px-3 flex-row items-center"
        style={{
          height: 30,
          borderBottomWidth: 1,
          borderColor: token('border'),
          backgroundColor: token('background')
        }}
      >
        <Text style={{ flex: 1, fontSize: 11, fontWeight: '600', color: token('muted-foreground') }}>{p.header}</Text>
        <Text style={{ fontSize: 10, fontFamily: 'monospace', color: token('muted-foreground') }}>
          {p.paths.length}
        </Text>
      </View>
      <If when={p.paths.length > 4} else={<View>{rows()}</View>}>
        <Scroll style={{ maxHeight: 140 }}>{rows()}</Scroll>
      </If>
    </View>
  )
}

export function FileMergeabilityForm(p: { ui: UI; form: Form }) {
  const { desk, t, word, field, state } = p.ui
  const spec = p.form
  const paths = normalizePathList(spec.values.paths)
  const initialDecision = readString(spec.values.decision)
  const decision = signal<'mergeable' | 'unmergeable' | 'auto'>(
    initialDecision === 'mergeable' || initialDecision === 'unmergeable' || initialDecision === 'auto'
      ? initialDecision
      : 'auto'
  )
  const validation = signal('')
  const decisionHint = () =>
    decision() === 'mergeable'
      ? t('fileMergeabilitySetMergeable')
      : decision() === 'unmergeable'
        ? t('fileMergeabilitySetUnmergeable')
        : t('fileMergeabilitySetAuto')
  async function submit() {
    if (desk.busy() || desk.root() !== spec.root) return
    if (!paths.length) {
      validation.set('native_invalid_request')
      return
    }
    let action: ActionSpec
    try {
      action = formAction(
        'lore_file_unmergeable_set',
        { ...spec.values, paths, decision: decision() },
        state().workspace
      )
    } catch {
      validation.set('native_invalid_request')
      return
    }
    desk.popup.set(null)
    // 设置合并属性弹窗已清晰呈现目标路径与合并策略，直接提交不再弹出二次确认。
    await desk.run(action, true, spec.root)
  }
  return (
    <View testID="mergeability-form-dialog">
      <View style={{ padding: 18, gap: 16 }}>
        <TargetFilesCard id="mergeability-targets" paths={paths} header={field('paths')} />
        <View style={{ gap: 6 }}>
          <Caption text={field('decision')} strong />
          <View class="flex-row" style={{ height: 36 }}>
            <SegmentControl
              value={() => decision()}
              onChange={(next) => {
                decision.set(next)
                validation.set('')
              }}
              options={() => [
                {
                  id: 'option-mergeable',
                  value: 'mergeable',
                  icon: 'git-merge',
                  label: t('fileMergeabilityMergeable')
                },
                {
                  id: 'option-unmergeable',
                  value: 'unmergeable',
                  icon: 'shield-alert',
                  label: t('fileMergeabilityUnmergeable')
                },
                { id: 'option-auto', value: 'auto', icon: 'sliders-horizontal', label: t('fileMergeabilityAuto') }
              ]}
            />
          </View>
          <Caption text={decisionHint()} muted />
        </View>
        <If when={validation()}>
          <Text style={{ fontSize: 12, color: token('destructive') }}>{word('required') + ' · ' + validation()}</Text>
        </If>
      </View>
      <View
        class="gap-2 flex-row items-center justify-end"
        style={{
          paddingHorizontal: 18,
          paddingVertical: 12,
          borderTopWidth: 1,
          borderColor: token('border'),
          backgroundColor: token('subtle')
        }}
      >
        <Action id="cancel-form" label={word('cancel')} onPress={() => desk.popup.set(null)} />
        <Action
          id="submit-form"
          primary
          glyph="git-merge"
          label={t('setFileUnmergeable')}
          disabled={!!desk.busy() || !paths.length}
          onPress={() => void submit()}
        />
      </View>
    </View>
  )
}

export function LockFilesForm(p: { ui: UI; form: Form }) {
  const { desk, t, word, field, command, state } = p.ui
  const spec = p.form
  const op = spec.command as 'lore_lock_file_acquire' | 'lore_lock_file_release'
  const branch = readString(spec.values.branch) || state().workspace?.branch || ''
  const paths = normalizePathList(spec.values.paths)
  const validation = signal('')
  async function submit() {
    if (desk.busy() || desk.root() !== spec.root) return
    if (!branch || !paths.length) {
      validation.set('native_invalid_request')
      return
    }
    let action: ActionSpec
    try {
      action = formAction(op, { ...spec.values, branch, paths }, state().workspace)
    } catch {
      validation.set('native_invalid_request')
      return
    }
    desk.popup.set(null)
    await desk.run(action, true, spec.root)
  }
  return (
    <View testID="lock-files-form-dialog">
      <View style={{ padding: 18, gap: 16 }}>
        <View
          class="gap-3 flex-row items-center"
          style={{
            paddingHorizontal: 14,
            paddingVertical: 10,
            borderWidth: 1,
            borderColor: token('border'),
            borderRadius: 6,
            backgroundColor: token('subtle')
          }}
        >
          <View
            class="items-center justify-center"
            style={{
              width: 30,
              height: 30,
              borderRadius: 5,
              borderWidth: 1,
              borderColor: token('border'),
              backgroundColor: token('background'),
              flexShrink: 0
            }}
          >
            <Icon name="git-branch" size={14} />
          </View>
          <View class="flex-1" style={{ gap: 2, minWidth: 0 }}>
            <Text style={{ fontSize: 10, color: token('muted-foreground') }}>{t('branch')}</Text>
            <Text class="text-foreground text-xs font-semibold" style={{ numberOfLines: 1, userSelect: 'text' }}>
              {branch || '—'}
            </Text>
            <Text style={{ fontSize: 11, color: token('muted-foreground'), numberOfLines: 1 }}>
              {t('collaborativeLockAdvisoryShort')}
            </Text>
          </View>
        </View>
        <TargetFilesCard id="lock-files-targets" paths={paths} header={field('paths')} />
        <If when={validation()}>
          <Text style={{ fontSize: 12, color: token('destructive') }}>{word('required') + ' · ' + validation()}</Text>
        </If>
      </View>
      <View
        class="gap-2 flex-row items-center justify-end"
        style={{
          paddingHorizontal: 18,
          paddingVertical: 12,
          borderTopWidth: 1,
          borderColor: token('border'),
          backgroundColor: token('subtle')
        }}
      >
        <Action id="cancel-form" label={word('cancel')} onPress={() => desk.popup.set(null)} />
        <Action
          id="submit-form"
          primary
          glyph="lock-keyhole"
          label={command(op)}
          disabled={!!desk.busy() || !branch || !paths.length}
          onPress={() => void submit()}
        />
      </View>
    </View>
  )
}

export function FormPanel(p: { ui: UI; form: Form }) {
  const ui = p.ui
  const { desk, word, field, gateway } = ui
  const spec = p.form
  const op = spec.command
  const values = signal<Values>({ ...spec.values })
  const dirtyFields = new Set<string>()
  const preview = signal<NativeResult | null>(null)
  // View 的语法诊断不是 IPC 失败。无效预览必须可见，不能继续进入覆盖确认。
  const invalidPreview = computed(
    () =>
      op === 'lore_repository_view_apply' &&
      !!preview() &&
      (preview()?.value as { valid?: boolean } | null)?.valid !== true
  )
  const validation = signal('')
  const reviewing = signal(false)
  const remoteRequest = signal(0)
  const editingView = op === 'lore_repository_view_apply' || op === 'lore_repository_view_preview'
  const resetting = op === 'lore_branch_reset'
  const preflight = useRead(
    () =>
      editingView || resetting || op === 'lore_repository_config_update' || op === 'lore_write_conflict_resolution'
        ? op
        : null,
    async () => {
      const repositoryPath = spec.root
      if (resetting) {
        const result = await gateway.call('lore_branch_latest_list', {
          repositoryPath,
          branch: String(spec.values.branch),
          limit: 1000
        })
        const expectedLatest = readString(spec.values.expectedLatest)
        const seen = new Set<string>()
        const candidates: string[] = []
        for (const e of result.events) {
          if (e.tagName !== 'branchLatestListEntry') continue
          const rev = readString(e.data.revision)
          if (!rev || rev === expectedLatest || seen.has(rev)) continue
          seen.add(rev)
          candidates.push(rev)
        }
        return candidates
      }
      let initial: Values
      if (editingView) {
        const view = (await gateway.call('lore_repository_view_get', { repositoryPath })).value as { content: string }
        initial = { content: view.content, revision: ui.state().workspace?.head }
      } else if (op === 'lore_write_conflict_resolution') {
        // 直调命令绕过 LocalDiff 的 contentsQueue，防止打开表单时取消内联冲突预览的读取。
        const res = await gateway.call('lore_read_workspace_text', {
          repositoryPath,
          relativePath: String(spec.values.path)
        })
        const text = typeof res.value === 'string' ? res.value : ''
        initial = { expectedContent: text, content: text }
      } else {
        const read = async (key: string) => {
          const result = await gateway.call('lore_repository_config_get', { repositoryPath, key })
          return readString(
            result.events.find((e) => e.tagName === 'repositoryConfigGet' && e.data.key === key)?.data.value
          )
        }
        initial = { identity: await read('identity'), remoteUrl: await read('remote_url') }
      }
      // 保留用户在预检加载期间已经手动输入过的字段，只回填未编辑字段。
      const current = values()
      const merged: Values = { ...spec.values, ...initial }
      for (const dirty of dirtyFields) {
        if (dirty in current) merged[dirty] = current[dirty]
      }
      values.set(merged)
      return []
    }
  )
  // 服务器浏览器打开后立即读取目录，切换地址或点击刷新才重新请求。
  // 结果留在当前弹层内，避免先关闭表单再打开一个没有输入上下文的结果页。
  const remoteList = useRead(
    () => {
      if (op !== 'lore_repository_list') return null
      const serverUrl = readString(values().serverUrl).trim()
      if (!serverUrl) return null
      return JSON.stringify([serverUrl, readString(values().userId).trim() || null, remoteRequest()])
    },
    async (key) => {
      const [serverUrl, userId] = JSON.parse(key) as [string, string | null, number]
      return gateway.call('lore_repository_list', { serverUrl, userId })
    }
  )
  const fields = fieldsFor(op)
  const isPush = op === 'lore_push'
  const pushBranches = computed(() => {
    if (!isPush) return []
    const list = ui.state().workspace?.branches ?? []
    const seen = new Set<string>()
    const items: { value: string; title: string }[] = []
    for (const branch of list) {
      if (branch.remote || branch.archived || !branch.name || seen.has(branch.name)) continue
      seen.add(branch.name)
      items.push({ value: branch.name, title: branch.name })
    }
    const current = readString(values().branch).trim()
    if (current && !seen.has(current)) {
      items.unshift({ value: current, title: current })
    }
    return items
  })
  const fixed = (name: string) =>
    spec.fixed.includes(name) || (editingView && name === 'revision') || (resetting && name === 'branch')
  function update(name: string, value: unknown) {
    dirtyFields.add(name)
    values.set({ ...values(), [name]: value })
    preview.set(null)
    validation.set('')
  }
  function choice(name: string, items: string[]) {
    return (
      <View class="gap-1 flex-row" style={{ flexWrap: 'wrap' }}>
        <Each of={items}>
          {(item) => (
            <Action
              id={'option-' + item()}
              label={
                name === 'decision'
                  ? word(item() === 'auto' ? 'inherit' : (item() as Word))
                  : name === 'mode'
                    ? word(
                        (
                          {
                            info: 'scopeInfo',
                            create: 'scopeCreate',
                            rename: 'scopeRename',
                            archive: 'scopeArchive'
                          } as const
                        )[item() as 'info']
                      )
                    : item()
              }
              active={values()[name] === item()}
              onPress={() => update(name, item())}
            />
          )}
        </Each>
      </View>
    )
  }
  const targetRequired = op === 'lore_repository_clone' || op === 'lore_repository_instance_clone'
  const needsReview =
    (editingView && op === 'lore_repository_view_apply') ||
    (op === 'lore_repository_instance_clone' && !values().dryRun)
  async function choose(name: string, folder: boolean) {
    try {
      const selected = folder ? await FileDialog.openFolder() : await FileDialog.openFile()
      if (selected) update(name, selected)
    } catch {
      validation.set('native_choose_failed')
    }
  }
  async function submit() {
    if (
      desk.busy() ||
      reviewing() ||
      invalidPreview() ||
      preflight.loading() ||
      preflight.error() ||
      desk.root() !== spec.root
    )
      return
    let action: ActionSpec
    try {
      const payload =
        isPush && !readString(values().branch).trim() && pushBranches().length > 0
          ? { ...values(), branch: pushBranches()[0].value }
          : values()
      action = formAction(op, payload, ui.state().workspace)
      if (resetting && !preflight.value()?.includes(String(values().revision))) throw new Error()
    } catch {
      validation.set('native_invalid_request')
      return
    }
    if (op === 'lore_repository_list') {
      remoteRequest.update((n) => n + 1)
      return
    }
    if (op === 'lore_file_dependency_list') {
      desk.popup.set({
        kind: 'graph',
        args: action.args as import('../services/lore/nativeCalls').NativeCalls['lore_file_dependency_list']
      })
      return
    }
    if (needsReview && !preview()) {
      reviewing.set(true)
      try {
        const before = values()
        const result = editingView
          ? await gateway.call('lore_repository_view_preview', {
              repositoryPath: spec.root,
              revision: String(before.revision),
              content: readString(before.content)
            })
          : await gateway.call('lore_repository_instance_clone', {
              ...(action.args as import('../services/lore/nativeCalls').NativeCalls['lore_repository_instance_clone']),
              dryRun: true
            })
        if (values() === before) preview.set(result)
      } catch (e) {
        validation.set(failure(e))
      } finally {
        reviewing.set(false)
      }
      return
    }
    // 授权值只在当前输入组件中短暂持有，发起原生调用后立即清空。不得写入弹层历史。
    if (op === 'lore_auth_login_with_token') values.set({ ...values(), token: '' })
    desk.popup.set(null)
    // 通用表单弹层本身已展示全部参数与显式提交按钮（必要时还经过预览步骤），
    // 提交时直接以 confirmed=true 执行，避免再叠一层冗余的二次确认弹窗。
    const result = await desk.run(action, true, spec.root)
    if (result && op === 'lore_revision_history' && Array.isArray((result.value as { entries?: unknown[] })?.entries)) {
      if (!(result.value as { entries: unknown[] }).entries.length) desk.notify('noResults')
      return
    }
    if (
      result &&
      desk.popup() === null &&
      desk.root() === spec.root &&
      (nativePolicy[op] === 'read' ||
        op === 'lore_scope' ||
        op === 'lore_repository_instance_clone' ||
        op === 'lore_repository_verify' ||
        op === 'lore_repository_verify_fragment')
    ) {
      desk.popup.set({ kind: 'result', command: op, result, server: readString(values().serverUrl) })
    }
  }
  const formFields = () => (
    <Each of={fields}>
      {(item) => (
        <View class="gap-1">
          <If
            when={item().kind === 'flag'}
            else={
              <View class="gap-1">
                <Text class="text-foreground text-xs">
                  {field(item().name as Field) +
                    (item().optional && !(isPush && item().name === 'branch' && pushBranches().length > 0)
                      ? ' · ' + word('optional')
                      : '')}
                </Text>
                <If
                  when={fixed(item().name)}
                  else={
                    <If
                      when={isPush && item().name === 'branch' && pushBranches().length > 0}
                      else={
                        <If
                          when={resetting && item().name === 'revision'}
                          else={
                            <If
                              when={
                                item().name === 'mode' ||
                                item().name === 'decision' ||
                                (item().name === 'scope' && op === 'lore_metadata_list')
                              }
                              else={
                                <View class="gap-2 flex-row items-center">
                                  <View class="flex-1">
                                    <FieldInput
                                      id={'field-' + item().name}
                                      label={field(item().name as Field)}
                                      placeholder={
                                        item().kind === 'array' ? word('splitHint') : field(item().name as Field)
                                      }
                                      value={
                                        Array.isArray(values()[item().name])
                                          ? (values()[item().name] as string[]).join('\n')
                                          : readString(values()[item().name])
                                      }
                                      set={(v) => update(item().name, v)}
                                      secure={item().kind === 'password'}
                                      multi={item().kind === 'multiline' || item().kind === 'array'}
                                      height={item().name === 'content' ? 230 : undefined}
                                      readOnly={targetRequired && item().name === 'destinationParent'}
                                    />
                                  </View>
                                  <If when={item().kind === 'directory' || item().kind === 'file'}>
                                    <Action
                                      id={'choose-' + item().name}
                                      label={word('select')}
                                      onPress={() => void choose(item().name, item().kind === 'directory')}
                                    />
                                  </If>
                                </View>
                              }
                            >
                              {() =>
                                choice(
                                  item().name,
                                  item().name === 'mode'
                                    ? ['info', 'create', 'rename', 'archive']
                                    : item().name === 'decision'
                                      ? ['mergeable', 'unmergeable', 'auto']
                                      : ['repository', 'branch', 'revision', 'file']
                                )
                              }
                            </If>
                          }
                        >
                          <Text class="text-muted-foreground text-xs">{word('chooseTarget')}</Text>
                          <Each of={preflight.value() ?? []}>
                            {(revision) => (
                              <Action
                                id={'reset-' + revision()}
                                label={revision()}
                                active={values().revision === revision()}
                                onPress={() => update('revision', revision())}
                              />
                            )}
                          </Each>
                        </If>
                      }
                    >
                      <Choice
                        id="field-branch"
                        label={field('branch')}
                        value={readString(values().branch) || pushBranches()[0]?.value || null}
                        options={pushBranches()}
                        onChange={(value) => update('branch', value)}
                      />
                    </If>
                  }
                >
                  <Text style={{ fontSize: 13, color: token('foreground'), userSelect: 'text' }}>
                    {describeValue(values()[item().name])}
                  </Text>
                </If>
              </View>
            }
          >
            <Check
              id={'field-' + item().name}
              label={field(item().name as Field)}
              active={values()[item().name] === true}
              disabled={fixed(item().name)}
              set={(flag) => update(item().name, flag)}
            />
          </If>
        </View>
      )}
    </Each>
  )
  return (
    <View class={isPush ? undefined : 'gap-2 flex-1'} style={isPush ? { gap: 14 } : undefined}>
      <If when={!!spec.root}>
        <Text class="text-muted-foreground text-xs">{spec.root}</Text>
      </If>
      <If when={targetRequired}>
        <Note text={word('folderChoice')} />
      </If>
      <If when={preflight.loading()}>
        <Note text={word('loading')} />
      </If>
      <If when={preflight.error()}>
        {(code) => <Note text={ui.fmt('status.nativeFailure', { reason: ui.t(reason(code())), code: code() })} />}
      </If>
      <If
        when={isPush}
        else={
          <Scroll style={{ flex: 1 }} contentStyle={{ gap: 11, paddingBottom: 12 }}>
            {formFields()}
            <If when={op === 'lore_repository_list'}>
              <If when={remoteList.loading()}>
                <Note text={word('loading')} />
              </If>
              <If when={remoteList.error()}>
                {(code) => (
                  <Note text={ui.fmt('status.nativeFailure', { reason: ui.t(reason(code())), code: code() })} />
                )}
              </If>
              <If when={remoteList.value()}>
                {(result) => (
                  <ResultRows ui={ui} result={result()} command={op} server={readString(values().serverUrl)} />
                )}
              </If>
            </If>
            <If when={preview()}>{(result) => <ResultRows ui={ui} result={result()} command={op} />}</If>
          </Scroll>
        }
      >
        <View style={{ gap: 11 }}>{formFields()}</View>
      </If>
      <If when={validation()}>
        <Text style={{ fontSize: 13, color: token('destructive') }}>
          {(validation() === 'native_invalid_request'
            ? word('required')
            : validation() === 'native_choose_failed'
              ? ui.t('nativeChooseFailed')
              : ui.t(reason(validation()))) +
            ' · ' +
            validation()}
        </Text>
      </If>
      <View
        class="gap-2 flex-row items-center"
        style={isPush ? { paddingTop: 12, borderTopWidth: 1, borderColor: token('border') } : undefined}
      >
        <View class="flex-1" />
        <Action id="cancel-form" label={word('cancel')} onPress={() => desk.popup.set(null)} />
        <Action
          id="submit-form"
          primary
          label={
            op === 'lore_repository_list'
              ? word('refresh')
              : needsReview && !preview()
                ? word('previewFirst')
                : ui.command(op)
          }
          disabled={!!desk.busy() || reviewing() || invalidPreview() || preflight.loading() || !!preflight.error()}
          onPress={() => void submit()}
        />
      </View>
    </View>
  )
}

/** 设备、锁、历史、诊断和配置都保留后端真实字段。嵌套集合分组显示，敏感数据从树上排除。 */
function ResultCard(p: { ui: UI; record: unknown }) {
  const entries = computed(() => {
    const rows: { key: string; text: string; level: number; section?: boolean }[] = []
    function walk(key: string, value: unknown, level: number) {
      if (rows.length > 350 || /token|secret|cookie|password|credential/i.test(key)) return
      if (key.toLowerCase().includes('instanceid')) {
        const id = readInstanceId(value)
        if (id) {
          rows.push({ key, text: id, level })
          return
        }
      }
      if (Array.isArray(value)) {
        rows.push({ key, text: describeArray(value), level })
        return
      }
      if (value !== null && typeof value === 'object' && level < 4) {
        // Lore 某些字段用 { data: ... } 包一层。直接展示 data 的值，避免出现
        // “instanceId / data / 0 / 1 ...” 这种无法阅读的调试树。
        const object = value as Record<string, unknown>
        const objectKeys = Object.keys(object)
        if (objectKeys.length === 1 && objectKeys[0] === 'data') {
          walk(key, object.data, level)
          return
        }
        if (level > 0) rows.push({ key, text: '', level, section: true })
        for (const [child, item] of Object.entries(value)) walk(child, item, level + 1)
        return
      }
      rows.push({
        key,
        text: typeof value === 'boolean' ? p.ui.word(value ? 'yes' : 'no') : describeValue(value),
        level
      })
    }
    walk('', p.record, 0)
    return rows
  })
  function name(key: string) {
    const result = p.ui.field(key as Field)
    return result.startsWith('nativeFields.') ? key : result
  }
  return (
    <View class="gap-1">
      <Each of={entries()} key="index">
        {(row) => (
          <View class="gap-2 flex-row items-start" style={{ paddingLeft: Math.max(0, row().level - 1) * 10 }}>
            <If when={row().key}>
              <Text
                class={row().section ? 'text-foreground text-xs' : 'text-muted-foreground text-xs'}
                style={{ width: 156, flexShrink: 0, fontWeight: row().section ? '600' : '400' }}
              >
                {name(row().key)}
              </Text>
            </If>
            <Text class="text-foreground text-xs" style={{ flex: 1, minWidth: 0, userSelect: 'text', lineHeight: 16 }}>
              {row().text}
            </Text>
          </View>
        )}
      </Each>
    </View>
  )
}
