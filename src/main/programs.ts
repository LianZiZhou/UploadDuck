import { stat } from 'node:fs/promises'
import { posix, win32 } from 'node:path'

const types = (list: string) => new Set(list.split(' '))
const SCRIPTS = 'jar jnlp py pyc pyo pyw pyz pyzw pl rb sh bash zsh csh ksh fish'
/** Files that run code when opened, or lead to other files, drives and settings that do. */
const PROGRAMS: Record<'win32' | 'darwin' | 'linux', Set<string>> = {
  win32: types(`exe com bat cmd pif scr cpl msi msp mst msix msixbundle appx appxbundle appinstaller application appref-ms gadget hta htc js jse vb vbs vbe ws wsf wsh wsc sct ps1 ps1xml ps2 ps2xml psc1 psc2 psd1 psm1 msh msh1 msh2 mshxml reg inf ins isp lnk url website scf shb shs msc chm hlp xbap xll wll ppam xlam xla ade adp mda mde accde accda mam maq mar mas mat mau mav maw jnlp settingcontent-ms library-ms search-ms searchconnector-ms themepack theme deskthemepack desktopthemepackfile msstyles diagcab diagcfg diagpkg iso img vhd vhdx rdp job ops osd prg prf webpnp printerexport fxp vsw vsmacros cer crt der p7b ${SCRIPTS}`),
  darwin: types(`app command tool terminal term workflow action wflow pkg mpkg dmg iso scpt scptd applescript osax prefpane qlgenerator saver xpc plugin bundle kext webloc inetloc fileloc ftploc afploc mobileconfig definition shortcut exe ${SCRIPTS}`),
  linux: types(`desktop appimage run deb rpm flatpakref flatpakrepo snap exe msi ${SCRIPTS}`),
}

/** Whether opening a file from a server could start something. Such files are shown in their folder instead. */
export async function isProgram(path: string, platform: NodeJS.Platform = process.platform): Promise<boolean> {
  const os = platform === 'win32' || platform === 'darwin' ? platform : 'linux'
  const info = await stat(path).catch(() => undefined)
  // Windows ignores dots and spaces at the end of a name, and `file::$DATA` is the file itself.
  const name = os === 'win32' ? win32.basename(path).replace(/:.*$/s, '').replace(/[. ]+$/, '') : posix.basename(path)
  const extension = /\.([^.]*)$/.exec(name)?.[1]?.toLowerCase() ?? ''
  if (info?.isDirectory()) return os === 'darwin' && PROGRAMS.darwin.has(extension)
  if (PROGRAMS[os].has(extension)) return true
  // Asked for `setup`, Windows also starts `setup.exe`. More types can be registered in PATHEXT.
  if (os === 'win32') return !extension || (process.env.PATHEXT ?? '').toLowerCase().split(';').includes(`.${extension}`)
  // Terminal of macOS runs executable files of any name. Servers may set this mode.
  return os === 'darwin' && info !== undefined && (info.mode & 0o111) !== 0
}
