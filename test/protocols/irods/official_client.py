"""Drives the mock server with the official python-irodsclient. Prints one JSON object with what the client observed."""
import json
import os
import sys
import tempfile

import irods.keywords as kw
from irods.access import iRODSAccess
from irods.exception import CAT_INVALID_AUTHENTICATION, CAT_NO_ACCESS_PERMISSION, USER_CHKSUM_MISMATCH, DataObjectDoesNotExist
from irods.meta import iRODSMeta
from irods.models import Collection, DataObject
from irods.session import iRODSSession

arguments = json.loads(sys.argv[1])
port, scheme, password, certificate = (arguments.get(k) for k in ('port', 'scheme', 'password', 'certificate'))

options = {}
if certificate:
    options = {
        'client_server_negotiation': 'request_server_negotiation', 'client_server_policy': 'CS_NEG_REQUIRE',
        'encryption_algorithm': 'AES-256-CBC', 'encryption_key_size': 32, 'encryption_num_hash_rounds': 16, 'encryption_salt_size': 8,
        'ssl_ca_certificate_file': certificate, 'ssl_verify_server': 'hostname',
    }


def connect(secret=password):
    return iRODSSession(host='127.0.0.1', port=port, user='alice', zone='tempZone', password=secret, irods_authentication_scheme=scheme, **options)


def expect(error, action):
    try:
        action()
    except error:
        return True
    return False


result = {}
home = '/tempZone/home/alice'
with connect() as session:
    result['version'] = list(session.server_version)
    if arguments.get('login_only'):
        result['home'] = session.collections.get(home).path
        print(json.dumps(result))
        sys.exit()

    base = home + "/official & 'quoted' <ü>"
    session.collections.create(base)
    data = bytes(range(256)) * 5000
    with tempfile.TemporaryDirectory() as folder:
        local = os.path.join(folder, 'local.bin')
        with open(local, 'wb') as f:
            f.write(data)
        path = base + '/data.bin'
        session.data_objects.put(local, path, **{kw.REG_CHKSUM_KW: ''})
        downloaded = os.path.join(folder, 'copy.bin')
        session.data_objects.get(path, downloaded)
        with open(downloaded, 'rb') as f:
            result['roundtrip'] = f.read() == data
        large = os.path.join(folder, 'large.bin')
        with open(large, 'wb') as f:
            f.write(data * 30)
        session.data_objects.put(large, base + '/large.bin', num_threads=3)
        session.data_objects.unlink(base + '/large.bin', force=True) if arguments.get('discard') else None

    obj = session.data_objects.get(path)
    result['size'] = obj.size
    result['owner'] = obj.owner_name
    result['checksum'] = obj.checksum
    result['chksum'] = session.data_objects.chksum(path)
    with obj.open('r') as f:
        f.seek(1000)
        result['range'] = f.read(300) == data[1000:1300]

    def mismatch():
        with session.data_objects.open(base + '/bad.bin', 'w', **{kw.VERIFY_CHKSUM_KW: 'sha2:AAAA', kw.OPR_TYPE_KW: 1}) as f:
            f.write(b'x')
    result['mismatch'] = expect(USER_CHKSUM_MISMATCH, mismatch)

    session.data_objects.move(path, base + '/renamed.bin')
    path = base + '/renamed.bin'
    session.data_objects.copy(path, base + '/copied.bin')
    session.data_objects.touch(path, seconds_since_epoch=1500000000)
    result['modified'] = int(session.data_objects.get(path).modify_time.timestamp())

    session.metadata.add(DataObject, path, iRODSMeta('temperature', '20', 'C'))
    session.metadata.add(DataObject, path, iRODSMeta('gone', '1'))
    session.metadata.remove(DataObject, path, iRODSMeta('gone', '1'))
    session.metadata.add(Collection, base, iRODSMeta('kind', "it's & <odd>"))
    result['metadata'] = [[m.name, m.value, m.units] for m in session.metadata.get(DataObject, path)]
    result['collection_metadata'] = [[m.name, m.value, m.units] for m in session.metadata.get(Collection, base)]

    session.acls.set(iRODSAccess('read', path, 'bob'))
    session.acls.set(iRODSAccess('write', base, 'bob'))
    session.acls.set(iRODSAccess('inherit', base))
    result['acl'] = sorted([a.user_name, a.access_name, a.user_type] for a in session.acls.get(session.data_objects.get(path)))
    result['collection_acl'] = sorted([a.user_name, a.access_name] for a in session.acls.get(session.collections.get(base)))
    result['inheritance'] = session.collections.get(base).inheritance

    for i in range(25):
        session.data_objects.create(base + '/many-%02d' % i)
    collection = session.collections.get(base)
    result['objects'] = len(collection.data_objects)
    sub = session.collections.create(base + '/a/b')
    session.collections.move(base + '/a', base + '/z')
    result['collections'] = [c.path for c in session.collections.get(base).subcollections]
    result['forbidden'] = expect(CAT_NO_ACCESS_PERMISSION, lambda: session.data_objects.create('/tempZone/home/bob/x'))
    result['missing'] = expect(DataObjectDoesNotExist, lambda: session.data_objects.get(home + '/missing'))
    session.data_objects.unlink(base + '/copied.bin', force=True)
    session.data_objects.unlink(base + '/bad.bin', force=False)
    if not arguments.get('keep'):
        session.collections.remove(base, recurse=True, force=True)
        result['removed'] = not session.collections.exists(base)

if scheme == 'native':
    def wrong():
        with connect('wrong') as other:
            other.collections.get(home)
    result['wrong_password'] = expect(CAT_INVALID_AUTHENTICATION, wrong)
print(json.dumps(result))
