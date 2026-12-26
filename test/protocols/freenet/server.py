"""wsgidav over TLS behind a filter that behaves like the hosted services.

Usage: server.py <json options>. Prints one JSON line with the port, then one JSON line per request.
Ends when standard input closes, so that a crashed test run leaves nothing behind.
"""
import datetime
import json
import os
import re
import secrets
import shutil
import ssl
import sys
import tempfile
import threading
from urllib.parse import parse_qs, quote, unquote
from xml.etree import ElementTree
from xml.sax.saxutils import escape

from cheroot import wsgi
from cheroot.ssl.builtin import BuiltinSSLAdapter
from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.x509.oid import NameOID
from wsgidav.wsgidav_app import WsgiDAVApp

OPTIONS = json.loads(sys.argv[1])
MOUNT = OPTIONS["mount"]
USER, PASSWORD = OPTIONS["user"], OPTIONS["password"]
WORK = tempfile.mkdtemp(prefix="server-", dir=OPTIONS["work"])
ROOT = os.path.join(WORK, "files")
SNAPSHOTS = os.path.join(WORK, "snapshots")
os.makedirs(ROOT)
os.makedirs(SNAPSHOTS)
OUTPUT = threading.Lock()


def emit(value):
    with OUTPUT:
        print(json.dumps(value), flush=True)


def certificate():
    key = ec.generate_private_key(ec.SECP256R1())
    name = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, "127.0.0.1")])
    now = datetime.datetime.now(datetime.timezone.utc)
    cert = (x509.CertificateBuilder().subject_name(name).issuer_name(name).public_key(key.public_key())
            .serial_number(x509.random_serial_number()).not_valid_before(now - datetime.timedelta(days=1))
            .not_valid_after(now + datetime.timedelta(days=2)).sign(key, hashes.SHA256()))
    path = os.path.join(WORK, "server.pem")
    with open(path, "wb") as f:
        f.write(key.private_bytes(serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8, serialization.NoEncryption()))
        f.write(cert.public_bytes(serialization.Encoding.PEM))
    return path


def answer(start_response, status, body="", content_type="application/xml; charset=utf-8", headers=()):
    data = body.encode("utf-8")
    start_response(status, [("Content-Type", content_type), ("Content-Length", str(len(data))), *headers])
    return [data]


def body_of(environ):
    return environ["wsgi.input"].read(int(environ.get("CONTENT_LENGTH") or 0))


def dav_app(path, root, anonymous):
    prefix = path.rstrip("/")
    # Not mapped as a share: wsgidav only finds shares with lower-case names.
    app = WsgiDAVApp({
        "provider_mapping": {"/": root}, "mount_path": prefix or None, "verbose": 0, "logging": {"enable": False}, "property_manager": True,
        "lock_storage": bool(OPTIONS.get("locks", True)), "dir_browser": {"enable": False},
        "http_authenticator": {"accept_basic": True, "accept_digest": False, "default_to_digest": False},
        "simple_dc": {"user_mapping": {"*": True if anonymous else {USER: {"password": PASSWORD}}}},
    })

    def mounted(environ, start_response):
        if environ["PATH_INFO"] != prefix and not environ["PATH_INFO"].startswith(prefix + "/"):
            return answer(start_response, "404 Not Found")
        return app({**environ, "SCRIPT_NAME": prefix, "PATH_INFO": environ["PATH_INFO"][len(prefix):] or "/"}, start_response)
    return mounted


class Hosted:
    """WebDAV with HTTP Basic login."""

    def __init__(self):
        self.dav = dav_app(MOUNT, ROOT, False)

    def __call__(self, environ, start_response):
        if OPTIONS.get("requireLength") and environ["REQUEST_METHOD"] == "PUT" and "chunked" in environ.get("HTTP_TRANSFER_ENCODING", "").lower():
            return answer(start_response, "501 Not Implemented",
                          '<?xml version="1.0" encoding="utf-8"?><d:error xmlns:d="DAV:" xmlns:s="http://sabredav.org/ns">'
                          "<s:exception>Sabre\\DAV\\Exception\\NotImplemented</s:exception><s:message>This server is not compatible with "
                          "OS/X finder. Consider using a different WebDAV client or webserver.</s:message></d:error>",
                          headers=[("Connection", "close")])
        return self.dav(environ, start_response)


