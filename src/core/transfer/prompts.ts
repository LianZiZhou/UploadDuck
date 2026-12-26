import type { TransferPromptItem } from '../contracts/index.ts'
import { lookUp } from './conflicts.ts'
import type { Facts, Unit } from './model.ts'
import { parentId } from './model.ts'
import { Progress } from './progress.ts'
import type { Run } from './run.ts'
import { walk } from './walk.ts'

/** Files shown in the overwrite prompt at most. The chosen action applies to all files anyway. */
const LIMIT = 2000

const side = (f: Facts) => ({ ...(f.size !== undefined && { size: f.size }), ...(f.modified !== undefined && { modified: f.modified }) })

function itemOf(unit: Unit, existing: Facts | null): TransferPromptItem {
  const upload = unit.way === 'up', parent = parentId(unit.id)
  const { size } = unit.source
  const warning = !existing || unit.folder ? undefined : size === 0 ? 'The file is empty' : size !== existing.size ? 'The size differs from the existing file' : undefined
  // For copies `local` describes the existing file on the target server.
  const source = side(unit.source), target = existing && side(existing)
  return {
    id: unit.id, ...(parent !== undefined && { parentId: parent }), name: unit.id.slice(unit.id.lastIndexOf('/') + 1), folder: unit.folder,
    ...(upload ? { local: source, ...(target && { remote: target }) } : { remote: source, ...(target && { local: target }) }),
    create: !existing, ...(warning && { warning }),
  }
}

export interface Overview { items: TransferPromptItem[]; conflicts: boolean }

/** Compares the selected items with their targets, level by level, looking only into folders that exist on both sides. */
export async function overview(run: Run, roots: Unit[], names: string[]): Promise<Overview> {
  const items: TransferPromptItem[] = []
  let conflicts = false
  // Skipped links are counted when the folder is listed for the transfer.
  const quiet: Run = { ...run, progress: new Progress(), report: () => undefined }
  const add = async (unit: Unit, name?: string): Promise<boolean> => {
    const existing = await lookUp(run, unit)
    items.push({ ...itemOf(unit, existing), ...(name !== undefined && { name }) })
    if (existing && (!unit.folder || !existing.folder)) conflicts = true
    return unit.folder && unit.link === undefined && !!existing?.folder
  }
  let level: Unit[] = []
  for (const [i, unit] of roots.entries()) if (await add(unit, names[i])) level.push(unit)
  while (level.length && items.length < LIMIT) {
    const next: Unit[] = []
    for (const folder of level) {
      const children: Unit[] = []
      let more = false
      await walk(quiet, folder, unit => { if (items.length + children.length < LIMIT) children.push(unit); else more = true })
      for (const unit of children) if (await add(unit)) next.push(unit)
      if (more) return { items, conflicts: true }
    }
    level = next
  }
  return { items, conflicts: conflicts || level.length > 0 }
}
