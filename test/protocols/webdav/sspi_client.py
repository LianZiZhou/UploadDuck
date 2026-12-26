"""Answers an NTLM challenge with the NTLM implementation of Windows.

usage: sspi_client.py USER DOMAIN PASSWORD; prints the first message, reads the challenge, prints the answer (all base64).
"""
import base64
import sys

import sspi
import sspicon

client = sspi.ClientAuth("NTLM", auth_info=tuple(sys.argv[1:4]), targetspn="HTTP/127.0.0.1", scflags=sspicon.ISC_REQ_CONNECTION)
_, out = client.authorize(None)
print(base64.b64encode(out[0].Buffer).decode(), flush=True)
_, out = client.authorize(base64.b64decode(sys.stdin.readline()))
print(base64.b64encode(out[0].Buffer).decode(), flush=True)