class Portal:
    """CTERA Portal: form login, session cookie, token header and the documented methods of /ServicesPortal/api."""

    def __init__(self):
        self.dav = dav_app(MOUNT, ROOT, True)
        self.old = dav_app(MOUNT + "/.snapshots", SNAPSHOTS, True)
        self.sessions = {}

    def __call__(self, environ, start_response):
        path, method = environ["PATH_INFO"], environ["REQUEST_METHOD"]
        if path == "/test/expire" and method == "POST":
            self.sessions.clear()
            return answer(start_response, "200 OK")
        if path == "/ServicesPortal/api/login":
            if OPTIONS.get("loginRedirect"):
                body_of(environ)
                return answer(start_response, "302 Found", headers=[("Location", OPTIONS["loginRedirect"])])
            return self.login(environ, start_response)
        cookie = re.search(r"(?:^|;\s*)JSESSIONID=([^;]+)", environ.get("HTTP_COOKIE", ""))
        token = self.sessions.get(cookie.group(1)) if cookie else None
        if token is None:
            # Servlet containers read the rest of a request before they reuse the connection.
            body_of(environ)
            return answer(start_response, "302 Found", headers=[("Location", "/ServicesPortal/login.html")])
        if path == "/ServicesPortal/api/currentSession" and method == "GET":
            return answer(start_response, "200 OK", f'<obj><att id="username"><val>{escape(USER)}</val></att></obj>', headers=[("X-CTERA-TOKEN", token)])
        if environ.get("HTTP_X_CTERA_TOKEN") != token:
            return answer(start_response, "403 Forbidden", "<val>Missing token</val>")
        if path == "/ServicesPortal/api/logout" and method == "POST":
            del self.sessions[cookie.group(1)]
            return answer(start_response, "200 OK", "<val>Logged out</val>")
        if path == "/ServicesPortal/api" and method == "POST":
            return self.execute(ElementTree.fromstring(body_of(environ)), start_response)
        if path.startswith(MOUNT + "/.snapshots/"):
            return self.old(environ, start_response)
        if method == "PUT":
            self.snapshot(path[len(MOUNT):])
        return self.dav(environ, start_response)

    def login(self, environ, start_response):
        form = parse_qs(body_of(environ).decode())
        valid = environ["REQUEST_METHOD"] == "POST" and environ.get("CONTENT_TYPE", "").startswith("application/x-www-form-urlencoded")
        if not valid or form != {"j_username": [USER], "j_password": [PASSWORD]}:
            return answer(start_response, "403 Forbidden", "<val>Login failed</val>")
        session = secrets.token_hex(16)
        self.sessions[session] = secrets.token_hex(16)
        return answer(start_response, "200 OK", "<val>Login succeed</val>",
                      headers=[("Set-Cookie", f"JSESSIONID={session}; Path=/ServicesPortal; Secure; HttpOnly")])

    def snapshot(self, path):
        path = path.encode("latin-1").decode("utf-8")
        source = os.path.join(ROOT, *path.strip("/").split("/"))
        if not os.path.isfile(source) or os.path.getsize(source) == 0:
            return
        folder = os.path.join(SNAPSHOTS, str(len(os.listdir(SNAPSHOTS)) + 1), *path.strip("/").split("/")[:-1])
        os.makedirs(folder)
        shutil.copy2(source, folder)

    def execute(self, request, start_response):
        def attribute(node, name):
            found = node.find(f"att[@id='{name}']/*")
            return found.text if found is not None and found.tag == "val" else found

        if request.tag != "obj" or attribute(request, "type") != "user-defined":
            return answer(start_response, "400 Bad Request", "<val>Malformed request</val>")
        name, param = attribute(request, "name"), attribute(request, "param")
        if name == "listVersions" and not OPTIONS.get("snapshotsOnly"):
            return self.versions(param, start_response)
        if name == "listSnapshots":
            return self.snapshots(param, start_response)
        if name == "createShare":
            return self.share(param, attribute, start_response)
        return answer(start_response, "400 Bad Request", "<val>Unknown method</val>")

    def history(self, url):
        """Relative path and the stored copies of a file, newest first."""
        path = unquote(url[len(MOUNT):])
        numbers = sorted((int(n) for n in os.listdir(SNAPSHOTS)), reverse=True)
        copies = [(n, os.path.join(SNAPSHOTS, str(n), *path.strip("/").split("/"))) for n in numbers]
        return path, [(n, f) for n, f in copies if os.path.isfile(f)]

    def versions(self, url, start_response):
        path, copies = self.history(url)
        entries = [(f"{MOUNT}/{path}", os.path.join(ROOT, *path.strip("/").split("/")), True)]
        entries += [(f"{MOUNT}/.snapshots/{n}{path}", f, False) for n, f in copies]
        return answer(start_response, "200 OK", json.dumps([{
            "$class": "VersionsResp", "current": current, "deleted": False, "fullUrl": quote(full), "getcontentlength": os.path.getsize(f),
            "modifier": "Test User", "restorable": not current, "snapshotUrl": MOUNT, "timestamp": "2016-06-19T17:35:43",
            "fileRelativeTime": str(int(os.path.getmtime(f) * 1000)), "snapshotTime": "1467206304000",
        } for full, f, current in entries]), "application/json")

    def snapshots(self, url, start_response):
        path, copies = self.history(url)
        items = [(MOUNT, path, "true")] + [(f"{MOUNT}/.snapshots/{n}", path, "false") for n, _ in copies]
        return answer(start_response, "200 OK", "<list>" + "".join(
            f'<obj class="SnapshotResp"><att id="url"><val>{quote(u)}</val></att><att id="path"><val>{quote(p)}</val></att>'
            f'<att id="current"><val>{c}</val></att><att id="startTimestamp"><val>2016-06-19T17:35:43</val></att>'
            '<att id="calculatedTimestamp"><val>2016-06-20T17:35:43</val></att></obj>' for u, p, c in items) + "</list>")

    def share(self, param, attribute, start_response):
        share = attribute(param, "share")
        path = unquote(attribute(param, "url")[len(MOUNT):])
        valid = param.get("class") == "CreateShareParam" and share.get("class") == "ShareConfig" and attribute(share, "protectionLevel") == "publicLink" \
            and attribute(attribute(share, "invitee"), "type") == "external" and re.fullmatch(r"\d{4}-\d\d-\d\d", attribute(share, "expiration") or "2000-01-01")
        if not valid:
            return answer(start_response, "400 Bad Request", "<val>Malformed share</val>")
        if not os.path.exists(os.path.join(ROOT, *path.strip("/").split("/"))):
            return answer(start_response, "404 Not Found", '<obj><att id="msg"><val>Resource does not exist</val></att></obj>')
        link = f"https://{USER}.example/filelink/{attribute(share, 'accessMode')}/{attribute(share, 'expiration')}{quote(path)}"
        return answer(start_response, "200 OK", f'<obj class="ShareConfig"><att id="publicLink"><val>{escape(link)}</val></att></obj>')


