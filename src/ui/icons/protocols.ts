/** Protocol icons: a neutral drive with a coloured name plate. No vendor artwork. */
import { drive, write } from './parts.ts'
import type { Ink, Pen } from './raster.ts'

function plate(text: string, ink: Ink, paper: Ink = 'w') {
  return (p: Pen) => {
    drive(p, 15)
    const w = text.length * 8 + 6
    p.box(16 - w / 2, 0, w, 16, ink, 'k')
    write(p, text, 16 - w / 2 + 4, 3, paper)
  }
}

const PLATES: Record<string, [string, Ink, Ink?]> = {
  ftp: ['FTP', 'n'], ftps: ['FTP', 'e'], sftp: ['SSH', 'e'], dav: ['DAV', 'n'], davs: ['DAV', 'e'], nextcloud: ['NC', 'u'], owncloud: ['OC', 'n'], opencloud: ['OC', 't'], rackspace: ['RS', 'm'],
  s3: ['S3', 'q', 'k'], googlestorage: ['GS', 'b'], googledrive: ['GD', 'h', 'k'], swift: ['OS', 'm'], azure: ['AZ', 'u'], b2: ['B2', 'r'],
  dropbox: ['DB', 'b'], onedrive: ['OD', 't'], sharepoint: ['SP', 't'], 'sharepoint-site': ['SP', 'e'], box: ['BX', 'n'], filescom: ['FC', 'o'], dracoon: ['DC', 'd'], irods: ['IR', 't'],
  spectra: ['SL', 'p'], smb: ['SMB', 'o'], local: ['HD', 'g'], pcloud: ['PC', 't'], storegate: ['SG', 'e'], deepbox: ['DX', 'p'], eue: ['GMX', 'n'], freenet: ['FN', 'h', 'k'], ctera: ['CT', 'm'],
}
const ALIASES: Record<string, string> = { webdav: 'dav', gs: 'googlestorage', 'files.com': 'filescom', file: 'local', disk: 'local', gmx: 'eue', azureblob: 'azure' }

export const PROTOCOLS: Record<string, (p: Pen) => void> = Object.fromEntries([
  ['generic', (p: Pen) => { drive(p, 14) }] as const,
  ...Object.entries(PLATES).map(([id, [text, ink, paper]]) => [id, plate(text, ink, paper)] as const),
  ...Object.entries(ALIASES).map(([id, of]) => [id, plate(...PLATES[of]!)] as const),
])
