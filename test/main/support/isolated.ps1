# Starts a program in a window station of its own: it has a separate clipboard and its windows are invisible, so tests cannot
# disturb the person at the computer. Usage: isolated.ps1 <timeout ms> <program> [arguments...]; returns its exit code.
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Text;
public static class Isolated {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)] struct StartupInfo { public int cb; public string reserved, desktop, title; public int x, y, w, h, cx, cy, fill, flags; public short show, reserved2; public IntPtr p, i, o, e; }
  [StructLayout(LayoutKind.Sequential)] struct ProcessInfo { public IntPtr process, thread; public int pid, tid; }
  [DllImport("user32", CharSet = CharSet.Unicode, SetLastError = true)] static extern IntPtr CreateWindowStation(string name, int flags, uint access, IntPtr security);
  [DllImport("user32", CharSet = CharSet.Unicode, SetLastError = true)] static extern bool GetUserObjectInformation(IntPtr obj, int index, StringBuilder info, int length, out int needed);
  [DllImport("user32", SetLastError = true)] static extern IntPtr GetProcessWindowStation();
  [DllImport("user32", SetLastError = true)] static extern bool SetProcessWindowStation(IntPtr station);
  [DllImport("user32", CharSet = CharSet.Unicode, SetLastError = true)] static extern IntPtr CreateDesktop(string name, IntPtr device, IntPtr mode, int flags, uint access, IntPtr security);
  [DllImport("kernel32", CharSet = CharSet.Unicode, SetLastError = true)] static extern bool CreateProcess(string app, StringBuilder command, IntPtr a, IntPtr b, bool inherit, int flags, IntPtr env, string cwd, ref StartupInfo si, out ProcessInfo pi);
  [DllImport("kernel32")] static extern int WaitForSingleObject(IntPtr h, int ms);
  [DllImport("kernel32")] static extern bool GetExitCodeProcess(IntPtr h, out int code);
  [DllImport("kernel32")] static extern bool TerminateProcess(IntPtr h, int code);
  static void Check(bool ok) { if (!ok) throw new Win32Exception(); }
  public static int Run(string command, int timeout) {
    IntPtr own = GetProcessWindowStation();
    // Only administrators may choose a name; otherwise the system derives one from the logon session.
    IntPtr station = CreateWindowStation(null, 0, 0x37F, IntPtr.Zero); Check(station != IntPtr.Zero);
    if (station == own) throw new Exception("No separate window station available");
    var name = new StringBuilder(256); int needed; Check(GetUserObjectInformation(station, 2, name, 512, out needed));
    Check(SetProcessWindowStation(station));
    IntPtr desktop = CreateDesktop("Default", IntPtr.Zero, IntPtr.Zero, 0, 0x1FF, IntPtr.Zero);
    int error = Marshal.GetLastWin32Error();
    Check(SetProcessWindowStation(own));
    if (desktop == IntPtr.Zero) throw new Win32Exception(error);
    var si = new StartupInfo(); si.cb = Marshal.SizeOf(typeof(StartupInfo)); si.desktop = name + "\\Default";
    ProcessInfo pi;
    Check(CreateProcess(null, new StringBuilder(command), IntPtr.Zero, IntPtr.Zero, false, 0x08000000, IntPtr.Zero, null, ref si, out pi));
    if (WaitForSingleObject(pi.process, timeout) != 0) { TerminateProcess(pi.process, 124); return 124; }
    int code; GetExitCodeProcess(pi.process, out code); return code;
  }
}
'@
$command = ($args[1..($args.Count - 1)] | ForEach-Object { '"' + $_ + '"' }) -join ' '
exit [Isolated]::Run($command, [int]$args[0])
