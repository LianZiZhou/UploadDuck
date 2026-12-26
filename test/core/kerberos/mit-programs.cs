using System;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Reflection;
using System.Security.AccessControl;
using System.Threading;

/// Stand-in for klist.exe and kcpytkt.exe of MIT Kerberos for Windows, depending on its name. It follows the source of MIT Kerberos
/// 1.21 (src/clients/klist, src/clients/kcpytkt, src/lib/krb5/ccache/cc_file.c); it has never been compared with the real programs.
/// Files in its folder control it: `listing` (output of klist), `ticket` (entry that kcpytkt appends), `mode`. It adds to `calls`.
static class MitPrograms {
  static int Main(string[] args) {
    var file = Assembly.GetExecutingAssembly().Location;
    var folder = Path.GetDirectoryName(file);
    var program = Path.GetFileNameWithoutExtension(file);
    Func<string, string> at = name => Path.Combine(folder, name);
    var mode = File.Exists(at("mode")) ? File.ReadAllText(at("mode")) : "";
    var target = args.FirstOrDefault(a => a.StartsWith("FILE:"));
    var permissions = target == null ? "" : Directory.GetAccessControl(Path.GetDirectoryName(target.Substring(5))).GetSecurityDescriptorSddlForm(AccessControlSections.Access);
    using (var mutex = new Mutex(false, "uploadduck-test-" + folder.Replace('\\', '/'))) {
      mutex.WaitOne();
      File.AppendAllText(at("calls"), string.Join("|", new[] { program, Environment.CurrentDirectory, permissions }.Concat(args)) + "\n");
      mutex.ReleaseMutex();
    }
    if (mode == program + " hangs") Thread.Sleep(60000);
    if (mode == program + " fails") { Console.Error.WriteLine(program + ": invented failure"); return 1; }
    if (program == "klist") {
      if (mode == "klist leaves a server") Process.Start(new ProcessStartInfo(at("server.exe")) { UseShellExecute = false });
      if (!File.Exists(at("listing"))) { Console.Error.WriteLine("klist: No credentials cache found (filename: API:)"); return 1; }
      var listing = File.ReadAllBytes(at("listing"));
      Console.OpenStandardOutput().Write(listing, 0, listing.Length);
      return 0;
    }
    if (program == "server") { Thread.Sleep(5000); return 0; }
    if (args.Length < 4 || args[0] != "-c" || target == null) return 1;
    // krb5_cc_store_cred opens the file without creating it, reads the header and appends.
    try {
      using (var cache = new FileStream(target.Substring(5), FileMode.Open, FileAccess.ReadWrite, FileShare.None)) {
        if (cache.ReadByte() != 5 || cache.ReadByte() != 4 || cache.ReadByte() != 0 || cache.ReadByte() != 0) return 1;
        cache.Seek(0, SeekOrigin.End);
        var ticket = File.ReadAllBytes(at("ticket"));
        cache.Write(ticket, 0, ticket.Length);
      }
    } catch (IOException e) { Console.Error.WriteLine(e.Message); return 1; }
    return 0;
  }
}
