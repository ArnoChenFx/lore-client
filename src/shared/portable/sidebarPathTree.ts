import type { Branch, LoreTag } from '../../types'

/**
 * 固定使用英文排序规则，避免切换界面语言或操作系统区域设置后列表顺序漂移。
 * 主比较忽略大小写；当两个名称在英文规则下等价时，再按原始字符稳定区分。
 */
const ENGLISH_NAME_COLLATOR = new Intl.Collator('en-US', {
  sensitivity: 'base'
})

/**
 * 在模块加载时用同一个 `en-US` Collator 为可见 ASCII（32..126）一次性建主权表：
 * 万级文件树排序免去数十万次跨 ICU 边界调用，遇到控制字符或非 ASCII 时回退到 Collator。
 */
const ASCII_PRIMARY_RANK = (() => {
  const table = new Uint8Array(128)
  const chars = Array.from({ length: 95 }, (_, index) => index + 32)
  chars.sort((a, b) => ENGLISH_NAME_COLLATOR.compare(String.fromCharCode(a), String.fromCharCode(b)))
  let rank = 1
  for (let i = 0; i < chars.length; i += 1) {
    if (
      i > 0 &&
      ENGLISH_NAME_COLLATOR.compare(String.fromCharCode(chars[i - 1]), String.fromCharCode(chars[i])) !== 0
    ) {
      rank += 1
    }
    table[chars[i]] = rank
  }
  return table
})()

export function compareEnglishNames(left: string, right: string): number {
  if (left === right) return 0
  const leftLen = left.length
  const rightLen = right.length
  const minLen = leftLen < rightLen ? leftLen : rightLen

  for (let i = 0; i < minLen; i += 1) {
    const lc = left.charCodeAt(i)
    const rc = right.charCodeAt(i)
    if (lc < 32 || lc > 126 || rc < 32 || rc > 126) {
      const primaryOrder = ENGLISH_NAME_COLLATOR.compare(left, right)
      if (primaryOrder !== 0) return primaryOrder
      return left < right ? -1 : 1
    }
    const lr = ASCII_PRIMARY_RANK[lc]
    const rr = ASCII_PRIMARY_RANK[rc]
    if (lr !== rr) return lr - rr
  }

  // 若公共前缀完全等价，检查更长一侧剩余首字符是否超出可见 ASCII；否则按长度即可定主序。
  if (leftLen !== rightLen) {
    const tailCode = leftLen > rightLen ? left.charCodeAt(minLen) : right.charCodeAt(minLen)
    if (tailCode < 32 || tailCode > 126) {
      const primaryOrder = ENGLISH_NAME_COLLATOR.compare(left, right)
      if (primaryOrder !== 0) return primaryOrder
      return left < right ? -1 : 1
    }
    return leftLen - rightLen
  }

  return left < right ? -1 : 1
}

export interface SidebarPathTreeLeaf<T> {
  kind: 'item'
  /** 树行只显示当前层的最后一段；完整名称始终保留在原始 DTO 中。 */
  name: string
  id: string
  item: T
}

export interface SidebarPathTreeFolder<T> {
  kind: 'folder'
  name: string
  /** 从树根开始的稳定完整路径，用于区分不同层级的同名目录。 */
  path: string
  children: SidebarPathTreeNode<T>[]
}

export type SidebarPathTreeNode<T> = SidebarPathTreeFolder<T> | SidebarPathTreeLeaf<T>
export type SidebarBranchTreeNode = SidebarPathTreeNode<Branch>
export type SidebarTagTreeNode = SidebarPathTreeNode<LoreTag>

interface MutablePathFolder<T> {
  name: string
  path: string
  folders: Map<string, MutablePathFolder<T>>
  leaves: SidebarPathTreeLeaf<T>[]
}

function createMutableFolder<T>(name: string, path: string): MutablePathFolder<T> {
  return {
    name,
    path,
    folders: new Map(),
    leaves: []
  }
}

/** 判断斜杠路径是否可安全拆分（无前导/尾随/连续斜杠），免去无谓数组分配。 */
function isSplittableObjectPath(name: string): boolean {
  const len = name.length
  if (len < 3) return false
  if (name.charCodeAt(0) === 47 || name.charCodeAt(len - 1) === 47) return false
  const firstSlash = name.indexOf('/')
  return firstSlash > 0 && !name.includes('//', firstSlash)
}

