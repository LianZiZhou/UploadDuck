// Runs the SMB server of SMBLibrary on a port of the loopback interface, with accounts that exist only here.
using System;
using System.IO;
using System.Net;
using SMBLibrary;
using SMBLibrary.Authentication.GSSAPI;
using SMBLibrary.Authentication.NTLM;
using SMBLibrary.Server;
using SMBLibrary.Win32;

class LoopbackServer : SMBServer {
  public LoopbackServer(SMBShareCollection shares, GSSProvider security) : base(shares, security) { }
  public void Listen(int port, bool smb3) { Start(IPAddress.Loopback, SMBTransportType.DirectTCPTransport, port, false, true, smb3, null); }
}
static class Program {
  /** Arguments: port, folder, user, password, `2` or `3`. */
  static void Main(string[] args) {
    var shares = new SMBShareCollection();
    foreach (var name in new[] { "share", "readonly" }) {
      Directory.CreateDirectory(Path.Combine(args[1], name));
      var share = new FileSystemShare(name, new NTDirectoryFileSystem(Path.Combine(args[1], name)));
      var writable = name == "share";
      share.AccessRequested += (sender, request) => { request.Allow = writable || request.RequestedAccess == FileAccess.Read; };
      shares.Add(share);
    }
    var accounts = new IndependentNTLMAuthenticationProvider(user => string.Equals(user, args[2], StringComparison.OrdinalIgnoreCase) ? args[3] : null);
    new LoopbackServer(shares, new GSSProvider(accounts)).Listen(int.Parse(args[0]), args[4] == "3");
    System.Threading.Thread.Sleep(System.Threading.Timeout.Infinite);
  }
}
