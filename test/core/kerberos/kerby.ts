import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, writeFile } from 'node:fs/promises'
import { delimiter, join } from 'node:path'
import { fileURLToPath } from 'node:url'

/**
 * Apache Kerby, a Kerberos server, and Apache MINA SSHD, an SSH server with `gssapi-with-mic` (both Apache-2.0), are only used by the
 * tests. `node test/core/kerberos/kerby.ts` downloads them from Maven Central to `.tools/kerby`. The checksums belong to the files
 * whose signatures were verified with the keys of the two projects; those of SLF4J only match the checksums of Maven Central.
 */
const FILES: Record<string, string> = {
  'org/apache/kerby/kerb-simplekdc/2.1.2/kerb-simplekdc-2.1.2.jar': '82d97d6ecf363afe8bad8b53beb79bf35ca6165127b109993e9edee788a27451',
  'org/apache/kerby/kerb-client/2.1.2/kerb-client-2.1.2.jar': '5d1f5c38cff9b4094f84e84cf868fe45b578f94c77abd20fe73f857d84c4b8c0',
  'org/apache/kerby/kerb-admin/2.1.2/kerb-admin-2.1.2.jar': 'e190c812e7846b6413a940f64dead36b7b336ad6c99a19765a6af5e861e7dff7',
  'org/apache/kerby/kerb-server/2.1.2/kerb-server-2.1.2.jar': '9e388fa3246a964ad4ae42ee9d6271fa86040c9f6b60552c01f76de09136148b',
  'org/apache/kerby/kerb-util/2.1.2/kerb-util-2.1.2.jar': 'b8c4ed7f1bac6aadadf0307b49f41e05dca5c61dbe2b1772df37e7225d9f08fe',
  'org/apache/kerby/kerb-common/2.1.2/kerb-common-2.1.2.jar': 'd3bf1364e7caa508d8d3abdae70259b2ad255b9edf38879e57899307f84e48f0',
  'org/apache/kerby/kerb-core/2.1.2/kerb-core-2.1.2.jar': '7eca4bad352f15e9e0cb28636138ed41a917c640c25dfe178c5bbb3e9114ef9a',
  'org/apache/kerby/kerb-crypto/2.1.2/kerb-crypto-2.1.2.jar': '1acbbf33346c644535e19db9b1f0fd8fa043aab6ee1b73eeb0ad25b5c95dc6c8',
  'org/apache/kerby/kerb-identity/2.1.2/kerb-identity-2.1.2.jar': 'ac26c413abaf3657868e4fcd355ef23737b7722f8f2451819cc84fde2342a30e',
  'org/apache/kerby/kerby-config/2.1.2/kerby-config-2.1.2.jar': 'c46c030b082aa13d2e7ba3c837caf24d015e4fad675bb163c00d72672a5822da',
  'org/apache/kerby/kerby-asn1/2.1.2/kerby-asn1-2.1.2.jar': 'aece8c08d4decff1bcf7cd06c9d43f30ec3bfc01ad8d57428443e9f037e06896',
  'org/apache/kerby/kerby-pkix/2.1.2/kerby-pkix-2.1.2.jar': 'cd165285f84a1baef1dca4a21a27ffe88b5ff35d86f83c81e06d45d752ecb844',
  'org/apache/kerby/kerby-util/2.1.2/kerby-util-2.1.2.jar': '05ff4b1c6864b2660e9451a22dd58010c2a29dd1b296c41d0c3a82078db9c4b9',
  'org/apache/kerby/kerby-xdr/2.1.2/kerby-xdr-2.1.2.jar': '9dabb5c0e53ac9e60839a23fa9b15f27c8dd23b36ee305f0a09757141d450be5',
  'org/slf4j/slf4j-api/1.7.36/slf4j-api-1.7.36.jar': 'd3ef575e3e4979678dc01bf1dcce51021493b4d11fb7f1be8ad982877c16a1c0',
  'org/slf4j/slf4j-nop/1.7.36/slf4j-nop-1.7.36.jar': 'c214958b07816cb4412b30c7bdbd4308ffdc6ba2a83767b8f3a9229cbd9274d6',
  'org/apache/sshd/sshd-core/2.21.0/sshd-core-2.21.0.jar': '1a6f6340cbe052877c873c986b8849178bdf1ff53d2437bd6fe2a2cbf92b719f',
  'org/apache/sshd/sshd-common/2.21.0/sshd-common-2.21.0.jar': 'ecd7784170b9f984186e39353b7e3bc020be137a37996ecb2671e292e46a0fbe',
}

const folder = fileURLToPath(new URL('../../../.tools/kerby/', import.meta.url))
const jars = Object.keys(FILES).map(path => join(folder, path.slice(path.lastIndexOf('/') + 1)))
/** Class path, or undefined when Kerby is not installed. */
export const kerby: string | undefined = jars.every(j => existsSync(j)) ? jars.join(delimiter) : undefined

async function install(): Promise<void> {
  await mkdir(folder, { recursive: true })
  for (const [index, [path, checksum]] of Object.entries(FILES).entries()) {
    const url = `https://repo1.maven.org/maven2/${path}`
    const response = await fetch(url)
    if (!response.ok) throw new Error(`${url} answered ${response.status}`)
    const data = Buffer.from(await response.arrayBuffer())
    const found = createHash('sha256').update(data).digest('hex')
    if (found !== checksum) throw new Error(`${url}: checksum is ${found}, expected ${checksum}`)
    await writeFile(jars[index]!, data)
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await install()
