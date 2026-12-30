import { View, Text, signal, computed, token } from 'nsh'
import { FileDialog } from 'nsh/desktop'

import { formatBytes } from '../shared/portable'
import type { LoreSharedStoreInfo, LoreSharedStoreRegistry } from '../types'
import { Check, FieldInput } from '../ui/controls'
import { Icon } from '../ui/Glyph'
import { Action, type UI } from '../ui/ui'
import { useRead } from '../views/Preview'
import { Caption, Legend } from './Shared'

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
    <View style={{ gap: 20 }}>
      {/* 第一组：自动策略与当前已配置存储优先置顶展示，摘要保持透明，仅独立存储项使用卡片边界。 */}
      <View style={{ gap: 10 }}>
        <Legend label={t('sharedStore')} />
        <View class="gap-3 flex-row items-center">
          <View class="flex-1" style={{ minWidth: 0 }}>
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
            compact
            glyph="refresh-cw"
            label={t('refresh')}
            onPress={() => version.update((v) => v + 1)}
            disabled={busy()}
          />
        </View>
        <If when={info.loading()}>
          <Caption text={t('loading')} muted />
        </If>
        <If when={info.error()}>
          <Text style={{ fontSize: 12, color: token('destructive') }}>{word('storeReadError')}</Text>
        </If>
        <If when={info.value()}>
          {(summary) => (
            <View style={{ gap: 8 }}>
              <View class="gap-2 flex-row items-start" style={{ paddingTop: 2 }}>
                <View style={{ paddingTop: 2 }}>
                  <Icon name="database" size={14} tone="muted-foreground" />
                </View>
                <View class="flex-1" style={{ gap: 2, minWidth: 0 }}>
                  <Caption
                    text={p.ui.storageText(
                      'sharedStoreSummary',
                      summary().stores.length,
                      formatBytes(summary().totalSizeBytes)
                    )}
                    strong
                  />
                  <Caption text={t('sharedStoreExactSavingsUnavailable')} muted />
                </View>
              </View>
              <Each of={summary().stores} key={(item) => item.path}>
                {(item) => {
                  const healthy = () => item().exists && !item().scanError
                  const usage = () =>
                    !item().exists
                      ? t('sharedStoreMissingOnDisk')
                      : item().scanError
                        ? word('storeReadError')
                        : p.ui.storageText('sharedStoreUsage', item().fileCount, formatBytes(item().sizeBytes))
                  return (
                    <View
                      style={{
                        gap: 4,
                        paddingHorizontal: 12,
                        paddingVertical: 10,
                        borderWidth: 1,
                        borderColor: token('border'),
                        borderRadius: 5,
                        backgroundColor: token('card')
                      }}
                    >
                      <View class="gap-2 flex-row items-center">
                        <View
                          style={{
                            width: 7,
                            height: 7,
                            borderRadius: 4,
                            flexShrink: 0,
                            backgroundColor: token(healthy() ? 'success' : 'alert')
                          }}
                        />
                        <View class="flex-1" style={{ minWidth: 0 }}>
                          <Caption text={item().remoteUrl || t('noSharedStoreRemote')} strong lines={1} />
                        </View>
                        <Text
                          style={{
                            fontSize: 11,
                            fontFamily: healthy() ? 'monospace' : undefined,
                            color: token(healthy() ? 'muted-foreground' : 'alert')
                          }}
                        >
                          {usage()}
                        </Text>
                      </View>
                      <Text
                        style={{
                          fontSize: 11,
                          fontFamily: 'monospace',
                          color: token('soft'),
                          userSelect: 'text'
                        }}
                      >
                        {item().path}
                      </Text>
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
      </View>

      {/* 第二组：新建共享存储表单独立分组，统一字段标签层级与 30px 控件高度。 */}
      <View style={{ gap: 10 }}>
        <Legend label={t('createSharedStore')} />
        <View class="gap-1">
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
            <View class="flex-1" style={{ minWidth: 0 }}>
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
          <View class="gap-1 flex-1" style={{ minWidth: 0 }}>
            <Caption text={t('storeSizeMib')} />
            <FieldInput
              id="store-size"
              label={t('storeSizeMib')}
              placeholder="10240"
              value={maxSize()}
              set={(v) => maxSize.set(v)}
              mono
            />
          </View>
          <View class="gap-1 flex-1" style={{ minWidth: 0 }}>
            <Caption text={t('storeCapacity')} />
            <FieldInput
              id="store-capacity"
              label={t('storeCapacity')}
              placeholder="2000000"
              value={capacity()}
              set={(v) => capacity.set(v)}
              mono
            />
          </View>
        </View>
        <View class="gap-3 flex-row items-center" style={{ paddingTop: 2 }}>
          <View class="flex-1" style={{ minWidth: 0 }}>
            <Text
              style={{ fontSize: 11, lineHeight: 16, color: token(limitsValid() ? 'muted-foreground' : 'destructive') }}
            >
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
      </View>

      {/* 第三组：按需读取底层注册表与仓库实例清单。 */}
      <View style={{ gap: 10 }}>
        <Legend label={p.ui.command('lore_shared_store_list')} />
        <View class="gap-3 flex-row items-center">
          <View class="flex-1" style={{ minWidth: 0 }}>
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
          <Text style={{ fontSize: 12, color: token('destructive') }}>{word('storeReadError')}</Text>
        </If>
        <If when={registry.value()}>
          {(items) => (
            <View style={{ gap: 8 }}>
              <If when={!items().stores.length}>
                <Caption text={t('noSharedStoresConfigured')} muted />
              </If>
              <Each of={items().stores} key={(store) => store.containerPath}>
                {(store) => (
                  <View
                    style={{
                      gap: 4,
                      paddingHorizontal: 12,
                      paddingVertical: 10,
                      borderWidth: 1,
                      borderColor: token('border'),
                      borderRadius: 5,
                      backgroundColor: token('card')
                    }}
                  >
                    <Caption text={store().remoteUrl || t('noSharedStoreRemote')} strong />
                    <Text
                      style={{
                        fontSize: 11,
                        fontFamily: 'monospace',
                        color: token('soft'),
                        userSelect: 'text'
                      }}
                    >
                      {store().containerPath}
                    </Text>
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
    </View>
  )
}
