/** All bytes in front of `contiguous` are stored, and nothing behind `end`. */
export interface Interrupted { contiguous: number; end: number }

/**
 * Uploads this process could not finish, by server and path. Parallel uploads write out of order, so the size of an
 * incomplete file does not tell how much of its beginning is there; without an entry nothing is known about it.
 */
const servers = new Map<string, Map<string, Interrupted>>()

export function interruptedUploads(host: string, port: number): Map<string, Interrupted> {
  const key = `${host.toLowerCase()}:${port}`
  let uploads = servers.get(key)
  if (!uploads) servers.set(key, uploads = new Map())
  return uploads
}
