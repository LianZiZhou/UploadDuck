import { afterAll, beforeAll, expect } from 'vitest'
import { conformance } from '../../support/conformance.ts'
import type { DropboxMock } from './mock.ts'
import { connect, startMock, team } from './support.ts'

let personal: DropboxMock, business: DropboxMock
beforeAll(async () => {
  personal = await startMock()
  business = await startMock({ ...team, polls: 0, pageSize: 3 })
  business.folder('/Franz Ferdinand')
  business.folder('/Team Folder')
})
const finished = async (mock: DropboxMock) => { await mock.stop(); expect(mock.bugs).toEqual([]) }

conformance('dropbox', { connect: async () => (await connect(personal)).session, teardown: () => finished(personal) })
conformance('dropbox team space', { root: '/Team Folder', connect: async () => (await connect(business)).session, teardown: () => finished(business) })

afterAll(async () => { await Promise.allSettled([personal.stop(), business.stop()]) })
