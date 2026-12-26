import { conformance } from '../../support/conformance.ts'
import { GraphMock } from './mock.ts'
import { connect } from './support.ts'

const personal = new GraphMock('personal')
conformance('OneDrive (personal)', {
  root: '/My Files',
  async connect() { await personal.start(); return (await connect(personal)).session },
  teardown: () => personal.stop(),
})

const business = new GraphMock('business')
business.pageSize = 2
conformance('OneDrive (business)', {
  root: '/My Files',
  async connect() { await business.start(); return (await connect(business)).session },
  teardown: () => business.stop(),
})

const sharepoint = new GraphMock()
conformance('SharePoint', {
  root: '/Sites/marketing/Sites/events/Drives/Documents',
  async connect() {
    await sharepoint.start()
    sharepoint.rootSite = sharepoint.site('', 'https://contoso.sharepoint.com')
    const site = sharepoint.site('marketing', 'https://contoso.sharepoint.com/sites/marketing', 'c1')
    const events = sharepoint.site('events', 'https://contoso.sharepoint.com/sites/marketing/events', 'c1')
    events.drives.push(sharepoint.addDrive('Documents'))
    site.sites.push(events)
    sharepoint.sites.push(site)
    return (await connect(sharepoint, 'sharepoint')).session
  },
  teardown: () => sharepoint.stop(),
})
