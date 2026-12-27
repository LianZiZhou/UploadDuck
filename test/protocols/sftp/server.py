"""SSH test server. Usage: server.py <JSON configuration>. Prints one JSON object per line: {"port": n}, then events."""
import asyncio, json, os, re, shutil, sys, time
import asyncssh
import asyncssh.stream

config = json.loads(sys.argv[1])
root = config['root']
steps = config.get('steps', [['password']])
password = {'value': config.get('password', 'secret')}
authorized = [asyncssh.import_public_key(k) for k in config.get('keys', [])]
authorities = [asyncssh.import_public_key(k) for k in config.get('ca', [])]
rounds = config.get('rounds', [])
charset = config.get('charset', 'utf-8')
# OpenSSH programs to put behind the server
sftp_server, shell = config.get('sftpServer'), config.get('shell')
environment = {**os.environ, **config.get('env', {})}

def emit(**event):
    print(json.dumps(event), flush=True)

class Server(asyncssh.SSHServer):
    def connection_made(self, conn):
        self.step, self.round, self.conn = 0, 0, conn
        success = conn.send_userauth_success
        # Like AuthenticationMethods of OpenSSH: every step has to succeed.
        async def next_step():
            self.step += 1
            if self.step < len(steps):
                conn.send_userauth_failure(True)
            else:
                await success()
        conn.send_userauth_success = next_step
        emit(event='connect', client=conn.get_extra_info('client_version', ''))
        if config.get('hasty'):
            self.hurry(conn)
    def hurry(self, conn):
        """Goes on with the login right after its own NEWKEYS, before the client has accepted the host key."""
        send_extensions, received = conn._send_ext_info, conn.data_received
        def go_on():
            send_extensions()
            conn.send_packet(6, asyncssh.packet.String(b'ssh-userauth')) # SERVICE_ACCEPT
            # USERAUTH_FAILURE: only the password can continue
            asyncio.get_running_loop().call_later(0.3, lambda: conn.send_packet(51, asyncssh.packet.NameList([b'password']), asyncssh.packet.Boolean(False)))
        def data_received(data, datatype=None):
            emit(event='raw', user=b'plain-user' in data, password=b'plain-secret' in data)
            if b'plain-user' not in data:
                received(data, datatype)
        conn._send_ext_info, conn.data_received = go_on, data_received
    def connection_lost(self, exc):
        emit(event='disconnect')
    def allows(self, method):
        return self.step < len(steps) and method in steps[self.step]
    def begin_auth(self, username):
        emit(event='user', user=username)
        if config.get('banner'):
            self.conn.send_auth_banner(config['banner'])
        return bool(steps)
    def password_auth_supported(self): return self.allows('password')
    def public_key_auth_supported(self): return self.allows('publickey')
    def kbdint_auth_supported(self): return self.allows('keyboard-interactive')
    def validate_password(self, username, given):
        emit(event='password', ok=given == password['value'])
        if config.get('expired') and given == password['value']:
            raise asyncssh.PasswordChangeRequired('Your password has expired')
        return given == password['value']
    def change_password(self, username, old, new):
        ok = old == password['value'] and new == config['expired']
        emit(event='change', ok=ok)
        if ok:
            password['value'] = new
            config['expired'] = None
        return ok
    def validate_public_key(self, username, key):
        ok = key in authorized
        emit(event='key', ok=ok, type=key.get_algorithm(), fingerprint=key.get_fingerprint())
        return ok
    def validate_ca_key(self, username, key):
        emit(event='ca', ok=key in authorities)
        return key in authorities
    def get_kbdint_challenge(self, username, lang, submethods):
        self.round = 0
        emit(event='interactive')
        return self.challenge()
    def challenge(self):
        r = rounds[self.round]
        return (r.get('name', ''), r.get('instruction', ''), '', [tuple(p) for p in r['prompts']])
    def validate_kbdint_response(self, username, responses):
        ok = list(responses) == rounds[self.round]['answers']
        emit(event='answers', ok=ok, count=len(responses))
        if not ok:
            return False
        self.round += 1
        return self.challenge() if self.round < len(rounds) else True
    def connection_requested(self, host, port, orig_host, orig_port):
        emit(event='forward', host=host, port=port)
        return bool(config.get('forward'))

async def relay(args, stdin, stdout, stderr=None):
    """Runs a program with its streams connected to the channel."""
    child = await asyncio.create_subprocess_exec(*args, cwd=root, env=environment, stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE)
    async def pump_in():
        try:
            while data := await stdin.read(65536):
                child.stdin.write(data)
                await child.stdin.drain()
        except (asyncssh.SignalReceived, OSError, asyncssh.Error):
            child.kill()
        finally:
            child.stdin.close()
    async def pump_out(source, target):
        while data := await source.read(65536):
            if target:
                target.write(data)
                await target.drain()
    reader = asyncio.ensure_future(pump_in())
    try:
        await asyncio.gather(pump_out(child.stdout, stdout), pump_out(child.stderr, stderr))
        return await child.wait()
    finally:
        reader.cancel()
        if child.returncode is None:
            child.kill()
        emit(event='exit', program=os.path.basename(args[0]))

