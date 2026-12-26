"""CONNECT proxy that verifies NTLM with pyspnego. Every tunnel ends in an echo. Prints its port, then one line per event.

Arguments: offered schemes (comma separated) and a mode: strict | close (hangs up after the challenge) | kerberos (does not know NTLM).
"""
import base64, os, socketserver, sys

schemes, mode, users = sys.argv[1].split(','), sys.argv[2], sys.argv[3]
os.environ['NTLM_USER_FILE'] = users
import spnego

def say(text): print(text, flush=True)

class Handler(socketserver.StreamRequestHandler):
  def deny(self, values, chunked=False):
    body = b'<html>' + b'x' * 3000 + b'</html>'
    head = ['HTTP/1.1 407 Proxy Authentication Required'] + ['Proxy-Authenticate: ' + v for v in values]
    if chunked: data = b'%x\r\n%s\r\n0\r\n\r\n' % (len(body), body); head.append('Transfer-Encoding: chunked')
    else: data = body; head.append('Content-Length: %d' % len(body))
    self.wfile.write(('\r\n'.join(head) + '\r\n\r\n').encode())
    self.wfile.flush()
    # In two parts: the client has to wait for all of it.
    self.wfile.write(data[:1000]); self.wfile.flush(); self.wfile.write(data[1000:])

  def handle(self):
    server = None
    offered = [s + ' realm="proxy"' if s == 'Basic' else s for s in schemes]
    while True:
      line = self.rfile.readline().decode()
      if not line: return
      headers = {}
      while True:
        h = self.rfile.readline().decode().strip()
        if not h: break
        name, value = h.split(':', 1); headers[name.lower()] = value.strip()
      if not line.startswith('CONNECT '): return say('bad request')
      scheme, _, token = headers.get('proxy-authorization', '').partition(' ')
      if not scheme: say('anonymous'); self.deny(offered, chunked=True); continue
      if scheme == 'Basic': say('basic ' + base64.b64decode(token).decode()); return self.tunnel()
      if scheme not in schemes: return say('wrong scheme ' + scheme)
      if mode == 'kerberos': say('kerberos'); self.deny(offered); continue
      message = base64.b64decode(token)
      if message[8] == 1:
        say('negotiate')
        server = spnego.server(protocol='ntlm', options=spnego.NegotiateOptions.use_ntlm)
        challenge = server.step(message)
        if mode == 'close':
          self.wfile.write(('HTTP/1.1 407 x\r\nProxy-Authenticate: %s %s\r\nContent-Length: 0\r\n\r\n' % (scheme, base64.b64encode(challenge).decode())).encode())
          return
        self.deny(['%s %s' % (scheme, base64.b64encode(challenge).decode())])
        continue
      if server is None: return say('no challenge on this connection')
      try: server.step(message)
      except Exception as e:
        say('refused ' + type(e).__name__); server = None; self.deny(offered); continue
      say('user %s complete %s' % (server.client_principal, server.complete))
      return self.tunnel()

  def tunnel(self):
    self.wfile.write(b'HTTP/1.1 200 Connection established\r\n\r\n')
    while True:
      data = self.connection.recv(4096)
      if not data: return
      self.connection.sendall(data)

class Server(socketserver.ThreadingTCPServer):
  daemon_threads = True
  def handle_error(self, request, client_address): say('error ' + repr(sys.exc_info()[1]))

with Server(('127.0.0.1', 0), Handler) as s:
  say(str(s.server_address[1]))
  s.serve_forever()
