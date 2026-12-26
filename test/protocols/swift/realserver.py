"""OpenStack Swift in one process, for tests: the genuine proxy pipeline, account, container and in-memory object servers.

Needs `pip install eventlet PasteDeploy lxml requests cryptography dnspython && pip install --no-deps swift` in the
interpreter that runs it. Swift is made for Linux; the few system functions it misses on Windows are replaced here.
Prints its address, and ends when its standard input is closed. Settings come from the environment variable SWIFT_OPTIONS.
"""
import array, io, ipaddress, json, logging, os, posixpath, shutil, sys, tempfile, time, types, warnings
warnings.simplefilter('ignore')
options = json.loads(os.environ.get('SWIFT_OPTIONS', '{}'))
work = tempfile.mkdtemp(prefix='swift-', dir=os.environ['SWIFT_WORK'])
log = open(os.path.join(work, '..', os.path.basename(work) + '.log'), 'w', buffering=1, encoding='utf-8') if options.get('log') else open(os.devnull, 'w')

# ---- what only POSIX systems have

def module(name, **members):
    m = types.ModuleType(name)
    m.__dict__.update(members)
    sys.modules[name] = m
    return m

def refuse(*args, **kwargs): raise OSError("not available")
def nothing(*args, **kwargs): return 0

if os.name == 'nt':
    import ctypes.util
    find = ctypes.util.find_library
    ctypes.util.find_library = lambda name: 'msvcrt' if name == 'c' else find(name)
    module('fcntl', LOCK_EX=2, LOCK_NB=4, LOCK_SH=1, LOCK_UN=8, F_GETFL=3, F_SETFL=4, F_GETFD=1, F_SETFD=2, FD_CLOEXEC=1, flock=nothing, fcntl=nothing)
    module('grp', getgrall=lambda: []); module('pwd', getpwnam=refuse)
    module('resource', RLIMIT_NOFILE=7, RLIMIT_DATA=2, RLIMIT_NPROC=6, getpagesize=lambda: 4096, setrlimit=nothing)
    os.O_DIRECTORY = os.O_NONBLOCK = 0
    os.geteuid = os.getuid = lambda: 1000
    os.uname = lambda: ('Windows', '', '', '', 'x86_64')
    os.statvfs = lambda path: types.SimpleNamespace(f_frsize=4096, f_bavail=10**9, f_blocks=10**9, f_bfree=10**9, f_favail=10**9, f_files=10**9, f_ffree=10**9)
    def is_ip(kind):
        def check(address):
            try: return isinstance(ipaddress.ip_address(address), kind)
            except ValueError: return False
        return check
    module('swift.common.utils.ipaddrs', is_valid_ipv4=is_ip(ipaddress.IPv4Address), is_valid_ipv6=is_ip(ipaddress.IPv6Address), is_valid_ip=is_ip((ipaddress.IPv4Address, ipaddress.IPv6Address)),
        expand_ipv6=lambda a: a, parse_socket_string=lambda s, port: s.rsplit(':', 1) if ':' in s else (s, port), whataremyips=lambda ring_ip=None: ['127.0.0.1'])
try: import xattr
except ImportError: module('xattr', getxattr=refuse, setxattr=refuse)
try: import pyeclib.ec_iface
except ImportError:
    error = type('ECDriverError', (Exception,), {})
    module('pyeclib').ec_iface = module('pyeclib.ec_iface', ECDriverError=error, ECInvalidFragmentMetadata=type('A', (error,), {}), ECBadFragmentChecksum=type('B', (error,), {}), ECInvalidParameter=type('C', (error,), {}), ECDriver=object, VALID_EC_TYPES=[], ALL_EC_TYPES=[])

import eventlet
eventlet.monkey_patch()
import eventlet.queue, eventlet.wsgi

# ---- configuration

