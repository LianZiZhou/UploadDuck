export interface TestReport { testResults: { name: string; assertionResults: { ancestorTitles: string[]; title: string; status: string }[] }[] }
export interface SkippedGroup { file: string; group: string; skipped: number; ran: number }
export function findSkipped(report: TestReport, root: string): { missing: SkippedGroup[]; partly: SkippedGroup[] }
export function reasonFor(group: Pick<SkippedGroup, 'file' | 'group'>, platform: string): string | undefined
