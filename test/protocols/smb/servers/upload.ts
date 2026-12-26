import { Readable } from 'node:stream'
import { client, pattern } from './harness.ts'

/** Uploads `pattern` until somebody ends this process. usage: node upload.ts <port> <path> <bytes> */
const [port, path, length] = process.argv.slice(2) as [string, string, string]
const { session } = await client(() => { throw new Error('The port is given') }).open({}, '/data', Number(port))
const data = pattern(Number(length))
await session.features.write!({ path, type: 'file' }, Readable.from([data], { objectMode: false }), { size: data.length })
