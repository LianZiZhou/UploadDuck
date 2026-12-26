import { generateKeyPairSync, randomBytes, sign } from 'node:crypto'
import type { KeyObject } from 'node:crypto'

/** Certificates for servers on the loopback interface. Node has no function to create them. */
export interface Certificate { der: Buffer; pem: string; key: string; privateKey: KeyObject; name: string }

function der(tag: number, ...content: (Buffer | number[])[]): Buffer {
  const body = Buffer.concat(content.map(c => Buffer.from(c)))
  const length = body.length < 128 ? [body.length] : body.length < 256 ? [0x81, body.length] : [0x82, body.length >> 8, body.length & 255]
  return Buffer.concat([Buffer.from([tag, ...length]), body])
}
const sequence = (...items: Buffer[]) => der(0x30, ...items)
function oid(id: string): Buffer {
  const [a, b, ...rest] = id.split('.').map(Number) as [number, number, ...number[]]
  return der(6, [a * 40 + b, ...rest.flatMap(n => { const out = [n & 127]; for (let v = n >> 7; v; v >>= 7) out.unshift((v & 127) | 128); return out })])
}
const commonName = (name: string) => sequence(der(0x31, sequence(oid('2.5.4.3'), der(0x0c, Buffer.from(name)))))
const time = (ms: number) => der(0x18, Buffer.from(new Date(ms).toISOString().replace(/[-:T]|\.\d+/g, '')))
const extension = (id: string, critical: boolean, value: Buffer) => sequence(oid(id), ...(critical ? [der(1, [255])] : []), der(4, value))
const pem = (label: string, data: Buffer) => `-----BEGIN ${label}-----\n${data.toString('base64').replace(/.{64}(?=.)/g, '$&\n')}\n-----END ${label}-----\n`

/** Self-signed unless `issuer` is given. Valid for `localhost` and 127.0.0.1, for servers and clients. */
export function createCertificate(name: string, options: { issuer?: Certificate; authority?: boolean } = {}): Certificate {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' })
  const { issuer, authority = false } = options
  const algorithm = sequence(oid('1.2.840.10045.4.3.2')) // ecdsa-with-SHA256
  const names = sequence(der(0x82, Buffer.from('localhost')), der(0x87, [127, 0, 0, 1]))
  const body = sequence(
    der(0xa0, der(2, [2])), der(2, Buffer.concat([Buffer.from([1]), randomBytes(15)])), algorithm, commonName(issuer?.name ?? name),
    sequence(time(Date.now() - 86_400_000), time(Date.now() + 30 * 86_400_000)), commonName(name), publicKey.export({ type: 'spki', format: 'der' }),
    der(0xa3, sequence(
      extension('2.5.29.19', true, sequence(...(authority ? [der(1, [255])] : []))),
      extension('2.5.29.17', false, names),
      ...(authority ? [] : [extension('2.5.29.37', false, sequence(oid('1.3.6.1.5.5.7.3.1'), oid('1.3.6.1.5.5.7.3.2')))]),
    )),
  )
  const certificate = sequence(body, algorithm, der(3, [0], sign('sha256', body, issuer?.privateKey ?? privateKey)))
  return { der: certificate, pem: pem('CERTIFICATE', certificate), key: privateKey.export({ type: 'pkcs8', format: 'pem' }) as string, privateKey, name }
}