async def openssh_sftp(server, reader, writer, version):
    await relay([sftp_server, '-d', root], reader, writer)
    writer.close()

async def handle(process):
    command = process.command
    if command is None or shell is None:
        return process.exit(1)
    emit(event='exec', command=command)
    if shell == 'nologin':
        process.stdout.write(b'This account is currently not available.\n')
        return process.exit(1)
    args = [sftp_server, '-d', root] if shell == 'sftp-only' else [os.environ['ComSpec'], '/c', command] if shell == 'cmd' else [shell, '-c', command]
    try:
        process.exit(await relay(args, process.stdin, process.stdout, process.stderr))
    except (OSError, asyncssh.Error):
        pass

# Servers with other extensions than those of asyncssh.
Handler = asyncssh.sftp.SFTPServerHandler
if 'extensions' in config:
    async def copy_file(self, packet):
        source, target, overwrite = packet.get_string(), packet.get_string(), packet.get_boolean()
        packet.check_end()
        source, target = [asyncssh.sftp._to_local_path(self._server.map_path(p)) for p in (source, target)]
        if os.path.exists(target) and not overwrite:
            raise asyncssh.SFTPFailure('Target exists')
        shutil.copyfile(source, target)
        emit(event='copy-file')
    Handler._packet_handlers[b'copy-file'] = copy_file
    class Space:
        def encode(self, version):
            return b''.join(asyncssh.packet.UInt64(n) for n in config['space']) + asyncssh.packet.UInt32(4096)
    async def space_available(self, packet):
        self._server.stat(packet.get_string())
        packet.check_end()
        return Space()
    Handler._packet_handlers[b'space-available'] = space_available
    Handler._return_types = {**Handler._return_types, b'space-available': 201} # EXTENDED_REPLY
    Handler._extensions = [(n.encode(), b'1') for n in config['extensions']]

class Files(asyncssh.SFTPServer):
    # Windows only knows the write permission.
    modes = {}
    def __init__(self, channel):
        super().__init__(channel, chroot=root.encode())
    # The file system uses UTF-8, clients another character set.
    def map_path(self, path):
        # Any bytes, which the file system of Windows cannot store.
        if config.get('raw'):
            return super().map_path(re.sub(rb'[\x80-\xff]', lambda m: b'=%02X' % m[0][0], path))
        return super().map_path(path.decode(charset).encode())
    async def scandir(self, path):
        async for name in super().scandir(path):
            name.filename = re.sub(rb'=([0-9A-F]{2})', lambda m: bytes([int(m[1], 16)]), name.filename) if config.get('raw') else name.filename.decode().encode(charset)
            yield name
        for name in config.get('names', []):
            yield asyncssh.SFTPName(name.encode('latin1'), attrs=asyncssh.SFTPAttrs(permissions=0o100644, size=1))
    def rename(self, oldpath, newpath):
        time.sleep(config.get('renameDelay', 0))
        super().rename(oldpath, newpath)
    def write(self, file_obj, offset, data):
        if offset == config.get('failWrite'):
            config['failWrite'] = None
            raise asyncssh.SFTPFailure('Disk error')
        return super().write(file_obj, offset, data)
    def setstat(self, path, attrs):
        super().setstat(path, attrs)
        if attrs.permissions is not None:
            self.modes[path] = attrs.permissions
    def read(self, file_obj, offset, size):
        return super().read(file_obj, offset, min(size, config.get('longestRead', size)))
    def lstat(self, path):
        if path.endswith(b'close-channel'):
            self.channel.close()
        attrs = super().lstat(path)
        if os.name == 'nt' and path in self.modes:
            attrs = asyncssh.SFTPAttrs.from_local(attrs)
            attrs.permissions = attrs.permissions & ~0o7777 | self.modes[path]
        return attrs
async def main():
    options = dict(config.get('options', {}))
    host_keys = [asyncssh.generate_private_key(a) for a in config.get('hostKeys', ['ssh-ed25519'])]
    emit(event='hostkeys', keys=[k.export_public_key().decode().strip() for k in host_keys])
    if shell:
        options['process_factory'] = handle
    if sftp_server:
        asyncssh.stream.run_sftp_server = openssh_sftp
    if config.get('sftp', True):
        options['sftp_factory'] = Files
    # Without `gss_host` it looks up the name of this computer at every login, which can take five seconds.
    server = await asyncssh.create_server(Server, '127.0.0.1', 0, server_host_keys=host_keys, encoding=None, gss_host=None, **options)
    print(json.dumps({'port': server.sockets[0].getsockname()[1]}), flush=True)
    # Ends with the test process.
    await asyncio.get_running_loop().run_in_executor(None, sys.stdin.read)
    os._exit(0)

asyncio.run(main())
