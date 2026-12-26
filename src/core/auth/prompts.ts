import type { PromptAnswers, PromptRequest } from '../../shared/api.ts'

export type PromptKind = PromptRequest['kind']
/** A question without its envelope: the asking process adds `id` and `browserId`. */
export type PromptQuestion<K extends PromptKind> = { kind: K } & Omit<Extract<PromptRequest, { kind: K }>, 'id' | 'browserId' | 'kind'>

/** Shows a question to the user. Desktop windows, the command line client and tests bring their own. */
export interface Prompts {
  /**
   * Rejects with `canceled` when `signal` aborts or the window closes; the question is withdrawn then. The `oauth` question is
   * a notice with a cancel button: it stays until it is withdrawn, because the answer arrives through the browser.
   */
  ask<K extends PromptKind>(question: PromptQuestion<K>, signal?: AbortSignal): Promise<PromptAnswers[K]>
}
