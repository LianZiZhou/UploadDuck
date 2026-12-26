import { afterAll, describe, expect, it } from 'vitest'
import { conformance } from '../../support/conformance.ts'
import { GoogleStorage } from './mock.ts'
import { open } from './support.ts'

for (const [name, options] of Object.entries({
  'access control lists': {}, 'uniform access': { uniform: true }, versioning: { versioning: true }, 'requester pays': { requesterPays: true },
})) {
  describe(name, () => {
    const server = new GoogleStorage()
    conformance(`googlestorage with ${name}`, {
      root: '/test-bucket',
      async connect() {
        await server.start()
        server.addBucket('test-bucket', options)
        return (await open(server, { options: { 'googlestorage.acl.default': 'private' } })).session
      },
    })
    it('only sent requests that the API reference allows', () => expect(server.violations).toEqual([]))
    afterAll(() => server.stop())
  })
}
