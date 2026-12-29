import type { NativeCalls } from '../../services/lore/nativeCalls'
import { nativeFields, scopedCommands } from '../../services/lore/nativeFields'
import type { ActionSpec, Command } from '../../services/lore/nativeGateway'
import { ReaderError } from '../../services/lore/nativeReader'
import type { NativeReaderWorkspace } from '../../types'

export interface FieldSpec {
  name: string
  kind: 'flag' | 'text' | 'array' | 'number' | 'multiline' | 'directory' | 'file' | 'password'
  optional: boolean
}
const locked = new Set([
  'expectedRevision',
  'expectedWorkspaceRevision',
  'expectedLatest',
  'expectedContent',
  'expectedSession',
  'previousBranch',
  'previousRevision',
  'defaultIdentity',
  'replaceExisting',
  'labels',
  'tool',
  'before',
  'after',
  'tools'
])
const optionalNames = new Set([
  'description',
  'repositoryIdentity',
  'identity',
  'remoteUrl',
  'dependencyTags',
  'dependencyRootFiles',
  'tags',
  'content',
  'relativePath'
])
function isOptionalField(command: Command, name: string, spec: string): boolean {
  if (spec.includes('?')) return true
  if (name === 'message' && (command === 'lore_tag_create' || command === 'lore_tag_update')) return true
  return optionalNames.has(name) && !(name === 'remoteUrl' && command.startsWith('lore_auth_'))
}

export function fieldsFor(command: Command): FieldSpec[] {
  const list: FieldSpec[] = []
  for (const spec of nativeFields[command].split(' ').filter(Boolean)) {
    const name = spec.replace(/[?!#[\]]/g, '')
    if (locked.has(name)) continue
    if (name === 'storeLimits') {
      list.push(
        { name: 'maxCapacity', kind: 'number', optional: true },
        { name: 'maxSizeMib', kind: 'number', optional: true }
      )
      continue
    }
    if (name === 'request') {
      list.push(
        { name: 'mode', kind: 'text', optional: false },
        { name: 'scope', kind: 'text', optional: true },
        { name: 'name', kind: 'text', optional: true },
        { name: 'id', kind: 'text', optional: true }
      )
      continue
    }
    const kind: FieldSpec['kind'] = spec.includes('!')
      ? 'flag'
      : spec.includes('#')
        ? 'number'
        : spec.includes('[]')
          ? 'array'
          : name === 'token'
            ? 'password'
            : ['directoryPath', 'destinationParent', 'parentPath', 'sharedStorePath'].includes(name)
              ? 'directory'
              : name === 'viewPath'
                ? 'file'
                : ['message', 'content', 'description', 'patch'].includes(name)
                  ? 'multiline'
                  : 'text'
    list.push({
      name,
      kind,
      optional: isOptionalField(command, name, spec)
    })
  }
  return list
}

export function formAction(
  command: Command,
  values: Record<string, unknown>,
  workspace: NativeReaderWorkspace | null
): ActionSpec {
  const args: Record<string, unknown> = {}
  if (scopedCommands.has(command)) {
    if (!workspace) throw new ReaderError('reader_unmanaged')
    args.repositoryPath = workspace.root
  }
  const specs = nativeFields[command].split(' ').filter(Boolean)
  for (const spec of specs) {
    const key = spec.replace(/[?!#[\]]/g, '')
    let value = values[key]
    if (key === 'storeLimits') {
      if (!values.maxSizeMib && !values.maxCapacity) continue
      const maxSizeMib = Number(values.maxSizeMib ?? 0),
        maxCapacity = Number(values.maxCapacity ?? 0)
      if (![maxSizeMib, maxCapacity].every((n) => Number.isSafeInteger(n) && n >= 0))
        throw new ReaderError('native_invalid_request')
      value = { maxSizeMib, maxCapacity }
    }
    if (key === 'request') {
      const action = typeof values.mode === 'string' ? values.mode : 'info'
      value =
        action === 'info'
          ? { action, scope: values.scope ?? '' }
          : action === 'create'
            ? { action, name: values.name, id: values.id || null }
            : action === 'rename'
              ? { action, id: values.id, name: values.name }
              : { action, id: values.id }
    }
    if (spec.includes('!')) value = value === true
    if (value == null || value === '') {
      if (spec.includes('?')) continue
      if (isOptionalField(command, key, spec)) value = ''
      else throw new ReaderError('native_invalid_request')
    }
    if (spec.includes('[]') && !Array.isArray(value))
      value = String(value)
        .split(/\r?\n/)
        .filter((v) => v.length > 0)
    if (spec.includes('#')) {
      value = Number(value)
      if (!Number.isSafeInteger(value) || Number(value) < 0) throw new ReaderError('native_invalid_request')
    }
    args[key] = value
  }
  return { command, args: args as NativeCalls[Command] }
}

/** 绝不把登录令牌、手动冲突正文或机器输出复制到确认摘要和操作历史中。 */
export function publicFields(values: Record<string, unknown>) {
  return Object.entries(values).filter(
    ([k, v]) =>
      !['token', 'expectedContent', 'expectedSession', 'content', 'patch', 'tools', 'tool', 'labels'].includes(k) &&
      v !== null &&
      v !== undefined &&
      v !== ''
  )
}
