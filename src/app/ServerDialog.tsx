/**
 * 浏览远端 Lore 服务器仓库对话框，与 Tauri `ServerDialog` 保持一致的布局与交互。
 *
 * 顶部由 `Panels.tsx` 渲染 64px 宽标题栏（`CloudCog` 图标 + `LORE REMOTE` + “服务器仓库”），
 * 本组件负责连接区（服务器地址复合输入栏 + 认证账户选择与交互登录）、结果摘要与仓库目录列表，
 * 以及底部的克隆行为说明栏。
 */
import { Scroll, Text, View, computed, signal, token } from 'nsh'
import { Button, Input } from 'nsh/base'

import { readString } from '../services/lore/utils'
import { Choice } from '../settings/Shared'
import type { LoreAuthIdentity } from '../types'
import { Icon } from '../ui/Surface'
import { Action, reason, type UI } from '../ui/ui'
import { useRead } from '../views/Preview'
import type { Form } from './desk'

function compareStableText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0
}

interface RemoteRepositoryRow {
  id: string
  name: string
  description: string
}

function shortIdentifier(identifier: string): string {
  return identifier.length > 16 ? `${identifier.slice(0, 8)}…${identifier.slice(-6)}` : identifier
}

export function ServerDialog(p: { ui: UI; form: Form }) {
  const { desk, fmt, gateway, t } = p.ui
  const initialServer = readString(p.form.values.serverUrl) || desk.options().server
  const initialUserId = readString(p.form.values.userId)

  const serverDraft = signal(initialServer)
  const committedServer = signal(initialServer.trim())
  const selectedUserId = signal(initialUserId)
  const requestNonce = signal(0)
  const accountsNonce = signal(0)
  const authenticating = signal(false)
  const urlFocused = signal(false)

  const accounts = useRead(
    () => accountsNonce(),
    async () => {
      try {
        return await gateway.accounts()
      } catch {
        return [] as LoreAuthIdentity[]
      }
    }
  )

  const uniqueIdentities = computed(() => {
    const list = accounts.value() ?? []
    return [...new Map(list.map((identity) => [identity.userId, identity])).values()]
  })

  const accountOptions = computed(() => [
    { value: '', title: t('automaticAccountSelection') },
    ...uniqueIdentities().map((identity) => ({
      value: identity.userId,
      title: `${identity.displayName || identity.userId} · ${identity.authUrl}`
    }))
  ])

  const remoteList = useRead(
    () => {
      const serverUrl = committedServer().trim()
      if (!serverUrl) return null
      return JSON.stringify([serverUrl, selectedUserId().trim() || null, requestNonce()])
    },
    async (key) => {
      const [serverUrl, userId] = JSON.parse(key) as [string, string | null, number]
      return gateway.call('lore_repository_list', { serverUrl, userId })
    }
  )

  const repositories = computed<RemoteRepositoryRow[]>(() => {
    const result = remoteList.value()
    if (!result) return []
    return result.events
      .filter((event) => event.tagName === 'repositoryListEntry' && readString(event.data.name))
      .map((event) => ({
        id: readString(event.data.id, 'unknown'),
        name: readString(event.data.name),
        description: readString(event.data.description)
      }))
      .sort((left, right) => {
        const normalizedOrder = compareStableText(
          left.name.toLocaleLowerCase('en-US'),
          right.name.toLocaleLowerCase('en-US')
        )
        if (normalizedOrder !== 0) return normalizedOrder
        const exactOrder = compareStableText(left.name, right.name)
        return exactOrder !== 0 ? exactOrder : compareStableText(left.id, right.id)
      })
  })

  const errorMessage = computed(() => {
    const code = remoteList.error()
    return code ? fmt('status.nativeFailure', { reason: t(reason(code)), code }) : null
  })

  function refresh() {
    const target = serverDraft().trim()
    committedServer.set(target)
    if (/^lore:\/\/[^@/?#\s]+$/.test(target) && target !== desk.options().server) {
      desk.save({ server: target })
    }
    if (target) requestNonce.update((n) => n + 1)
  }

  async function authenticate() {
    const remoteUrl = serverDraft().trim()
    if (!remoteUrl || authenticating() || remoteList.loading()) return
    authenticating.set(true)
    try {
      await desk.execute('lore_auth_login_interactive', { remoteUrl })
      accountsNonce.update((n) => n + 1)
      committedServer.set(remoteUrl)
      requestNonce.update((n) => n + 1)
    } finally {
      authenticating.set(false)
    }
  }

  function cloneRepository(repo: RemoteRepositoryRow) {
    desk.form('lore_repository_clone', {
      repositoryName: repo.name,
      serverUrl: committedServer() || serverDraft().trim() || desk.options().server,
      directoryName: repo.name
    })
  }

  const busy = () => remoteList.loading() || authenticating()

  return (
    <View class="flex-1">
      <View
        style={{
          padding: 14,
          backgroundColor: token('subtle'),
          borderBottomWidth: 1,
          borderColor: token('border')
        }}
      >
        <Text
          style={{
            fontSize: 11,
            fontWeight: '600',
            color: token('muted-foreground'),
            marginBottom: 7
          }}
        >
          {t('browseServerAddress')}
        </Text>
        <View
          class="flex-row items-stretch"
          style={{
            height: 38,
            borderWidth: 1,
            borderColor: token(urlFocused() ? 'focus' : 'lineStrong'),
            borderRadius: 4,
            backgroundColor: token('input'),
            overflow: 'hidden'
          }}
          hoverStyle={{ borderColor: token('focus') }}
        >
          <View
            class="items-center justify-center"
            style={{
              width: 36,
              borderRightWidth: 1,
              borderColor: token('border')
            }}
          >
            <Icon name="server" size={15} tone="muted-foreground" />
          </View>
          <View class="flex-1 justify-center" style={{ minWidth: 0 }}>
            <Input
              testID="field-serverUrl"
              accessibilityLabel={t('browseServerAddress')}
              value={serverDraft()}
              onChange={(e) => serverDraft.set(e.value)}
              onSubmit={refresh}
              onFocus={() => urlFocused.set(true)}
              onBlur={() => urlFocused.set(false)}
              autoCorrect={false}
              style={{
                minWidth: 0,
                flex: 1,
                paddingHorizontal: 10,
                borderWidth: 0,
                backgroundColor: 'transparent',
                color: token('foreground'),
                fontFamily: 'monospace',
                fontSize: 12
              }}
            />
          </View>
          <Button
            testID="submit-form"
            accessibilityLabel={busy() ? t('connecting') : t('refresh')}
            disabled={busy()}
            onPress={refresh}
            class="flex-row items-center justify-center"
            style={{
              minWidth: 82,
              gap: 6,
              paddingHorizontal: 12,
              borderLeftWidth: 1,
              borderColor: token('lineStrong'),
              backgroundColor: token('primary'),
              opacity: busy() ? 0.72 : 1
            }}
            hoverStyle={{ backgroundColor: token('primaryHover') }}
            focusVisibleStyle={{ outlineWidth: 1, outlineColor: token('focus') }}
          >
            <Icon name="refresh-cw" size={15} tone="primary-foreground" />
            <Text style={{ fontSize: 11, fontWeight: '600', color: token('primary-foreground') }}>
              {busy() ? t('connecting') : t('refresh')}
            </Text>
          </Button>
        </View>
        <View class="flex-row items-center" style={{ gap: 8, marginTop: 9 }}>
          <Text style={{ width: 110, fontSize: 10, color: token('muted-foreground') }}>
            {t('authenticationAccount')}
          </Text>
          <View class="flex-1" style={{ minWidth: 0 }}>
            <Choice
              id="field-userId"
              label={t('authenticationAccount')}
              value={selectedUserId()}
              options={accountOptions()}
              disabled={busy()}
              onChange={(value) => {
                selectedUserId.set(value)
                const target = serverDraft().trim()
                if (target) {
                  committedServer.set(target)
                  requestNonce.update((n) => n + 1)
                }
              }}
            />
          </View>
          <Action
            id="server-authenticate"
            glyph="log-in"
            label={t('authenticate')}
            disabled={busy() || !serverDraft().trim()}
            onPress={() => void authenticate()}
          />
        </View>
      </View>

      <View
        class="flex-1"
        style={{
          paddingHorizontal: 14,
          paddingTop: 12,
          paddingBottom: 14,
          backgroundColor: token('sheet')
        }}
      >
        <View class="flex-row items-center" style={{ gap: 6, marginBottom: 9 }}>
          <Icon
            name={errorMessage() ? 'cloud-cog' : 'circle-check'}
            size={14}
            tone={errorMessage() ? 'destructive' : 'success'}
          />
          <Text style={{ fontSize: 11, color: token('muted-foreground') }}>
            {errorMessage()
              ? t('connectionIncomplete')
              : fmt('status.connectedRepositories', { count: repositories().length })}
          </Text>
        </View>

        <Scroll style={{ flex: 1 }}>
          <If
            when={!errorMessage()}
            else={
              <View
                class="items-center justify-center"
                style={{
                  minHeight: 190,
                  padding: 28,
                  borderWidth: 1,
                  borderColor: token('border'),
                  borderRadius: 4,
                  gap: 6
                }}
              >
                <Icon name="cloud-cog" size={22} tone="destructive" />
                <Text style={{ fontSize: 12, fontWeight: '600', color: token('soft') }}>
                  {t('unableToLoadRepositoryDirectory')}
                </Text>
                <Text style={{ fontSize: 11, color: token('faint'), textAlign: 'center', maxWidth: 430 }}>
                  {errorMessage() ?? ''}
                </Text>
              </View>
            }
          >
            <If
              when={repositories().length > 0}
              else={
                <View
                  class="items-center justify-center"
                  style={{
                    minHeight: 190,
                    padding: 28,
                    borderWidth: 1,
                    borderColor: token('border'),
                    borderRadius: 4,
                    gap: 6
                  }}
                >
                  <Icon name="database" size={22} tone="muted-foreground" />
                  <Text style={{ fontSize: 12, fontWeight: '600', color: token('soft') }}>
                    {remoteList.loading() ? t('loadingDirectory') : t('theServerHasNoPublicRepositories')}
                  </Text>
                  <Text style={{ fontSize: 11, color: token('faint'), textAlign: 'center', maxWidth: 430 }}>
                    {remoteList.loading()
                      ? t('loreCoreConnectingRequestingRepository_ec6f')
                      : t('connectedSuccessfullyButRepositoryList_e07f')}
                  </Text>
                </View>
              }
            >
              <View
                style={{
                  borderWidth: 1,
                  borderColor: token('border'),
                  borderRadius: 4,
                  backgroundColor: token('panel'),
                  overflow: 'hidden'
                }}
              >
                <Each of={repositories()} key={(repo) => `${repo.id}:${repo.name}`}>
                  {(repo, index) => (
                    <View
                      class="flex-row items-center"
                      style={{
                        minHeight: 45,
                        gap: 8,
                        paddingHorizontal: 10,
                        paddingVertical: 7,
                        borderBottomWidth: index() < repositories().length - 1 ? 1 : 0,
                        borderColor: token('lineSoft')
                      }}
                      hoverStyle={{ backgroundColor: token('hover') }}
                    >
                      <View
                        class="items-center justify-center"
                        style={{
                          width: 27,
                          height: 27,
                          borderWidth: 1,
                          borderColor: token('border'),
                          backgroundColor: token('secondary'),
                          borderRadius: 3,
                          flexShrink: 0
                        }}
                      >
                        <Icon name="database" size={15} tone="muted-foreground" />
                      </View>
                      <View class="flex-1" style={{ minWidth: 0, gap: 2 }}>
                        <Text
                          style={{
                            fontSize: 12,
                            fontWeight: '600',
                            color: token('foreground'),
                            numberOfLines: 1
                          }}
                        >
                          {repo().name}
                        </Text>
                        <If when={Boolean(repo().description)}>
                          <Text
                            style={{
                              fontSize: 10,
                              color: token('muted-foreground'),
                              numberOfLines: 1
                            }}
                          >
                            {repo().description}
                          </Text>
                        </If>
                      </View>
                      <Text
                        style={{
                          maxWidth: 170,
                          fontSize: 10,
                          fontFamily: 'monospace',
                          color: token('faint'),
                          numberOfLines: 1
                        }}
                      >
                        {shortIdentifier(repo().id)}
                      </Text>
                      <Action
                        id={'remote-' + repo().name}
                        compact
                        glyph="git-fork"
                        label={t('clone')}
                        onPress={() => cloneRepository(repo())}
                      />
                    </View>
                  )}
                </Each>
              </View>
            </If>
          </If>
        </Scroll>
      </View>

      <View
        style={{
          minHeight: 36,
          paddingHorizontal: 14,
          paddingVertical: 10,
          borderTopWidth: 1,
          borderColor: token('border'),
          backgroundColor: token('subtle')
        }}
      >
        <Text style={{ fontSize: 10, color: token('faint'), lineHeight: 15 }}>
          {t('cloneWritesLocalDirectoryYou_a431')}
        </Text>
      </View>
    </View>
  )
}
