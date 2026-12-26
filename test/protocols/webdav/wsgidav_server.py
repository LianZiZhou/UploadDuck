"""WebDAV test server: wsgidav on cheroot. Prints its port, stops when stdin closes.

usage: wsgidav_server.py ROOT anonymous|basic|digest [mutable] [tls=CERT:KEY[:CA]]
"""
import logging
import os
import sys
import threading

from cheroot import wsgi
from wsgidav.wsgidav_app import WsgiDAVApp

root, auth, *flags = sys.argv[1:]
os.makedirs(root, exist_ok=True)
user = {"tester": {"password": "s3cret:pass"}, "j\u00f6rg": {"password": "gr\u00fc\u00dfe"}}
config = {
    "provider_mapping": {"/": root},
    "simple_dc": {"user_mapping": {"*": True if auth == "anonymous" else user}},
    "http_authenticator": {
        "domain_controller": None,
        "accept_basic": auth == "basic",
        "accept_digest": auth == "digest",
        "default_to_digest": auth == "digest",
    },
    "property_manager": True,
    "lock_storage": True,
    "mutable_live_props": ["{DAV:}getlastmodified"] if "mutable" in flags else [],
    "dir_browser": {"enable": False},
    "verbose": 1,
    "logging": {"enable": False},
}
logging.getLogger("wsgidav").setLevel(logging.CRITICAL)
server = wsgi.Server(("127.0.0.1", 0), WsgiDAVApp(config), numthreads=20)
for flag in flags:
    if flag.startswith("tls="):
        from cheroot.ssl.builtin import BuiltinSSLAdapter
        cert, key = flag[4:].split("|")
        server.ssl_adapter = BuiltinSSLAdapter(cert, key)
server.prepare()
threading.Thread(target=server.serve, daemon=True).start()
print(server.bind_addr[1], flush=True)
sys.stdin.read()
server.stop()
