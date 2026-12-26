// uduck.exe: runs dist/cli.cjs with the Node.js inside UploadDuck.exe. Lives in resources\bin of the installed application.
// A batch file cannot do this safely: cmd.exe interprets & | > ^ % in the arguments once more, and names of remote files may contain them.
// Compiled by build/cli/launcher.mjs with the compiler that is part of Windows, which knows C# 5.
using System;
using System.ComponentModel;
using System.IO;
using System.IO.Pipes;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Principal;

static class Launcher {
  static IntPtr child;
  static NamedPipeServerStream control;
  static volatile bool listening;
  static int interruptions;

  static int Main() {
    string bin = AppDomain.CurrentDomain.BaseDirectory;
    string application = Path.GetFullPath(Path.Combine(bin, @"..\..\UploadDuck.exe"));
    string script = Path.GetFullPath(Path.Combine(bin, @"..\app.asar\dist\cli.cjs"));
    try { return Run(application, "\"" + application + "\" \"" + script + "\"" + Arguments(Environment.CommandLine)); } catch (Win32Exception e) {
      Console.Error.WriteLine("uduck: " + application + ": " + e.Message);
      return 1;
    }
  }

  /// Everything after the name of the program, exactly as it was given.
  static string Arguments(string line) {
    int i = 0;
    for (bool quoted = false; i < line.Length && (quoted || (line[i] != ' ' && line[i] != '\t')); i++) if (line[i] == '"') quoted = !quoted;
    return line.Substring(i);
  }

  static int Run(string application, string command) {
    Environment.SetEnvironmentVariable("ELECTRON_RUN_AS_NODE", "1");
    // Electron never sees Ctrl+C as a signal but is ended by it. Therefore it runs in a group that ignores the key, and hears about it here.
    string name = "uduck-" + Guid.NewGuid().ToString("N");
    // By default everybody on this computer may connect, and whoever is first would get the message instead of uduck.
    PipeSecurity security = new PipeSecurity();
    security.AddAccessRule(new PipeAccessRule(WindowsIdentity.GetCurrent().User, PipeAccessRights.FullControl, AccessControlType.Allow));
    control = new NamedPipeServerStream(name, PipeDirection.Out, 1, PipeTransmissionMode.Byte, PipeOptions.Asynchronous, 0, 0, security);
    control.BeginWaitForConnection(delegate(IAsyncResult result) { try { control.EndWaitForConnection(result); listening = true; } catch (IOException) { } catch (ObjectDisposedException) { } }, null);
    Environment.SetEnvironmentVariable("UDUCK_CONTROL", @"\\.\pipe\" + name);
    // Whoever ends this program, for example a build server after a timeout, means the transfer. What uduck starts itself, such as a browser, goes on.
    IntPtr job = CreateJobObject(IntPtr.Zero, null);
    JobLimits limits = new JobLimits();
    limits.Flags = KillOnClose | SilentBreakaway;
    SetInformationJobObject(job, ExtendedLimits, ref limits, Marshal.SizeOf(limits));
    StartupInfo startup = new StartupInfo();
    startup.Size = Marshal.SizeOf(startup);
    startup.Flags = UseStandardHandles;
    startup.Input = Inherited(-10);
    startup.Output = Inherited(-11);
    startup.Error = Inherited(-12);
    SetConsoleCtrlHandler(OnControl, true);
    ProcessInformation process;
    if (!CreateProcess(application, command, IntPtr.Zero, IntPtr.Zero, true, Suspended | NewGroup, IntPtr.Zero, null, ref startup, out process)) throw new Win32Exception();
    child = process.Process;
    AssignProcessToJobObject(job, child);
    ResumeThread(process.Thread);
    WaitForSingleObject(child, Infinite);
    uint code;
    if (!GetExitCodeProcess(child, out code)) throw new Win32Exception();
    return unchecked((int)code);
  }

  static readonly ControlHandler OnControl = delegate(uint signal) {
    if (signal == 0) Interrupt();
    // Windows ends this program when the handler returns after the window was closed or the user logs off.
    else if (signal > 1 && child != IntPtr.Zero) WaitForSingleObject(child, Infinite);
    return true;
  };

  /// The first time uduck ends its connections, the second time it ends at once. Both need it to be alive.
  static void Interrupt() {
    if (child == IntPtr.Zero) return;
    if (listening && ++interruptions < 3) try { control.WriteByte(3); return; } catch (IOException) { }
    TerminateProcess(child, 130);
  }

  static IntPtr Inherited(int id) {
    IntPtr handle = GetStdHandle(id);
    if (handle != IntPtr.Zero && handle != new IntPtr(-1)) SetHandleInformation(handle, 1, 1);
    return handle;
  }

  const uint UseStandardHandles = 0x100, Suspended = 4, NewGroup = 0x200, Infinite = 0xffffffff, KillOnClose = 0x2000, SilentBreakaway = 0x1000;
  const int ExtendedLimits = 9;
  delegate bool ControlHandler(uint signal);

  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  struct StartupInfo {
    public int Size; public string Reserved, Desktop, Title; public uint X, Y, Width, Height, Columns, Rows, Fill, Flags;
    public short Show, Reserved2; public IntPtr Reserved3, Input, Output, Error;
  }
  [StructLayout(LayoutKind.Sequential)]
  struct ProcessInformation { public IntPtr Process, Thread; public uint ProcessId, ThreadId; }
  /// JOBOBJECT_EXTENDED_LIMIT_INFORMATION
  [StructLayout(LayoutKind.Sequential)]
  struct JobLimits {
    public long ProcessTime, JobTime; public uint Flags; public UIntPtr MinimumSet, MaximumSet; public uint Processes; public UIntPtr Affinity; public uint Priority, Scheduling;
    public ulong Reads, Writes, Others, ReadBytes, WriteBytes, OtherBytes; public UIntPtr ProcessMemory, JobMemory, PeakProcessMemory, PeakJobMemory;
  }

  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern bool CreateProcess(string application, string command, IntPtr processSecurity, IntPtr threadSecurity, bool inherit, uint flags, IntPtr environment, string folder, ref StartupInfo startup, out ProcessInformation process);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] static extern IntPtr CreateJobObject(IntPtr security, string name);
  [DllImport("kernel32.dll")] static extern bool SetInformationJobObject(IntPtr job, int kind, ref JobLimits limits, int size);
  [DllImport("kernel32.dll")] static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
  [DllImport("kernel32.dll")] static extern uint ResumeThread(IntPtr thread);
  [DllImport("kernel32.dll")] static extern bool TerminateProcess(IntPtr process, uint code);
  [DllImport("kernel32.dll")] static extern uint WaitForSingleObject(IntPtr handle, uint milliseconds);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool GetExitCodeProcess(IntPtr process, out uint code);
  [DllImport("kernel32.dll")] static extern IntPtr GetStdHandle(int id);
  [DllImport("kernel32.dll")] static extern bool SetHandleInformation(IntPtr handle, uint mask, uint flags);
  [DllImport("kernel32.dll")] static extern bool SetConsoleCtrlHandler(ControlHandler handler, bool add);
}
