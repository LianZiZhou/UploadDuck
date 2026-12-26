export interface LicenseData { packages: { name: string; version: string; license: string; text: number }[]; texts: string[] }
export interface Metafile { outputs: Record<string, { inputs: Record<string, { bytesInOutput: number }> }> }
export function isAllowed(expression: string): boolean
export function bundledPackages(metafiles: Metafile[]): Set<string>
export function packedPackages(lock: { packages: Record<string, { dev?: boolean; os?: string[] }> }, patterns: unknown[]): Set<string>
export function readPackage(root: string, path: string): { name: string; version: string; license: string; text: string }
export function collect(root: string, paths: Iterable<string>): LicenseData
export function renderNotices(data: LicenseData): string
export function checkCrates(markdown: string, name: string): void