def logged(app):
    names = ("HTTP_USER_AGENT", "HTTP_TRANSFER_ENCODING", "CONTENT_LENGTH", "HTTP_EXPECT", "HTTP_IF", "HTTP_AUTHORIZATION")

    def run(environ, start_response):
        headers = {n: environ[n] for n in names if environ.get(n)}
        if "HTTP_AUTHORIZATION" in headers:
            headers["HTTP_AUTHORIZATION"] = headers["HTTP_AUTHORIZATION"].split(" ")[0]
        emit({"method": environ["REQUEST_METHOD"], "path": environ["PATH_INFO"], "headers": headers})
        return app(environ, start_response)
    return run


server = wsgi.Server(("127.0.0.1", 0), logged(Portal() if OPTIONS.get("ctera") else Hosted()))
report = server.error_log


def report_faults(msg="", level=20, traceback=False):
    """Leaves out connections that a test closed early."""
    if not isinstance(sys.exc_info()[1], (ssl.SSLError, ConnectionError)):
        report(msg, level, traceback)


server.error_log = report_faults
pem = certificate()
server.ssl_adapter = BuiltinSSLAdapter(pem, pem)
server.prepare()
emit({"port": server.bind_addr[1]})
threading.Thread(target=server.serve, daemon=True).start()
sys.stdin.read()
server.stop()
shutil.rmtree(WORK, ignore_errors=True)
