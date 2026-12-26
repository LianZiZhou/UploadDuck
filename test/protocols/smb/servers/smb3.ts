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
  /** Limit per request in the answer to NEGOTIATE, instead of the real one. */
  announced_size?: number | null
  capacity?: number
  /** Answers compounded requests one by one. */
  split_replies?: boolean
  /** Fails everything in a chain after the first error, as [MS-SMB2] 3.3.5.2.7.2 recommends. */
  strict_chains?: boolean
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
  /** The write request with this offset fails. */
  fail_write?: number | null
  /** The write request with this offset is lost together with the connection, while later ones are executed. */
  lose_write?: number | null
  /** Whether the server confirms the negotiation of 3.0: false does not know the request, null refuses it. */
  validates?: boolean | null
  /** The session expires once, after the first command of this kind that is part of a chain. */
  expire_after?: string | null
  /** An expired session cannot even close files. */
  strict_expiry?: boolean
  /** The write request with this offset takes half a second, or `slow_seconds`, while later ones are executed. */
  slow_write?: number | null
  slow_seconds?: number
  /** Writes are carried out in random order, each within this many seconds; those of a lost connection only in part. */
  shuffle?: number
  /** Whether clients can see permissions, and change them unless they are `fixed`. */
  permissions?: boolean | 'fixed'
  /** Refuses every login from now on. */
  reject_logins?: boolean
  /** Domain-based DFS roots. */
  namespaces?: Record<string, string[]>
  shares?: Record<string, { comment?: string; encrypt?: boolean; readonly?: boolean; denied?: boolean; dfs?: boolean; special?: boolean; unlisted?: boolean }>
}
export interface Smb3File { name: string; size: number; attributes: number; sha256: string; written: number; created: number; opens: number; security: string }
export interface Smb3Report {
  /** What a client must not do. */
  violations: string[]
  stats: { commands: Record<string, number>; signed: number; encrypted: number; canceled: number; oplock_acks: number; dialects: number[]; max_charge: number; max_parallel: number; auth: string[]; compounds: number; /** Sessions that a login has ended. */ replaced: number }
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
  put(share: string, path: string, node: { text?: string; directory?: boolean; attributes?: number; link?: string; relative?: boolean; referral?: string[]; written?: number; security?: string; /** Bytes of zeros. */ hole?: number } = {}): Promise<unknown> { return this.#command({ cmd: 'put', share, path, ...node }) }
  get(share: string, path: string): Promise<Smb3File | null> { return this.#command({ cmd: 'get', share, path }) }
  /** Size of a file that was written from `pattern`, and the first byte that differs. */
  compare(share: string, path: string): Promise<{ size: number; gap: number | null }> { return this.#command({ cmd: 'compare', share, path }) }
  /** Names in a folder. */
  names(share: string, path: string): Promise<string[]> { return this.#command({ cmd: 'names', share, path }) }
  /** Cuts a file that others may have open. */
  resize(share: string, path: string, size: number): Promise<unknown> { return this.#command({ cmd: 'resize', share, path, size }) }
  /** Preserves the current state of the share under the given time. */
  snapshot(share: string, time: number): Promise<unknown> { return this.#command({ cmd: 'snapshot', share, time }) }
  /** Output of the server for diagnosis. */
  errors(): string { return this.#python.errors() }
  stop(): Promise<void> { return this.#python.stop() }
}
