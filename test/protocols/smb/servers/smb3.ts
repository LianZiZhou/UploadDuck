import { startPython } from './python.ts'
import type { PythonProcess } from './python.ts'

export interface Smb3Config {
  /** False tolerates the reference clients, which fill in fields that servers ignore. */
  strict?: boolean
  /** Numeric identifiers of [MS-SMB2], in order of the preference of the server. */
  dialects?: number[]
  ciphers?: number[]
  signing?: number[]
  require_signing?: boolean
  encrypt_session?: boolean
  guest?: boolean
  anonymous?: boolean
  /** Wrong passwords lead to guest access. */
  guest_fallback?: boolean
  kerberos_only?: boolean
  /** Upper bound of the message id window. */
  credits?: number
  /** Bytes per request. */
  max_size?: number
  capacity?: number
  /** Answers compounded requests one by one. */
  split_replies?: boolean
  list_shares?: boolean
  share_padding?: number
  copy_limits?: [chunks: number, chunkSize: number, total: number]
  copychunk?: boolean
  /** Seconds that files with `slow` in their name take to open. */
  delay?: number
  /** Behaves like an attacker between client and server. */
  tamper?: 'signature' | 'unsigned' | 'plain' | 'downgrade' | null
  oplocks?: boolean
  /** Accepts requests without answering them; takes effect at once. */
  stalled?: boolean
  /** Domain-based DFS roots. */
  namespaces?: Record<string, string[]>
  shares?: Record<string, { comment?: string; encrypt?: boolean; readonly?: boolean; denied?: boolean; dfs?: boolean; special?: boolean; unlisted?: boolean }>
}
export interface Smb3File { name: string; size: number; attributes: number; sha256: string; written: number; created: number; opens: number }
export interface Smb3Report {
  /** What a client must not do. */
  violations: string[]
  stats: { commands: Record<string, number>; signed: number; encrypted: number; canceled: number; oplock_acks: number; dialects: number[]; max_charge: number; max_parallel: number; auth: string[]; compounds: number }
  /** Files that are still open. */
  opens: number
}

/** Strict server for all dialects; see smb3_server.py. */
export class Smb3Server {
  readonly port: number
  readonly #python: PythonProcess
  private constructor(python: PythonProcess, port: number) { this.#python = python; this.port = port }

  static async start(config: Smb3Config = {}): Promise<Smb3Server> {
    const python = startPython('smb3_server.py', () => [JSON.stringify(config)])
    return new Smb3Server(python, Number(await python.line()))
  }

  async #command<T>(command: Record<string, unknown>): Promise<T> {
    this.#python.process.stdin!.write(JSON.stringify(command) + '\n')
    return JSON.parse(await this.#python.line()) as T
  }
  /** Changes the configuration for new connections and clears the report. */
  async set(config: Smb3Config): Promise<void> {
    await this.#command({ cmd: 'set', config })
    await this.#command({ cmd: 'reset' })
  }
  report(): Promise<Smb3Report> { return this.#command({ cmd: 'report' }) }
  /** Interrupts all clients: closes the connections, or makes the server forget their sessions, trees or login. */
  interrupt(how: 'disconnect' | 'expire' | 'forget_trees' | 'delete_sessions'): Promise<unknown> { return this.#command({ cmd: how }) }
  /** Creates a file, folder, link or DFS link, bypassing the protocol. */
  put(share: string, path: string, node: { text?: string; directory?: boolean; attributes?: number; link?: string; relative?: boolean; referral?: string[]; written?: number } = {}): Promise<unknown> { return this.#command({ cmd: 'put', share, path, ...node }) }
  get(share: string, path: string): Promise<Smb3File | null> { return this.#command({ cmd: 'get', share, path }) }
  /** Preserves the current state of the share under the given time. */
  snapshot(share: string, time: number): Promise<unknown> { return this.#command({ cmd: 'snapshot', share, time }) }
  /** Output of the server for diagnosis. */
  errors(): string { return this.#python.errors() }
  stop(): Promise<void> { return this.#python.stop() }
}
