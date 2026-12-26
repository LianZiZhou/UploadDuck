/** Check box tree of the overwrite and synchronisation prompts. A folder without its parent in the list is a root. */
import type { TransferPromptItem } from '../../../core/contracts/index.ts'

/** Warning on the first item when there are more files than the engine sends. It is about the list, not about that item. */
export const INCOMPLETE = 'Not all files are shown. The action applies to the others as well.'

export interface PromptTree {
  items: Map<string, TransferPromptItem>
  children: Map<string | undefined, TransferPromptItem[]>
}
export interface PromptRow { item: TransferPromptItem; level: number }

export function buildTree(list: TransferPromptItem[]): PromptTree {
  const items = new Map(list.map(i => [i.id, i]))
  const children: PromptTree['children'] = new Map()
  for (const item of list) {
    const parent = item.parentId !== undefined && items.has(item.parentId) ? item.parentId : undefined
    const siblings = children.get(parent)
    if (siblings) siblings.push(item)
    else children.set(parent, [item])
  }
  return { items, children }
}

export function visibleRows(tree: PromptTree, collapsed: ReadonlySet<string>): PromptRow[] {
  const rows: PromptRow[] = []
  const walk = (parent: string | undefined, level: number) => {
    for (const item of tree.children.get(parent) ?? []) {
      rows.push({ item, level })
      if (!collapsed.has(item.id)) walk(item.id, level + 1)
    }
  }
  walk(undefined, 0)
  return rows
}

/** Changes one item with everything below it. Including an item includes its parent folders as well. */
export function setIncluded(tree: PromptTree, excluded: ReadonlySet<string>, id: string, included: boolean): Set<string> {
  const next = new Set(excluded)
  const pending = [id]
  for (let current = pending.pop(); current !== undefined; current = pending.pop()) {
    if (included) next.delete(current)
    else next.add(current)
    for (const child of tree.children.get(current) ?? []) pending.push(child.id)
  }
  if (included) for (const parent of ancestors(tree, id)) next.delete(parent)
  return next
}

/** Included folders with excluded contents; shown with a grayed check. */
export function partialFolders(tree: PromptTree, excluded: ReadonlySet<string>): Set<string> {
  const partial = new Set<string>()
  for (const id of excluded) {
    for (const parent of ancestors(tree, id)) {
      if (partial.has(parent)) break
      if (!excluded.has(parent)) partial.add(parent)
    }
  }
  return partial
}

function* ancestors(tree: PromptTree, id: string): Generator<string> {
  for (let parent = tree.items.get(id)?.parentId; parent !== undefined; parent = tree.items.get(parent)?.parentId) {
    if (tree.items.has(parent)) yield parent
  }
}
