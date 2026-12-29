import { View, Text, signal, computed, token } from 'nsh'
import { FileDialog } from 'nsh/desktop'

import { formatBytes } from '../../../src/shared/portable'
import type { LoreSharedStoreInfo, LoreSharedStoreRegistry } from '../../../src/types'
import { Check, FieldInput } from '../ui/controls'
import { Action, type UI } from '../ui/ui'
import { useRead } from '../views/Preview'
import { Banner, Caption, Legend } from './Shared'

/** 配置占用与注册表来自两条不同的真实读取。只有点击“读取注册表”才会触发昂贵的实例枚举。 */
export function Storage(p: { ui: UI }) {
  const { desk, gateway, t, word } = p.ui
  const version = signal(0),
    registryRequest = signal<{ includeInstances: boolean } | null>(null)
  const remote = signal(desk.options().server),
    parent = signal(''),
    maxSize = signal(''),
    capacity = signal('')
  const include = signal(false),
    chooserError = signal(false)
  const info = useRead(
    () => version(),
    async () => (await gateway.call('lore_shared_store_info', {})).value as LoreSharedStoreInfo
  )
  const registry = useRead(
    () => registryRequest(),
    async (request) => (await gateway.call('lore_shared_store_list', request)).value as LoreSharedStoreRegistry
  )
  const busy = () => !!desk.busy() || info.loading()
  const valid = (value: string, min: number, max?: number) => {
    const trimmed = value.trim()
    if (!trimmed) return true
    if (!/^\d+$/.test(trimmed)) return false
    const num = Number(trimmed)
    return Number.isSafeInteger(num) && (num === 0 || (num >= min && (max === undefined || num <= max)))
  }
  const limitsValid = computed(() => valid(maxSize(), 1, 0xffffffff) && valid(capacity(), 1048576))
  const allowed = computed(() => /^lore:\/\/[^@/?#\s]+$/.test(remote().trim()) && limitsValid())
  async function pick() {
    try {
      chooserError.set(false)
      const path = await FileDialog.openFolder({ title: t('chooseSharedStoreParentDirectory') })
      if (path) parent.set(path)
    } catch {
      chooserError.set(true)
    }
  }
  function create() {
    if (busy() || !allowed()) return
    const storeLimits =
      maxSize().trim() || capacity().trim() ? { maxSizeMib: Number(maxSize()), maxCapacity: Number(capacity()) } : null
    desk.confirmSettings({
      kind: 'confirm',
      root: desk.root(),
      returnPage: 'storage',
      impact: 'storeCreateImpact',
      action: {
        command: 'lore_shared_store_create',
        args: { remoteUrl: remote().trim(), parentPath: parent() || null, makeDefault: true, storeLimits }
      }
    })
  }
  function policy(enabled: boolean) {
    desk.confirmSettings({
      kind: 'confirm',
      root: desk.root(),
      returnPage: 'storage',
      impact: 'storePolicyImpact',
      action: {
        command: 'lore_shared_store_set_use_automatically',
        args: { enabled }
      }
    })
  }
  return (
    <View class="gap-3">
      <Legend label={t('sharedStore')} />
      <View class="gap-2 flex-row items-center">
        <View class="flex-1">
          <Check
            id="store-auto"
            label={t('useSharedStoreAutomatically')}
            hint={t('sharedStoreAutomaticDescription')}
            active={!!info.value()?.useAutomatically}
            disabled={busy() || !info.value()}
            set={policy}
          />
        </View>
        <Action
          id="store-refresh"
          glyph="refresh-cw"
          label={t('refresh')}
          onPress={() => version.update((v) => v + 1)}
          disabled={busy()}
        />
      </View>
      <If when={info.loading()}>
        <Caption text={t('loading')} />
      </If>
      <If when={info.error()}>
        <Text style={{ fontSize: 12, color: token('destructive') }}>{word('storeReadError')}</Text>
      </If>
      <View class="gap-1 pt-2" style={{ borderTopWidth: 1, borderColor: token('border') }}>
        <Caption text={t('sharedStoreTargetServer')} />
        <FieldInput
          id="store-remote"
          label={t('sharedStoreTargetServer')}
          value={remote()}
          set={(v) => remote.set(v)}
          mono
        />
        <Caption text={t('sharedStoreTargetServerHint')} muted />
      </View>
      <View class="gap-1">
        <Caption text={t('sharedStoreParentDirectoryOptional')} />
        <View class="gap-2 flex-row items-center">
          <View class="flex-1">
            <FieldInput
              id="store-parent"
              readOnly
              label={t('sharedStoreParentDirectoryOptional')}
              placeholder={t('useLoreDefaultLocation')}
              value={parent()}
              set={() => {}}
            />
          </View>
          <If when={parent()}>
            <Action id="store-clear" label={t('clear')} onPress={() => parent.set('')} />
          </If>
          <Action id="store-choose" glyph="folder-open" label={t('choose')} onPress={() => void pick()} />
        </View>
        <If when={chooserError()}>
          <Caption text={t('nativeChooseFailed')} />
        </If>
      </View>
      <View class="gap-3 flex-row">
        <View class="gap-1 flex-1">
          <Caption text={t('storeSizeMib')} strong />
          <FieldInput
            id="store-size"
            label={t('storeSizeMib')}
            placeholder="10240"
            value={maxSize()}
            set={(v) => maxSize.set(v)}
          />
        </View>
        <View class="gap-1 flex-1">
          <Caption text={t('storeCapacity')} strong />
          <FieldInput
            id="store-capacity"
            label={t('storeCapacity')}
            placeholder="2000000"
            value={capacity()}
            set={(v) => capacity.set(v)}
          />
        </View>
      </View>
      <View class="gap-2 flex-row items-center">
        <View class="flex-1">
          <Text style={{ fontSize: 11, color: token(limitsValid() ? 'muted-foreground' : 'destructive') }}>
            {t(limitsValid() ? 'storeLimitHint' : 'storeLimitInvalid')}
          </Text>
        </View>
        <Action
          id="store-create"
          glyph="database"
          primary
          label={t('createSharedStore')}
          disabled={busy() || !allowed()}
          onPress={create}
        />
      </View>
      <If when={info.value()}>
        {(summary) => (
          <View class="gap-2">
            <Banner
              icon="database"
              title={p.ui.storageText(
                'sharedStoreSummary',
                summary().stores.length,
                formatBytes(summary().totalSizeBytes)
              )}
              detail={t('sharedStoreExactSavingsUnavailable')}
            />
            <Each of={summary().stores} key={(item) => item.path}>
              {(item) => {
                const healthy = () => item().exists && !item().scanError
                return (
                  <View
                    class="gap-1 p-2.5"
                    style={{
                      borderWidth: 1,
                      borderColor: token('border'),
                      borderRadius: 4,
                      backgroundColor: token('card')
                    }}
                  >
                    <View class="gap-2 flex-row items-center">
                      <View
                        style={{
                          width: 7,
                          height: 7,
                          borderRadius: 4,
                          backgroundColor: token(healthy() ? 'success' : 'alert')
                        }}
                      />
                      <Caption text={item().remoteUrl || t('noSharedStoreRemote')} strong />
                    </View>
                    <Caption text={item().path} mono />
                    <Caption
                      muted
                      text={
                        !item().exists
                          ? t('sharedStoreMissingOnDisk')
                          : item().scanError
                            ? word('storeReadError')
                            : p.ui.storageText('sharedStoreUsage', item().fileCount, formatBytes(item().sizeBytes))
                      }
                    />
                  </View>
                )
              }}
            </Each>
            <If when={!summary().stores.length}>
              <Caption text={t('noSharedStoresConfigured')} muted />
            </If>
          </View>
        )}
      </If>
      <Legend label={p.ui.command('lore_shared_store_list')} />
      <View class="gap-2 flex-row items-center">
        <View class="flex-1">
          <Check
            id="store-instances"
            label={t('sharedStoreListInstances')}
            hint={t('sharedStoreListInstancesDescription')}
            active={include()}
            disabled={registry.loading()}
            set={(v) => {
              include.set(v)
              registryRequest.set(null)
            }}
          />
        </View>
        <Action
          id="store-registry"
          glyph="list-tree"
          label={t('sharedStoreLoadRegistry')}
          disabled={busy() || registry.loading()}
          onPress={() => registryRequest.set({ includeInstances: include() })}
        />
      </View>
      <If when={registry.error()}>
        <Caption text={word('storeReadError')} />
      </If>
      <If when={registry.value()}>
        {(items) => (
          <View class="gap-2">
            <If when={!items().stores.length}>
              <Caption text={t('noSharedStoresConfigured')} />
            </If>
            <Each of={items().stores} key={(store) => store.containerPath}>
              {(store) => (
                <View class="gap-1 p-2" style={{ borderWidth: 1, borderColor: token('border'), borderRadius: 4 }}>
                  <Caption text={store().remoteUrl || t('noSharedStoreRemote')} strong />
                  <Caption text={store().containerPath} mono />
                  <If when={!items().instancesRequested || !store().instancePaths.length}>
                    <Caption
                      muted
                      text={t(
                        items().instancesRequested ? 'sharedStoreNoInstances' : 'sharedStoreInstancesNotRequested'
                      )}
                    />
                  </If>
                  <Each of={store().instancePaths} key="index">
                    {(path, i) => <Caption text={path() + ' · ' + (store().instanceIds[i()] ?? '')} muted />}
                  </Each>
                </View>
              )}
            </Each>
          </View>
        )}
      </If>
    </View>
  )
}
