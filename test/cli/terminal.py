"""Runs a program in a pseudo terminal. Argument: {"command": [...], "cwd": "...", "steps": [[pattern, input], ...], "timeout": s}.

Waits for each pattern in the new output, then types the input. Prints {"output": "...", "code": n, "missing": pattern or null}.
"""
import json
import os
import re
import subprocess
import sys
import threading
import time

config = json.loads(sys.argv[1])
output = bytearray()

if os.name == "nt":
    import ctypes
    from ctypes import wintypes as w

    k = ctypes.WinDLL("kernel32", use_last_error=True)

    class COORD(ctypes.Structure):
        _fields_ = [("X", ctypes.c_short), ("Y", ctypes.c_short)]

    class STARTUPINFOEX(ctypes.Structure):
        _fields_ = [
            ("cb", w.DWORD), ("lpReserved", w.LPWSTR), ("lpDesktop", w.LPWSTR), ("lpTitle", w.LPWSTR),
            ("dwX", w.DWORD), ("dwY", w.DWORD), ("dwXSize", w.DWORD), ("dwYSize", w.DWORD),
            ("dwXCountChars", w.DWORD), ("dwYCountChars", w.DWORD), ("dwFillAttribute", w.DWORD), ("dwFlags", w.DWORD),
            ("wShowWindow", w.WORD), ("cbReserved2", w.WORD), ("lpReserved2", ctypes.c_void_p),
            ("hStdInput", w.HANDLE), ("hStdOutput", w.HANDLE), ("hStdError", w.HANDLE), ("lpAttributeList", ctypes.c_void_p),
        ]

    class PROCESS_INFORMATION(ctypes.Structure):
        _fields_ = [("hProcess", w.HANDLE), ("hThread", w.HANDLE), ("dwProcessId", w.DWORD), ("dwThreadId", w.DWORD)]

    k.CreatePseudoConsole.argtypes = [COORD, w.HANDLE, w.HANDLE, w.DWORD, ctypes.POINTER(w.HANDLE)]
    k.CreatePseudoConsole.restype = ctypes.c_long
    k.ClosePseudoConsole.argtypes = [w.HANDLE]
    k.UpdateProcThreadAttribute.argtypes = [ctypes.c_void_p, w.DWORD, ctypes.c_size_t, w.HANDLE, ctypes.c_size_t, ctypes.c_void_p, ctypes.c_void_p]
    k.WaitForSingleObject.argtypes = [w.HANDLE, w.DWORD]
    k.GetExitCodeProcess.argtypes = [w.HANDLE, ctypes.POINTER(w.DWORD)]
    k.TerminateProcess.argtypes = [w.HANDLE, w.UINT]
    k.ReadFile.argtypes = [w.HANDLE, ctypes.c_void_p, w.DWORD, ctypes.POINTER(w.DWORD), ctypes.c_void_p]
    k.WriteFile.argtypes = [w.HANDLE, ctypes.c_void_p, w.DWORD, ctypes.POINTER(w.DWORD), ctypes.c_void_p]
    k.CloseHandle.argtypes = [w.HANDLE]

    def check(ok):
        if not ok:
            raise ctypes.WinError(ctypes.get_last_error())

    # Programs inherit whether Ctrl+C is ignored, and GitHub starts everything that way.
    k.SetConsoleCtrlHandler(None, False)
    in_read, in_write, out_read, out_write, console = (w.HANDLE() for _ in range(5))
    check(k.CreatePipe(ctypes.byref(in_read), ctypes.byref(in_write), None, 0))
    check(k.CreatePipe(ctypes.byref(out_read), ctypes.byref(out_write), None, 0))
    if k.CreatePseudoConsole(COORD(200, 50), in_read, out_write, 0, ctypes.byref(console)) != 0:
        raise OSError("CreatePseudoConsole failed")
    size = ctypes.c_size_t()
    k.InitializeProcThreadAttributeList(None, 1, 0, ctypes.byref(size))
    attributes = ctypes.create_string_buffer(size.value)
    check(k.InitializeProcThreadAttributeList(attributes, 1, 0, ctypes.byref(size)))
    check(k.UpdateProcThreadAttribute(attributes, 0, 0x00020016, console, ctypes.sizeof(w.HANDLE), None, None))
    startup = STARTUPINFOEX(cb=ctypes.sizeof(STARTUPINFOEX), lpAttributeList=ctypes.addressof(attributes))
    # Without this the program gets the pipes of the test instead of the console.
    startup.dwFlags = 0x100
    process = PROCESS_INFORMATION()
    command = ctypes.create_unicode_buffer(subprocess.list2cmdline(config["command"]))
    check(k.CreateProcessW(None, command, None, None, False, 0x00080000, None, config.get("cwd"), ctypes.byref(startup), ctypes.byref(process)))
    k.CloseHandle(in_read)
    k.CloseHandle(out_write)

    def read():
        buffer, count = ctypes.create_string_buffer(65536), w.DWORD()
        while k.ReadFile(out_read, buffer, 65536, ctypes.byref(count), None) and count.value:
            output.extend(buffer.raw[:count.value])

    def write(data):
        k.WriteFile(in_write, data, len(data), ctypes.byref(w.DWORD()), None)

    def finish(seconds):
        if k.WaitForSingleObject(process.hProcess, int(seconds * 1000)) != 0:
            k.TerminateProcess(process.hProcess, 99)
            k.WaitForSingleObject(process.hProcess, 5000)
        code = w.DWORD()
        k.GetExitCodeProcess(process.hProcess, ctypes.byref(code))
        k.ClosePseudoConsole(console)
        return code.value
else:
    import fcntl
    import pty
    import signal
    import struct
    import termios

    pid, master = pty.fork()
    if pid == 0:
        os.chdir(config.get("cwd") or ".")
        os.execvp(config["command"][0], config["command"])
    fcntl.ioctl(master, termios.TIOCSWINSZ, struct.pack("HHHH", 50, 200, 0, 0))

    def read():
        try:
            while data := os.read(master, 65536):
                output.extend(data)
        except OSError:
            pass

    def write(data):
        os.write(master, data)

    def finish(seconds):
        end = time.time() + seconds
        while time.time() < end:
            done, status = os.waitpid(pid, os.WNOHANG)
            if done:
                return os.waitstatus_to_exitcode(status)
            time.sleep(0.05)
        os.kill(pid, signal.SIGKILL)
        os.waitpid(pid, 0)
        return 99

# Colours, cursor movements and window titles.
CONTROL = re.compile(r"\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b\[[0-?]*[ -/]*[@-~]|\x1b[=>()][0-9A-B]?")

def text():
    return CONTROL.sub("", output.decode("utf-8", "replace"))

reader = threading.Thread(target=read, daemon=True)
reader.start()
deadline = time.time() + config.get("timeout", 20)
position, missing = 0, None
for pattern, keys in config["steps"]:
    while not (match := re.compile(pattern).search(text(), position)) and time.time() < deadline:
        time.sleep(0.03)
    if not match:
        missing = pattern
        break
    position = match.end()
    # Give the program time to start reading, as a person would.
    time.sleep(0.15)
    write(keys.encode())
code = finish(0 if missing else max(1, deadline - time.time()))
reader.join(2)
print(json.dumps({"output": text(), "code": code, "missing": missing}), flush=True)
os._exit(0)
