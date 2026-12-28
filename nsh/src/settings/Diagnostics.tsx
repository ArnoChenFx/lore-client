import { View, signal, computed } from 'nsh'
import { FileDialog } from 'nsh/desktop'

import { readString, readNumber } from '../../../src/services/lore/utils'
import { formatBytes } from '../../../src/shared/portable'
import { Check, FieldInput } from '../ui/controls'
import { Action, type UI } from '../ui/ui'
import { Box, Output, Problem, repositoryQuery } from './RepositoryShared'
import { Caption } from './Shared'

function InstanceClone(p: { ui: UI }) {
  const { desk, t } = p.ui
  const directoryName = signal(''),
    parent = signal(''),
    copy = signal(false),
    selectionFailed = signal(false)
  const check = repositoryQuery(p.ui)
  const repositoryPath = desk.root()
  const valid = () =>
    !!parent() &&
    !!directoryName().trim() &&
    !/[\\/]/.test(directoryName()) &&
    !['.', '..'].includes(directoryName().trim())
  const request = () => ({
    repositoryPath,
    destinationParent: parent(),
    directoryName: directoryName().trim(),
    allowCopy: copy()
  })
  const plan = computed(
    () => check.response()?.result.events.find((event) => event.tagName === 'repositoryInstanceCloneBegin')?.data
  )
  const allowed = () => plan()?.method === 'sharesBlocks' || (plan()?.method === 'copiesBytes' && copy())
  async function choose() {
    try {
      selectionFailed.set(false)
      const folder = await FileDialog.openFolder({ title: t('instanceCloneParentDirectory') })
      if (folder) {
        parent.set(folder)
        check.clear()
      }
    } catch {
      selectionFailed.set(true)
    }
  }
  // 每次编辑都清除预检。只有本次完整请求返回允许的方法后才显示可确认的克隆操作。
  async function preview() {
    if (valid()) await check.read('lore_repository_instance_clone', { ...request(), dryRun: true })
  }
  return (
    <Box title={t('cloneInstance')} icon="copy-plus">
      <Caption text={t('cloneInstanceDescription')} muted />
      <View class="gap-2 flex-row items-end">
        <View class="gap-1 flex-1">
          <Caption text={t('instanceCloneParentDirectory')} />
          <FieldInput
            id="clone-parent"
            label={t('instanceCloneParentDirectory')}
            placeholder=""
            readOnly
            value={parent()}
            set={() => {}}
          />
        </View>
        <Action id="select-clone-parent" glyph="folder-open" label={t('choose')} onPress={() => void choose()} />
        <View class="gap-1 flex-1">
          <Caption text={t('instanceCloneDirectoryName')} />
          <FieldInput
            id="clone-name"
            label={t('instanceCloneDirectoryName')}
            value={directoryName()}
            placeholder=""
            set={(v) => {
              directoryName.set(v)
              check.clear()
            }}
          />
        </View>
      </View>
      <Check
        id="clone-copy"
        active={copy()}
        set={(v) => {
          copy.set(v)
          check.clear()
        }}
        label={t('instanceCloneAllowCopy')}
      />
      <Caption text={t('instanceCloneAllowCopyHint')} muted />
      <Caption text={t('instanceCloneSharedStoreOnly')} muted />
      <If when={check.error() || selectionFailed()}>
        <Problem ui={p.ui} code={check.error()} />
      </If>
      <If when={plan()}>
        {(data) => (
          <View class="gap-1">
            <Caption text={readString(data().targetPath)} mono />
            <Caption
              text={t(
                data().method === 'sharesBlocks'
                  ? 'instanceCloneSharesBlocksSummary'
                  : data().method === 'copiesBytes'
                    ? 'instanceCloneNeedsCopyPermission'
                    : 'instanceCloneUnsupportedSummary'
              )}
              muted
            />
            <Caption text={t('instanceCloneNeedsToWrite') + ' · ' + formatBytes(readNumber(data().size))} />
          </View>
        )}
      </If>
      <View class="gap-2 flex-row justify-end">
        <Action
          id="preview-instance"
          label={t('previewInstanceClone')}
          disabled={!valid() || check.loading()}
          onPress={() => void preview()}
        />
        <Action
          id="clone-instance"
          primary
          label={t('startInstanceClone')}
          disabled={!valid() || !allowed() || check.loading()}
          onPress={() => {
            if (allowed()) void desk.execute('lore_repository_instance_clone', { ...request(), dryRun: false })
          }}
        />
      </View>
    </Box>
  )
}
export function Diagnostics(p: { ui: UI }) {
  const { desk, t, state } = p.ui
  const repositoryPath = desk.root()
  const path = signal(''),
    hash = signal(''),
    context = signal(''),
    dumpRevision = signal(state().workspace?.head ?? ''),
    dumpPath = signal(''),
    depth = signal('4')
  const log = repositoryQuery(p.ui)
  const verified = signal<string | null>(null)
  const busy = () => log.loading() || !!desk.busy()
  async function verify() {
    const original = path()
    verified.set(null)
    const result = await log.read('lore_repository_verify', { repositoryPath, path: original || null, heal: false })
    if (result && path() === original) verified.set(original)
  }
  return (
    <View class="gap-3">
      <View>
        <Caption text={t('advancedDiagnostics')} strong />
        <Caption muted text={t('advancedDiagnosticsDescription')} />
      </View>
      <View class="gap-3 flex-row" style={{ minWidth: 0 }}>
        <Box grow title={t('repositoryStateVerification')} icon="file-search">
          <Caption text={t('repositoryRelativePathOptional')} />
          <FieldInput
            id="verify-path"
            label={t('repositoryRelativePathOptional')}
            value={path()}
            placeholder=""
            set={(v) => {
              path.set(v)
              verified.set(null)
              log.clear()
            }}
          />
          <View class="gap-2 flex-row items-center justify-end" style={{ flexWrap: 'wrap' }}>
            <Action
              id="verify-read"
              label={t('verifyReadOnly')}
              glyph="shield-check"
              disabled={busy()}
              onPress={() => void verify()}
            />
            <Action
              id="verify-heal"
              label={t('healDetectedProblems')}
              hint={verified() === path() ? t('healDetectedProblems') : t('healRequiresMatchingPreflight')}
              disabled={busy() || verified() !== path()}
              danger
              onPress={() => {
                if (verified() === path())
                  void desk.execute(
                    'lore_repository_verify',
                    { repositoryPath, path: path() || null, heal: true },
                    'healImpact'
                  )
              }}
            />
          </View>
        </Box>
        <Box grow title={t('fragmentVerification')} icon="hard-drive">
          <View class="gap-2 flex-row">
            <View class="gap-1 flex-1">
              <Caption text={t('fragmentHash')} />
              <FieldInput
                id="fragment-hash"
                label={t('fragmentHash')}
                value={hash()}
                placeholder=""
                mono
                set={(v) => hash.set(v)}
              />
            </View>
            <View class="gap-1 flex-1">
              <Caption text={t('fragmentContextOptional')} />
              <FieldInput
                id="fragment-context"
                label={t('fragmentContextOptional')}
                value={context()}
                placeholder=""
                mono
                set={(v) => context.set(v)}
              />
            </View>
          </View>
          <View class="flex-row justify-end">
            <Action
              id="fragment-verify"
              label={t('verifyFragment')}
              disabled={!hash().trim() || busy()}
              onPress={() =>
                void log.read('lore_repository_verify_fragment', {
                  repositoryPath,
                  hash: hash().trim(),
                  context: context() || null,
                  heal: false
                })
              }
            />
          </View>
        </Box>
      </View>
      <View class="gap-3 flex-row">
        <Box grow title={t('repositoryStateDump')} icon="file-code">
          <View class="gap-2 flex-row" style={{ minWidth: 0 }}>
            <View class="gap-1 flex-1" style={{ minWidth: 0 }}>
              <Caption text={t('revision')} lines={1} />
              <FieldInput
                id="dump-revision"
                label={t('revision')}
                value={dumpRevision()}
                mono
                set={(v) => dumpRevision.set(v)}
              />
            </View>
            <View class="gap-1 flex-1" style={{ minWidth: 0 }}>
              <Caption text={t('repositoryRelativePathOptional')} lines={1} />
              <FieldInput
                id="dump-path"
                label={t('repositoryRelativePathOptional')}
                value={dumpPath()}
                mono
                placeholder=""
                set={(v) => dumpPath.set(v)}
              />
            </View>
            <View style={{ width: 65, gap: 4 }}>
              <Caption text={t('maximumDepth')} />
              <FieldInput id="dump-depth" label={t('maximumDepth')} value={depth()} set={(v) => depth.set(v)} />
            </View>
          </View>
          <View class="flex-row justify-end">
            <Action
              id="dump-read"
              label={t('readStateDump')}
              disabled={!/^\d+$/.test(depth()) || busy()}
              onPress={() =>
                void log.read('lore_repository_dump', {
                  repositoryPath,
                  revision: dumpRevision() || null,
                  path: dumpPath() || null,
                  maxDepth: Number(depth())
                })
              }
            />
          </View>
        </Box>
        <Box grow title={t('repositoryInstances')} icon="database">
          <View class="gap-2 flex-row">
            <Action
              id="instance-refresh"
              label={t('refresh')}
              glyph="refresh-cw"
              disabled={busy()}
              onPress={() => void log.read('lore_repository_instance_list', { repositoryPath })}
            />
            <Action
              id="update-instance"
              label={t('updateCurrentInstancePath')}
              disabled={busy()}
              onPress={() => void desk.execute('lore_repository_instance_update_path', { repositoryPath })}
            />
          </View>
          <View class="flex-1" />
          <View class="flex-row justify-end">
            <Action
              id="prune-instances"
              label={t('pruneStaleInstances')}
              danger
              disabled={busy()}
              onPress={() => void desk.execute('lore_repository_instance_prune', { repositoryPath })}
            />
          </View>
        </Box>
      </View>
      <InstanceClone ui={p.ui} />
      <Box title={t('diagnosticLog')} icon="activity">
        <If when={!log.response() && !log.loading() && !log.error()}>
          <Caption text={t('runDiagnosticToSeeLog')} muted />
        </If>
        <Output ui={p.ui} query={log} />
      </Box>
    </View>
  )
}
