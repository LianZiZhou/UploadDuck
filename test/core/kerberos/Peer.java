import java.io.BufferedReader;
import java.io.File;
import java.io.IOException;
import java.io.InputStreamReader;
import java.net.InetAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.nio.charset.StandardCharsets;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.Base64;
import java.util.HashMap;
import java.util.Map;
import java.util.concurrent.Callable;
import java.util.concurrent.CompletionException;
import java.util.concurrent.ConcurrentHashMap;
import javax.security.auth.Subject;
import javax.security.auth.login.AppConfigurationEntry;
import javax.security.auth.login.Configuration;
import javax.security.auth.login.LoginContext;
import org.apache.kerby.kerberos.kerb.server.KdcConfigKey;
import org.apache.kerby.kerberos.kerb.server.SimpleKdcServer;
import org.apache.sshd.server.SshServer;
import org.apache.sshd.server.auth.UserAuthFactory;
import org.apache.sshd.server.auth.gss.GSSAuthenticator;
import org.apache.sshd.server.auth.gss.UserAuthGSSFactory;
import org.apache.sshd.server.auth.password.UserAuthPasswordFactory;
import org.apache.sshd.server.command.AbstractCommandSupport;
import org.apache.sshd.server.keyprovider.SimpleGeneratorHostKeyProvider;
import org.apache.sshd.server.session.ServerSession;
import org.ietf.jgss.GSSContext;
import org.ietf.jgss.GSSCredential;
import org.ietf.jgss.GSSException;
import org.ietf.jgss.GSSManager;
import org.ietf.jgss.GSSName;
import org.ietf.jgss.MessageProp;
import org.ietf.jgss.Oid;

/**
 * Independent peers for the Kerberos tests: Apache Kerby as KDC, the GSS-API of the JDK as service and Apache MINA SSHD.
 * Controlled by lines on the standard input; every line gets one line as answer. Binary data is Base64, `-` stands for none.
 */
public final class Peer {
  private static final Map<String, SimpleKdcServer> KDCS = new HashMap<>();
  private static final Map<String, Subject> SERVICES = new HashMap<>();
  private static final Map<String, GSSContext> CONTEXTS = new HashMap<>();

  public static void main(String[] args) throws Exception {
    var input = new BufferedReader(new InputStreamReader(System.in, StandardCharsets.UTF_8));
    for (String line; (line = input.readLine()) != null;) {
      String answer;
      try {
        answer = "ok " + run(line.split(" "));
      } catch (Throwable e) {
        var cause = e.getCause() != null ? e.getCause() : e;
        answer = "error " + String.valueOf(cause).replaceAll("\\s+", " ");
      }
      System.out.println("peer: " + answer);
    }
    for (var kdc : KDCS.values()) kdc.stop();
    System.exit(0);
  }

