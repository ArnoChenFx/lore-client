import { View, Text, signal, computed, token } from 'nsh'

import { readString, readMetadataValue } from '../services/lore/utils'
import { FieldInput } from '../ui/controls'
import { Action, reason, type UI } from '../ui/ui'
import { useRead } from '../views/Preview'
import { Box, Output, SectionTitle, repositoryQuery } from './RepositoryShared'
import { Caption, Choice } from './Shared'

/** 历史定位只改变读请求的目标。修改、二分与重放始终使用真实工作区锚点。 */
export function Recovery(p: { ui: UI }) {
  const { desk, state, t } = p.ui
  const repositoryPath = desk.root()
  const workspace = () => state().workspace
  const selected = signal(state().revision?.revision ?? workspace()?.head ?? '')
  const entries = computed(
    () =>
      workspace()?.entries.map((row) => ({
        value: row.revision,
        title: row.revision.slice(0, 8) + ' · ' + row.message.split('\n')[0]
      })) ?? []
  )
  const revisionNumber = signal(''),
    key = signal(''),
    value = signal('')
  const info = repositoryQuery(p.ui),
    find = repositoryQuery(p.ui)
  const first = signal(entries().at(-1)?.value ?? ''),
    last = signal(entries()[0]?.value ?? '')
  const message = signal(''),
    restore = signal('')
  const head = () => workspace()?.head ?? ''
  const safe = () =>
    !!head() &&
    !desk.loading() &&
    !!desk.status() &&
    !desk.status()?.conflict &&
    !desk.status()?.changes.length &&
    !desk.status()?.stagedRevision &&
    !desk.busy()
  const canAmend = () =>
    safe() && workspace()?.branches.some((b) => b.current && !b.remote && !b.archived && b.latest === head())
  const numberValid = () =>
    /^\d+$/.test(revisionNumber()) && Number.isSafeInteger(Number(revisionNumber())) && Number(revisionNumber()) > 0
  return (
    <View class="gap-3">
      <SectionTitle icon="info" title={t('revisionInformation')} description={t('revisionInformationHint')} />
      <Box>
        <View style={{ width: 296, gap: 4 }}>
          <Caption text={t('revision')} />
          <Choice
            id="revision-target"
            label={t('revision')}
            value={selected()}
            options={entries()}
            onChange={(v) => {
              selected.set(v)
              info.clear()
            }}
          />
        </View>
        <View class="gap-2 pt-2 flex-row items-center" style={{ borderTopWidth: 1, borderColor: token('border') }}>
          <View class="flex-1">
            <Caption muted text={t('revisionInfoIncludesDeltaMetadata')} />
          </View>
          <Action
            id="revision-info"
            glyph="info"
            label={t('loadInformation')}
            disabled={info.loading() || !selected()}
            onPress={() =>
              void info.read('lore_revision_info', {
                repositoryPath,
                revision: selected(),
                includeDelta: true,
                includeMetadata: true
              })
            }
          />
        </View>
        <Output ui={p.ui} query={info} />
      </Box>
      <SectionTitle icon="folder-search" title={t('findRevision')} description={t('findRevisionCurrentBranchHint')} />
      <View class="gap-2 flex-row">
        <View style={{ width: 296 }}>
          <Box>
            <View class="gap-2 flex-row items-end" style={{ minWidth: 0 }}>
              <View class="gap-1 flex-1" style={{ minWidth: 0 }}>
                <Caption text={t('revisionNumber')} />
                <FieldInput
                  id="find-number"
                  label={t('revisionNumber')}
                  placeholder=""
                  value={revisionNumber()}
                  set={(v) => revisionNumber.set(v)}
                />
              </View>
              <Action
                id="find-by-number"
                label={t('find')}
                disabled={!numberValid() || find.loading()}
                onPress={() =>
                  void find.read('lore_revision_find', { repositoryPath, revisionNumber: Number(revisionNumber()) })
                }
              />
            </View>
          </Box>
        </View>
        <Box grow>
          <View class="gap-2 flex-row items-end" style={{ minWidth: 0 }}>
            <View class="gap-1 flex-1" style={{ minWidth: 0 }}>
              <Caption text={t('metadataKey')} />
              <FieldInput id="find-key" label={t('metadataKey')} value={key()} set={(v) => key.set(v)} placeholder="" />
            </View>
            <View class="gap-1 flex-1" style={{ minWidth: 0 }}>
              <Caption text={t('metadataValueOptional')} />
              <FieldInput
                id="find-value"
                label={t('metadataValueOptional')}
                value={value()}
                set={(v) => value.set(v)}
                placeholder=""
              />
            </View>
            <Action
              id="find-by-metadata"
              label={t('find')}
              disabled={!key().trim() || find.loading()}
              onPress={() =>
                void find.read('lore_revision_find', {
                  repositoryPath,
                  metadataKey: key().trim(),
                  metadataValue: value() || null
                })
              }
            />
          </View>
        </Box>
      </View>
      <Output ui={p.ui} query={find} />
      <SectionTitle
        icon="history"
        title={t('revisionRecoveryActions')}
        description={t('revisionRecoveryActionsHint')}
      />
      <View class="gap-3 flex-row">
        <Box grow icon="pencil" title={t('amendLatestMessage')}>
          <FieldInput
            id="amend-message"
            label={t('amendLatestMessage')}
            value={message()}
            set={(v) => message.set(v)}
            multi
            placeholder=""
            height={66}
          />
          <Caption text={t('amendLatestMessageHint')} muted />
          <Action
            id="amend"
            label={t('amend')}
            disabled={!canAmend() || !message().trim()}
            onPress={() =>
              void desk.executeDirect('lore_revision_amend', {
                repositoryPath,
                branch: workspace()!.branch,
                expectedRevision: head(),
                message: message().trim()
              })
            }
          />
        </Box>
        <Box grow icon="git-branch" title={t('bisectOneStep')}>
          <Caption text={t('knownGoodRevision')} />
          <Choice
            id="known-good"
            label={t('knownGoodRevision')}
            value={first()}
            options={entries()}
            onChange={(v) => first.set(v)}
          />
          <Caption text={t('knownBadRevision')} />
          <Choice
            id="known-bad"
            label={t('knownBadRevision')}
            value={last()}
            options={entries()}
            onChange={(v) => last.set(v)}
          />
          <Caption text={t('bisectOneStepHint')} muted />
          <Action
            id="bisect"
            label={t('syncToBisectMidpoint')}
            disabled={!safe() || !first() || !last() || first() === last()}
            onPress={() =>
              void desk.execute('lore_revision_bisect', {
                repositoryPath,
                expectedRevision: head(),
                start: first(),
                end: last()
              })
            }
          />
        </Box>
        <Box grow icon="history" title={t('restoreCheckedOutRevision')}>
          <FieldInput
            id="restore-message"
            label={t('restoreCheckedOutRevision')}
            value={restore()}
            set={(v) => restore.set(v)}
            multi
            placeholder=""
            height={66}
          />
          <Caption text={t('restoreCheckedOutRevisionHint')} muted />
          <Action
            id="restore-checked-out"
            danger
            label={t('restoreAsNewRevision')}
            disabled={!safe() || !restore().trim() || workspace()?.remoteState !== 'online'}
            onPress={() =>
              void desk.execute('lore_revision_restore', {
                repositoryPath,
                expectedRevision: head(),
                message: restore().trim()
              })
            }
          />
        </Box>
      </View>
    </View>
  )
}

