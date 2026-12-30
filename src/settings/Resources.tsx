import { View, Text, signal, computed, token } from 'nsh'

import { readString } from '../services/lore/utils'
import { FieldInput, Check } from '../ui/controls'
import { Action, type UI } from '../ui/ui'
import { useRead } from '../views/Preview'
import { SectionTitle, Box, Output, Empty, Problem, repositoryQuery } from './RepositoryShared'
import { Caption } from './Shared'

/** 层和链接外观相近，但字段和写入后果不同。类型取自各自的事件标签，
 * 不把 staged 计数或无路径的服务消息当作可写入对象。 */
export function Resources(p: { ui: UI; layer: boolean }) {
  const { desk, gateway, t } = p.ui
  const repositoryPath = desk.root()
  const layer = p.layer
  const prefix = layer ? 'layer' : 'link'
  const add = signal(false)
  const version = signal(0)
  const icon = layer ? 'layers' : 'link'
  const details = repositoryQuery(p.ui)
  const listing = useRead(
    () => `${repositoryPath}:${version()}`,
    async () => {
      const { events } = layer
        ? await gateway.call('lore_layer_list', { repositoryPath })
        : await gateway.call('lore_link_list', { repositoryPath })
      return events
        .filter((event) => event.tagName === (layer ? 'layerEntry' : 'linkEntry'))
        .map(({ data }) => ({
          location: readString(layer ? (data.targetPath ?? data.path) : (data.linkPath ?? data.path)),
          source: readString(layer ? (data.sourceRepository ?? data.repository) : (data.link ?? data.repository)),
          path: readString(data.sourcePath, '/'),
          revision: readString(data.revision)
        }))
        .filter((row) => row.location && row.source)
    }
  )
  const destination = signal(''),
    source = signal(''),
    sourcePath = signal('/'),
    option = signal(''),
    special = signal(false)
  async function submit() {
    const mount = destination(),
      location = source().trim()
    if (!mount || !location || !sourcePath()) return
    const res = layer
      ? await desk.executeDirect('lore_layer_add', {
          repositoryPath,
          targetPath: mount,
          sourceRepository: location,
          sourcePath: sourcePath(),
          metadata: option() || null
        })
      : await desk.executeDirect('lore_link_add', {
          repositoryPath,
          linkPath: mount,
          link: location,
          sourcePath: sourcePath(),
          pin: option() || null,
          disableBranching: special()
        })
    if (res) {
      add.set(false)
      destination.set('')
      source.set('')
      option.set('')
      version.update((n) => n + 1)
    }
  }
  return (
    <View class="gap-3">
      <SectionTitle
        icon={icon}
        title={t(layer ? 'layers' : 'links')}
        description={t(layer ? 'layerLocalInstanceDescription' : 'linkVersionedDescription')}
        trailing={() => (
          <View>
            <Action
              id={`${prefix}-add`}
              glyph="plus"
              label={t(layer ? 'addLayer' : 'addLink')}
              disabled={add() || !!desk.busy()}
              onPress={() => add.set(true)}
            />
          </View>
        )}
      />
      <If when={add()}>
        <Box title={t(layer ? 'addLayer' : 'addLink')} icon={icon}>
          <View class="gap-3 flex-row">
            <View class="gap-1 flex-1">
              <Caption text={t(layer ? 'layerMountPath' : 'linkMountPath')} />
              <FieldInput
                id={`${prefix}-mount`}
                label={t(layer ? 'layerMountPath' : 'linkMountPath')}
                value={destination()}
                set={(v) => destination.set(v)}
              />
            </View>
            <View class="gap-1 flex-1">
              <Caption text={t(layer ? 'layerSourceRepository' : 'linkRepositoryUrl')} />
              <FieldInput
                id={`${prefix}-source`}
                label={t(layer ? 'layerSourceRepository' : 'linkRepositoryUrl')}
                value={source()}
                set={(v) => source.set(v)}
              />
            </View>
          </View>
          <View class="gap-3 flex-row">
            <View class="gap-1 flex-1">
              <Caption text={t(layer ? 'layerSourcePath' : 'linkSourcePath')} />
              <FieldInput
                id={`${prefix}-mount-source-path`}
                label={t(layer ? 'layerSourcePath' : 'linkSourcePath')}
                value={sourcePath()}
                set={(v) => sourcePath.set(v)}
              />
            </View>
            <View class="gap-1 flex-1">
              <Caption text={t(layer ? 'layerMetadataOptional' : 'linkPinOptional')} />
              <FieldInput
                id={`${prefix}-mount-option`}
                label={t(layer ? 'layerMetadataOptional' : 'linkPinOptional')}
                value={option()}
                set={(v) => option.set(v)}
              />
            </View>
          </View>
          <If when={!layer}>
            <Check
              id="disable-branch"
              label={t('disableAutomaticLinkBranching')}
              active={special()}
              set={(v) => special.set(v)}
            />
          </If>
          <View class="gap-2 flex-row items-center justify-end">
            <Action id={`${prefix}-cancel-add`} label={t('cancel')} onPress={() => add.set(false)} />
            <Action
              id={`${prefix}-confirm-add`}
              primary
              label={t(layer ? 'createLayer' : 'createLink')}
              disabled={!destination() || !source().trim() || !sourcePath() || !!desk.busy()}
              onPress={() => void submit()}
            />
          </View>
        </Box>
      </If>
      <If when={listing.error()}>
        <Problem ui={p.ui} code={listing.error()} />
      </If>
      <If when={listing.loading()}>
        <Caption text={t('loading')} />
      </If>
      <If when={listing.value()?.length === 0 && !add()}>
        <Empty
          icon={icon}
          title={t(layer ? 'thisRepositoryHasNoLayers' : 'thisRepositoryHasNoLinks')}
          hint={p.ui.word('sourceFacts')}
        />
      </If>
      <Each of={listing.value() ?? []} key={(row) => JSON.stringify([row.source, row.location])}>
        {(row) => (
          <Box icon={icon} title={row().location}>
            <Caption text={row().source + ' · ' + row().path} mono />
            <If when={row().revision}>
              <Caption text={row().revision} muted mono />
            </If>
            <View class="gap-2 flex-row justify-end" style={{ flexWrap: 'wrap' }}>
              <If when={!layer}>
                <Action
                  id="link-details"
                  label={t('linkDetails')}
                  onPress={() => void details.read('lore_link_info', { repositoryPath, linkPath: row().location })}
                />
                <Action
                  id="link-pin"
                  label={t('editPin')}
                  onPress={() => desk.form('lore_link_update', { linkPath: row().location }, ['linkPath'])}
                />
              </If>
              <Action
                id={`${prefix}-remove`}
                label={t(layer ? 'removeLayer' : 'removeLink')}
                danger
                onPress={() =>
                  layer
                    ? desk.form('lore_layer_remove', { targetPath: row().location, sourceRepository: row().source }, [
                        'targetPath',
                        'sourceRepository'
                      ])
                    : void desk.execute('lore_link_remove', { repositoryPath, linkPath: row().location })
                }
              />
            </View>
          </Box>
        )}
      </Each>
      <Output ui={p.ui} query={details} />
    </View>
  )
}

