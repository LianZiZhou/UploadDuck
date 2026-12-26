import { BackendError } from '../core/errors.ts'

/** Checks for values received from a page. */
function invalid(): never { throw new BackendError('invalid-argument') }

export function text(v: unknown): string { return typeof v === 'string' ? v : invalid() }
export function integer(v: unknown): number { return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.round(v) : invalid() }
export function bool(v: unknown): boolean { return v === undefined ? false : typeof v === 'boolean' ? v : invalid() }
export function list(v: unknown): unknown[] { return Array.isArray(v) ? v : invalid() }
export function record(v: unknown): Record<string, unknown> { return typeof v === 'object' && v !== null && !Array.isArray(v) ? v as Record<string, unknown> : invalid() }
export function optional<T>(check: (v: unknown) => T, v: unknown): T | undefined { return v === undefined || v === null ? undefined : check(v) }
