import { randomUUID } from 'node:crypto'
import type { PromptKind, PromptQuestion, Prompts } from '../core/auth/prompts.ts'
import { BackendError } from '../core/errors.ts'
import type { BrowserId, PromptAnswers, PromptRequest } from '../shared/api.ts'
import type { Client, Hub } from './hub.ts'

interface Pending { request: PromptRequest; /** Whoever asked withdraws the question. */ controlled: boolean; finish(answer: { value: unknown } | undefined): void }

/** Shows questions in exactly one window and waits for the answer. */
export class PromptBroker {
  readonly #hub: Hub
  readonly #pending = new Map<string, Pending>()
  #closed = false

  constructor(hub: Hub) { this.#hub = hub }

  /**
   * Questions of one browser window. They move to the transfers window when it is not open anymore.
   * `scope` withdraws all of them, for those who ask without a signal of their own.
   */
  for(browser?: BrowserId, scope?: AbortSignal): Prompts {
    return {
      ask: (question, signal) => this.#ask(browser !== undefined && this.#hub.expects(browser) ? browser : undefined, question, signal !== undefined, scope && signal ? AbortSignal.any([scope, signal]) : scope ?? signal),
    }
  }

  #ask<K extends PromptKind>(browserId: BrowserId | undefined, question: PromptQuestion<K>, controlled: boolean, signal?: AbortSignal): Promise<PromptAnswers[K]> {
    return new Promise((resolve, reject) => {
      if (this.#closed || signal?.aborted) return reject(new BackendError('canceled'))
      const request = { ...question, id: randomUUID(), ...(browserId !== undefined && { browserId }) } as unknown as PromptRequest
      const onAbort = () => this.#finish(request.id, undefined)
      signal?.addEventListener('abort', onAbort, { once: true })
      this.#pending.set(request.id, {
        request, controlled,
        finish: answer => {
          signal?.removeEventListener('abort', onAbort)
          if (answer) resolve(answer.value as PromptAnswers[K]); else reject(new BackendError('canceled'))
        },
      })
      this.#hub.emit('prompt', request, this.#target(request))
    })
  }

  /** The browser window, else the transfers window, else the main process, which then opens the transfers window. */
  #target(request: PromptRequest): (client: Client) => boolean {
    const { browserId } = request
    if (browserId !== undefined) return c => c.id === browserId
    const kind = this.#hub.hasKind('transfers') ? 'transfers' : 'main'
    return c => c.kind === kind
  }

  /** The first answer counts; later ones are ignored. */
  respond(id: string, answer: unknown): void { this.#finish(id, { value: answer }) }

  #finish(id: string, answer: { value: unknown } | undefined): void {
    const pending = this.#pending.get(id)
    if (!pending) return
    this.#pending.delete(id)
    this.#hub.emit('prompt.closed', { id })
    pending.finish(answer)
  }

  pending(browser?: BrowserId): PromptRequest[] {
    return [...this.#pending.values()].map(p => p.request).filter(r => r.browserId === browser)
  }

  /** Withdraws the questions of a browser. `abandoned` leaves those to their owner that have a signal of their own. */
  cancel(browser: BrowserId, abandoned = false): void {
    for (const p of [...this.#pending.values()]) if (p.request.browserId === browser && !(abandoned && p.controlled)) this.#finish(p.request.id, undefined)
  }

  /** Withdraws the questions without a browser after the window that showed them was closed. */
  cancelOwnerless(): void {
    for (const p of [...this.#pending.values()]) if (p.request.browserId === undefined) this.#finish(p.request.id, undefined)
  }

  /** Withdraws everything and refuses further questions. */
  close(): void {
    this.#closed = true
    for (const id of [...this.#pending.keys()]) this.#finish(id, undefined)
  }
}
