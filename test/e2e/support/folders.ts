import { join, resolve } from 'node:path'

export const ROOT = resolve(import.meta.dirname, '..', '..', '..')
/** Everything the tests write is below this folder. Runs at the same time need different ones. */
export const WORK = resolve(ROOT, process.env.UPLOADDUCK_E2E_WORK ?? '.tmp/e2e')
export const APP = join(WORK, 'app')
export const SHOTS = join(WORK, 'shots')
/** Python with the servers of test/requirements.txt. */
export const PYTHON = join(ROOT, '.venv-test', ...(process.platform === 'win32' ? ['Scripts', 'python.exe'] : ['bin', 'python']))