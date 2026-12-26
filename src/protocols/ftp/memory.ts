import type { Host } from '../../core/contracts/index.ts'
import type { DataMode } from './data.ts'

/** What all sessions of one bookmark share for the lifetime of the process. */
export interface HostMemory {
  /** Bytes of file names that are not in the expected character set, by path. */
  names: Map<string, Buffer>
  /** Data connections of this kind have worked. */
  dataMode?: DataMode | undefined
  answers: Map<string, Promise<boolean>>
  /** The server has confirmed an append that went wrong. */
  appendBroken?: boolean
}

const memories = new Map<string, HostMemory>()

export function hostMemory(host: Host): HostMemory {
  const key = JSON.stringify([host.uuid, host.hostname, host.port, host.username])
  let memory = memories.get(key)
  if (!memory) memories.set(key, memory = { names: new Map(), answers: new Map() })
  return memory
}

/** Transfers open several connections; each question is asked once for all of them. */
export function askOnce(memory: HostMemory, question: string, ask: () => Promise<boolean>): Promise<boolean> {
  let answer = memory.answers.get(question)
  if (!answer) {
    answer = ask()
    memory.answers.set(question, answer)
    answer.catch(() => memory.answers.delete(question))
  }
  return answer
}
