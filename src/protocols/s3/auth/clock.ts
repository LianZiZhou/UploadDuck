import type { HttpResponse } from '../../../core/net/http.ts'

/** Differences that neither spoil a signature nor matter for the renewal of credentials. */
const TOLERANCE = 60_000
/** Server time minus the time of this computer in ms, by host. */
const skews = new Map<string, number>()

/** Compares the clocks. Returns true when requests to this server were signed with a wrong time so far. */
export function learnTime(response: HttpResponse): boolean {
  const difference = Date.parse(response.header('date') ?? '') - Date.now()
  if (!Number.isFinite(difference)) return false
  const { host } = response.url
  const skew = Math.abs(difference) < TOLERANCE ? 0 : difference
  const changed = Math.abs(skew - (skews.get(host) ?? 0)) >= TOLERANCE
  skews.set(host, skew)
  return changed
}

export function serverTime(url: URL): Date { return new Date(Date.now() + (skews.get(url.host) ?? 0)) }
/** Converts a time told by the server at `url` to the clock of this computer. */
export function localTime(time: number, url: string | URL): number { return time - (skews.get(new URL(url).host) ?? 0) }
