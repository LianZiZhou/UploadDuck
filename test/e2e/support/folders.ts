import { join, resolve } from 'node:path'

export const ROOT = resolve(import.meta.dirname, '..', '..', '..')
/** Everything the tests write is below this folder. */
export const WORK = join(ROOT, '.tmp', 'e2e')
export const APP = join(WORK, 'app')
export const SHOTS = join(WORK, 'shots')
/** Python with the servers of test/requirements.txt. */
export const PYTHON = join(ROOT, '.venv-test', ...(process.platform === 'win32' ? ['Scripts', 'python.exe'] : ['bin', 'python']))
