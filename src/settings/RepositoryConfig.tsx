import { View, Text, signal, computed, token } from 'nsh'

import { pathName } from '../features/native-reader/layout'
import { readString } from '../services/lore/utils'
import { formatCommitIdentity, parseCommitIdentity, formatBytes, authIdentityKey } from '../shared/portable'
import type { RepositoryView, RepositoryViewPreview } from '../types'
import { FieldInput } from '../ui/controls'
import { Icon, type Glyph } from '../ui/Glyph'
import { Action, type UI } from '../ui/ui'
import { useRead } from '../views/Preview'
import { Box, Problem, SectionTitle, repositoryQuery } from './RepositoryShared'
import { Caption, Choice } from './Shared'

/** 统一配置行的图标和第一列宽度，输入控件、发布说明及目标地址从同一列开始。 */
function ConfigIcon(p: { name: Glyph }) {
  return (
    <View
      class="items-center justify-center"
      style={{ width: 30, height: 30, borderWidth: 1, borderColor: token('border'), borderRadius: 4 }}
    >
      <Icon name={p.name} size={16} />
    </View>
  )
}

/** 仓库身份与默认身份严格分离。配置读取失败时不允许空值覆盖仍在磁盘上的用户设置。 */
export function RepositoryConfig(p: { ui: UI }) {
  const { desk, t, gateway, state } = p.ui
  const repositoryPath = desk.root()
  const config = useRead(
    () => repositoryPath,
    async (root) => {
      async function read(key: string) {
        const result = await gateway.call('lore_repository_config_get', { repositoryPath: root, key })
        return readString(
          result.events.find((e) => e.tagName === 'repositoryConfigGet' && e.data.key === key)?.data.value
        ).trim()
      }
      const identity = await read('identity'),
        remote = await read('remote_url')
      return { identity, remote }
    }
  )
  return (
    <View class="gap-3">
      <View class="gap-1 pb-2" style={{ borderBottomWidth: 1, borderColor: token('border') }}>
        <Caption text={pathName(repositoryPath)} strong />
        <Caption text={repositoryPath} mono muted />
      </View>
      <If when={config.error()}>
        <Problem ui={p.ui} code={config.error()} />
      </If>
      <If when={config.loading()}>
        <Caption text={t('loading')} />
      </If>
      <If when={config.value()}>
        {(initial) => {
          const parsed = parseCommitIdentity(initial().identity)
          const savedIdentity = signal(initial().identity),
            savedRemote = signal(initial().remote)
          const author = signal(parsed.name),
            email = signal(parsed.email),
            remote = signal(initial().remote)
          const identity = computed(() => formatCommitIdentity(author(), email()))
          const changed = () => identity() !== savedIdentity() || remote().trim() !== savedRemote()
          const valid = () => /^lore:\/\/[^@/?#\s]+$/i.test(remote().trim())
          const boundAccount = desk.options().bindings.find((item) => item.repositoryPath === repositoryPath)
          const name = signal(pathName(repositoryPath)),
            description = signal(''),
            account = signal(boundAccount ? authIdentityKey(boundAccount) : 'auto'),
            renamed = signal('')
          const accountList = useRead(
            () => true,
            () => gateway.accounts()
          )
          // 发布接口仅接收 userId。选择器仍按认证端点与用户 ID 区分同号账户。
          const publisher = () => accountList.value()?.find((a) => authIdentityKey(a) === account())
          const branch = () => state().workspace?.branch ?? ''
          const validRemoteRepoName = (raw: string) => {
            const trimmed = raw.trim()
            if (
              !trimmed ||
              trimmed.startsWith('/') ||
              trimmed.endsWith('/') ||
              trimmed.includes('//') ||
              trimmed.includes('..')
            )
              return false
            return /^[a-zA-Z0-9._/-]+$/.test(trimmed)
          }
          const publishable = () =>
            (account() === 'auto' || !!publisher()) &&
            !!state().workspace?.head &&
            !!branch() &&
            valid() &&
            validRemoteRepoName(name()) &&
            !desk.busy()
          return (
            <View style={{ gap: 18 }}>
              <Box>
                <View class="gap-3 flex-row">
                  <ConfigIcon name="user-round" />
                  <View class="gap-2 flex-1">
                    <View>
                      <Caption text={t('repositoryCommitIdentity')} strong />
                      <Caption text={t('authorNameEmailEncodedSingle_9817')} muted />
                    </View>
                    <View class="gap-2 flex-row">
                      <View style={{ flex: 2, gap: 3 }}>
                        <Caption text={t('authorName')} />
                        <FieldInput
                          id="config-author"
                          label={t('repositoryCommitAuthor')}
                          value={author()}
                          set={(v) => author.set(v)}
                          placeholder={t('exampleAuthorName')}
                        />
                      </View>
                      <View style={{ flex: 3, gap: 3 }}>
                        <Caption text={t('email')} />
                        <FieldInput
                          id="config-email"
                          label={t('repositoryCommitEmail')}
                          value={email()}
                          set={(v) => email.set(v)}
                          placeholder={t('exampleAuthorEmail')}
                        />
                      </View>
                    </View>
                    <View
                      class="px-2 flex-row items-center"
                      style={{ minHeight: 28, borderWidth: 1, borderRadius: 4, borderColor: token('border') }}
                    >
                      <View class="flex-1">
                        <Caption
                          text={
                            t('active') +
                            (identity()
                              ? ` (${t('repository')})`
                              : desk.options().identity
                                ? ` (${t('defaultCommitIdentity')})`
                                : '')
                          }
                          muted
                        />
                      </View>
                      <Caption
                        text={identity() || desk.options().identity || t('notConfiguredCannotCreateARevision')}
                        strong
                        lines={1}
                      />
                    </View>
                  </View>
                </View>
                <View class="gap-3 flex-row">
                  <ConfigIcon name="cloud-cog" />
                  <View class="gap-1 flex-1">
                    <Caption text={t('loreServerAddress')} strong />
                    <Caption text={t('writesRemoteUrlEnterServer_b01a')} muted />
                    <FieldInput
                      id="config-remote"
                      label={t('loreServerRootAddress')}
                      value={remote()}
                      set={(v) => remote.set(v)}
                      placeholder="lore://host:41337"
                      mono
                    />
                  </View>
                </View>
                <View
                  class="gap-2 pt-2 flex-row items-center"
                  style={{ borderTopWidth: 1, borderColor: token('border') }}
                >
                  <View class="flex-1">
                    <Caption muted text={t('twoFieldsAboveModifiedOther_072f')} />
                  </View>
                  <Action
                    id="save-config"
                    glyph="save"
                    label={t('saveRepositoryConfiguration')}
                    primary
                    disabled={!!desk.busy() || !changed() || (!!remote().trim() && !valid())}
                    onPress={() => {
                      const nextIdentity = identity()
                      const nextRemote = remote().trim()
                      void desk
                        .executeDirect('lore_repository_config_update', {
                          repositoryPath,
                          identity: nextIdentity,
                          remoteUrl: nextRemote
                        })
                        .then((ok) => {
                          if (!ok) return
                          savedIdentity.set(nextIdentity)
                          savedRemote.set(nextRemote)
                          void desk.loadRepositoryIdentity()
                        })
                    }}
                  />
                </View>
              </Box>
              <Box>
                <View class="gap-3 flex-row items-center">
                  <ConfigIcon name="upload" />
                  <View class="flex-1">
                    <Caption strong text={t('publishLocalRepository')} />
                    <Caption muted text={p.ui.publishHint(branch())} />
                  </View>
                </View>
                <View class="gap-3 flex-row items-center" style={{ paddingLeft: 42 }}>
                  <View style={{ width: 126, flexShrink: 0 }}>
                    <Caption text={t('remoteRepositoryName')} />
                  </View>
                  <View class="flex-1" style={{ minWidth: 0 }}>
                    <FieldInput
                      id="publish-name"
                      label={t('remoteRepositoryName')}
                      value={name()}
                      set={(v) => name.set(v)}
                    />
                  </View>
                </View>
                <View class="gap-3 flex-row" style={{ paddingLeft: 42 }}>
                  <View style={{ width: 126, flexShrink: 0 }}>
                    <Caption text={t('remoteDescriptionOptional')} />
                  </View>
                  <View class="flex-1" style={{ minWidth: 0 }}>
                    <FieldInput
                      id="publish-description"
                      label={t('remoteDescriptionOptional')}
                      placeholder=""
                      value={description()}
                      set={(v) => description.set(v)}
                      multi
                      height={44}
                    />
                  </View>
                </View>
                <View class="gap-3 flex-row items-center" style={{ paddingLeft: 42 }}>
                  <View style={{ width: 126, flexShrink: 0 }}>
                    <Caption text={t('publishAccountOptional')} />
                  </View>
                  <View class="gap-2 flex-1 flex-row items-center" style={{ minWidth: 0 }}>
                    <View style={{ width: 196, flexShrink: 0 }}>
                      <Choice
                        id="publish-account"
                        label={t('publishAccountOptional')}
                        value={account()}
                        options={[
                          { value: 'auto', title: t('publishWithoutAccount') },
                          ...(accountList.value() ?? []).map((a) => ({
                            value: authIdentityKey(a),
                            title: (a.displayName || a.userId) + ' · ' + a.authUrl
                          }))
                        ]}
                        onChange={(v) => account.set(v)}
                      />
                    </View>
                    <View
                      class="px-2 gap-2 flex-1 flex-row items-center"
                      style={{
                        minWidth: 0,
                        height: 30,
                        borderWidth: 1,
                        borderRadius: 4,
                        borderColor: token('border')
                      }}
                    >
                      <Caption text={t('publishTarget')} muted lines={1} />
                      <View class="flex-1 items-end" style={{ minWidth: 0 }}>
                        <Text
                          style={{
                            fontSize: 11,
                            fontFamily: 'monospace',
                            userSelect: 'text',
                            numberOfLines: 1,
                            textOverflow: 'ellipsis-start',
                            color: token('foreground')
                          }}
                        >
                          {(remote().trim() || t('serverNotConfigured')) + '/' + name()}
                        </Text>
                      </View>
                    </View>
                  </View>
                </View>
                <View
                  class="gap-2 pt-2 flex-row items-center"
                  style={{ borderTopWidth: 1, borderColor: token('border') }}
                >
                  <View class="flex-1">
                    <Caption text={t('committedContentPublishedUncommittedWorkspace_9d51')} muted />
                  </View>
                  <Action
                    id="config-push"
                    glyph="upload"
                    label={t('pushCurrentBranch')}
                    disabled={!valid() || changed() || !branch() || !!desk.busy()}
                    onPress={() => void desk.executeDirect('lore_push', { repositoryPath, branch: branch() })}
                  />
                  <Action
                    id="config-publish"
                    glyph="cloud-cog"
                    label={t('createRemoteAndPush')}
                    primary
                    disabled={!publishable()}
                    onPress={() => {
                      const selected = publisher()
                      desk.confirmSettings({
                        kind: 'confirm',
                        action: {
                          command: 'lore_repository_publish',
                          args: {
                            repositoryPath,
                            repositoryName: name().trim(),
                            description: description(),
                            identity: identity(),
                            defaultIdentity: desk.options().identity,
                            serverUrl: remote().trim(),
                            branch: branch(),
                            userId: selected?.userId ?? null
                          }
                        },
                        impact: 'publishImpact',
                        root: repositoryPath,
                        publishBinding: selected ? { authUrl: selected.authUrl, userId: selected.userId } : undefined,
                        returnTool: desk.toolIndex()
                      })
                    }}
                  />
                </View>
              </Box>
              <If when={savedRemote()}>
                <Box title={t('renameRemoteRepository')} icon="pencil">
                  <Caption text={t('renameRemoteRepositoryHint')} muted />
                  <View class="gap-2 flex-row items-center">
                    <View class="flex-1">
                      <FieldInput
                        id="rename-target"
                        label={t('newRemoteRepositoryName')}
                        value={renamed()}
                        set={(v) => renamed.set(v)}
                      />
                    </View>
                    <Action
                      id="rename-remote"
                      label={t('renameRemoteRepository')}
                      disabled={!validRemoteRepoName(renamed()) || changed()}
                      onPress={() =>
                        void desk.execute('lore_repository_rename', { repositoryPath, newName: renamed().trim() })
                      }
                    />
                  </View>
                </Box>
              </If>
            </View>
          )
        }}
      </If>
    </View>
  )
}

/** 规则、修订和预览使用同一快照，输入变化或跨修订时旧结果永远不能触发应用。 */
export function ViewRules(p: { ui: UI }) {
  const { desk, t, gateway, state } = p.ui
  const root = desk.root()
  const view = useRead(
    () => root,
    async (repositoryPath) =>
      (await gateway.call('lore_repository_view_get', { repositoryPath })).value as RepositoryView
  )
  const read = repositoryQuery(p.ui)
  const draft = signal<string | null>(null)
  const content = () => draft() ?? view.value()?.content ?? ''
  const revision = () => state().workspace?.head ?? ''
  const preview = computed(() => read.response()?.result.value as RepositoryViewPreview | undefined)
  const dirty = () => !!desk.status()?.changes.length || !!desk.status()?.stagedRevision || !!desk.status()?.conflict
  const enabled = () =>
    !!view.value() &&
    !!desk.status() &&
    !dirty() &&
    preview()?.valid === true &&
    preview()?.revision === revision() &&
    content() !== view.value()?.content
  const args = () => ({ repositoryPath: root, revision: revision(), content: content() })
  return (
    <View class="gap-3">
      <SectionTitle
        title={t('selectiveSyncView')}
        description={t('repositoryViewLocalInstanceHint')}
        icon="sliders-horizontal"
        trailing={() => (
          <View style={{ maxWidth: 250 }}>
            <Caption mono muted text={view.value()?.path ?? ''} lines={1} />
          </View>
        )}
      />
      <Box>
        <Caption strong text={t('repositoryViewRuleHelpTitle')} />
        <Caption text={t('repositoryViewRuleHelp')} muted />
      </Box>
      <Caption text={t('repositoryViewRules')} />
      <FieldInput
        id="view-rules"
        mono
        multi
        height={242}
        label={t('repositoryViewRules')}
        disabled={!view.value()}
        placeholder={p.ui.word('viewExample')}
        value={content()}
        set={(v) => {
          draft.set(v)
          read.clear()
        }}
      />
      <If when={read.error() || view.error()}>
        <Problem ui={p.ui} code={read.error() || view.error()} />
      </If>
      <View class="gap-2 flex-row items-center">
        <View class="flex-1">
          <Caption
            muted
            text={
              dirty()
                ? p.ui.word('viewDirty')
                : t(
                    content() === view.value()?.content
                      ? 'repositoryViewNoUnsavedChanges'
                      : preview()?.valid
                        ? 'repositoryViewPreviewCurrent'
                        : 'repositoryViewPreviewRequired'
                  )
            }
          />
        </View>
        <Action
          id="preview-view"
          glyph="file-search"
          label={t('previewImpact')}
          disabled={!view.value() || !revision() || read.loading()}
          onPress={() => void read.read('lore_repository_view_preview', args())}
        />
        <Action
          id="apply-view"
          glyph="save"
          label={t('applyView')}
          primary
          disabled={!enabled()}
          onPress={() => {
            if (enabled()) void desk.execute('lore_repository_view_apply', args())
          }}
        />
      </View>
      <If when={!preview() && (view.value()?.diagnostics?.length ?? 0) > 0}>
        <View class="gap-1">
          <Each of={view.value()?.diagnostics ?? []} key="index">
            {(diag) => (
              <View
                class="px-2 py-1 flex-row items-center"
                style={{
                  gap: 8,
                  borderRadius: 3,
                  borderWidth: 1,
                  borderColor: token(diag().severity === 'error' ? 'destructive' : 'alert'),
                  backgroundColor: token(diag().severity === 'error' ? 'red' : 'orange')
                }}
              >
                <Text
                  style={{
                    fontSize: 10,
                    fontFamily: 'monospace',
                    color: token(diag().severity === 'error' ? 'destructive' : 'alert')
                  }}
                >
                  {diag().line > 0 ? p.ui.fmt('status.lineNumber', { line: diag().line }) : t('view')}
                </Text>
                <Text
                  style={{
                    fontSize: 11,
                    flex: 1,
                    color: token(diag().severity === 'error' ? 'destructive' : 'alert')
                  }}
                >
                  {t(diag().code)}
                </Text>
              </View>
            )}
          </Each>
        </View>
      </If>
      <If when={preview()}>
        {(data) => (
          <Box title={t('repositoryViewImpactPreview')}>
            <View class="gap-3 flex-row" style={{ flexWrap: 'wrap' }}>
              <Caption text={t('includedFiles') + ' · ' + data().includedFiles} />
              <Caption text={t('filesToMaterialize') + ' · ' + data().materializeFiles} />
              <Caption text={t('filesToDematerialize') + ' · ' + data().dematerializeFiles} />
              <Caption text={formatBytes(data().includedBytes ?? data().materializeBytes)} />
            </View>
            <If when={(data().diagnostics?.length ?? 0) > 0}>
              <View class="gap-1">
                <Each of={data().diagnostics ?? []} key="index">
                  {(diag) => (
                    <View
                      class="px-2 py-1 flex-row items-center"
                      style={{
                        gap: 8,
                        borderRadius: 3,
                        borderWidth: 1,
                        borderColor: token(diag().severity === 'error' ? 'destructive' : 'alert'),
                        backgroundColor: token(diag().severity === 'error' ? 'red' : 'orange')
                      }}
                    >
                      <Text
                        style={{
                          fontSize: 10,
                          fontFamily: 'monospace',
                          color: token(diag().severity === 'error' ? 'destructive' : 'alert')
                        }}
                      >
                        {diag().line > 0 ? p.ui.fmt('status.lineNumber', { line: diag().line }) : t('view')}
                      </Text>
                      <Text
                        style={{
                          fontSize: 11,
                          flex: 1,
                          color: token(diag().severity === 'error' ? 'destructive' : 'alert')
                        }}
                      >
                        {t(diag().code)}
                      </Text>
                    </View>
                  )}
                </Each>
              </View>
            </If>
            <If when={!data().valid && !(data().diagnostics?.length ?? 0)}>
              <Problem ui={p.ui} />
            </If>
            <If when={data().impactFiles.length === 0 && data().valid}>
              <Caption text={t('repositoryViewNoMaterializationChanges')} muted />
            </If>
            <Each of={data().impactFiles} key="index">
              {(item) => (
                <View class="gap-2 py-0.5 flex-row items-center">
                  <Text
                    style={{
                      fontSize: 10,
                      fontWeight: '600',
                      color: token(item().action === 'materialize' ? 'plusInk' : 'minusInk')
                    }}
                  >
                    {t(item().action)}
                  </Text>
                  <Text class="text-xs text-foreground flex-1" style={{ numberOfLines: 1 }}>
                    {item().path}
                  </Text>
                  <If when={item().size != null}>
                    <Text class="text-muted-foreground text-[10px]">{formatBytes(item().size)}</Text>
                  </If>
                </View>
              )}
            </Each>
          </Box>
        )}
      </If>
    </View>
  )
}
