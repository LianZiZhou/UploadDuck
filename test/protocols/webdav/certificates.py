"""Creates a CA, a server certificate and a client certificate (PKCS#12) in the given folder."""
import datetime
import ipaddress
import os
import sys

from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.hazmat.primitives.serialization import pkcs12
from cryptography.x509.oid import NameOID

folder = sys.argv[1]
now = datetime.datetime.now(datetime.timezone.utc)


def issue(name, issuer=None, ca=False):
    key = ec.generate_private_key(ec.SECP256R1())
    subject = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, name)])
    certificate = (
        x509.CertificateBuilder()
        .subject_name(subject)
        .issuer_name(issuer[1].subject if issuer else subject)
        .public_key(key.public_key())
        .serial_number(x509.random_serial_number())
        .not_valid_before(now - datetime.timedelta(days=1))
        .not_valid_after(now + datetime.timedelta(days=2))
        .add_extension(x509.BasicConstraints(ca=ca, path_length=None), critical=True)
        .add_extension(x509.SubjectAlternativeName([x509.DNSName("localhost"), x509.IPAddress(ipaddress.ip_address("127.0.0.1"))]), critical=False)
        .sign(issuer[0] if issuer else key, hashes.SHA256())
    )
    return key, certificate


def write(name, data):
    with open(os.path.join(folder, name), "wb") as f:
        f.write(data)


def key_pem(key):
    return key.private_bytes(serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8, serialization.NoEncryption())


ca = issue("Test CA", ca=True)
server = issue("localhost", ca)
client = issue("Client", ca)
write("ca.pem", ca[1].public_bytes(serialization.Encoding.PEM))
write("server.pem", server[1].public_bytes(serialization.Encoding.PEM))
write("server.key", key_pem(server[0]))
write("client.p12", pkcs12.serialize_key_and_certificates(b"client", client[0], client[1], [ca[1]], serialization.BestAvailableEncryption(b"p12 secret")))
