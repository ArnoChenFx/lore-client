import { View, Text, signal, computed, token } from 'nsh'

import type { NativeCalls } from '../services/lore/nativeCalls'
import { readBoolean, readMetadataValue, readString } from '../services/lore/utils'
import { FieldInput, Check } from '../ui/controls'
import { Action, type UI } from '../ui/ui'
import { DependencyView } from '../views/DependencyView'
import { useRead } from '../views/Preview'
import { SectionTitle, Box, Output, Empty, Problem, repositoryQuery } from './RepositoryShared'
import { Caption, Choice } from './Shared'

function tags(raw: string) {
  return [
    ...new Set(
      raw
        .split(',')
        .map((item) => item.trim())
        .filter(Boolean)
    )
  ]
}

/** 保留文件名中的空格和逗号；只有标签字段使用逗号分隔。查询、同步和新增边使用各自的草稿。 */
export function Dependencies(p: { ui: UI }) {
  const { desk, t } = p.ui
  const repositoryPath = desk.root()
  const roots = signal(''),
    filter = signal(''),
    depth = signal('0'),
    recursive = signal(true),
    reverse = signal(false)
  const source = signal(''),
    target = signal(''),
    labels = signal(''),
    force = signal(false)
  const request = signal<NativeCalls['lore_file_dependency_list'] | null>(null)
  const paths = computed(() => [...new Set(roots().split(/\r?\n/).filter(Boolean))])
  const valid = () => paths().length > 0 && /^\d+$/.test(depth()) && Number(depth()) <= 4294967295
  function query() {
    if (valid())
      request.set({
        repositoryPath,
        paths: paths(),
        tags: tags(filter()),
        recursive: recursive(),
        reverse: reverse(),
        depthLimit: Number(depth())
      })
  }
  function sync() {
    if (valid() && !reverse())
      void desk.executeDirect('lore_sync', {
        repositoryPath,
        dependencyRootFiles: paths(),
        dependencyTags: tags(filter()),
        dependencyRecursive: recursive(),
        dependencyDepthLimit: Number(depth())
      })
  }
  function add() {
    if (!source() || !target() || source() === target()) return
    const payload = {
      repositoryPath,
      sourcePath: source(),
      dependencyPath: target(),
      tags: tags(labels()),
      force: force()
    }
    if (force()) {
      void desk.execute('lore_file_dependency_add', payload, 'forceEdgeImpact')
      return
    }
    void desk.executeDirect('lore_file_dependency_add', payload)
  }
  return (
    <View class="gap-3">
      <SectionTitle
        boxed
        title={t('fileDependencyGraph')}
        icon="network"
        description={t('fileDependencyGraphDescription')}
      />
      <View class="gap-3 flex-row" style={{ alignItems: 'flex-start' }}>
        <Box grow title={t('inspectDependencyClosure')}>
          <Caption muted text={t('dependencyQueryUsesStagedState')} />
          <Caption text={t('dependencyRootFiles')} />
          <FieldInput
            id="dependency-roots"
            label={t('dependencyRootFiles')}
            mono
            multi
            height={58}
            value={roots()}
            set={(v) => roots.set(v)}
            placeholder={t('dependencyRootFilesPlaceholder')}
          />
          <View class="gap-2 flex-row" style={{ minWidth: 0 }}>
            <View class="gap-1 flex-1" style={{ minWidth: 0 }}>
              <Caption text={t('dependencyTagsOptional')} lines={1} />
              <FieldInput
                id="dependency-filter"
                label={t('dependencyTagsOptional')}
                value={filter()}
                set={(v) => filter.set(v)}
                placeholder={t('dependencyTagsPlaceholder')}
                mono
              />
            </View>
            <View style={{ width: 104, flexShrink: 0, gap: 4 }}>
              <Caption text={t('dependencyDepthLimit')} lines={1} />
              <FieldInput
                id="dependency-depth"
                label={t('dependencyDepthLimit')}
                value={depth()}
                set={(v) => depth.set(v)}
              />
            </View>
          </View>
          <View class="gap-2 flex-row" style={{ flexWrap: 'wrap' }}>
            <Check
              id="dependency-transitive"
              label={t('includeTransitiveDependencies')}
              active={recursive()}
              set={(v) => recursive.set(v)}
            />
            <Check
              id="dependency-reverse"
              label={t('showReverseDependencies')}
              active={reverse()}
              set={(v) => reverse.set(v)}
            />
          </View>
          <Caption muted text={t('zeroMeansUnlimited')} />
          <View class="gap-2 flex-row justify-end" style={{ flexWrap: 'wrap' }}>
            <Action
              id="dependency-query"
              label={t('queryDependencies')}
              glyph="refresh-cw"
              disabled={!valid()}
              onPress={query}
            />
            <Action
              id="dependency-sync"
              primary
              label={t('dependencyDrivenSync')}
              glyph="arrow-down"
              disabled={!valid() || reverse() || !!desk.status()?.conflict}
              onPress={sync}
            />
          </View>
        </Box>
        <Box grow title={t('addFileDependency')} icon="git-branch-plus">
          <View class="gap-2 flex-row">
            <View class="gap-1 flex-1">
              <Caption text={t('dependencySourcePath')} />
              <FieldInput
                id="edge-source"
                label={t('dependencySourcePath')}
                value={source()}
                set={(v) => source.set(v)}
                mono
                placeholder={t('dependencySourcePathPlaceholder')}
              />
            </View>
            <View class="gap-1 flex-1">
              <Caption text={t('dependencyTargetPath')} />
              <FieldInput
                id="edge-target"
                label={t('dependencyTargetPath')}
                value={target()}
                set={(v) => target.set(v)}
                mono
                placeholder={t('dependencyTargetPathPlaceholder')}
              />
            </View>
          </View>
          <Caption text={t('dependencyTagsOptional')} />
          <FieldInput
            id="edge-tags"
            label={t('dependencyTagsOptional')}
            value={labels()}
            set={(v) => labels.set(v)}
            placeholder={t('dependencyTagsPlaceholder')}
            mono
          />
          <View class="gap-2 flex-row items-center" style={{ flexWrap: 'wrap' }}>
            <Check
              id="edge-force"
              label={t('skipDependencyCycleDetection')}
              active={force()}
              set={(v) => force.set(v)}
            />
            <View class="flex-1" />
            <Action
              id="edge-add"
              primary
              glyph="git-branch-plus"
              label={t('addDependency')}
              disabled={!source() || !target() || source() === target()}
              onPress={add}
            />
          </View>
        </Box>
      </View>
      <If
        when={request()}
        else={
          <Empty icon="network" title={t('noDependencyQueryResults')} hint={t('enterRootFilesToInspectDependencies')} />
        }
      >
        {(args) => (
          <Each of={[args()]}>
            {(entry) => (
              <View
                class="p-2"
                style={{
                  height: 442,
                  borderWidth: 1,
                  borderRadius: 4,
                  borderColor: token('border'),
                  backgroundColor: token('background')
                }}
              >
                <Caption text={t('dependencyGraphCanvas')} strong />
                <DependencyView ui={p.ui} args={entry()} />
              </View>
            )}
          </Each>
        )}
      </If>
    </View>
  )
}

