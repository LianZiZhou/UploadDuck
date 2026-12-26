import type { TransferPromptItem } from '../contracts/index.ts'
import { isOwn, lookUp } from './conflicts.ts'
import type { Unit } from './model.ts'
import { journalKey, promptItem } from './model.ts'
import { Progress } from './progress.ts'
import type { Run } from './run.ts'
import { walk } from './walk.ts'

/** Files shown in the overwrite prompt at most. The chosen action applies to all files anyway. */
const LIMIT = 2000

export interface Overview { items: TransferPromptItem[]; conflicts: boolean }

/** Compares the selected items with their targets, level by level, looking only into folders that exist on both sides. */
export async function overview(run: Run, roots: Unit[], names: string[]): Promise<Overview> {
  const items: TransferPromptItem[] = []
  let conflicts = false
  // Skipped links are counted when the folder is listed for the transfer.
  const quiet: Run = { ...run, progress: new Progress(), report: () => undefined }
  const add = async (unit: Unit, name?: string): Promise<boolean> => {
    const existing = await lookUp(run, unit)
    // Nobody has to decide about what an earlier run of this transfer has stored.
    if (existing && (run.journal.has(journalKey(unit)) || (!unit.folder && isOwn(run, unit)))) return false
    items.push(promptItem(unit, existing, name))
    if (existing && (!unit.folder || !existing.folder)) conflicts = true
    return unit.folder && unit.link === undefined && !!existing?.folder
  }
  const incomplete = (): Overview => {
    // More important than what is to be said about the first file.
    if (items[0]) items[0] = { ...items[0], warning: 'Not all files are shown. The action applies to the others as well.' }
    return { items, conflicts: true }
  }
  let level: Unit[] = []
  for (const [i, unit] of roots.entries()) if (await add(unit, names[i])) level.push(unit)
  while (level.length) {
    if (items.length >= LIMIT) return incomplete()
    const next: Unit[] = []
    for (const folder of level) {
      const children: Unit[] = []
      let more = false
      await walk(quiet, folder, unit => { if (items.length + children.length < LIMIT) children.push(unit); else more = true })
      for (const unit of children) if (await add(unit)) next.push(unit)
      if (more) return incomplete()
    }
    level = next
  }
  return { items, conflicts }
}
