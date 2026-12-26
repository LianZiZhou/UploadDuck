import { afterAll, beforeAll, describe } from 'vitest'
import { conformance } from '../../support/conformance.ts'
import { available, connect, plain, startPeer } from './peer.ts'
import type { Peer } from './peer.ts'

describe.skipIf(!available)('S3', () => {
  let peer: Peer
  beforeAll(async () => { peer = await startPeer() })
  afterAll(async () => { await peer?.stop() })

  conformance('Amazon S3', {
    async connect() {
      const s = await connect(peer.port, { host: { region: 'eu-west-1' } })
      await s.features.mkdir!({ path: '/uploadduck-aws', type: 'volume' })
      return s
    },
    root: '/uploadduck-aws',
  })
  conformance('compatible store with path style and HTTP', {
    async connect() {
      const s = await connect(peer.port, { descriptor: plain })
      await s.features.mkdir!({ path: '/uploadduck_Plain', type: 'volume' })
      return s
    },
    root: '/uploadduck_Plain',
  })
  conformance('compatible store with Signature Version 2', {
    async connect() {
      const s = await connect(peer.port, { descriptor: { ...plain, authorization: 'AWS2' } })
      await s.features.mkdir!({ path: '/uploadduck-v2', type: 'volume' })
      return s
    },
    root: '/uploadduck-v2',
  })
})
