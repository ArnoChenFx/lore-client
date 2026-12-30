import { View, Text, Scroll, signal, computed, token, cleanup, type ViewRef } from 'nsh'

import { pathName, nativeTimestamp } from '../features/native-reader/layout'
import { authIdentityKey, sortRepositoriesForAccountBinding } from '../shared/portable'
import { FieldInput } from '../ui/controls'
import { Icon, Tool } from '../ui/Surface'
import { Action, Hint, type UI } from '../ui/ui'
import { useRead } from '../views/Preview'
import { Banner, Caption, Choice } from './Shared'

/** 仅在用户打开账户页时枚举身份。选区跟随认证服务和用户 ID，不依赖显示名称或行号。 */
export function Accounts(p: { ui: UI }) {
  const { desk, gateway, t } = p.ui
  const version = signal(0),
    selectedKey = signal(''),
    adding = signal(false),
    repositories = signal(false)
  const listing = useRead(
    () => version(),
    () => gateway.accounts()
  )
  const accounts = computed(() => listing.value() ?? [])
  const selected = computed(() =>
    adding() ? undefined : (accounts().find((a) => authIdentityKey(a) === selectedKey()) ?? accounts()[0])
  )
  const disabled = () => !!desk.busy() || listing.loading()
  const url = signal(desk.options().server)
  const issuer = signal(''),
    type = signal('Bearer'),
    secret = signal('')
  const failed = signal(false)
  const paths = computed(() => {
    const customs = desk.options().repositoryTabCustomizations ?? []
    return sortRepositoriesForAccountBinding(
      desk.options().openRoots.map((path) => ({
        id: path,
        path,
        name: customs.find((c) => c.repositoryPath === path)?.name || pathName(path)
      }))
    )
  })
  const choices = computed(() => [
    { value: 'auto', title: t('automaticAccountSelection') },
    ...accounts().map((account) => ({
      value: authIdentityKey(account),
      title: (account.displayName || account.userId) + ' · ' + account.authUrl
    }))
  ])
  let mounted = true
  cleanup(() => {
    mounted = false
    secret.set('')
  })
  function refresh() {
    failed.set(false)
    version.update((v) => v + 1)
  }
  function choose(key: string) {
    selectedKey.set(key)
    adding.set(false)
    secret.set('')
    repositories.set(false)
  }
  async function login(interactive: boolean) {
    if (disabled() || !url().trim() || (!interactive && !secret().trim())) return
    const remoteUrl = url().trim()
    // 授权参数只存在于此次调用中。创建提交请求后立即清空输入，不能等网络操作完成。
    const result = interactive
      ? desk.execute('lore_auth_login_interactive', { remoteUrl })
      : desk.execute('lore_auth_login_with_token', {
          remoteUrl,
          token: secret().trim(),
          tokenType: type().trim() || 'Bearer',
          authUrl: issuer().trim() || null
        })
    secret.set('')
    const success = await result
    if (!mounted) return
    if (!success) {
      failed.set(true)
      return
    }
    choose('')
    refresh()
  }
  async function bind(repositoryPath: string, key: string) {
    if (disabled()) return
    const account = accounts().find((a) => authIdentityKey(a) === key)
    if (key !== 'auto' && !account) return
    // 只发送本次明确选择的仓库和账户。displayName、过期时间和授权明细不进入偏好或命令参数。
    const result = await desk.execute('lore_auth_repository_binding_set', {
      repositoryPath,
      userId: account?.userId ?? null,
      authUrl: account?.authUrl ?? null
    })
    if (mounted) failed.set(!result)
  }
  function authorizeClear() {
    desk.confirmSettings({
      kind: 'confirm',
      action: { command: 'lore_auth_clear', args: {} },
      root: desk.root(),
      impact: 'clearImpact',
      returnPage: 'accounts'
    })
  }
  function logout() {
    const account = selected()
    if (!account || disabled()) return
    desk.confirmSettings({
      kind: 'confirm',
      action: { command: 'lore_auth_logout', args: { userId: account.userId, authUrl: account.authUrl } },
      root: desk.root(),
      impact: 'logoutImpact',
      returnPage: 'accounts'
    })
  }
  const facts = computed(() => {
    const a = selected()
    return a
      ? [
          [t('authenticationService'), a.authUrl],
          [t('userId'), a.userId],
          [t('authorizedResources'), a.resource || t('authenticationIdentity')],
          [t('authorizedDomains'), a.authorizedDomains.join(', ') || t('noAuthorizedDomains')],
          [t('expiresAt'), a.expiresAt ? nativeTimestamp(a.expiresAt) : t('expiryUnavailable')]
        ]
      : []
  })
  const detailTabRefs = new Map<'account' | 'repositories', ViewRef>()
  function moveDetailTab(key: string) {
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(key)) return
    const next: 'account' | 'repositories' =
      key === 'Home' ? 'account' : key === 'End' ? 'repositories' : repositories() ? 'account' : 'repositories'
    repositories.set(next === 'repositories')
    detailTabRefs.get(next)?.focus()
  }
  return (
    <View testID="account-center" style={{ gap: 18 }}>
      <Banner icon="shield-alert" title={t('credentialBoundary')} detail={t('credentialBoundaryHint')} />
      <View
        class="flex-row"
        style={{ height: 430, borderWidth: 1, borderColor: token('border'), borderRadius: 6, overflow: 'hidden' }}
      >
        <View
          style={{
            width: 210,
            flexShrink: 0,
            borderRightWidth: 1,
            borderColor: token('border'),
            backgroundColor: token('card')
          }}
        >
          <View
            class="px-2 flex-row items-center"
            style={{ height: 38, borderBottomWidth: 1, borderColor: token('border'), backgroundColor: token('subtle') }}
          >
            <View class="flex-1">
              <Caption text={t('accounts')} strong />
            </View>
            <Tool
              id="account-add"
              icon="plus"
              label={t('addAccount')}
              disabled={disabled()}
              onPress={() => {
                adding.set(true)
                repositories.set(false)
              }}
            />
          </View>
          <Scroll style={{ flex: 1 }} contentStyle={{ padding: 5, gap: 3 }}>
            <Each of={accounts()} key={(account) => authIdentityKey(account)}>
              {(account, i) => (
                <View
                  testID={'account-row-' + i()}
                  role="button"
                  focusable
                  accessibilityLabel={(account().displayName ?? account().userId) + ' · ' + account().authUrl}
                  accessibilityState={{ selected: selected() === account() }}
                  class="gap-2 px-2 flex-row items-center"
                  onPress={() => choose(authIdentityKey(account()))}
                  style={{
                    height: 50,
                    borderRadius: 3,
                    backgroundColor: selected() === account() ? token('accent') : 'transparent'
                  }}
                  focusVisibleStyle={{ backgroundColor: token('chosen') }}
                  hoverStyle={{ backgroundColor: token('hover') }}
                >
                  <Icon name="user-round" size={17} />
                  <View class="flex-1" tooltip={<Hint text={account().authUrl} />}>
                    <Caption text={account().displayName || account().userId} strong lines={1} />
                    <Caption text={account().authUrl} muted lines={1} />
                  </View>
                </View>
              )}
            </Each>
            <If when={!accounts().length}>
              <View class="gap-2 px-2 items-center" style={{ paddingTop: 28 }}>
                <Icon name="user-round" size={22} tone="muted-foreground" />
                <Caption
                  text={
                    listing.loading()
                      ? t('loading')
                      : listing.error()
                        ? t('accountOperationFailed')
                        : t('noStoredLoreIdentities')
                  }
                  muted
                />
              </View>
            </If>
          </Scroll>
          <View
            testID="accounts-refresh"
            class="gap-1 flex-row items-center justify-center"
            role="button"
            focusable
            accessibilityLabel={t('refresh')}
            style={{ height: 36 }}
            disabled={disabled()}
            hoverStyle={{ backgroundColor: token('hover') }}
            focusVisibleStyle={{ backgroundColor: token('chosen') }}
            onPress={refresh}
          >
            <Icon name="refresh-cw" size={13} />
            <Caption text={t('refresh')} />
          </View>
        </View>
        <View class="flex-1" style={{ minWidth: 0 }}>
          <View
            class="gap-2 px-4 flex-row items-center"
            style={{ height: 62, borderBottomWidth: 1, borderColor: token('border') }}
          >
            <Icon name="user-round" size={27} tone="foreground" />
            <View class="flex-1">
              <Text class="text-foreground text-sm font-semibold" style={{ numberOfLines: 1 }}>
                {adding()
                  ? t('addLoreAccount')
                  : selected()?.displayName || selected()?.userId || t('noAccountSelected')}
              </Text>
              <If when={adding() || selected()?.authUrl}>
                <Caption
                  text={adding() ? t('signInToAccessRemoteRepositories') : (selected()?.authUrl ?? '')}
                  muted
                  lines={1}
                />
              </If>
            </View>
          </View>
          <If
            when={selected()}
            else={
              <Scroll style={{ flex: 1 }} contentStyle={{ padding: 18, gap: 10 }}>
                <Caption text={t('remoteServer')} />
                <View class="gap-2 flex-row items-center">
                  <View class="flex-1">
                    <FieldInput
                      id="account-server"
                      label={t('remoteServer')}
                      value={url()}
                      set={(v) => url.set(v)}
                      mono
                    />
                  </View>
                  <Action
                    id="lore_auth_login_interactive"
                    glyph="log-in"
                    label={t('signInWithBrowser')}
                    primary
                    disabled={disabled() || !url().trim()}
                    onPress={() => void login(true)}
                  />
                </View>
                <Caption text={t('accountRemoteServerHint')} muted />
                <View
                  class="gap-2 flex-row items-center"
                  style={{ marginTop: 7, paddingTop: 11, borderTopWidth: 1, borderColor: token('border') }}
                >
                  <Icon name="key-round" size={14} />
                  <Caption text={t('oneTimeTokenLogin')} strong />
                </View>
                <View class="gap-2 flex-row">
                  <View style={{ width: 134, gap: 4 }}>
                    <Caption text={t('tokenType')} />
                    <FieldInput id="account-type" label={t('tokenType')} value={type()} set={(v) => type.set(v)} />
                  </View>
                  <View class="gap-1 flex-1">
                    <Caption text={t('authServiceUrlOptional')} />
                    <FieldInput
                      id="account-issuer"
                      label={t('authServiceUrlOptional')}
                      placeholder=""
                      value={issuer()}
                      set={(v) => issuer.set(v)}
                      mono
                    />
                  </View>
                </View>
                <Caption text={t('accessToken')} />
                <FieldInput
                  id="account-secret"
                  label={t('accessToken')}
                  secure
                  placeholder=""
                  value={secret()}
                  set={(v) => secret.set(v)}
                  submit={() => void login(false)}
                />
                <View class="gap-2 flex-row items-center">
                  <View class="flex-1">
                    <Caption text={t('tokenNeverReturnedOrPersisted')} muted />
                  </View>
                  <Action
                    id="lore_auth_login_with_token"
                    label={t('signInWithToken')}
                    disabled={disabled() || !url().trim() || !secret().trim()}
                    onPress={() => void login(false)}
                  />
                </View>
              </Scroll>
            }
          >
            <View
              role="tablist"
              accessibilityLabel={t('accounts')}
              captureKeys={['ArrowLeft', 'ArrowRight', 'Home', 'End']}
              onKeyDown={(e) => moveDetailTab(e.key)}
              class="gap-2 px-3 flex-row"
              style={{ height: 36, borderBottomWidth: 1, borderColor: token('border') }}
            >
              <Each of={['account', 'repositories'] as const}>
                {(tab) => (
                  <View
                    ref={(node) => {
                      if (node) detailTabRefs.set(tab(), node)
                      else detailTabRefs.delete(tab())
                    }}
                    testID={'detail-' + tab()}
                    role="tab"
                    focusable
                    accessibilityLabel={t(tab())}
                    accessibilityState={{ selected: repositories() === (tab() === 'repositories') }}
                    onPress={() => repositories.set(tab() === 'repositories')}
                    class="px-3 justify-center"
                    style={{
                      borderBottomWidth: 2,
                      borderColor: repositories() === (tab() === 'repositories') ? token('primary') : 'transparent'
                    }}
                    hoverStyle={{ backgroundColor: token('hover') }}
                    focusVisibleStyle={{ backgroundColor: token('chosen') }}
                  >
                    <Caption text={t(tab())} strong={repositories() === (tab() === 'repositories')} />
                  </View>
                )}
              </Each>
            </View>
            <Scroll style={{ flex: 1 }} contentStyle={{ padding: 16, gap: 10 }}>
              <If
                when={repositories()}
                else={
                  <View class="gap-2.5">
                    <Each of={facts()} key="index">
                      {(pair) => (
                        <View class="gap-3 flex-row">
                          <Text
                            class="text-muted-foreground text-xs"
                            style={{ width: 140, textAlign: 'right', lineHeight: 17 }}
                          >
                            {pair()[0]}
                          </Text>
                          <Text class="text-foreground text-xs flex-1" style={{ userSelect: 'text', lineHeight: 17 }}>
                            {pair()[1]}
                          </Text>
                        </View>
                      )}
                    </Each>
                    <View class="pt-2 flex-row justify-end">
                      <Action id="logout" glyph="log-out" label={t('signOut')} disabled={disabled()} onPress={logout} />
                    </View>
                  </View>
                }
              >
                <Caption text={t('repositoryAccountBindingHint')} muted />
                <If when={!paths().length}>
                  <Caption text={t('noOpenRepositories')} />
                </If>
                <Each of={paths()} key={(item) => item.path}>
                  {(repository, i) => {
                    const key = () => {
                      const found = desk.options().bindings.find((item) => item.repositoryPath === repository().path)
                      return found ? authIdentityKey(found) : 'auto'
                    }
                    const options = () =>
                      choices().some((o) => o.value === key())
                        ? choices()
                        : [...choices(), { title: t('accountUnavailable'), value: key(), disabled: true }]
                    return (
                      <View class="gap-1 pb-2" style={{ borderBottomWidth: 1, borderColor: token('lineSoft') }}>
                        <Caption text={repository().name} strong />
                        <Caption text={repository().path} muted lines={1} />
                        <Choice
                          id={'account-bind-' + i()}
                          label={t('repositoryAccount')}
                          value={key()}
                          options={options()}
                          disabled={disabled()}
                          onChange={(v) => void bind(repository().path, v)}
                        />
                      </View>
                    )
                  }}
                </Each>
                <View
                  class="gap-2 p-2.5 flex-row items-start"
                  style={{
                    borderWidth: 1,
                    borderColor: token('border'),
                    borderRadius: 4,
                    backgroundColor: token('card')
                  }}
                >
                  <Icon name="shield-alert" size={14} tone="muted-foreground" />
                  <View class="flex-1">
                    <Caption text={t('boundAccountRevisionIdentityHint')} muted />
                  </View>
                </View>
              </If>
            </Scroll>
          </If>
        </View>
      </View>
      <View
        class="gap-3 p-3 flex-row items-center"
        style={{ borderWidth: 1, borderColor: token('destructive'), borderRadius: 4, backgroundColor: token('red') }}
      >
        <Icon name="trash-2" tone="destructive" size={16} />
        <View class="flex-1">
          <Caption text={t('clearAllLoreCredentials')} strong />
          <Caption text={t('clearAllLoreCredentialsHint')} muted />
        </View>
        <Action
          id="clear-auth"
          danger
          label={t('clearAll')}
          disabled={disabled() || accounts().length === 0}
          onPress={authorizeClear}
        />
      </View>
      <If when={failed() && !desk.panelError()}>
        <Text style={{ color: token('destructive'), fontSize: 12 }}>{t('accountOperationFailed')}</Text>
      </If>
    </View>
  )
}
