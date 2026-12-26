"""WebDAV server that stores the files of the mock. Prints its port, stops when stdin closes.

usage: wsgidav_server.py MOUNTS_AS_JSON
"""
import json
import logging
import sys
import threading

from cheroot import wsgi
from wsgidav.wsgidav_app import WsgiDAVApp

logging.getLogger("wsgidav").setLevel(logging.CRITICAL)
server = wsgi.Server(("127.0.0.1", 0), WsgiDAVApp({
    "provider_mapping": json.loads(sys.argv[1]),
    "simple_dc": {"user_mapping": {"*": True}},
    "property_manager": True,
    "lock_storage": True,
    "honor_mtime_header": True,
    "dir_browser": {"enable": False},
    "verbose": 1,
    "logging": {"enable": False},
}), numthreads=20)
server.prepare()
threading.Thread(target=server.serve, daemon=True).start()
print(server.bind_addr[1], flush=True)
sys.stdin.read()
server.stop()
