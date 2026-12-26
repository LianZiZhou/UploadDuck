import type { AfterPackContext } from 'app-builder-lib'

/** Compiles uduck.exe to this path. Only works on Windows. */
export function compile(file: string): void
export default function afterPack(context: AfterPackContext): Promise<void>
