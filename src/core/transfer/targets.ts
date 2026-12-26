import { Slots } from './slots.ts'

/** Lets transfers that write to the same file wait for each other. Otherwise their data would be mixed. */
export class Targets {
  readonly #open = new Map<string, { slots: Slots; users: number }>()

  /** `waited` tells that another one has written there in the meantime. */
  async use<T>(key: string, signal: AbortSignal, fn: (waited: boolean) => Promise<T>): Promise<T> {
    let target = this.#open.get(key)
    if (!target) this.#open.set(key, target = { slots: new Slots(1), users: 0 })
    const waited = target.users++ > 0
    try { return await target.slots.use(signal, () => fn(waited)) } finally { if (!--target.users) this.#open.delete(key) }
  }
}
