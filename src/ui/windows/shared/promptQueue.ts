import type { PromptAnswers, PromptRequest } from '../../../shared/api.ts'

export type PromptAnswer = PromptAnswers[keyof PromptAnswers]
export interface PromptQueue {
  add(request: PromptRequest): void
  /** Answered elsewhere or obsolete: removes the dialog without an answer. */
  close(id: string): void
  dispose(): void
}

/** Shows prompts one after the other. `present` resolves with undefined when its signal was aborted. */
export function createPromptQueue(
  present: (request: PromptRequest, dismissed: AbortSignal) => Promise<PromptAnswer | undefined>,
  answer: (id: string, answer: PromptAnswer) => void,
): PromptQueue {
  const seen = new Set<string>()
  const waiting: PromptRequest[] = []
  const open = new Map<string, AbortController>()
  let current: string | undefined

  async function show(request: PromptRequest) {
    const controller = new AbortController()
    open.set(request.id, controller)
    const result = await present(request, controller.signal)
    open.delete(request.id)
    if (result !== undefined && !controller.signal.aborted) answer(request.id, result)
    if (current === request.id) { current = undefined; next() }
  }
  function next() {
    const request = current === undefined ? waiting.shift() : undefined
    if (request) { current = request.id; void show(request) }
  }
  return {
    add(request) {
      if (seen.has(request.id)) return
      seen.add(request.id)
      // The login in the web browser may itself raise prompts (proxy, certificate), so it must not block them.
      if (request.kind === 'oauth') void show(request)
      else { waiting.push(request); next() }
    },
    close(id) {
      seen.add(id)
      const i = waiting.findIndex(r => r.id === id)
      if (i >= 0) waiting.splice(i, 1)
      open.get(id)?.abort()
    },
    dispose() {
      waiting.length = 0
      for (const controller of open.values()) controller.abort()
    },
  }
}
