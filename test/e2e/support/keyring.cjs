// Stands in for @napi-rs/keyring inside the test copy of the application, so that no test can reach the credential store of the user.
// The entries are kept in the file that the test names.
const { readFileSync, writeFileSync } = require('node:fs')

const file = process.env.UPLOADDUCK_E2E_KEYRING
if (!file) throw new Error('UPLOADDUCK_E2E_KEYRING is not set')
const read = () => { try { return JSON.parse(readFileSync(file, 'utf8')) } catch { return {} } }
const write = entries => writeFileSync(file, JSON.stringify(entries, undefined, 2))

class AsyncEntry {
  constructor(service, account, options) { this.key = `${options?.target ?? service}\n${account}` }
  static withTarget(target, service, account) { return new AsyncEntry(service, account, { target }) }
  async getPassword() { return read()[this.key] }
  async setPassword(secret) { write({ ...read(), [this.key]: secret }) }
  async deletePassword() {
    const { [this.key]: old, ...rest } = read()
    write(rest)
    return old !== undefined
  }
}
module.exports = { AsyncEntry }
