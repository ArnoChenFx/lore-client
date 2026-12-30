import { View, Text, Scroll, computed, signal, token } from 'nsh'
import { FileDialog } from 'nsh/desktop'

import {
  addTool,
  patchTool,
  removeTool,
  toolInputError,
  toolsFor,
  type ToolMode
} from '../features/native-reader/externalTools'
import { isExternalToolConfigured, externalToolPreset } from '../shared/portable'
import type { ExternalDiffToolPreference } from '../types'
import { FieldInput } from '../ui/controls'
import { Icon } from '../ui/Surface'
import { Action, Hint, type UI } from '../ui/ui'
import { Caption, Choice, SectionDivider, SettingSection } from './Shared'

const kinds = ['vscode', 'cursor', 'beyondCompare', 'p4merge', 'meld', 'custom'] as const

/** 工具的选择与主工具互相独立。只在选中不同的稳定 ID 时重建输入控件，
 * 输入名称或参数不会改变正在编辑的位置，也不会覆盖另一组的选项。 */
function ToolGroup(p: { ui: UI; mode: ToolMode }) {
  const { t, desk } = p.ui
  const mode = p.mode
  const merge = mode === 'merge'
  const group = computed(() => toolsFor(desk.options(), mode))
  const selectedId = signal('')
  const current = computed(() => group().find((item) => item.id === selectedId()) ?? group()[0])
  const available = computed(() => new Set(desk.detectedTools().map((item) => item.toolId)))
  const failed = signal(false)
  const invalid = signal<ReturnType<typeof toolInputError>>(null)
  function select(id: string) {
    failed.set(false)
    invalid.set(null)
    selectedId.set(id)
  }
  const labels = computed(() =>
    kinds.map((kind) => ({
      value: kind,
      title: kind === 'custom' ? t('customExternalDiffTool') : externalToolPreset(mode, kind).name
    }))
  )
  function save(next: ExternalDiffToolPreference[], detect = true) {
    // 用空数组表达用户已移除所有工具，不会在下次启动时重新补齐内置预设。
    desk.save(merge ? { externalMergeTools: next, mergeTool: '' } : { externalDiffTools: next, diffTool: '' })
    if (detect) desk.detectTools(300)
  }
  function edit(
    id: string,
    patch: Partial<Pick<ExternalDiffToolPreference, 'name' | 'executable' | 'arguments' | 'primary'>>
  ) {
    const old = group().find((item) => item.id === id)
    if (!old) return
    // 超限的输入不写进共享偏好，否则后续无关的主题或布局保存也会被 Rust 拒绝。
    const warning = toolInputError(patch)
    invalid.set(warning)
    if (warning) return
    const next = patchTool(group(), id, patch)
    const enabled = isExternalToolConfigured(old, mode) !== isExternalToolConfigured({ ...old, ...patch }, mode)
    save(next, patch.executable !== undefined || enabled)
  }
  function add(value: string) {
    const kind = kinds.find((item) => item === value)
    if (!kind || group().length >= 32) return
    const next = addTool(group(), mode, kind)
    save(next)
    select(next[next.length - 1].id)
  }
  function remove(id: string) {
    const next = removeTool(group(), id)
    save(next)
    select(next[0]?.id ?? '')
  }
  async function pick(id: string) {
    failed.set(false)
    try {
      const path = await FileDialog.openFile({ title: t('externalDiffExecutable') })
      if (path && group().some((item) => item.id === id)) edit(id, { executable: path })
    } catch {
      failed.set(true)
    }
  }
  return (
    <View testID={'group-' + mode}>
      <SettingSection
        title={t(merge ? 'externalMergeTools' : 'externalDiffTools')}
        description={t(merge ? 'externalMergeToolDescription' : 'externalDiffToolDescription')}
      >
        <View class="flex-row" style={{ gap: 16 }}>
          <View style={{ width: 172, gap: 8, flexShrink: 0 }}>
            <If when={group().length}>
              <Scroll style={{ maxHeight: 285 }} contentStyle={{ gap: 8 }}>
                <Each of={group()} key={(item) => item.id}>
                  {(tool) => (
                    <View
                      role="button"
                      focusable
                      testID={'select-' + tool().id}
                      accessibilityLabel={tool().name || t('unnamedExternalTool')}
                      accessibilityState={{ selected: current()?.id === tool().id }}
                      tooltip={<Hint text={tool().executable || t('externalToolConfigurationIncomplete')} />}
                      style={{
                        height: 44,
                        borderRadius: 5,
                        borderWidth: 1,
                        paddingHorizontal: 10,
                        justifyContent: 'center',
                        borderColor: token(current()?.id === tool().id ? 'brandBorder' : 'border'),
                        backgroundColor: token(current()?.id === tool().id ? 'brandSurface' : 'panel')
                      }}
                      hoverStyle={{ backgroundColor: token(current()?.id === tool().id ? 'brandSurface' : 'hover') }}
                      focusVisibleStyle={{ borderColor: token('focus') }}
                      onPress={() => select(tool().id)}
                    >
                      <Text class="text-foreground" style={{ fontSize: 12, fontWeight: '600', numberOfLines: 1 }}>
                        {tool().name || t('unnamedExternalTool')}
                      </Text>
                      <Text style={{ fontSize: 10, color: token('muted-foreground'), numberOfLines: 1 }}>
                        {(tool().primary ? t('primaryExternalTool') + ' · ' : '') +
                          (desk.detecting()
                            ? t('checking')
                            : desk.detectionError()
                              ? p.ui.word('unavailable')
                              : t(available().has(tool().id) ? 'externalToolAvailable' : 'externalToolUnavailable'))}
                      </Text>
                    </View>
                  )}
                </Each>
              </Scroll>
            </If>
            <Choice
              id={'add-' + mode}
              label={t('addExternalTool')}
              options={labels()}
              disabled={group().length >= 32}
              value={null}
              onChange={add}
            />
          </View>
          <Each of={current() ? [current().id] : []} key={(id) => id}>
            {(id) => (
              <View
                class="flex-1"
                style={{
                  gap: 10,
                  minWidth: 0,
                  borderLeftWidth: 1,
                  borderColor: token('lineSoft'),
                  paddingLeft: 16
                }}
              >
                <View style={{ gap: 5 }}>
                  <Caption text={t('externalDiffToolName')} />
                  <FieldInput
                    id={mode + '-name'}
                    label={t('externalDiffToolName')}
                    placeholder=""
                    maxLength={128}
                    height={30}
                    mono
                    value={current()?.name ?? ''}
                    set={(v) => edit(id(), { name: v })}
                  />
                </View>
                <View style={{ gap: 5 }}>
                  <Caption text={t('externalDiffExecutable')} />
                  <View class="gap-2 flex-row items-center">
                    <View class="flex-1" style={{ minWidth: 0 }}>
                      <FieldInput
                        id={mode + '-executable'}
                        label={t('externalDiffExecutable')}
                        placeholder=""
                        maxLength={4096}
                        height={30}
                        mono
                        value={current()?.executable ?? ''}
                        set={(v) => edit(id(), { executable: v })}
                      />
                    </View>
                    <Action
                      id={mode + '-choose'}
                      glyph="folder-open"
                      label={t('choose')}
                      onPress={() => void pick(id())}
                    />
                  </View>
                  <Caption text={t('externalToolPathHint')} muted />
                </View>
                <View style={{ gap: 5 }}>
                  <Caption text={t('externalDiffArgumentTemplate')} />
                  <FieldInput
                    id={mode + '-arguments'}
                    label={t('externalDiffArgumentTemplate')}
                    placeholder=""
                    multi
                    height={merge ? 108 : 94}
                    mono
                    value={current()?.arguments.join('\n') ?? ''}
                    set={(v) => {
                      const args = v.replaceAll('\r', '').split('\n')
                      edit(id(), { arguments: args })
                    }}
                  />
                  <If when={!merge}>
                    <Caption text={t('externalDiffArgumentTemplateHint')} muted />
                  </If>
                  <Caption text={t(merge ? 'externalMergePlaceholderHint' : 'externalDiffPlaceholderHint')} muted />
                </View>
                <SectionDivider />
                <View class="gap-2 flex-row items-center justify-end">
                  <Action
                    id={'primary-' + mode}
                    label={t('setPrimaryExternalTool')}
                    disabled={!!current()?.primary}
                    onPress={() => edit(id(), { primary: true })}
                  />
                  <Action id={'remove-' + mode} label={t('removeExternalTool')} onPress={() => remove(id())} />
                </View>
                <If when={current() && !isExternalToolConfigured(current(), mode)}>
                  <View
                    testID={mode + '-incomplete'}
                    class="gap-2 p-2.5 flex-row items-center"
                    style={{
                      borderWidth: 1,
                      borderColor: token('alert'),
                      borderRadius: 4,
                      backgroundColor: token('orange')
                    }}
                  >
                    <Icon name="triangle-alert" size={14} tone="alert" />
                    <Text style={{ flex: 1, fontSize: 11, color: token('alert') }}>
                      {t('externalToolConfigurationIncomplete')}
                    </Text>
                  </View>
                </If>
                <If when={invalid()}>
                  {(reason) => (
                    <Text testID={mode + '-input-error'} style={{ fontSize: 12, color: token('alert') }}>
                      {p.ui.word(reason())}
                    </Text>
                  )}
                </If>
                <If when={failed()}>
                  <Caption text={t('nativeChooseFailed')} />
                </If>
              </View>
            )}
          </Each>
        </View>
      </SettingSection>
    </View>
  )
}

export function Integrations(p: { ui: UI }) {
  return (
    <View style={{ gap: 24 }}>
      <ToolGroup ui={p.ui} mode="merge" />
      <ToolGroup ui={p.ui} mode="diff" />
      <View class="flex-row justify-end">
        <Action
          id="detect-tools"
          glyph="refresh-cw"
          label={p.ui.command('lore_detect_external_tools')}
          disabled={p.ui.desk.detecting()}
          onPress={() => p.ui.desk.detectTools()}
        />
      </View>
    </View>
  )
}