with open(os.path.join(work, 'swift.conf'), 'w') as f:
    f.write('[swift-hash]\nswift_hash_path_suffix = a\nswift_hash_path_prefix = b\n[storage-policy:0]\nname = gold\ndefault = yes\n[storage-policy:1]\nname = silver\n[swift-constraints]\n')
    f.writelines(f'{k} = {v}\n' for k, v in options.get('constraints', {}).items())
from swift.common import utils
from swift.common.utils import logs
utils.SWIFT_CONF_FILE = os.path.join(work, 'swift.conf')
utils.HASH_PATH_SUFFIX, utils.HASH_PATH_PREFIX = b'a', b'b'
class Handler(logging.StreamHandler):
    def __init__(self, *args, **kwargs): super().__init__(log)
logs.ThreadSafeSysLogHandler = Handler
def renamer(old, new, fsync=True):
    os.makedirs(os.path.dirname(new), exist_ok=True)
    os.replace(old, new)
utils.renamer, utils.fsync_dir = renamer, nothing
from swift.common import bufferedhttp, constraints, storage_policy
constraints.reload_constraints(); storage_policy.reload_storage_policies()
from swift.common.http_protocol import SwiftHttpProtocol
from swift.common.middleware import account_quotas, bulk, catch_errors, container_quotas, copy, dlo, gatekeeper, healthcheck, listing_formats, slo, symlink, tempauth, tempurl, versioned_writes
from swift.common.ring import RingData
from swift.account import server as account_server
from swift.container import server as container_server
from swift.obj import mem_diskfile, mem_server
from swift.proxy import server as proxy_server
# URLs are not Windows paths.
symlink.os = types.SimpleNamespace(path=posixpath)

# Parallel readers of the sample file system would share one file position.
get_object = mem_diskfile.InMemoryFileSystem.get_object
def separate(self, name):
    fp, metadata = get_object(self, name)
    return fp and io.BytesIO(fp.getvalue()), metadata and dict(metadata)
mem_diskfile.InMemoryFileSystem.get_object = separate

# ---- servers

class Cache:
    """Stands in for memcached."""
    def __init__(self): self.values = {}
    def get(self, key, raise_on_error=False):
        value, until = self.values.get(key, (None, 0))
        return None if value is None or 0 < until < time.time() else json.loads(value)
    def set(self, key, value, serialize=True, time=0, **_): self.values[key] = json.dumps(value), now() + time if time else 0
    def incr(self, key, delta=1, time=0): self.set(key, (self.get(key) or 0) + delta, time=time); return self.get(key)
    def decr(self, key, delta=1, time=0): return self.incr(key, -delta, time)
    def delete(self, key, server_key=None): self.values.pop(key, None)
now = time.time
cache = Cache()

class End:
    """One end of a connection inside of this process. The proxy opens thousands, which would use up the ports of the machine."""
    def __init__(self): self.received, self.rest, self.other, self.fd = eventlet.queue.LightQueue(), b'', None, self
    def sendall(self, data):
        if data: self.other.received.put(bytes(data))
    def send(self, data): self.sendall(data); return len(data)
    def recv_into(self, buffer, *_):
        if self.rest == b'': self.rest = self.received.get()
        if self.rest is None: return 0
        n = min(len(buffer), len(self.rest))
        buffer[:n], self.rest = self.rest[:n], self.rest[n:]
        return n
    def makefile(self, mode='rb', size=-1, **_): return io.BufferedReader(Stream(self)) if 'r' in mode and size else Stream(self)
    def shutdown(self, *_): self.other.received.put(None)
    close = _real_close = shutdown
    def settimeout(self, *_): pass
    setsockopt = settimeout
    def gettimeout(self): return None
    def getsockname(self): return '127.0.0.1', 0
class Stream(io.RawIOBase):
    def __init__(self, end): self.end = end
    def readable(self): return True
    def writable(self): return True
    def readinto(self, buffer): return self.end.recv_into(buffer)
    def write(self, data): return self.end.send(data)

