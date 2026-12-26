import { describe } from 'vitest'
import { azuriteInstalled, startAzurite, startGcs } from './clouds.ts'
import { installed } from './install.ts'
import { interop } from './scenarios.ts'

describe.skipIf(!installed('fake-gcs-server'))('fake-gcs-server', () => {
  // It has no XML API, which uploads in parts need.
  interop('fake-gcs-server', () => startGcs(), {
    without: ['multipart'], skip: ['uploads uneven parts in any order and resumes the upload'], virtualFolders: true, many: 1100, preferences: { 'googlestorage.upload.multipart.threshold': '10485760', 'googlestorage.upload.multipart.size': '5242880' },
  })
})
describe.skipIf(!azuriteInstalled)('Azurite', () => {
  interop('Azurite', () => startAzurite(), {
    virtualFolders: true, many: 1100, preferences: { 'azure.upload.multipart.threshold': '10485760', 'azure.upload.multipart.size': '5242880' },
  })
})
