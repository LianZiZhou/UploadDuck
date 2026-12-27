"""SFTP server that can be cut off and started again: port and host key are given. Usage: sftp.py <JSON configuration>. Prints its port."""
import asyncio, json, os, posixpath, sys
import asyncssh

config = json.loads(sys.argv[1])
root, rate = config['root'], config.get('rate', 0)
traffic = {'read': 0, 'written': 0}

if not os.path.exists(config['hostKey']):
    asyncssh.generate_private_key('ssh-ed25519').write_private_key(config['hostKey'])


class Server(asyncssh.SSHServer):
    def begin_auth(self, username):
        return True

    def password_auth_supported(self):
        return True

    def validate_password(self, username, password):
        return username == 'duck' and password == config['password']


class Files(asyncssh.SFTPServer):
    # Windows only knows the write permission.
    modes = {}
    free = 0.0

    def __init__(self, channel):
        super().__init__(channel, chroot=root.encode())

    async def pace(self, size):
        """Shares `rate` bytes per second among all connections."""
        if rate:
            now = asyncio.get_running_loop().time()
            Files.free = max(Files.free, now) + size / rate
            await asyncio.sleep(Files.free - now)

    async def read(self, file_obj, offset, size):
        data = super().read(file_obj, offset, size)
        traffic['read'] += len(data)
        await self.pace(len(data))
        return data

    async def write(self, file_obj, offset, data):
        traffic['written'] += len(data)
        await self.pace(len(data))
        return super().write(file_obj, offset, data)

    def patch(self, path, attrs):
        if path in self.modes:
            attrs.permissions = attrs.permissions & ~0o7777 | self.modes[path]
        return attrs

    def stat(self, path):
        return self.patch(path, asyncssh.SFTPAttrs.from_local(super().stat(path)))

    def lstat(self, path):
        return self.patch(path, asyncssh.SFTPAttrs.from_local(super().lstat(path)))

    async def scandir(self, path):
        async for name in super().scandir(path):
            self.patch(posixpath.join(path, name.filename), name.attrs)
            yield name

    def setstat(self, path, attrs):
        super().setstat(path, attrs)
        if os.name == 'nt' and attrs.permissions is not None:
            self.modes[path] = attrs.permissions & 0o7777


async def main():
    # Without `gss_host` it looks up the name of this computer at every login, which can take five seconds.
    server = await asyncssh.create_server(Server, '127.0.0.1', config.get('port', 0), server_host_keys=[config['hostKey']], sftp_factory=Files, encoding=None, gss_host=None)
    print(server.sockets[0].getsockname()[1], flush=True)
    # Every line asks for the bytes transferred so far. Ends with the test process.
    while await asyncio.get_running_loop().run_in_executor(None, sys.stdin.readline):
        print(json.dumps(traffic), flush=True)
    os._exit(0)

asyncio.run(main())