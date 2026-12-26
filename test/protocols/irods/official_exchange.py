"""Reads what our client has stored and stores files for it, with the official python-irodsclient. Prints one JSON object."""
import hashlib
import json
import os
import sys
import tempfile

import irods.keywords as kw
from irods.access import iRODSAccess
from irods.meta import iRODSMeta
from irods.models import Collection, DataObject
from irods.session import iRODSSession

arguments = json.loads(sys.argv[1])
base = arguments["base"]
result = {}


def digest(data):
    return hashlib.sha256(data).hexdigest()


with iRODSSession(host='127.0.0.1', port=arguments['port'], user='alice', zone='tempZone', password='secret') as session:
    with tempfile.TemporaryDirectory() as folder:
        files = {}
        for collection, _, objects in session.collections.get(base).walk():
            for o in objects:
                target = os.path.join(folder, 'file')
                session.data_objects.get(o.path, target, **{kw.FORCE_FLAG_KW: ""})
                with open(target, 'rb') as f:
                    data = f.read()
                files[o.path[len(base):]] = {
                    'sha256': digest(data), 'size': o.size, 'modified': int(o.modify_time.timestamp()), 'status': [r.status for r in o.replicas],
                    'checksum': o.checksum, 'computed': session.data_objects.chksum(o.path),
                    'metadata': sorted([m.name, m.value, m.units] for m in session.metadata.get(DataObject, o.path)),
                    'acl': sorted([a.user_name, a.user_zone, a.access_name.replace(' ', '_')] for a in session.acls.get(o)),
                }
        result['files'] = files
        result['collection_metadata'] = sorted([m.name, m.value, m.units] for m in session.metadata.get(Collection, base))

        for name, size in arguments['write'].items():
            local = os.path.join(folder, 'local')
            data = os.urandom(size)
            with open(local, 'wb') as f:
                f.write(data)
            session.data_objects.put(local, base + '/' + name, num_threads=3, **{kw.REG_CHKSUM_KW: ''})
            session.metadata.add(DataObject, base + '/' + name, iRODSMeta('sha256', digest(data), 'hex'))
            session.acls.set(iRODSAccess('write', base + '/' + name, 'bob'))

        if arguments.get('interrupt'):
            # The client dies in the middle of a parallel upload: the end is there, the middle is missing.
            first = session.data_objects.open(arguments['interrupt'], 'w')
            first.write(b'a' * 1000)
            first.seek(5000)
            first.write(b'c' * 1000)
            first.flush()
            print(json.dumps(result), flush=True)
            os._exit(0)
print(json.dumps(result))
