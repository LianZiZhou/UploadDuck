"""pyftpdlib with switches for the FTP tests. Takes a JSON object as argument and prints the port."""

import datetime
import json
import os
import sys

from pyftpdlib.authorizers import DummyAuthorizer
from pyftpdlib.filesystems import AbstractedFS
from pyftpdlib.handlers import DTPHandler, FTPHandler, ThrottledDTPHandler, TLS_DTPHandler, TLS_FTPHandler
from pyftpdlib.servers import FTPServer

config = json.loads(sys.argv[1])
secure = config.get('tls', 'none') != 'none'
modes = {}


class ModeFilesystem(AbstractedFS):
    """Remembers permissions, which Windows cannot store."""

    def chmod(self, path, mode):
        os.stat(path)
        modes[os.path.normcase(path)] = mode

    def _patch(self, path, st):
        mode = modes.get(os.path.normcase(path))
        if mode is None:
            return st
        return os.stat_result((st.st_mode & ~0o7777 | mode, *st[1:]))

    def stat(self, path):
        return self._patch(path, os.stat(path))

    def lstat(self, path):
        return self._patch(path, os.lstat(path))


base = TLS_FTPHandler if secure else FTPHandler


class Handler(base):
    abstracted_fs = ModeFilesystem
    proto_cmds = {k: v for k, v in base.proto_cmds.items() if k not in config.get('disable', [])}
    encoding = config.get('encoding', 'utf8')
    unicode_errors = 'surrogateescape' if encoding == 'utf8' else 'replace'
    masquerade_address = config.get('masquerade')
    auth_failed_timeout = 0.1
    max_login_attempts = config.get('maxLoginAttempts', 3)
    timeout = config.get('timeout', 300)
    use_sendfile = False

    def __init__(self, *args, **kwargs):
        super().__init__(*args, **kwargs)
        if 'unix.mode' not in self._available_facts:
            self._available_facts = [*self._available_facts, 'unix.mode']

    if config.get('tls') == 'implicit':

        def handle(self):
            self.secure_connection(self.ssl_context)

        def handle_ssl_established(self):
            FTPHandler.handle(self)

        def ftp_AUTH(self, arg):
            self.respond('550 not supposed to be used with implicit SSL.')


if config.get('throttle'):

    class Throttled(ThrottledDTPHandler):
        read_limit = write_limit = config['throttle']

    Handler.dtp_handler = Throttled

if secure:
    from cryptography import x509
    from cryptography.hazmat.primitives import hashes, serialization
    from cryptography.hazmat.primitives.asymmetric import ec
    from cryptography.hazmat.primitives.serialization import pkcs12
    from cryptography.x509.oid import NameOID
    from OpenSSL import SSL, crypto

    def certificate(name):
        key = ec.generate_private_key(ec.SECP256R1())
        subject = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, name)])
        now = datetime.datetime.now(datetime.timezone.utc)
        builder = x509.CertificateBuilder().subject_name(subject).issuer_name(subject).public_key(key.public_key())
        builder = builder.serial_number(x509.random_serial_number())
        builder = builder.not_valid_before(now - datetime.timedelta(days=1)).not_valid_after(now + datetime.timedelta(days=1))
        builder = builder.add_extension(x509.BasicConstraints(ca=True, path_length=None), critical=True)
        return key, builder.sign(key, hashes.SHA256())

    key, cert = certificate('localhost')
    context = SSL.Context(SSL.TLS_SERVER_METHOD)
    context.use_privatekey(crypto.PKey.from_cryptography_key(key))
    context.use_certificate(crypto.X509.from_cryptography(cert))
    context.set_session_id(b'uploadduck')
    if config.get('tlsMax') == '1.2':
        context.set_max_proto_version(SSL.TLS1_2_VERSION)
    if config.get('clientCertificate'):
        client_key, client = certificate('duck')
        with open(config['clientCertificate'], 'wb') as f:
            f.write(pkcs12.serialize_key_and_certificates(
                b'duck', client_key, client, None, serialization.BestAvailableEncryption(b'quack')))
        context.get_cert_store().add_cert(crypto.X509.from_cryptography(client))
        context.set_verify(SSL.VERIFY_PEER | SSL.VERIFY_FAIL_IF_NO_PEER_CERT, lambda *args: args[-1])
    Handler.ssl_context = context
    Handler.tls_control_required = config.get('tlsRequired', False)
    Handler.tls_data_required = config.get('tlsRequired', False)

    class DataHandler(TLS_DTPHandler):
        """Insists on resumed sessions like vsftpd (require_ssl_reuse) and ProFTPD."""

        def handle_ssl_established(self):
            super().handle_ssl_established()
            if config.get('requireReuse') and not SSL._lib.SSL_session_reused(self.socket._ssl):
                self._resp = ('522 SSL connection failed; session reuse required', self.log_unused)
                self.close()

        def log_unused(self, *args):
            pass

    if not config.get('throttle'):
        Handler.dtp_handler = DataHandler
else:
    assert DTPHandler

authorizer = DummyAuthorizer()
authorizer.add_user('duck', 'quack', config['root'], perm='elradfmwMT')
authorizer.add_anonymous(config['root'], perm='elr', msg_login='Hello anonymous.')
Handler.authorizer = authorizer

server = FTPServer((config.get('address', '127.0.0.1'), 0), Handler)
print(server.address[1], flush=True)
server.serve_forever()
