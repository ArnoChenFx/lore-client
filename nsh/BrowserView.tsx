import { List, Text, View, computed, signal, token } from 'nsh'
import { ResizablePanel, ResizablePanelGroup } from 'nsh/base'

import { binaryPreviewKind, formatBytes } from '../src/shared/portable'
import type { WorkspaceDirectoryEntry } from '../src/types'
import { FieldInput } from './controls'
import { AssetComparison, useRead } from './Preview'
import { Action, Hint, Note, type UI } from './ui'

/** 每次只列出一个实际目录。名称和分隔符严格沿用 Rust 校验后的返回值。 */
export function BrowserView(p: { ui: UI }) {
  const ui = p.ui
  const { desk, word, command, gateway } = ui
  const folder = signal(''),
    filter = signal(''),
    picked = signal<WorkspaceDirectoryEntry | null>(null)
  const listing = useRead(
    () => JSON.stringify([desk.root(), folder(), desk.epoch()]),
    () => gateway.directory(desk.root(), folder())
  )
  const items = computed(
    () => listing.value()?.filter((e) => e.name.toLowerCase().includes(filter().trim().toLowerCase())) ?? []
  )
  const selected = computed(() => items().find((e) => e.path === picked()?.path) ?? null)
  const path = () => selected()?.path ?? ''
  function visit(next: string) {
    filter.set('')
    picked.set(null)
    folder.set(next)
  }
  function activate(file: WorkspaceDirectoryEntry) {
    if (file.kind === 'directory') {
      visit(file.path)
      return
    }
    void desk.execute('lore_open_workspace_file', { repositoryPath: desk.root(), relativePath: file.path })
  }
  const isAsset = () => !!binaryPreviewKind(path()) && (desk.options().binaryDiff || !/[.](csv|svg)$/i.test(path()))
  const text = useRead(
    () => (selected()?.kind === 'file' && !isAsset() ? JSON.stringify([path(), desk.root(), desk.epoch()]) : null),
    () => gateway.content(desk.root(), path())
  )
  const lines = computed(() => text.value()?.split(/\r?\n/) ?? [])
  function showMenu(file: WorkspaceDirectoryEntry) {
    picked.set(file)
    desk.context({ path: file.path })
  }
  return (
    <ResizablePanelGroup
      style={{ flex: 1 }}
      handleThumbStyle={{ display: 'none' }}
      handleAccessibilityLabel={ui.t('resizeTheInspector')}
    >
      <ResizablePanel
        minSize={240}
        size={desk.options().browserWidth}
        fixed
        onResize={(e) => desk.resize({ browserWidth: e.size })}
      >
        <View class="border-border flex-1 border-r">
          <View class="gap-1 px-2 py-2 flex-row items-center">
            <Action id="root" label="⌂" hint={word('root')} onPress={() => visit('')} />
            <Action
              id="up"
              label="↑"
              hint={word('up')}
              disabled={!folder()}
              onPress={() => visit(folder().split('/').slice(0, -1).join('/'))}
            />
            <Text class="text-foreground text-sm" style={{ flex: 1, numberOfLines: 1, textOverflow: 'ellipsis-start' }}>
              {folder() || word('root')}
            </Text>
          </View>
          <View class="px-2 py-1">
            <FieldInput
              id="browse-filter"
              label={ui.t('filterLoadedWorkspaceFiles')}
              value={filter()}
              set={(s) => filter.set(s)}
            />
          </View>
          <If when={listing.loading()}>
            <Note text={word('loading')} />
          </If>
          <If when={listing.error()}>
            <Note text={word('unavailable')} />
          </If>
          <If when={!items().length && !listing.loading() && !listing.error()}>
            <Note text={word('empty')} />
          </If>
          <List
            testID="directory-rows"
            each={items()}
            keyExtractor={(item) => item.path}
            style={{ flex: 1 }}
            estimatedItemSize={32}
            focusable
            onKeyDown={(e) => {
              const i = items().findIndex((item) => item.path === path())
              const next =
                e.key === 'ArrowDown'
                  ? i + 1
                  : e.key === 'ArrowUp'
                    ? i - 1
                    : e.key === 'Home'
                      ? 0
                      : e.key === 'End'
                        ? items().length - 1
                        : -1
              if (items()[next]) picked.set(items()[next])
              if (e.key === 'Enter' && selected()) activate(selected()!)
            }}
          >
            {(entry) => (
              <View
                class="gap-2 px-3 flex-row items-center"
                testID={'entry-' + entry().path}
                role="button"
                accessibilityLabel={entry().name}
                tooltip={<Hint text={entry().path} />}
                onPress={(e) => {
                  picked.set(entry())
                  if (e.clickCount === 2 || e.clickCount === 0) activate(entry())
                }}
                onContextMenu={() => showMenu(entry())}
                style={{
                  height: 32,
                  backgroundColor: token(selected()?.path === entry().path ? 'accent' : 'background')
                }}
                hoverStyle={{ backgroundColor: token('hover') }}
              >
                <Text class="text-muted-foreground text-xs" style={{ width: 12 }}>
                  {entry().kind === 'directory' ? '▸' : '·'}
                </Text>
                <Text
                  class="text-foreground"
                  style={{ flex: 1, fontSize: 13, numberOfLines: 1, textOverflow: 'ellipsis' }}
                >
                  {entry().name}
                </Text>
                <Text class="text-muted-foreground text-xs">
                  {entry().kind === 'directory' ? word('directory') : formatBytes(entry().size)}
                </Text>
              </View>
            )}
          </List>
        </View>
      </ResizablePanel>
      <ResizablePanel minSize={340}>
        <View class="gap-2 border-border px-3 flex-row items-center border-b" style={{ height: 44 }}>
          <Text class="text-foreground text-sm" style={{ flex: 1, numberOfLines: 1 }}>
            {path() || folder() || word('root')}
          </Text>
          <If when={desk.status()?.changes.some((file) => file.id === path())}>
            <Action
              id="show-change"
              label={word('openChangedFile')}
              onPress={() => {
                desk.fileFocus.set(path())
                desk.activate('changes')
              }}
            />
          </If>
          <Action
            id="show-folder"
            label={command('lore_open_workspace')}
            onPress={() => void desk.execute('lore_open_workspace', { repositoryPath: desk.root() })}
          />
          <If when={selected()}>
            {(file) => <Action id="file-menu" label={word('actions')} onPress={() => showMenu(file())} />}
          </If>
        </View>
        <If when={!selected()}>
          <Note text={ui.t('nativeSelectFile')} />
        </If>
        <If when={selected()?.kind === 'directory'}>
          <View class="flex-1 items-center justify-center">
            <Action id="enter-folder" label={word('openHere')} onPress={() => visit(path())} />
          </View>
        </If>
        <If when={selected()?.kind === 'file'}>
          <If
            when={isAsset() || text.error()}
            else={
              <View class="flex-1">
                <If when={text.loading()}>
                  <Note text={word('loading')} />
                </If>
                <List each={lines()} estimatedItemSize={21} style={{ flex: 1 }}>
                  {(line, index) => (
                    <View class="gap-2 px-3 flex-row" style={{ minHeight: 21 }}>
                      <Text style={{ width: 46, textAlign: 'right', color: token('muted-foreground'), fontSize: 12 }}>
                        {index() + 1}
                      </Text>
                      <Text
                        style={{
                          flex: 1,
                          userSelect: 'text',
                          fontFamily: 'monospace',
                          fontSize: 13,
                          lineHeight: 21,
                          color: token('foreground')
                        }}
                      >
                        {line()}
                      </Text>
                    </View>
                  )}
                </List>
              </View>
            }
          >
            <AssetComparison ui={ui} after={{ path: path() }} standalone />
          </If>
        </If>
      </ResizablePanel>
    </ResizablePanelGroup>
  )
}
