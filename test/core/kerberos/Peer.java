import java.io.BufferedReader;
import java.io.File;
import java.io.InputStreamReader;
import java.nio.charset.StandardCharsets;
import java.util.Base64;
import java.util.HashMap;
import java.util.Map;
import java.util.concurrent.Callable;
import javax.security.auth.Subject;
import javax.security.auth.login.AppConfigurationEntry;
import javax.security.auth.login.Configuration;
import javax.security.auth.login.LoginContext;
import org.apache.kerby.kerberos.kerb.server.KdcConfigKey;
import org.apache.kerby.kerberos.kerb.server.SimpleKdcServer;
import org.ietf.jgss.GSSContext;
import org.ietf.jgss.GSSCredential;
import org.ietf.jgss.GSSException;
import org.ietf.jgss.GSSManager;
import org.ietf.jgss.GSSName;
import org.ietf.jgss.MessageProp;
import org.ietf.jgss.Oid;

/**
 * Independent peers for the Kerberos tests: Apache Kerby as KDC and the GSS-API of the JDK as service. Controlled by lines on
 * the standard input; every line gets one line as answer. Binary data is Base64, `-` stands for none.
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
      default -> throw new IllegalArgumentException(a[0]);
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
