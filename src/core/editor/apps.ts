import type { EditorApp } from '../contracts/services.ts'
import { linuxApps } from './linux.ts'
import { macApps } from './macos.ts'
import { windowsApps } from './windows.ts'

/** Installed applications of the operating system. */
export interface AppRegistry {
  /** Applications registered for the type of `fileName`, the default one first. */
  find(fileName: string): Promise<EditorApp[]>
  open(app: EditorApp, file: string): Promise<void>
}

/** `temp` is a folder for helper files. */
export function systemApps(temp: string, platform: NodeJS.Platform = process.platform): AppRegistry {
  return platform === 'win32' ? windowsApps(temp) : platform === 'darwin' ? macApps() : linuxApps()
}

const INTERPRETERS = /^(wscript|cscript|cmd|powershell(_ise)?|pwsh(-preview)?|mshta|regedit|reg|msiexec|rundll32|hh|control|mmc|installutil|java(w|ws)?|pyw?|pythonw?[\d.]*|node|deno|bun|w?perl[\d.]*|rubyw?|php(-win|-cgi)?|rscript|luaw?[\d.]*|(tcl|wi)sh[\d.]*t?|autohotkey.*|autoit3.*|(ba|da|z|k|fi)?sh|git-(bash|cmd)|mintty|wsl|wslhost|wine(-stable|64)?|terminal|iterm2?|script runner|automator application stub|jar launcher|jarlauncher)(\.exe|\.app)?$/i
/** The registered application of scripts often runs them. A file from a server must never be executed by "Edit". */
export function isInterpreter(app: EditorApp): boolean {
  return INTERPRETERS.test(programOf(app))
}

const BROWSERS = /^(chrome|google chrome|chromium(-browser)?|msedge|microsoft edge|firefox|safari|iexplore|opera|brave( browser)?|vivaldi|arc)(\.exe|\.app)?$/i
/** Registered for HTML and images, but they only display files. */
export function isBrowser(app: EditorApp): boolean {
  return BROWSERS.test(programOf(app))
}

function programOf(app: EditorApp): string { return app.path.split(/[\\/]/).pop() ?? '' }
