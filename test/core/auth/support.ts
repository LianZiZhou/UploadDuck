import type { CredentialStore, Credentials, Host, Logger, OAuthTokens, PreferenceStore } from '../../../src/core/contracts/index.ts'
import type { PromptAnswers } from '../../../src/shared/api.ts'
import type { PromptKind, PromptQuestion, Prompts } from '../../../src/core/auth/prompts.ts'
import { BackendError } from '../../../src/core/errors.ts'
import { layeredOptions } from '../../../src/core/util/options.ts'
import { DEFAULTS } from '../../../src/shared/defaults.ts'

export function testPreferences(values: Record<string, string> = {}): PreferenceStore {
  const own: Record<string, string> = { ...values }
  const layer = (key: string) => Object.hasOwn(own, key) ? own[key] : undefined
  return {
    ...layeredOptions(layer, DEFAULTS),
    all: () => ({ ...own }),
    set: async (key, value) => { if (value === undefined) delete own[key]; else own[key] = value },
    forHost: (host, descriptor) => layeredOptions(host.custom, descriptor.properties, layer, DEFAULTS),
    flush: async () => {}, onChange: () => () => undefined,
  }
}

const account = (h: Host) => `${h.protocol}|${h.hostname}|${h.username ?? ''}`
export interface TestCredentials extends CredentialStore { passwords: Map<string, Credentials>; tokens: Map<string, OAuthTokens>; secrets: Map<string, string> }
export function testCredentials(): TestCredentials {
  const passwords = new Map<string, Credentials>()
  const tokens = new Map<string, OAuthTokens>()
  const secrets = new Map<string, string>()
  return {
    passwords, tokens, secrets,
    load: async h => ({ ...passwords.get(account(h)) }),
    save: async (h, _d, c) => { passwords.set(account(h), c) },
    delete: async h => { passwords.delete(account(h)) },
    loadTokens: async h => tokens.get(account(h)),
    saveTokens: async (h, _d, t) => { tokens.set(account(h), t) },
    getSecret: async (s, a) => secrets.get(`${s}|${a}`),
    setSecret: async (s, a, v) => { if (v === undefined) secrets.delete(`${s}|${a}`); else secrets.set(`${s}|${a}`, v) },
  }
}

type Handlers = { [K in PromptKind]?: (question: PromptQuestion<K>, signal?: AbortSignal) => PromptAnswers[K] | Promise<PromptAnswers[K]> }
export interface TestPrompts extends Prompts { asked: PromptQuestion<PromptKind>[]; withdrawn: number; on: Handlers }
/** Answers by kind; a question without handler stays open until it is withdrawn. */
export function testPrompts(on: Handlers = {}): TestPrompts {
  const prompts: TestPrompts = {
    asked: [], withdrawn: 0, on,
    ask: (question, signal) => new Promise((resolve, reject) => {
      prompts.asked.push(question as never)
      const withdraw = () => { prompts.withdrawn++; reject(new BackendError('canceled')) }
      if (signal?.aborted) return withdraw()
      signal?.addEventListener('abort', withdraw, { once: true })
      const handler = prompts.on[question.kind] as ((q: unknown, s?: AbortSignal) => never) | undefined
      if (handler) Promise.resolve().then(() => handler(question, signal)).finally(() => signal?.removeEventListener('abort', withdraw)).then(resolve, reject)
    }),
  }
  return prompts
}

export interface TestLogger extends Logger { text(): string }
export function testLogger(): TestLogger {
  const lines: string[] = []
  const add = (message: string, data?: Record<string, unknown>) => { lines.push(message + ' ' + JSON.stringify(data, (_k, v: unknown) => v instanceof Error ? String(v) : v)) }
  return { debug: add, info: add, warn: add, error: add, text: () => lines.join('\n') }
}