/** 保护状态、分支头和可回退目标全部来自同一次选中分支的后端响应。
 * 最近一次工作区扫描、保护元数据或 Latest 任一不满足时禁用回退，执行前再由 Rust 把关。 */
export function BranchSettings(p: { ui: UI }) {
  const { desk, gateway, t, state, word } = p.ui
  const repositoryPath = desk.root()
  const branches = computed(() => state().workspace?.branches.filter((b) => !b.remote && !b.archived) ?? [])
  const branch = signal(state().workspace?.branch ?? '')
  const target = signal('')
  const version = signal(0)
  const info = useRead(
    () => (branch() ? JSON.stringify([branch(), version()]) : null),
    async (key) => {
      const [name] = JSON.parse(key) as [string, number]
      const args = { repositoryPath, branch: name }
      const [details, protection, latest] = await Promise.all([
        gateway.call('lore_branch_info', args),
        gateway.call('lore_branch_protection_info', args),
        gateway.call('lore_branch_latest_list', { ...args, limit: 50 })
      ])
      const data = details.events.find((e) => e.tagName === 'branchInfo')?.data
      if (!data) throw Error('Missing branch info')
      const head = readString(data.latest)
      const rules = protection.events.find((e) => e.tagName === 'metadata' && e.data.key === 'protect')?.data
      const protectedBranch = readBoolean(readMetadataValue(rules?.value))
      const history = [
        ...new Set(
          latest.events
            .filter((e) => e.tagName === 'branchLatestListEntry')
            .map((e) => readString(e.data.revision))
            .filter((id) => id && id !== head)
        )
      ]
      return { head, history, protectedBranch }
    }
  )
  const allowed = () =>
    !!info.value()?.head &&
    !!state().workspace?.head &&
    !!desk.status() &&
    !desk.status()!.changes.length &&
    !desk.status()?.stagedRevision &&
    !desk.status()?.conflict &&
    !info.value()?.protectedBranch &&
    !!info.value()?.history.includes(target()) &&
    branch() === state().workspace?.branch &&
    state().workspace?.head === info.value()?.head
  function reset() {
    const value = info.value(),
      workspace = state().workspace
    if (value && workspace?.head && allowed())
      void desk.execute('lore_branch_reset', {
        repositoryPath,
        branch: branch(),
        revision: target(),
        expectedLatest: value.head,
        expectedWorkspaceRevision: workspace.head
      })
  }
  const scope = signal(''),
    scopeName = signal('')
  const lookup = repositoryQuery(p.ui)
  const currentScope = computed(() => lookup.response()?.result.events.find((e) => e.tagName === 'scopeInfo')?.data)
  const scopeId = () => readString(currentScope()?.id)
  const diffSource = signal(branch()),
    diffTarget = signal(branches().find((b) => b.name !== branch())?.name ?? ''),
    path = signal('')
  const diff = repositoryQuery(p.ui)
  const options = () => branches().map((b) => ({ title: b.name, value: b.name }))
  return (
    <View class="gap-3">
      <SectionTitle
        title={t('branchProtectionAndLatest')}
        description={t('branchProtectionAndLatestHint')}
        icon="shield-check"
        trailing={() => (
          <View>
            <Action
              id="branch-reload"
              label={t('refresh')}
              glyph="refresh-cw"
              disabled={info.loading()}
              onPress={() => {
                target.set('')
                version.update((n) => n + 1)
              }}
            />
          </View>
        )}
      />
      <If when={info.error()}>
        <Problem ui={p.ui} code={info.error()} />
      </If>
      <Box>
        <View style={{ width: 296, gap: 4 }}>
          <Caption text={t('localBranch')} />
          <Choice
            id="protect-branch"
            label={t('localBranch')}
            value={branch()}
            options={options()}
            onChange={(v) => {
              branch.set(v)
              target.set('')
            }}
          />
        </View>
        <View class="gap-2 pt-2 flex-row items-center" style={{ borderTopWidth: 1, borderColor: token('border') }}>
          <View class="flex-1">
            <Caption
              muted
              text={
                info.value()
                  ? t(info.value()!.protectedBranch ? 'protectedBranchWriteHint' : 'unprotectedBranchWriteHint')
                  : info.loading()
                    ? t('loading')
                    : word('unavailable')
              }
            />
          </View>
          <Action
            id="protect-toggle"
            glyph="shield-check"
            disabled={!info.value() || !!desk.busy()}
            label={t(info.value()?.protectedBranch ? 'removeBranchProtection' : 'protectBranch')}
            onPress={() =>
              void desk
                .executeDirect('lore_branch_set_protected', {
                  repositoryPath,
                  branch: branch(),
                  protected: !info.value()?.protectedBranch
                })
                .then((res) => {
                  if (res) version.update((n) => n + 1)
                })
            }
          />
        </View>
      </Box>
      <Box>
        <View class="gap-3 flex-row items-center">
          <View class="flex-1">
            <Caption text={t('latestPointerHistory')} strong />
            <Caption muted text={t('latestPointerHistoryHint')} />
          </View>
          <View class="gap-1 flex-1">
            <Caption text={t('resetTargetRevision')} />
            <Choice
              id="reset-target"
              label={t('resetTargetRevision')}
              value={target()}
              options={(info.value()?.history ?? []).map((id) => ({ value: id, title: id }))}
              onChange={(v) => target.set(v)}
              disabled={!info.value()?.history.length}
            />
          </View>
        </View>
        <View class="flex-row items-center">
          <View class="flex-1">
            <Caption text={target() || t('noBranchResetTarget')} muted lines={1} />
          </View>
          <Action id="reset-latest" danger label={t('resetBranchLatest')} disabled={!allowed()} onPress={reset} />
        </View>
      </Box>
      <SectionTitle title={t('manageScopes')} description={t('scopeManagerHint')} icon="git-branch" />
      <Box>
        <Caption text={t('scopeQuery')} />
        <FieldInput
          id="scope-query"
          label={t('scopeQuery')}
          value={scope()}
          set={(v) => {
            scope.set(v)
            lookup.clear()
          }}
          placeholder=""
        />
        <View class="gap-2 flex-row justify-end">
          <Action
            id="scope-clear"
            label={t('scopeClear')}
            onPress={() => {
              scope.set('')
              lookup.clear()
            }}
          />
          <Action
            id="scope-read"
            label={word('scopeInfo')}
            disabled={lookup.loading() || !scope().trim()}
            onPress={() =>
              void lookup.read('lore_scope', { repositoryPath, request: { action: 'info', scope: scope().trim() } })
            }
          />
        </View>
        <Output ui={p.ui} query={lookup} />
        <If when={readString(currentScope()?.name).toLowerCase() !== 'default'}>
          <Caption text={t('scopeName')} />
          <FieldInput
            id="scope-name"
            label={t('scopeName')}
            value={scopeName()}
            set={(v) => scopeName.set(v)}
            placeholder=""
          />
          <View class="gap-2 flex-row justify-end">
            <If
              when={scopeId() && !readBoolean(currentScope()?.archived)}
              else={
                <Action
                  id="scope-new"
                  label={scopeId() ? t('scopeRestore') : word('scopeCreate')}
                  disabled={!scopeName().trim()}
                  primary
                  onPress={() =>
                    void desk
                      .executeDirect('lore_scope', {
                        repositoryPath,
                        request: { action: 'create', name: scopeName().trim(), id: scopeId() || undefined }
                      })
                      .then((res) => {
                        if (res && scope().trim()) {
                          void lookup.read('lore_scope', {
                            repositoryPath,
                            request: { action: 'info', scope: scope().trim() }
                          })
                        }
                      })
                  }
                />
              }
            >
              <Action
                id="scope-archive"
                danger
                label={word('scopeArchive')}
                onPress={() =>
                  void desk.execute('lore_scope', { repositoryPath, request: { action: 'archive', id: scopeId() } })
                }
              />
              <Action
                id="scope-edit"
                primary
                label={word('scopeRename')}
                disabled={!scopeName().trim() || scopeName().trim() === currentScope()?.name}
                onPress={() =>
                  void desk
                    .executeDirect('lore_scope', {
                      repositoryPath,
                      request: { action: 'rename', id: scopeId(), name: scopeName().trim() }
                    })
                    .then((res) => {
                      if (res && scope().trim()) {
                        void lookup.read('lore_scope', {
                          repositoryPath,
                          request: { action: 'info', scope: scope().trim() }
                        })
                      }
                    })
                }
              />
            </If>
          </View>
        </If>
      </Box>
      <SectionTitle icon="git-compare-arrows" title={t('branchDiff')} description={t('branchDiffHint')} />
      <Box>
        <View class="gap-3 flex-row">
          <View class="flex-1">
            <Caption text={t('sourceBranch')} />
            <Choice
              id="compare-from"
              label={t('sourceBranch')}
              value={diffSource()}
              options={options()}
              onChange={(v) => {
                diffSource.set(v)
                diff.clear()
              }}
            />
          </View>
          <View class="flex-1">
            <Caption text={t('targetBranch')} />
            <Choice
              id="compare-to"
              label={t('targetBranch')}
              value={diffTarget()}
              options={options()}
              onChange={(v) => {
                diffTarget.set(v)
                diff.clear()
              }}
            />
          </View>
        </View>
        <FieldInput
          id="compare-filter"
          label={t('optionalRepositoryPath')}
          value={path()}
          set={(v) => {
            path.set(v)
            diff.clear()
          }}
        />
        <View class="gap-2 flex-row items-center">
          <View class="flex-1">
            <Caption text={t('branchDiffReadOnlyHint')} muted />
          </View>
          <Action
            id="branch-compare"
            label={t('compareBranches')}
            disabled={!diffSource() || !diffTarget() || diffSource() === diffTarget()}
            onPress={() =>
              void diff.read('lore_branch_diff', {
                repositoryPath,
                source: diffSource(),
                target: diffTarget(),
                path: path() || null
              })
            }
          />
        </View>
        <Output ui={p.ui} query={diff} />
      </Box>
    </View>
  )
}
