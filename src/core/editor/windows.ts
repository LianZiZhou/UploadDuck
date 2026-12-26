import { mkdir, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import type { EditorApp } from '../contracts/services.ts'
import { BackendError } from '../errors.ts'
import type { AppRegistry } from './apps.ts'
import { launch, run } from './process.ts'

/**
 * `SHAssocEnumHandlers` is what Explorer's "Open with" menu uses; unlike the registry it knows packaged applications and
 * their localised names. Prints `<default>\t<handler>\t<name>` lines, or opens `DUCK_FILE` with the handler `DUCK_HANDLER`.
 */
const SCRIPT = `
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = New-Object Text.UTF8Encoding $false
Add-Type -TypeDefinition @'
using System; using System.Collections.Generic; using System.Runtime.InteropServices; using System.Text;
public static class Assoc {
  [ComImport, Guid("F04061AC-1659-4a3f-A954-775AA57FC083"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IAssocHandler {
    [PreserveSig] int GetName([MarshalAs(UnmanagedType.LPWStr)] out string name);
    [PreserveSig] int GetUIName([MarshalAs(UnmanagedType.LPWStr)] out string name);
    [PreserveSig] int GetIconLocation([MarshalAs(UnmanagedType.LPWStr)] out string path, out int index);
    [PreserveSig] int IsRecommended();
    [PreserveSig] int MakeDefault([MarshalAs(UnmanagedType.LPWStr)] string description);
    [PreserveSig] int Invoke([MarshalAs(UnmanagedType.Interface)] object dataObject);
  }
  [ComImport, Guid("973810ae-9599-4b88-9e4d-6ee98c9552da"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IEnumAssocHandlers { [PreserveSig] int Next(int count, [MarshalAs(UnmanagedType.Interface)] out IAssocHandler handler, out int fetched); }
  [ComImport, Guid("43826d1e-e718-42ee-bc55-a1e261c37bfe"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IShellItem { void BindToHandler(IntPtr context, ref Guid handler, ref Guid iid, [MarshalAs(UnmanagedType.Interface)] out object result); }
  [DllImport("shell32.dll", CharSet = CharSet.Unicode, PreserveSig = false)] static extern void SHAssocEnumHandlers(string extension, int filter, out IEnumAssocHandlers handlers);
  [DllImport("shell32.dll", CharSet = CharSet.Unicode, PreserveSig = false)] static extern void SHCreateItemFromParsingName(string path, IntPtr context, ref Guid iid, out IShellItem item);
  [DllImport("shlwapi.dll", CharSet = CharSet.Unicode)] static extern int AssocQueryString(int flags, int what, string assoc, string extra, StringBuilder result, ref int length);
  static IEnumerable<IAssocHandler> Handlers(string extension) {
    IEnumAssocHandlers e; SHAssocEnumHandlers(extension, 1, out e);
    IAssocHandler h; int n;
    while (e.Next(1, out h, out n) == 0 && n == 1) yield return h;
  }
  public static List<string> List(string extension) {
    var result = new List<string>();
    int length = 1024; var friendly = new StringBuilder(length);
    if (AssocQueryString(0, 4, extension, null, friendly, ref length) != 0) friendly.Clear();
    foreach (var h in Handlers(extension)) {
      string name, ui; h.GetName(out name); h.GetUIName(out ui);
      result.Add((ui == friendly.ToString() ? "1" : "0") + (char)9 + name + (char)9 + ui);
    }
    return result;
  }
  public static void Open(string extension, string handler, string file) {
    foreach (var h in Handlers(extension)) {
      string name; h.GetName(out name);
      if (name != handler) continue;
      Guid itemId = typeof(IShellItem).GUID, dataHandler = new Guid("B8C0BD9F-ED24-455c-83E6-D5390C4FE8C4"), dataId = new Guid("0000010e-0000-0000-C000-000000000046");
      IShellItem item; SHCreateItemFromParsingName(file, IntPtr.Zero, ref itemId, out item);
      object data; item.BindToHandler(IntPtr.Zero, ref dataHandler, ref dataId, out data);
      Marshal.ThrowExceptionForHR(h.Invoke(data));
      return;
    }
    throw new Exception("The application is not installed anymore");
  }
}
'@
if ($env:DUCK_FILE) { [Assoc]::Open($env:DUCK_EXTENSION, $env:DUCK_HANDLER, $env:DUCK_FILE); Start-Sleep -Milliseconds 500 }
else { [Assoc]::List($env:DUCK_EXTENSION) }
`

/** Handler names are paths of executables, or opaque names of packaged applications. */
export function parseHandlers(output: string): EditorApp[] {
  const rows = output.split(/\r?\n/).map(l => l.split('\t')).filter(r => r.length === 3 && r[1])
  return rows.sort((a, b) => Number(b[0]) - Number(a[0])).map(([, handler, name]) => ({ id: handler!, name: name || handler!, path: handler! }))
}

export function windowsApps(temp: string): AppRegistry {
  const powershell = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32\\WindowsPowerShell\\v1.0\\powershell.exe')
  const notepad = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32\\notepad.exe')
  let script: Promise<string> | undefined

  async function shell(env: Record<string, string>): Promise<string> {
    script ??= (async () => {
      const path = join(temp, 'assoc.ps1')
      await mkdir(temp, { recursive: true })
      // Windows PowerShell reads files without a byte order mark in the ANSI code page.
      await writeFile(path, '\ufeff' + SCRIPT)
      return path
    })()
    script.catch(() => { script = undefined })
    return run(powershell, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', await script], env)
  }
  const extensionOf = (fileName: string) => /\.[^.\\/]+$/.exec(fileName)?.[0] ?? '.txt'

  return {
    async find(fileName) {
      const apps = parseHandlers(await shell({ DUCK_EXTENSION: extensionOf(fileName) }))
      return apps.length || extensionOf(fileName).toLowerCase() !== '.txt' ? apps : [{ id: notepad, name: 'Notepad', path: notepad }]
    },
    async open(app, file) {
      // Executables of packaged applications cannot be started by path.
      if (existsSync(app.path) && !/\\WindowsApps\\/i.test(app.path)) return launch(app.path, [file])
      try { await shell({ DUCK_EXTENSION: extensionOf(file), DUCK_HANDLER: app.id, DUCK_FILE: file }) }
      catch (e) { throw new BackendError('local-not-found', `Cannot open ${app.name}`, { cause: e }) }
    },
  }
}
