"""smbserver of impacket (dialect 2.0.2, NTLM, signing, srvsvc) on a free port of the loopback interface.

usage: impacket_server.py <new folder> <user> <password>     (empty user: every login becomes a guest)

Prints the port. Patched are only defects of the server itself: on Windows it opens files in a way that prevents
renaming, `os.rename` does not replace files, and it takes the modification date from the wrong field.
"""
import msvcrt, os, sys, threading, types
import win32con, win32file
from impacket import smb, smbserver
from impacket.ntlm import compute_lmhash, compute_nthash

folder, user, password = sys.argv[1:4]
os.mkdir(folder)
# The end of the input ends the server.
threading.Thread(target=lambda: (sys.stdin.read(), os._exit(0)), daemon=True).start()
real_open = os.open


def shared_open(path, flags, mode=0o777):
    if os.path.isdir(path):
        return real_open(path, flags, mode)
    access = win32con.GENERIC_READ | (win32con.GENERIC_WRITE if flags & (os.O_RDWR | os.O_WRONLY | os.O_CREAT | os.O_TRUNC) else 0)
    share = win32con.FILE_SHARE_READ | win32con.FILE_SHARE_WRITE | win32con.FILE_SHARE_DELETE
    disposition = (win32con.CREATE_ALWAYS if flags & os.O_TRUNC else win32con.OPEN_ALWAYS) if flags & os.O_CREAT else win32con.OPEN_EXISTING
    handle = win32file.CreateFileW(path, access, share, None, disposition, win32con.FILE_ATTRIBUTE_NORMAL, None)
    return msvcrt.open_osfhandle(handle.Detach(), os.O_BINARY)


patched_os = types.ModuleType("os")
patched_os.__dict__.update(os.__dict__)
patched_os.open = shared_open
patched_os.rename = os.replace
smbserver.os = patched_os


class BasicInfo(smb.SMBSetFileBasicInfo):
    def __init__(self, data=None):
        super().__init__(data)
        self['ChangeTime'] = self['LastWriteTime']


smb.SMBSetFileBasicInfo = BasicInfo

server = smbserver.SimpleSMBServer(listenAddress='127.0.0.1', listenPort=0)
server.addShare('DATA', folder, 'files for tests')
server.addShare('ReadOnly', folder, readOnly='yes')
server.setSMB2Support(True)
server.setSMBChallenge('')
server.setLogFile('')
if user:
    server.addCredential(user, 0, compute_lmhash(password), compute_nthash(password))
print(server._SimpleSMBServer__server.socket.getsockname()[1], flush=True)
server.start()
