/** What the share dialog may offer comes from the protocols, see `ShareFeature.maxDays`. */
import { describe, expect, it, vi } from 'vitest'
import type { ProtocolDescriptor, Session, ShareFeature } from '../../../src/core/contracts/index.ts'
import { capabilitiesOf } from '../../../src/engine/capabilities.ts'
import { shareFeature as b2 } from '../../../src/protocols/b2/urls.ts'
import { share as dropbox } from '../../../src/protocols/dropbox/share.ts'
import { share as googledrive } from '../../../src/protocols/googledrive/extras.ts'
import { shareFeature as googlestorage } from '../../../src/protocols/googlestorage/urls.ts'
import { shareFeature as s3 } from '../../../src/protocols/s3/urls.ts'
import type { ShareRequest } from '../../../src/ui/windows/browser/ui.ts'
import { sampleHosts } from '../../../src/ui/dev/mock.ts'
import { testController } from './support.ts'

const DAY = 86_400
describe('longest life of a link', () => {
  it('is known for every protocol with a limit in its code', () => {
    const none = {} as never
    expect(googledrive(none).maxDays).toEqual({ download: 0 })
    expect(b2(none).maxDays).toEqual({ download: 7 })
    expect(s3({ maxPresignSeconds: 7 * DAY } as never).maxDays).toEqual({ download: 7 })
    // The old signature has no limit.
    expect(s3({ maxPresignSeconds: Infinity } as never).maxDays).toBeUndefined()
    // Signing needs the key of a service account.
    expect(googlestorage({ tokens: { account: {} } } as never).maxDays).toEqual({ download: 7 })
    expect(googlestorage({ tokens: {} } as never).maxDays).toEqual({ download: 0 })
    const account = (tag: string) => ({ account_type: { '.tag': tag } }) as never
    expect(dropbox(none, account('basic')).maxDays).toEqual({ download: 0, upload: 0 })
    expect(dropbox(none, account('pro')).maxDays).toBeUndefined()
  })
  it('reaches the dialog for the direction that is shared', async () => {
    const share: ShareFeature = { password: false, maxDays: { download: 0 } }
    const session = { features: { share }, descriptor: { category: 'server' } as ProtocolDescriptor } as unknown as Session
    const options = { getBoolean: () => false } as never
    expect(capabilitiesOf(session, options).shareMaxDays).toEqual({ download: 0 })
    expect(capabilitiesOf({ ...session, features: { share: { password: false } } } as unknown as Session, options)).not.toHaveProperty('shareMaxDays')

    const asked = vi.fn(async (_: ShareRequest) => {})
    const t = await testController({ answers: { share: asked } })
    await t.controller.connect(sampleHosts[0]!)
    const { connection } = t.session.store.get()
    t.session.store.set({ connection: { ...connection!, capabilities: { ...connection!.capabilities, shareMaxDays: { download: 7 } } } })
    t.select('images')
    await t.controller.run('file.share')
    await t.controller.run('file.requestFiles')
    expect(asked.mock.calls.map(([q]) => [q.direction, q.maxDays])).toEqual([['download', 7], ['upload', undefined]])
  })
})