  private static String run(String[] a) throws Exception {
    switch (a[0]) {
      // kdc <realm> <port> <folder> <udp|tcp|both>
      case "kdc" -> {
        var kdc = new SimpleKdcServer();
        var folder = new File(a[3]);
        folder.mkdirs();
        kdc.setWorkDir(folder);
        kdc.setKdcRealm(a[1]);
        kdc.setKdcHost("127.0.0.1");
        kdc.setAllowTcp(!a[4].equals("udp"));
        kdc.setAllowUdp(!a[4].equals("tcp"));
        if (!a[4].equals("udp")) kdc.setKdcTcpPort(Integer.parseInt(a[2]));
        if (!a[4].equals("tcp")) kdc.setKdcUdpPort(Integer.parseInt(a[2]));
        kdc.getKdcConfig().setString(KdcConfigKey.ENCRYPTION_TYPES, "aes256-cts-hmac-sha1-96 aes128-cts-hmac-sha1-96");
        kdc.init();
        kdc.start();
        KDCS.put(a[1], kdc);
        return "-";
      }
      // principal <kdc realm> <principal> <password>
      case "principal" -> { KDCS.get(a[1]).getKadmin().addPrincipal(a[2], a[3]); return "-"; }
      // keytab <kdc realm> <principal> <file>
      case "keytab" -> { KDCS.get(a[1]).getKadmin().exportKeytab(new File(a[3]), a[2]); return "-"; }
      // kinit <kdc realm> <principal> <password> <cache>: with the client of Kerby
      case "kinit" -> {
        var client = KDCS.get(a[1]).getKrbClient();
        client.storeTicket(client.requestTgt(a[2], a[3]), new File(a[4]));
        return "-";
      }
      // configure <krb5.conf>: for the JDK
      case "configure" -> { System.setProperty("java.security.krb5.conf", a[1]); return "-"; }
      // service <keytab>
      case "service" -> { SERVICES.put(a[1], login(a[1])); return "-"; }
      // accept <context> <keytab> <token>: a new context when the name is not known
      case "accept" -> {
        var context = CONTEXTS.get(a[1]);
        if (context == null) CONTEXTS.put(a[1], context = as(SERVICES.get(a[2]), Peer::acceptor));
        var current = context;
        var token = decode(a[3]);
        var reply = as(SERVICES.get(a[2]), () -> current.acceptSecContext(token, 0, token.length));
        return encode(reply) + " " + current.isEstablished();
      }
      case "peer" -> {
        var c = CONTEXTS.get(a[1]);
        return c.getSrcName() + " " + c.getTargName() + " " + (c.getMutualAuthState() ? "mutual" : "") + (c.getIntegState() ? ",integrity" : "") + (c.getCredDelegState() ? ",delegated" : "") + (c.getReplayDetState() ? ",replay" : "") + (c.getSequenceDetState() ? ",sequence" : "");
      }
      // verify <context> <mic> <data>
      case "verify" -> {
        var mic = decode(a[2]);
        var data = decode(a[3]);
        CONTEXTS.get(a[1]).verifyMIC(mic, 0, mic.length, data, 0, data.length, new MessageProp(0, false));
        return "-";
      }
      case "sign" -> { var data = decode(a[2]); return encode(CONTEXTS.get(a[1]).getMIC(data, 0, data.length, new MessageProp(0, false))); }
      // delegate <context> <service@host>: logs in to another service on behalf of the user
      case "delegate" -> {
        var manager = GSSManager.getInstance();
        var credential = CONTEXTS.get(a[1]).getDelegCred();
        var context = manager.createContext(manager.createName(a[2], GSSName.NT_HOSTBASED_SERVICE), kerberos(), credential, GSSContext.DEFAULT_LIFETIME);
        return credential.getName() + " " + encode(context.initSecContext(new byte[0], 0, 0));
      }
      // ssh <port> <service> <keytab> <folder> <methods>: user `duck`, password `invented-quack`; commands print the user name
      case "ssh" -> {
        var server = SshServer.setUpDefaultServer();
        server.setHost("127.0.0.1");
        server.setPort(Integer.parseInt(a[1]));
        server.setKeyPairProvider(new SimpleGeneratorHostKeyProvider(Path.of(a[4], "host-key-" + a[1])));
        // The default lets every user of the realm log in as anybody.
        var gss = new GSSAuthenticator() {
          private final Map<ServerSession, String> users = new ConcurrentHashMap<>();
          @Override public boolean validateInitialUser(ServerSession session, String user) { users.put(session, user); return true; }
          @Override public boolean validateIdentity(ServerSession session, String identity) { return identity.equals(users.get(session) + "@QUACK.TEST"); }
        };
        gss.setServicePrincipalName(a[2]);
        gss.setKeytabFile(a[3]);
        server.setGSSAuthenticator(gss);
        server.setPasswordAuthenticator((user, password, session) -> user.equals("duck") && password.equals("invented-quack"));
        var factories = new ArrayList<UserAuthFactory>();
        if (a[5].contains("gssapi")) factories.add(UserAuthGSSFactory.INSTANCE);
        if (a[5].contains("password")) factories.add(UserAuthPasswordFactory.INSTANCE);
        server.setUserAuthFactories(factories);
        server.setCommandFactory((channel, command) -> new AbstractCommandSupport(command, null) {
          @Override public void run() {
            try {
              getOutputStream().write((getServerSession().getUsername() + "\n").getBytes(StandardCharsets.UTF_8));
              getOutputStream().flush();
              onExit(0);
            } catch (IOException e) { onExit(1); }
          }
        });
        server.start();
        return "-";
      }
      // proxy <port> <keytab> <schemes>: HTTP proxy that answers CONNECT requests with a ticket; `basic` is offered but never accepted
      case "proxy" -> {
        var server = new ServerSocket(Integer.parseInt(a[1]), 50, InetAddress.getByName("127.0.0.1"));
        Thread.startVirtualThread(() -> {
          try {
            for (;;) {
              var socket = server.accept();
              Thread.startVirtualThread(() -> { try (socket) { tunnel(socket, SERVICES.get(a[2]), a[3].split(",")); } catch (Exception e) { /* the client sees a closed connection */ } });
            }
          } catch (IOException e) { /* closed */ }
        });
        return "-";
      }
      default -> throw new IllegalArgumentException(a[0]);
    }
  }

