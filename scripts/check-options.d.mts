export interface OptionSources {
  /** Source text by path. */
  files: Record<string, string>
  declared: string[]
  described(key: string): boolean
  /** Keys that the included connection profiles set. */
  properties: string[]
}
export function readOptions(source: string, file?: string): { reads: string[]; mentioned: string[] }
export function findProblems(sources: OptionSources): string[]
