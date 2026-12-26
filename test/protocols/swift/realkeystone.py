"""OpenStack Keystone in one process, for tests. Prints its address, and ends when its standard input is closed.

Needs `pip install keystone cheroot` in the interpreter that runs it.
"""
import logging, os, shutil, sys, tempfile, threading, types, warnings
warnings.simplefilter('ignore')
work = tempfile.mkdtemp(prefix='keystone-', dir=os.environ['SWIFT_WORK']).replace(os.sep, '/')
from cheroot import wsgi as cheroot
if os.name == 'nt':
    def module(name, **members):
        sys.modules[name] = types.ModuleType(name)
        sys.modules[name].__dict__.update(members)
    def missing(name): raise KeyError(name)
    module('pwd', getpwnam=missing, getpwuid=missing); module('grp', getgrnam=missing, getgrgid=missing, getgrall=lambda: [])
    module('fcntl', LOCK_EX=2, LOCK_NB=4, LOCK_SH=1, LOCK_UN=8, flock=lambda *a: 0, lockf=lambda *a: 0, fcntl=lambda *a: 0, F_GETFL=3, F_SETFL=4)
    module('resource', getrlimit=lambda a: (0, 0), setrlimit=lambda a, b: None)
    module('syslog', LOG_USER=8, syslog=lambda *a: None, openlog=lambda *a: None)
    os.geteuid = os.getegid = os.getuid = os.getgid = lambda: 1000
from cryptography.fernet import Fernet
for name in ('fernet', 'credential'):
    os.mkdir(f'{work}/{name}')
    # 0 is the key of the future, the highest number the one in use.
    for number in '01':
        with open(f'{work}/{name}/{number}', 'wb') as f: f.write(Fernet.generate_key())
with open(f'{work}/keystone.conf', 'w') as f:
    f.write(f'[database]\nconnection = sqlite:///{work}/keystone.db\n[fernet_tokens]\nkey_repository = {work}/fernet\n[fernet_receipts]\nkey_repository = {work}/fernet\n[credential]\nkey_repository = {work}/credential\n[identity]\npassword_hash_rounds = 4\n')

import keystone.conf
import keystone.common.sql.upgrades as upgrades
from keystone.cmd import bootstrap
from keystone.server.flask import core
CONF = keystone.conf.CONF
app = core.initialize_application(name='public', config_files=[f'{work}/keystone.conf'])
logging.disable(logging.CRITICAL)
sys.excepthook = sys.__excepthook__
upgrades.offline_sync_database_to_version()

server = cheroot.Server(('127.0.0.1', 0), app, numthreads=8)
server.prepare()
url = 'http://127.0.0.1:%d' % server.bind_addr[1]

# The constructor would start the backends once more.
bootstrap.backends = types.SimpleNamespace(load_backends=lambda: None)
b = bootstrap.Bootstrapper()
b.admin_password, b.admin_username, b.project_name, b.admin_role_name = 'admin', 'admin', 'admin', 'admin'
b.service_name, b.public_url, b.admin_url, b.internal_url, b.region_id, b.immutable_roles = 'keystone', url + '/v3', None, None, 'RegionOne', False
b.bootstrap()
print(url, flush=True)
def wait():
    sys.stdin.buffer.read()
    shutil.rmtree(work, ignore_errors=True)
    os._exit(0)
threading.Thread(target=wait, daemon=True).start()
server.serve()
