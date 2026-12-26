# Writes the certificates of this folder: .venv-test/Scripts/python.exe test/core/auth/fixtures/generate.py
import datetime, ipaddress, os
from cryptography import x509
from cryptography.x509.oid import NameOID, ExtendedKeyUsageOID
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec
out = os.path.dirname(os.path.abspath(__file__))
def d(y): return datetime.datetime(y, 1, 1, tzinfo=datetime.timezone.utc)
def name(cn): return x509.Name([x509.NameAttribute(NameOID.COUNTRY_NAME, 'CH'), x509.NameAttribute(NameOID.ORGANIZATION_NAME, 'UploadDuck Test'), x509.NameAttribute(NameOID.COMMON_NAME, cn)])
def make(cn, sans, issuer=None, issuer_key=None, ca=False, start=2020, end=2120):
    key = ec.generate_private_key(ec.SECP256R1())
    b = x509.CertificateBuilder().subject_name(name(cn)).issuer_name(issuer or name(cn)).public_key(key.public_key()).serial_number(x509.random_serial_number()).not_valid_before(d(start)).not_valid_after(d(end))
    b = b.add_extension(x509.BasicConstraints(ca=ca, path_length=None), critical=True)
    b = b.add_extension(x509.SubjectKeyIdentifier.from_public_key(key.public_key()), critical=False)
    if issuer_key: b = b.add_extension(x509.AuthorityKeyIdentifier.from_issuer_public_key(issuer_key.public_key()), critical=False)
    if sans: b = b.add_extension(x509.SubjectAlternativeName(sans), critical=False)
    if ca: b = b.add_extension(x509.KeyUsage(False, False, False, False, False, True, True, False, False), critical=True)
    else: b = b.add_extension(x509.ExtendedKeyUsage([ExtendedKeyUsageOID.SERVER_AUTH]), critical=False)
    return key, b.sign(issuer_key or key, hashes.SHA256())
def pem(c): return c.public_bytes(serialization.Encoding.PEM).decode()
def kpem(k): return k.private_bytes(serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8, serialization.NoEncryption()).decode()
cak, ca = make('UploadDuck Test CA', None, ca=True)
sk, s = make('files.test', [x509.DNSName('files.test'), x509.DNSName('*.files.test'), x509.IPAddress(ipaddress.ip_address('127.0.0.1')), x509.IPAddress(ipaddress.ip_address('::1'))], ca.subject, cak)
ek, e = make('old.test', [x509.DNSName('old.test')], start=2000, end=2001)
open(out + '/ca.pem', 'w', newline='\n').write(pem(ca))
open(out + '/server.pem', 'w', newline='\n').write(pem(s) + pem(ca) + kpem(sk))
open(out + '/expired.pem', 'w', newline='\n').write(pem(e) + kpem(ek))