backends = {}
def connect(self):
    self.sock, far, self._connected_time = End(), End(), time.time()
    self.sock.other, far.other = far, self.sock
    eventlet.spawn(backends[int(self.port)].process_request, [('127.0.0.1', 0), far, eventlet.wsgi.STATE_IDLE])
bufferedhttp.BufferedHTTPConnection.connect = connect
def server_of(sock, app): return eventlet.wsgi.Server(sock, ('127.0.0.1', 0), app, logging.getLogger('wsgi'), protocol=SwiftHttpProtocol, capitalize_response_headers=False, log_output=False)
ports = {'account': 1, 'container': 2, 'object': 3}
for ring, name in (('account', 'account'), ('container', 'container'), ('object', 'object'), ('object-1', 'object')):
    port = ports[name]
    device = {'id': 0, 'zone': 0, 'region': 1, 'device': 'sda1', 'weight': 1.0, 'ip': '127.0.0.1', 'port': port, 'replication_ip': '127.0.0.1', 'replication_port': port, 'meta': ''}
    RingData([array.array('H', [0] * 4)], [device], 30).save(os.path.join(work, ring + '.ring.gz'))
os.makedirs(os.path.join(work, 'devices', 'sda1', 'tmp'))
conf = {'devices': os.path.join(work, 'devices'), 'swift_dir': work, 'mount_check': 'false', 'log_level': 'INFO' if options.get('log') else 'CRITICAL', 'db_preallocation': 'off'}
for name, server in (('account', account_server), ('container', container_server), ('object', mem_server)): backends[ports[name]] = server_of(None, server.app_factory(conf))

defaults = {
    'tempauth': {'user_test_tester': 'testing .admin', 'user_test_reader': 'reading', 'user_admin_admin': 'admin .admin .reseller_admin'},
    'versioned_writes': {'allow_versioned_writes': 'true', 'allow_object_versioning': 'true'},
}
app = proxy_server.app_factory({**conf, '__name__': 'proxy-server', '__file__': utils.SWIFT_CONF_FILE, 'account_autocreate': 'true', **options.get('proxy', {})})
# The order of proxy-server.conf-sample.
for middleware in reversed((catch_errors, gatekeeper, healthcheck, listing_formats, bulk, tempurl, tempauth, copy, container_quotas, account_quotas, slo, dlo, versioned_writes, symlink)):
    name = middleware.__name__.rsplit('.', 1)[-1]
    if name not in options.get('without', []): app = middleware.filter_factory(conf, **defaults.get(name, {}), **options.get(name, {}))(app)

requests = []
def front(env, start):
    """Hooks for the tests in front of the proxy."""
    env['swift.cache'] = cache
    if env['PATH_INFO'] in ('/_expire', '/_log'):
        body = b''
        if env['PATH_INFO'] == '/_log': body = json.dumps(requests).encode(); requests.clear()
        else: cache.values = {k: v for k, v in cache.values.items() if '/token/' not in k and '/user/' not in k}
        start('200 OK', [('Content-Length', str(len(body)))])
        return [body]
    entry = {'method': env['REQUEST_METHOD'], 'path': env['PATH_INFO'].encode('latin1').decode('utf8', 'replace'), 'query': env.get('QUERY_STRING', '')}
    requests.append(entry)
    def answer(status, headers, *error):
        entry['status'] = int(status[:3])
        return start(status, headers, *error)
    return app(env, answer)

sock = eventlet.listen(('127.0.0.1', 0), backlog=512)
eventlet.spawn(eventlet.wsgi.server, sock, front, logging.getLogger('wsgi'), protocol=SwiftHttpProtocol, custom_pool=eventlet.GreenPool(2000), capitalize_response_headers=False, log_output=False)
print('http://127.0.0.1:%d' % sock.getsockname()[1], flush=True)

def wait():
    sys.stdin.buffer.read()
    shutil.rmtree(work, ignore_errors=True)
    os._exit(0)
eventlet.patcher.original('threading').Thread(target=wait, daemon=True).start()
while True: eventlet.sleep(3600)
