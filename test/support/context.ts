import type { Connector, Credentials, Host, HostKeyCallback, LoginPrompt, OAuthService, OAuthTokens, ProtocolDescriptor, SessionContext, TranscriptKind } from '../../src/core/contracts/index.ts'
import { BackendError } from '../../src/core/errors.ts'
import { createConnector } from '../../src/core/net/connector.ts'
import { layeredOptions } from '../../src/core/util/options.ts'
import { DEFAULTS } from '../../src/shared/defaults.ts'

export interface TestContext extends SessionContext {
  lines: { kind: TranscriptKind; line: string }[]
  prompts: LoginPrompt[]
  saved: Credentials[]
  confirms: string[]
}
export interface TestContextOptions {
  /** What `login.stored` returns. */
  credentials?: Credentials
  /** Answers to successive login prompts; when exhausted the prompt is cancelled. */
  answers?: Credentials[]
  confirm?: boolean | ((message: string) => boolean)
  options?: Record<string, string>
  /** Accept invalid certificates (default true; test servers are self-signed). */
  trust?: boolean
  hostKeys?: HostKeyCallback['verify']
  tokens?: OAuthTokens
  oauth?: Partial<OAuthService>
  connector?: Connector
}

export function createTestContext(o: TestContextOptions = {}): TestContext {
  const lines: TestContext['lines'] = []
  const prompts: LoginPrompt[] = []
  const saved: Credentials[] = []
  const confirms: string[] = []
  const answers = [...(o.answers ?? [])]
  const options = layeredOptions({ 'connection.timeout.seconds': '10', 'connection.retry': '0', ...o.options }, DEFAULTS)
  const trust = { verify: async () => o.trust ?? true }
  const tokens = o.tokens ?? { accessToken: 'test-token', refreshToken: 'test-refresh' }
  return {
    lines, prompts, saved, confirms, options, trust,
    userAgent: 'UploadDuck/test',
    transcript: (kind, line) => { lines.push({ kind, line }) },
    connector: o.connector ?? createConnector({ trust, timeout: 10_000 }),
    hostKeys: { verify: o.hostKeys ?? (async () => true) },
    login: {
      stored: async () => ({ ...o.credentials }),
      prompt: async (_h, _d, p) => { prompts.push(p); const a = answers.shift(); if (!a) throw new BackendError('login-canceled'); return a },
      succeeded: async (_h, _d, c) => { saved.push(c) },
      confirm: async (_t, message) => { confirms.push(message); return typeof o.confirm === 'function' ? o.confirm(message) : o.confirm ?? true },
    },
    oauth: { authorize: async () => tokens, refresh: async () => tokens, ...o.oauth },
    log: { debug() {}, info() {}, warn() {}, error() {} },
  }
}

export function testHost(descriptor: ProtocolDescriptor, host: Partial<Host> = {}): Host {
  return { uuid: '00000000-0000-4000-8000-000000000000', protocol: descriptor.id, hostname: '127.0.0.1', port: descriptor.defaultPort, ...host }
}