export function Locks(p: { ui: UI }) {
  const { t, desk, gateway, state } = p.ui
  const branch = () => state().workspace?.branch ?? ''
  const repositoryPath = desk.root()
  const filter = signal(''),
    path = signal('')
  const locks = useRead(
    () => (branch() ? `${branch()}:${desk.lockEpoch()}` : null),
    async () => {
      const current = branch()
      const result = await gateway.call('lore_lock_file_query', { repositoryPath, branch: current })
      return result.events
        .filter((event) => event.tagName === 'lockFileQuery')
        .map(({ data }) => ({
          path: readString(data.path),
          owner: readString(data.owner),
          lockedAt:
            typeof data.lockedAt === 'number'
              ? data.lockedAt
              : typeof data.timestamp === 'number'
                ? data.timestamp
                : null
        }))
        .filter((row) => row.path)
    }
  )
  const visible = computed(() => {
    const term = filter().trim().toLowerCase()
    return (locks.value() ?? []).filter((row) => (row.path + ' ' + row.owner).toLowerCase().includes(term))
  })
  return (
    <View class="gap-3">
      <SectionTitle
        icon="lock-keyhole"
        boxed
        title={t('collaborativeLocks')}
        description={t('collaborativeLockAdvisoryDescription')}
      />
      <View class="gap-1">
        <Caption text={t('repositoryRelativePath')} />
        <View class="gap-2 flex-row items-center">
          <View class="flex-1">
            <FieldInput
              id="lock-path"
              mono
              label={t('repositoryRelativePath')}
              placeholder="Content/Characters/Hero.uasset"
              value={path()}
              set={(v) => path.set(v)}
            />
          </View>
          <Action
            id="acquire-lock"
            label={t('acquireCollaborativeLock')}
            glyph="lock-keyhole"
            primary
            disabled={!path().trim() || !branch() || !!desk.busy()}
            onPress={() => {
              const targetPath = path().trim()
              if (!targetPath) return
              void desk
                .executeDirect('lore_lock_file_acquire', { repositoryPath, branch: branch(), paths: [targetPath] })
                .then((res) => {
                  if (res) path.set('')
                })
            }}
          />
        </View>
      </View>
      <FieldInput id="filter-locks" label={t('filterByPathOrOwner')} value={filter()} set={(v) => filter.set(v)} />
      <If when={locks.loading()}>
        <Caption text={t('loading')} />
      </If>
      <If when={locks.error()}>
        <Problem ui={p.ui} code={locks.error()} />
      </If>
      <If when={locks.value() && !visible().length}>
        <Empty
          icon="lock-keyhole"
          title={t(filter() ? 'nativeNoMatches' : 'noCollaborativeLocks')}
          hint={t('locksComeFromCurrentBranch')}
        />
      </If>
      <Each of={visible()} key={(row) => row.path}>
        {(row) => (
          <Box>
            <View class="gap-3 flex-row items-center">
              <View class="flex-1" style={{ minWidth: 0 }}>
                <Caption text={row().path} strong />
                <Caption
                  text={
                    (row().owner || t('unidentifiedFileLockOwnerDescription')) +
                    ' · ' +
                    branch() +
                    (row().lockedAt != null ? ' · ' + new Date(row().lockedAt!).toLocaleString(p.ui.language()) : '')
                  }
                  muted
                />
              </View>
              <Action
                id="release-lock"
                label={t('release')}
                disabled={!!desk.busy()}
                onPress={() =>
                  void desk.executeDirect('lore_lock_file_release', {
                    repositoryPath,
                    branch: branch(),
                    paths: [row().path]
                  })
                }
              />
            </View>
          </Box>
        )}
      </Each>
    </View>
  )
}