function finalizeFolder<T>(folder: MutablePathFolder<T>): SidebarPathTreeNode<T>[] {
  const result: SidebarPathTreeNode<T>[] = []
  if (folder.folders.size > 0) {
    const childFolders = Array.from(folder.folders.values())
    childFolders.sort((left, right) => compareEnglishNames(left.name, right.name))
    for (let i = 0; i < childFolders.length; i += 1) {
      const child = childFolders[i]
      result.push({
        kind: 'folder',
        name: child.name,
        path: child.path,
        children: finalizeFolder(child)
      })
    }
  }

  if (folder.leaves.length > 1) {
    folder.leaves.sort((left, right) => {
      const nameOrder = compareEnglishNames(left.name, right.name)
      return nameOrder || compareEnglishNames(left.id, right.id)
    })
  }
  for (let i = 0; i < folder.leaves.length; i += 1) {
    result.push(folder.leaves[i])
  }

  // 文件夹和真实对象分开排序后再拼接，明确保证每一层都是“目录优先”。
  return result
}

/**
 * 将同一 Lore 对象类型下的命名对象投影成纯展示树。
 *
 * 本函数不会复制或改写 DTO；叶子持有原对象引用，因此选择、定位和右键菜单始终消费
 * 精确对象。`feat` 与 `feat/axx` 可以同时存在：前者成为根叶子，后者进入同名目录，
 * 最终由“目录优先”规则稳定排列。
 */
export function buildSidebarPathTree<T>(
  items: T[],
  getName: (item: T) => string,
  getId: (item: T) => string
): SidebarPathTreeNode<T>[] {
  const root = createMutableFolder<T>('', '')

  for (let i = 0; i < items.length; i += 1) {
    const item = items[i]
    const fullName = getName(item)
    if (!isSplittableObjectPath(fullName)) {
      root.leaves.push({
        kind: 'item',
        name: fullName,
        id: getId(item),
        item
      })
      continue
    }

    let parent = root
    let start = 0
    while (true) {
      const slash = fullName.indexOf('/', start)
      if (slash === -1) {
        parent.leaves.push({
          kind: 'item',
          name: fullName.slice(start),
          id: getId(item),
          item
        })
        break
      }
      const segment = fullName.slice(start, slash)
      let folder = parent.folders.get(segment)
      if (!folder) {
        folder = createMutableFolder(segment, fullName.slice(0, slash))
        parent.folders.set(segment, folder)
      }
      parent = folder
      start = slash + 1
    }
  }

  return finalizeFolder(root)
}

/**
 * 按树的可见预序把 DTO 展平：先输出当前层的文件夹内容，再输出当前层叶子。
 * 主视图虽然不绘制目录行，但借此与侧栏保持完全相同的逐层排序语义。
 */
function flattenPathTree<T>(nodes: SidebarPathTreeNode<T>[], result: T[] = []): T[] {
  for (const node of nodes) {
    if (node.kind === 'folder') {
      flattenPathTree(node.children, result)
    } else {
      result.push(node.item)
    }
  }
  return result
}

export function sortPathItemsByEnglishName<T>(
  items: T[],
  getName: (item: T) => string,
  getId: (item: T) => string
): T[] {
  return flattenPathTree(buildSidebarPathTree(items, getName, getId))
}

export function sortBranchesByEnglishName(branches: Branch[]): Branch[] {
  return sortPathItemsByEnglishName(
    branches,
    (branch) => branch.name,
    (branch) => branch.id
  )
}

export function sortTagsByEnglishName(tags: LoreTag[]): LoreTag[] {
  return sortPathItemsByEnglishName(
    tags,
    (tag) => tag.name,
    (tag) => tag.id
  )
}

export function buildSidebarBranchTree(branches: Branch[]): SidebarBranchTreeNode[] {
  return buildSidebarPathTree(
    branches,
    (branch) => branch.name,
    (branch) => branch.id
  )
}

export function buildSidebarTagTree(tags: LoreTag[]): SidebarTagTreeNode[] {
  return buildSidebarPathTree(
    tags,
    (tag) => tag.name,
    (tag) => tag.id
  )
}