  private static void tunnel(Socket client, Subject service, String[] schemes) throws Exception {
    var in = client.getInputStream();
    var out = client.getOutputStream();
    for (;;) {
      var head = new StringBuilder();
      while (head.indexOf("\r\n\r\n") < 0) { int c = in.read(); if (c < 0) return; head.append((char) c); }
      var token = head.toString().lines().filter(l -> l.startsWith("Proxy-Authorization: Negotiate ")).map(l -> l.substring(31)).findFirst();
      var context = as(service, Peer::acceptor);
      byte[] reply = null;
      if (token.isPresent()) try { reply = as(service, () -> { var t = decode(token.get()); return context.acceptSecContext(t, 0, t.length); }); } catch (CompletionException e) { /* refused below */ }
      if (!context.isEstablished()) {
        var answer = new StringBuilder("HTTP/1.1 407 Proxy Authentication Required\r\nContent-Length: 0\r\n");
        for (var scheme : schemes) answer.append("Proxy-Authenticate: ").append(scheme).append(scheme.equals("Basic") ? " realm=\"proxy\"" : "").append("\r\n");
        out.write(answer.append("\r\n").toString().getBytes(StandardCharsets.ISO_8859_1));
        continue;
      }
      var target = head.substring(8, head.indexOf(" HTTP/")).split(":");
      try (var remote = new Socket("127.0.0.1", Integer.parseInt(target[1]))) {
        out.write(("HTTP/1.1 200 Connected\r\nX-User: " + context.getSrcName() + "\r\n" + (reply == null ? "" : "Proxy-Authenticate: Negotiate " + encode(reply) + "\r\n") + "\r\n").getBytes(StandardCharsets.ISO_8859_1));
        var back = Thread.startVirtualThread(() -> { try { remote.getInputStream().transferTo(out); client.shutdownOutput(); } catch (IOException e) { /* closed */ } });
        in.transferTo(remote.getOutputStream());
        remote.shutdownOutput();
        back.join();
      }
      return;
    }
  }

  private static GSSContext acceptor() throws GSSException {
    var manager = GSSManager.getInstance();
    return manager.createContext(manager.createCredential(null, GSSCredential.INDEFINITE_LIFETIME, new Oid[] {kerberos(), new Oid("1.3.6.1.5.5.2")}, GSSCredential.ACCEPT_ONLY));
  }
  private static Oid kerberos() throws GSSException { return new Oid("1.2.840.113554.1.2.2"); }
  private static <T> T as(Subject subject, Callable<T> action) { return Subject.callAs(subject, action); }

  private static Subject login(String keytab) throws Exception {
    var options = Map.of("useKeyTab", "true", "keyTab", keytab, "storeKey", "true", "isInitiator", "false", "principal", "*", "doNotPrompt", "true", "refreshKrb5Config", "true");
    var context = new LoginContext("service", null, null, new Configuration() {
      @Override public AppConfigurationEntry[] getAppConfigurationEntry(String name) {
        return new AppConfigurationEntry[] {new AppConfigurationEntry("com.sun.security.auth.module.Krb5LoginModule", AppConfigurationEntry.LoginModuleControlFlag.REQUIRED, options)};
      }
    });
    context.login();
    return context.getSubject();
  }

  private static byte[] decode(String text) { return text.equals("-") ? new byte[0] : Base64.getDecoder().decode(text); }
  private static String encode(byte[] data) { return data == null || data.length == 0 ? "-" : Base64.getEncoder().encodeToString(data); }
}