export function MaintenanceActions(p: { ui: UI }) {
  const { t, desk } = p.ui
  const result = repositoryQuery(p.ui)
  const repositoryPath = desk.root()
  return (
    <View class="gap-3">
      <SectionTitle
        boxed
        icon="shield-check"
        title={t('verifyRepositoryStatus')}
        description={t('checkLocalObjectsPointersWorkspace_dbb2')}
        trailing={() => (
          <View>
            <Action
              id="verify-repo"
              label={t('startVerification')}
              glyph="circle-check"
              disabled={result.loading()}
              onPress={() => void result.read('lore_repository_verify', { repositoryPath, heal: false })}
            />
          </View>
        )}
      />
      <SectionTitle
        boxed
        icon="trash-2"
        title={t('collectUnreferencedContent')}
        description={t('runLoreGcCleanStore_fc9e')}
        trailing={() => (
          <View>
            <Action
              id="run-gc"
              label={t('runGc')}
              disabled={!!desk.busy()}
              onPress={() => void desk.execute('lore_repository_gc', { repositoryPath })}
            />
          </View>
        )}
      />
      <Output ui={p.ui} query={result} />
    </View>
  )
}

/** 合并 Layers 与 Links 到同一组合仓库分类，保持各自独立的数据源、写命令与控件标识。 */
export function CompositionResources(p: { ui: UI }) {
  return (
    <View style={{ gap: 18 }}>
      <Resources ui={p.ui} layer />
      <View style={{ height: 1, backgroundColor: token('border') }} />
      <Resources ui={p.ui} layer={false} />
    </View>
  )
}