export function Metadata(p: { ui: UI }) {
  const { desk, state, t, gateway } = p.ui
  const workspace = () => state().workspace
  const mode = signal('repository')
  const target = signal(''),
    revision = signal(state().revision?.revision ?? '')
  const tick = signal(0)
  const options = computed(() => [
    { value: 'repository', title: t('repository') },
    { value: 'branch', title: t('branch') },
    { value: 'revision', title: t('revision') },
    { value: 'file', title: p.ui.word('fileObject') }
  ])
  const branches = () =>
    workspace()
      ?.branches.filter((b) => !b.remote && !b.archived)
      .map((b) => ({ value: b.name, title: b.name })) ?? []
  const entries = () =>
    workspace()?.entries.map((row) => ({
      value: row.revision,
      title: row.revision.slice(0, 8) + ' · ' + row.message.split('\n')[0]
    })) ?? []
  const ready = () =>
    mode() === 'repository' || (mode() === 'revision' && !!revision()) || (mode() !== 'revision' && !!target())
  // 可选择的对象可自动刷新，文件路径保持草稿，按读取按钮后才向 Rust 查询。
  const fileRequest = signal('')
  const result = useRead(
    () =>
      !ready() || (mode() === 'file' && fileRequest() !== JSON.stringify([target(), revision()]))
        ? null
        : JSON.stringify([mode(), target(), revision(), tick()]),
    async () => {
      const scope = mode()
      const { events } = await gateway.call('lore_metadata_list', {
        repositoryPath: desk.root(),
        scope,
        target: scope === 'repository' ? null : scope === 'revision' ? revision() : target(),
        revision: scope === 'revision' || scope === 'file' ? revision() || null : null
      })
      return events
        .filter((e) => e.tagName === 'metadata')
        .map((e) => {
          const parsed = readMetadataValue(e.data.value)
          const rawType =
            typeof e.data.type === 'string' && e.data.type
              ? e.data.type
              : e.data.value && typeof e.data.value === 'object' && !Array.isArray(e.data.value)
                ? Object.keys(e.data.value)[0] || typeof parsed
                : typeof parsed
          return { key: readString(e.data.key), type: rawType, value: parsed }
        })
    }
  )
  return (
    <View class="gap-3">
      <View>
        <Caption text={t('metadataBrowser')} strong />
        <Caption text={t('metadataBrowserReadOnlyDescription')} muted />
      </View>
      <Box>
        <View class="gap-2 flex-row items-end">
          <View style={{ width: 164, gap: 4 }}>
            <Caption text={t('metadataObjectType')} />
            <Choice
              id="metadata-scope"
              label={t('metadataObjectType')}
              value={mode()}
              options={options()}
              onChange={(v) => {
                mode.set(v)
                target.set(v === 'branch' ? (branches()[0]?.value ?? '') : '')
                fileRequest.set('')
              }}
            />
          </View>
          <If when={mode() === 'branch'}>
            <View class="flex-1" style={{ gap: 4 }}>
              <Caption text={t('branch')} />
              <Choice
                id="metadata-branch"
                label={t('branch')}
                value={target()}
                options={branches()}
                onChange={(v) => target.set(v)}
              />
            </View>
          </If>
          <If when={mode() === 'file'}>
            <View class="flex-1" style={{ gap: 4 }}>
              <Caption text={t('repositoryRelativePath')} />
              <FieldInput
                id="metadata-file"
                label={t('repositoryRelativePath')}
                value={target()}
                set={(v) => target.set(v)}
              />
            </View>
          </If>
          <If when={mode() === 'revision' || mode() === 'file'}>
            <View class="flex-1" style={{ gap: 4 }}>
              <Caption text={t('revision')} />
              <Choice
                id="metadata-revision"
                label={t('revision')}
                value={revision()}
                options={entries()}
                onChange={(v) => revision.set(v)}
              />
            </View>
          </If>
          <If when={mode() === 'repository'}>
            <View class="flex-1" />
          </If>
          <Action
            id="metadata-read"
            label={t('readMetadata')}
            glyph="refresh-cw"
            disabled={result.loading() || !ready()}
            primary
            onPress={() => {
              fileRequest.set(JSON.stringify([target(), revision()]))
              tick.update((n) => n + 1)
            }}
          />
        </View>
      </Box>
      <View
        style={{
          minHeight: 180,
          borderColor: token('border'),
          borderWidth: 1,
          borderRadius: 4,
          backgroundColor: token('card'),
          overflow: 'hidden'
        }}
      >
        <View
          class="gap-3 px-3 py-1.5 flex-row"
          style={{ borderBottomWidth: 1, borderColor: token('border'), backgroundColor: token('subtle') }}
        >
          <Text class="text-muted-foreground font-semibold text-[11px]" style={{ width: 160, flexShrink: 0 }}>
            {t('metadataKey')}
          </Text>
          <Text class="text-muted-foreground font-semibold text-[11px]" style={{ width: 84, flexShrink: 0 }}>
            {t('type')}
          </Text>
          <Text class="text-muted-foreground font-semibold flex-1 text-[11px]">{t('value')}</Text>
        </View>
        <View class="p-3 gap-1">
          <If when={result.error()}>
            {(code) => (
              <Text style={{ color: token('destructive'), fontSize: 12 }}>
                {p.ui.fmt('status.nativeFailure', { reason: p.ui.t(reason(code())), code: code() })}
              </Text>
            )}
          </If>
          <If when={!result.error() && !result.value()?.length}>
            <Caption text={t(result.loading() ? 'loading' : 'metadataEmptyOrNotLoaded')} muted />
          </If>
          <Each of={result.value() ?? []} key="index">
            {(item) => (
              <View class="gap-3 py-2 flex-row" style={{ borderBottomWidth: 1, borderColor: token('border') }}>
                <View style={{ width: 160, flexShrink: 0, minWidth: 0 }}>
                  <Caption strong text={item().key} />
                </View>
                <View style={{ width: 84, flexShrink: 0, minWidth: 0 }}>
                  <Caption muted mono text={item().type} />
                </View>
                <Text
                  class="text-foreground text-xs flex-1"
                  style={{ minWidth: 0, userSelect: 'text', fontFamily: 'monospace', lineHeight: 16 }}
                >
                  {JSON.stringify(item().value ?? null)}
                </Text>
              </View>
            )}
          </Each>
        </View>
      </View>
    </View>
  )
}
