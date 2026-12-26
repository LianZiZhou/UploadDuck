"""Strict SMB 2.0.2 to 3.1.1 server with files in memory, on a free port of the loopback interface.

usage: smb3_server.py <json configuration>     (prints the port, then answers JSON commands from standard input)

Messages are encoded and decoded by smbprotocol, NTLM and SPNEGO are handled by pyspnego, cryptography does the
encryption and impacket the RPC. The server itself follows [MS-SMB2] 3.3 and notes everything that a client must not do.
"""
import hashlib, hmac, json, os, queue, random, socketserver, struct, sys, tempfile, threading, time, uuid
from datetime import datetime, timedelta, timezone

from cryptography.hazmat.primitives import cmac, hashes
from cryptography.hazmat.primitives.ciphers import aead, algorithms
from cryptography.hazmat.primitives.kdf.kbkdf import KBKDFHMAC, CounterLocation, Mode
import spnego
import spnego._ntlm
from spnego._ntlm_raw.messages import Authenticate
from spnego._spnego import NegTokenResp, unpack_token
from smbprotocol import connection as c, create_contexts, dfs, exceptions, file_info, header, ioctl, open as o, reparse_point, session as s, tree as t

import filesystem as fs
from filesystem import STATUS, SmbFailure, Symlink, Volume
from srvsvc import SrvsvcPipe

NAMES = {value: name[5:] for name, value in vars(header.Commands).items() if name.startswith('SMB2_')}
GMAC, CMAC, HMAC = 2, 1, 0
CCM = (1, 3)
config = {'strict': True, 'dialects': [0x202, 0x210, 0x300, 0x302, 0x311], 'ciphers': [2, 1, 4, 3], 'signing': [2, 1, 0], 'require_signing': False, 'encrypt_session': False, 'user': 'tester', 'password': 'secret',
          'domain': 'WORKGROUP', 'guest': False, 'anonymous': False, 'guest_fallback': False, 'kerberos_only': False, 'credits': 512, 'max_size': 8 << 20, 'capacity': 1 << 30, 'split_replies': False,
          'list_shares': True, 'share_padding': 0, 'copy_limits': [16, 1 << 20, 16 << 20], 'copychunk': True, 'delay': 0.2, 'tamper': None, 'oplocks': False, 'stalled': False, 'namespaces': {},
          'announced_size': None, 'strict_chains': False, 'fail_write': None, 'lose_write': None, 'reject_logins': False, 'validates': True, 'expire_after': None, 'strict_expiry': False, 'permissions': True, 'slow_write': None, 'slow_seconds': 0.5, 'shuffle': 0,
          'shares': {'data': {'comment': 'Test files'}, 'secret': {'encrypt': True}, 'readonly': {'readonly': True}, 'denied': {'denied': True}, 'dfs': {'dfs': True}, 'C$': {'special': True}}}
config.update(json.loads(sys.argv[1]) if len(sys.argv) > 1 else {})

lock = threading.RLock()
login = threading.local()


def verify_response(key, server_challenge, client_challenge, time, pairs):
    """Hashes the client data as received, like Windows; pyspnego would encode it again."""
    blob = login.response[16:]
    proof = hmac.new(key, server_challenge + blob, 'md5').digest()
    return proof + blob, b'', hmac.new(key, proof, 'md5').digest()


spnego._ntlm.compute_response_v2 = verify_response
violations = []
stats = {'commands': {}, 'signed': 0, 'encrypted': 0, 'canceled': 0, 'oplock_acks': 0, 'dialects': [], 'max_charge': 0, 'auth': [], 'max_parallel': 0, 'compounds': 0, 'replaced': 0}
connections = set()
known_sessions = {}
server_guid = uuid.uuid4()
volumes = {name.lower(): Volume(config['capacity']) for name in config['shares']}


class Violation(Exception):
    pass


class Silence(Exception):
    """No answer."""


def kdf(key, label, context, length=16):
    return KBKDFHMAC(algorithm=hashes.SHA256(), mode=Mode.CounterMode, length=length, rlen=4, llen=4, location=CounterLocation.BeforeFixed, label=label, context=context, fixed=None).derive(key)


def token_of(filetime):
    return (datetime(1601, 1, 1, tzinfo=timezone.utc) + timedelta(microseconds=filetime // 10)).strftime('@GMT-%Y.%m.%d-%H.%M.%S')


def exactly(sock, length):
    data = bytearray()
    while len(data) < length:
        chunk = sock.recv(min(length - len(data), 1 << 20))
        if not chunk:
            return None
        data += chunk
    return bytes(data)


class Session:
    def __init__(self, sid, preauth):
        self.id, self.preauth = sid, preauth
        self.context = None
        self.keys = None
        self.valid = self.expired = self.encrypt = self.ended = False
        self.user = None
        self.trees, self.opens, self.nonces = {}, {}, set()


class Tree:
    def __init__(self, tid, name, settings):
        self.id, self.name, self.settings = tid, name, settings
        self.volume = volumes.get(name.lower())


class Request:
    def __init__(self, raw, encrypted):
        self.raw, self.encrypted = raw, encrypted
        h = header.SMB2HeaderRequest()
        h.unpack(raw)
        self.header = h
        value = lambda name: h[name].get_value()
        self.command, self.flags, self.mid, self.tid, self.sid = value('command'), value('flags'), value('message_id'), value('tree_id'), value('session_id')
        self.charge, self.credits, self.next, self.body = value('credit_charge'), value('credit_request'), value('next_command'), value('data')
        if value('structure_size') != 64 or value('channel_sequence') or value('reserved'):
            raise Violation('invalid header')
        self.async_id = self.begun = None

    def parse(self, kind):
        m = kind()
        rest = m.unpack(self.body)
        size = m['structure_size'].get_value()
        if size != kind()['structure_size'].get_value() or len(self.body) < size:
            raise Violation(f'{NAMES[self.command]}: invalid structure size')
        if len(rest) > 8 and self.command != 5 or any(rest):
            raise Violation(f'{NAMES[self.command]}: unexpected data behind the message')
        return m


class Connection(socketserver.BaseRequestHandler):
    def setup(self):
        self.write_lock = threading.Lock()
        self.lost = 0
        self.ids, self.high, self.busy = {0}, 1, 0
        self.dialect = None
        self.preauth = b'\0' * 64
        self.sessions, self.pending, self.breaks = {}, {}, {}
        self.cipher, self.signing, self.nonce = 0, HMAC, 0
        self.queue = queue.SimpleQueue()
        threading.Thread(target=self.work, daemon=True).start()
        connections.add(self)

    def work(self):
        """Answers in order, while the reader accepts more requests."""
        while (requests := self.queue.get()) is not None:
            while config['stalled'] and self in connections:
                time.sleep(0.01)
            self.process(requests)

    def finish(self):
        self.queue.put(None)
        connections.discard(self)
        with lock:
            for session in self.sessions.values():
                self.drop(session)

    def drop(self, session):
        for opened, tree in session.opens.values():
            if isinstance(opened, fs.Open):
                tree.volume.close(opened)
        session.opens.clear()

    def handle(self):
        try:
            while True:
                prefix = exactly(self.request, 4)
                if prefix is None:
                    return
                if prefix[0]:
                    raise Violation('invalid transport header')
                message = exactly(self.request, struct.unpack('>L', prefix)[0])
                if message is None:
                    return
                self.receive(message)
        except Violation as e:
            violations.append(str(e))
        except OSError:
            pass
        except Exception as e:
            import traceback
            traceback.print_exc()
            violations.append(f'{type(e).__name__}: {e}')

    # ---- framing and protection

    def receive(self, message):
        encrypted = message[:4] == b'\xfdSMB'
        sender = None
        if encrypted:
            sender, message = self.decrypt(message)
        requests = []
        while True:
            if message[:4] != b'\xfeSMB':
                raise Violation('invalid protocol id')
            following = struct.unpack('<L', message[20:24])[0]
            if following % 8:
                raise Violation('compounded request is not aligned')
            request = Request(message[:following] if following else message, encrypted)
            if sender and request.sid != sender.id:
                raise Violation('session id differs from the transform header')
            requests.append(request)
            if not following:
                break
            message = message[following:]
        if len(requests) > 1:
            stats['compounds'] += 1
        for r in requests:
            stats['commands'][NAMES[r.command]] = stats['commands'].get(NAMES[r.command], 0) + 1
            if r.command == 12:
                self.authenticate(r)
                return self.cancel(r)
            self.consume(r)
        name = b''
        if requests[0].command == 5:
            name = o.SMB2CreateRequest()
            name.unpack(requests[0].body)
            name = name['buffer_path'].get_value()
        if requests[0].command == 9 and struct.unpack('<Q', requests[0].body[8:16])[0] == config['slow_write']:
            self.begin(requests, config['slow_seconds'])
        elif config['shuffle'] and requests[0].command == 9 and len(requests) == 1:
            self.begin(requests, random.random() * config['shuffle'])
        elif any(word.encode('utf-16-le') in name for word in ('slow', 'oplock')):
            threading.Thread(target=self.process, args=(requests,), daemon=True).start()
        else:
            self.queue.put(requests)

    def begin(self, requests, seconds):
        """Carries out a WRITE beside the other requests. Closing the file does not stop it; losing the connection may."""
        r = requests[0]
        try:
            r.begun = self.sessions[r.sid].opens[r.body[16:32]][0]
        except KeyError:
            return self.queue.put(requests)
        session = self.sessions[r.sid]
        def run():
            time.sleep(seconds)
            if not session.ended and (self in connections or not config['shuffle'] or random.random() < 0.5):
                self.process(requests)
        threading.Thread(target=run, daemon=True).start()

    def consume(self, r):
        multi = self.dialect and self.dialect > 0x202 and config['max_size'] > 65536
        if config['strict'] and self.dialect == 0x202 and r.charge:
            raise Violation('credit charge in SMB 2.0.2')
        charge = max(1, r.charge) if multi else 1
        stats['max_charge'] = max(stats['max_charge'], charge)
        used = set(range(r.mid, r.mid + charge))
        if not used <= self.ids:
            raise Violation(f'{NAMES[r.command]}: message id {r.mid} with charge {charge} is outside of the granted window')
        with lock:
            self.ids -= used
        r.charge = charge
        with lock:
            self.busy += charge
        stats['max_parallel'] = max(stats['max_parallel'], self.busy)

    def grant(self, r):
        limit = config['credits']
        granted = max(0 if self.ids else 1, min(max(1, r.credits), limit - len(self.ids)))
        self.ids |= set(range(self.high, self.high + granted))
        self.high += granted
        return granted

    def check_payload(self, r, payload):
        if payload > config['max_size'] or payload > r.charge * 65536:
            raise Violation(f'{NAMES[r.command]}: {payload} bytes with credit charge {r.charge}')

    def decrypt(self, message):
        h = c.SMB2TransformHeader()
        h.unpack(message)
        session = self.sessions.get(h['session_id'].get_value())
        if not session or not session.keys or not self.cipher:
            raise Violation('encrypted message without encryption key')
        if h['flags'].get_value() != 1 or h['reserved'].get_value() or h['original_message_size'].get_value() != len(message) - 52:
            raise Violation('invalid transform header')
        length = 11 if self.cipher in CCM else 12
        nonce = h['nonce'].get_value()[:length]
        if nonce in session.nonces:
            raise Violation('nonce used twice')
        session.nonces.add(nonce)
        cipher = aead.AESCCM if self.cipher in CCM else aead.AESGCM
        try:
            plain = cipher(session.keys['c2s']).decrypt(nonce, message[52:] + message[4:20], message[20:52])
        except Exception:
            raise Violation('encrypted message is not authentic')
        stats['encrypted'] += 1
        return session, plain

    def encrypt(self, session, data):
        length = 11 if self.cipher in CCM else 12
        self.nonce += 1
        nonce = self.nonce.to_bytes(length, 'little')
        h = c.SMB2TransformHeader()
        h['nonce'] = nonce.ljust(16, b'\0')
        h['original_message_size'] = len(data)
        h['session_id'] = session.id
        cipher = aead.AESCCM if self.cipher in CCM else aead.AESGCM
        sealed = cipher(session.keys['s2c']).encrypt(nonce, data, h.pack()[20:52])
        h['signature'] = sealed[-16:]
        h['data'] = sealed[:-16]
        return h.pack()

    def signature(self, key, packet):
        packet = packet[:48] + b'\0' * 16 + packet[64:]
        if self.signing == GMAC:
            flags, command = struct.unpack('<L', packet[16:20])[0], struct.unpack('<H', packet[12:14])[0]
            nonce = packet[24:32] + struct.pack('<L', flags & 1 | (2 if command == 12 else 0))
            return aead.AESGCM(key).encrypt(nonce, b'', packet)
        if self.signing == CMAC:
            mac = cmac.CMAC(algorithms.AES(key))
            mac.update(packet)
            return mac.finalize()
        return hmac.new(key, packet, hashlib.sha256).digest()[:16]

    def authenticate(self, r):
        """Checks the protection of a request."""
        session = self.sessions.get(r.sid)
        signed = bool(r.flags & 8)
        if signed and r.encrypted and config['strict']:
            raise Violation('encrypted request is signed as well')
        if signed and not r.encrypted:
            if not session or not session.keys:
                raise Violation(f'{NAMES[r.command]} is signed without a key')
            if self.signature(session.keys['sign'], r.raw) != r.raw[48:64]:
                raise Violation(f'{NAMES[r.command]}: wrong signature')
            stats['signed'] += 1
        elif session and session.valid and session.keys and not r.encrypted:
            if config['require_signing'] or r.command == 3 and self.dialect == 0x311:
                raise Violation(f'{NAMES[r.command]} must be signed')
        return session

    def send(self, data):
        with self.write_lock:
            self.request.sendall(struct.pack('>L', len(data)) + data)

    def reply(self, r, status, body, credits, following=0, final=True):
        h = header.SMB2HeaderResponse()
        h['credit_charge'] = 0 if self.dialect in (None, 0x202) else r.charge
        h['status'], h['command'], h['credit_response'] = status, r.command, credits
        h['flags'] = 1 | (r.flags & 4)
        h['message_id'], h['tree_id'], h['session_id'], h['data'] = r.mid, r.tid, r.sid, body
        packet = bytearray(h.pack())
        if following:
            packet += b'\0' * (-len(packet) % 8)
            packet[20:24] = struct.pack('<L', len(packet))
        if r.async_id:
            packet[16:20] = struct.pack('<L', struct.unpack('<L', packet[16:20])[0] | 2)
            packet[32:40] = struct.pack('<Q', r.async_id)
        session = self.sessions.get(r.sid)
        # The end of a login is signed although the request was not.
        login = r.command == 1 and status == 0
        if final and session and session.keys and not r.encrypted and (r.flags & 8 or login):
            packet[16:20] = struct.pack('<L', struct.unpack('<L', packet[16:20])[0] | 8)
            packet[48:64] = self.signature(session.keys['sign'], bytes(packet))
            if config['tamper'] == 'signature' and r.command != 1:
                packet[60] ^= 1
            if config['tamper'] == 'unsigned' and r.command != 1:
                packet[16:20], packet[48:64] = struct.pack('<L', struct.unpack('<L', packet[16:20])[0] & ~8), bytes(16)
        return bytes(packet)

    def transmit(self, r, packets):
        session = self.sessions.get(r.sid)
        for data in packets if config['split_replies'] else [b''.join(packets)]:
            protect = r.encrypted and config['tamper'] != 'plain'
            self.send(self.encrypt(session, data) if protect else data)

    def process(self, requests):
        try:
            related, results = {}, []
            for r in requests:
                if r.flags & 4:
                    if not related:
                        raise Violation('first request of a chain is marked as related')
                    r.sid, r.tid = related['sid'], related['tid']
                try:
                    session = self.authenticate(r)
                    if r.flags & 4 and related.get('failed'):
                        raise SmbFailure(related['failed'])
                    status, body = self.execute(r, session, related)
                except SmbFailure as e:
                    status, body = e.status, self.error(e)
                    if r.command == 5 or config['strict_chains'] and e.status >= 0xC0000000:
                        related['failed'] = str(e)
                related.update({'sid': r.sid, 'tid': r.tid})
                results.append((r, status, body))
                if config['expire_after'] == NAMES[r.command] and len(requests) > 1:
                    config['expire_after'] = None
                    session.expired = True
            with lock:
                packets = []
                for i, (r, status, body) in enumerate(results):
                    if not isinstance(body, bytes):
                        body = body.pack()
                    chained = i < len(results) - 1 and not config['split_replies']
                    packets.append(self.reply(r, status, body, 0 if r.async_id else self.grant(r), chained))
                    self.busy -= r.charge
            self.transmit(requests[0], packets)
        except Violation as e:
            violations.append(str(e))
            self.disconnect()
        except (OSError, Silence):
            pass
        except Exception as e:
            import traceback
            traceback.print_exc()
            violations.append(f'{type(e).__name__}: {e}')
            self.disconnect()

    def disconnect(self):
        try:
            self.request.shutdown(2)
        except OSError:
            pass

    def error(self, e):
        data = e.data
        if isinstance(e, Symlink):
            target, relative = e.node.link
            m = exceptions.SMB2SymbolicLinkErrorResponse()
            m.set_name(target, target if relative or not target.startswith('\\\\') else '\\??\\UNC' + target[1:])
            m['unparsed_path_length'] = len(e.unparsed) * 2
            m['flags'] = 1 if relative else 0
            data = m.pack()
            if self.dialect == 0x311:
                return struct.pack('<HBBL', 9, 1, 0, len(data) + 8) + struct.pack('<LL', len(data), 0) + data
        return struct.pack('<HBBL', 9, 0, 0, len(data)) + (data or b'\0')

    # ---- waiting

    def go_async(self, r):
        """Sends the interim response and returns the event that a CANCEL sets."""
        event = threading.Event()
        with lock:
            r.async_id = r.mid + (1 << 32)
            self.pending[r.async_id] = event
            packet = self.reply(r, 0x103, struct.pack('<HBBL', 9, 0, 0, 0) + b'\0', self.grant(r), final=False)
        self.transmit(r, [packet])
        return event

    def cancel(self, r):
        if r.flags & 2:
            event = self.pending.get(struct.unpack('<Q', r.raw[32:40])[0])
            if event:
                stats['canceled'] += 1
                event.set()

    # ---- commands

    def execute(self, r, session, related):
        handler = getattr(self, NAMES[r.command].lower(), None)
        if handler is None:
            raise SmbFailure('NOT_SUPPORTED')
        if r.command == 0:
            return handler(r)
        if self.dialect is None:
            raise Violation(f'{NAMES[r.command]} before NEGOTIATE')
        if r.command == 1:
            return handler(r, session)
        if r.command == 13 and r.sid == 0:
            return handler(r, None, None, related)
        if session is None or not session.valid:
            raise SmbFailure('USER_SESSION_DELETED')
        # [MS-SMB2] 3.3.5.2.9
        if session.expired and (r.command not in (2, 6, 10) or config['strict_expiry']):
            raise SmbFailure('NETWORK_SESSION_EXPIRED')
        if session.encrypt and not r.encrypted:
            raise SmbFailure('ACCESS_DENIED')
        tree = session.trees.get(r.tid)
        if r.command not in (2, 3, 13):
            if tree is None:
                raise SmbFailure('NETWORK_NAME_DELETED')
            if tree.settings.get('encrypt') and not r.encrypted:
                raise SmbFailure('ACCESS_DENIED')
        with lock:
            if r.command != 5:
                return handler(r, session, tree, related)
        return handler(r, session, tree, related)

    def negotiate(self, r):
        if self.dialect is not None:
            raise Violation('second NEGOTIATE')
        b = r.body
        size, count, mode, reserved, capabilities = struct.unpack('<HHHHL', b[:12])
        dialects = list(struct.unpack(f'<{count}H', b[36:36 + count * 2]))
        if size != 36 or not count or reserved or not mode & 3 or dialects != sorted(set(dialects)):
            raise Violation('invalid NEGOTIATE')
        if config['strict'] and (max(dialects) < 0x300 and capabilities or max(dialects) == 0x202 and any(b[12:28])):
            raise Violation('NEGOTIATE uses fields of newer dialects')
        common = [d for d in dialects if d in config['dialects']]
        if not common:
            raise SmbFailure('NOT_SUPPORTED')
        self.dialect = max(common)
        self.client_validation = (capabilities, b[12:28], mode, dialects)
        m = c.SMB2NegotiateResponse()
        contexts = []
        multi = self.dialect > 0x202 and config['max_size'] > 65536
        flags = 4 if multi else 0
        if any(share.get('dfs') for share in config['shares'].values()) or config['namespaces']:
            flags |= 1
        if self.dialect >= 0x300:
            self.signing = CMAC
            if self.dialect < 0x311 and capabilities & 0x40 and 1 in config['ciphers']:
                self.cipher = 1
                flags |= 0x40
        if self.dialect == 0x311:
            at, number = struct.unpack('<LH', b[28:34])
            if at % 8 or not number:
                raise Violation('negotiate contexts are missing or not aligned')
            offered = {}
            data = r.raw[at:]
            for i in range(number):
                kind, length = struct.unpack('<HH', data[:4])
                if kind in (1, 2, 5, 8):
                    entry = c.SMB2NegotiateContextRequest()
                    entry.unpack(data[:8 + length])
                    offered[kind] = entry['data'].get_value()
                step = 8 + length
                data = data[step + (-step % 8):]
            if 1 not in offered or offered[1]['hash_algorithms'].get_value() != [1] or len(offered[1]['salt'].get_value()) != 32:
                raise Violation('preauthentication integrity context is wrong')
            def add(kind, content, field, value):
                content[field] = [value]
                if kind == 1:
                    content['salt'] = os.urandom(32)
                entry = c.SMB2NegotiateContextRequest()
                entry['context_type'], entry['data'] = kind, content
                contexts.append(entry)
            add(1, c.SMB2PreauthIntegrityCapabilities(), 'hash_algorithms', 1)
            if 2 in offered:
                self.cipher = next((x for x in config['ciphers'] if x in offered[2]['ciphers'].get_value()), 0)
                add(2, c.SMB2EncryptionCapabilities(), 'ciphers', self.cipher or 0) if self.cipher else None
            if 8 in offered and config['signing']:
                self.signing = next(x for x in config['signing'] if x in offered[8]['signing_algorithms'].get_value())
                add(8, c.SMB2SigningCapabilities(), 'signing_algorithms', self.signing)
            contexts[-1]['padding'].size = 0
            contexts[-1]['padding'] = b''
        # Kerberos as the only mechanism, or what pyspnego offers: NTLM.
        token = bytes.fromhex('601b06062b0601050502a011300fa00d300b06092a864886f712010202') if config['kerberos_only'] else self.acceptor().step()
        m['security_mode'] = 3 if config['require_signing'] else 1
        m['dialect_revision'], m['server_guid'], m['capabilities'] = self.dialect, server_guid, flags
        size = config['max_size'] if multi else 65536
        if config['announced_size'] is not None:
            size = config['announced_size']
        m['max_transact_size'] = m['max_read_size'] = m['max_write_size'] = size
        m['system_time'], m['server_start_time'], m['buffer'] = fs.now(), fs.now(), token
        m['negotiate_context_list'] = contexts
        self.answer = (flags, server_guid.bytes, 3 if config['require_signing'] else 1, self.dialect)
        stats['dialects'].append(self.dialect)
        body = m.pack()
        # Preauthentication covers the messages exactly as sent, so the reply is built here once.
        r.charge = 0
        if self.dialect == 0x311:
            self.preauth = hashlib.sha512(self.preauth + r.raw).digest()
            self.hash_reply = True
        return 0, body

    def acceptor(self):
        flags = spnego.NegotiateOptions
        return spnego.server(protocol='negotiate', options=flags.use_negotiate | flags.use_ntlm | flags.session_key)

    def session_setup(self, r, session):
        m = r.parse(s.SMB2SessionSetupRequest)
        if m['flags'].get_value() or m['channel'].get_value():
            raise Violation('SESSION_SETUP uses reserved fields')
        token = m['buffer'].get_value()
        if session is None:
            if r.sid:
                raise SmbFailure('USER_SESSION_DELETED')
            session = Session(int.from_bytes(os.urandom(6), 'little') | 1 << 40, self.preauth)
            self.sessions[session.id] = session
        renewal = session.valid
        if renewal and session.keys and not r.encrypted and not r.flags & 8:
            raise Violation('reauthentication is not protected')
        r.sid = session.id
        if not renewal:
            session.preauth = hashlib.sha512(session.preauth + r.raw).digest()
        reply = s.SMB2SessionSetupResponse()
        if session.context is None:
            session.context = self.acceptor()
            session.context.step()
            reply['buffer'] = session.context.step(token)
            r.hash_into = None if renewal else session
            return STATUS['MORE_PROCESSING_REQUIRED'], reply.pack()
        context, session.context = session.context, None
        answer = unpack_token(token)
        message = Authenticate.unpack(answer.response_token)
        user, login.response = message.user_name or '', message.nt_challenge_response
        done = bytes.fromhex('a1073005a0030a0100')
        flags = 0
        failure = None
        if config['reject_logins']:
            failure = 'LOGON_FAILURE'
        elif not user and config['anonymous']:
            flags = 2
        elif user.lower() == 'guest' and config['guest']:
            flags = 1
        elif user.lower() == 'guest' or not user:
            failure = 'ACCOUNT_DISABLED' if user else 'ACCESS_DENIED'
        else:
            try:
                done = context.step(token)
            except spnego.exceptions.OperationNotAvailableError:
                # impacket logs in without the right to sign the mechanism list; the NTLM part has been verified.
                if config['strict'] or not context._context.complete:
                    raise
            except spnego.exceptions.SpnegoError as e:
                stats['auth'].append(str(e))
                if config['guest_fallback']:
                    flags = 1
                else:
                    failure = 'LOGON_FAILURE'
        if failure:
            if not renewal:
                del self.sessions[session.id]
            raise SmbFailure(failure)
        stats['auth'].append('anonymous' if flags == 2 else 'guest' if flags else 'mechListMIC' if answer.mech_list_mic else 'no mechListMIC')
        if renewal:
            session.expired = False
        else:
            session.valid = True
            session.user = user.lower()
            previous = known_sessions.get(m['previous_session_id'].get_value())
            if previous and previous.valid and previous.user == session.user:
                previous.valid, previous.ended = False, True
                stats['replaced'] += 1
            known_sessions[session.id] = session
            if not flags:
                self.derive(session, context.session_key)
                session.encrypt = config['encrypt_session'] and self.cipher != 0
        reply['session_flags'] = flags | (4 if session.encrypt else 0)
        reply['buffer'] = done
        return 0, reply.pack()

    def derive(self, session, key):
        key = key[:16].ljust(16, b'\0')
        length = 32 if self.cipher in (3, 4) else 16
        if self.dialect == 0x311:
            p = session.preauth
            session.keys = {'sign': kdf(key, b'SMBSigningKey\0', p), 'c2s': kdf(key, b'SMBC2SCipherKey\0', p, length), 's2c': kdf(key, b'SMBS2CCipherKey\0', p, length)}
        elif self.dialect >= 0x300:
            session.keys = {'sign': kdf(key, b'SMB2AESCMAC\0', b'SmbSign\0'), 'c2s': kdf(key, b'SMB2AESCCM\0', b'ServerIn \0'), 's2c': kdf(key, b'SMB2AESCCM\0', b'ServerOut\0')}
        else:
            session.keys = {'sign': key}

    def logoff(self, r, session, tree, related):
        self.drop(session)
        session.valid = False
        return 0, struct.pack('<HH', 4, 0)

    def echo(self, r, session, tree, related):
        return 0, struct.pack('<HH', 4, 0)

    def tree_connect(self, r, session, tree, related):
        m = r.parse(t.SMB2TreeConnectRequest)
        path = m['buffer'].get_value().decode('utf-16-le')
        parts = path.split('\\')
        if m['flags'].get_value() or len(parts) != 4 or parts[0] or parts[1] or not parts[2]:
            raise Violation(f'TREE_CONNECT to {path}')
        name = parts[3]
        kind = 1
        if name.upper() == 'IPC$':
            settings, kind = {}, 2
        else:
            settings = next((v for k, v in config['shares'].items() if k.lower() == name.lower()), None)
            if settings is None:
                raise SmbFailure('BAD_NETWORK_NAME')
            if settings.get('denied'):
                raise SmbFailure('ACCESS_DENIED')
        r.tid = max(session.trees, default=0) + 1
        session.trees[r.tid] = Tree(r.tid, name, settings)
        m = t.SMB2TreeConnectResponse()
        m['share_type'] = kind
        m['share_flags'] = (0x8000 if settings.get('encrypt') and self.dialect >= 0x300 else 0) | (3 if settings.get('dfs') else 0)
        m['capabilities'] = 8 if settings.get('dfs') else 0
        m['maximal_access'] = 0x1200A9 if settings.get('readonly') else 0x1F01FF
        return 0, m.pack()

    def tree_disconnect(self, r, session, tree, related):
        del session.trees[tree.id]
        return 0, struct.pack('<HH', 4, 0)

    def file(self, r, session, related, file_id):
        if file_id == b'\xff' * 16:
            if not r.flags & 4 or 'file' not in related:
                raise SmbFailure('FILE_CLOSED')
            file_id = related['file']
        if file_id not in session.opens:
            raise SmbFailure('FILE_CLOSED')
        opened, tree = session.opens[file_id]
        if tree.id != r.tid:
            raise Violation('file is used on another tree')
        return file_id, opened

    def path(self, r, tree, raw):
        name = raw.decode('utf-16-le')
        if not tree.settings.get('dfs'):
            if r.flags & 0x10000000:
                raise Violation('DFS flag on a share without DFS')
            return name
        if not r.flags & 0x10000000:
            raise Violation('DFS flag is missing')
        parts = name.split('\\')
        if len(parts) < 2 or parts[1].lower() != tree.name.lower():
            raise Violation(f'{name} is not a DFS path')
        return '\\'.join(parts[2:])

    def create(self, r, session, tree, related):
        m = o.SMB2CreateRequest()
        m.unpack(r.body)
        v = lambda name: m[name].get_value()
        length = v('name_length')
        raw = r.raw[v('name_offset'):][:length]
        if v('structure_size') != 57 or v('name_offset') % 8 or len(raw) != length or len(r.body) < 57 or v('security_flags') or v('smb_create_flags') or v('reserved'):
            raise Violation('invalid CREATE')
        name = raw.decode('utf-16-le')
        file_id = os.urandom(16)
        if tree.volume is None:
            if name != 'srvsvc':
                raise SmbFailure('OBJECT_NAME_NOT_FOUND')
            if not config['list_shares']:
                raise SmbFailure('ACCESS_DENIED')
            session.opens[file_id] = (SrvsvcPipe(config), tree)
            related['file'] = file_id
            return 0, self.created(fs.Node(name), file_id, 1, 0)
        path = self.path(r, tree, raw)
        snapshot = None
        if v('create_contexts_length'):
            if v('create_contexts_offset') % 8:
                raise Violation('create contexts are not aligned')
            data = r.raw[v('create_contexts_offset'):][:v('create_contexts_length')]
            more = True
            while more:
                following, name_at, name_size, _, data_at, data_size = struct.unpack('<LHHHHL', data[:16])
                if following % 8 or name_at % 8 or data_at % 8:
                    raise Violation('create context is not aligned')
                if data[name_at:name_at + name_size] == b'TWrp':
                    snapshot = struct.unpack('<Q', data[data_at:data_at + data_size])[0]
                more = following != 0
                data = data[following:]
        if 'slow' in name:
            canceled = self.go_async(r).wait(config['delay'])
            if canceled:
                raise SmbFailure('CANCELLED')
        access = v('desired_access')
        for generic, rights in ((0x80000000, 0x120089), (0x40000000, 0x120116), (0x20000000, 0x1200A0), (0x10000000, 0x1F01FF), (0x02000000, 0x1F01FF)):
            if access & generic:
                access = access & ~generic | rights
        if config['oplocks']:
            self.break_oplocks(r, tree, path)
        if access & fs.WRITE_DAC and config['permissions'] == 'fixed':
            raise SmbFailure('ACCESS_DENIED')
        with lock:
            opened, action = tree.volume.open(path, access, v('share_access'), v('create_disposition'), v('create_options'), v('file_attributes'), snapshot, tree.settings.get('readonly'))
            opened.session, opened.id = (self, session, tree), file_id
            session.opens[file_id] = (opened, tree)
            related['file'] = file_id
            if config['oplocks'] and not opened.node.directory:
                opened.oplock = 9
            if v('create_options') & 0x1000:
                opened.node.delete_pending = True
            return 0, self.created(opened.node, file_id, action, opened.oplock)

    def break_oplocks(self, r, tree, path):
        with lock:
            try:
                node = tree.volume.walk(fs.split(path))[2]
            except SmbFailure:
                return
            holders = [x for x in node.opens if x.oplock] if node else []
        for x in holders:
            connection, session, _ = x.session
            event = connection.breaks[x.id] = threading.Event()
            if r.async_id is None:
                self.go_async(r)
            body = struct.pack('<HBBL', 24, 0, 0, 0) + x.id
            h = header.SMB2HeaderResponse()
            h['command'], h['flags'], h['message_id'], h['session_id'], h['data'] = 18, 1, 0xFFFFFFFFFFFFFFFF, session.id if session.encrypt else 0, body
            packet = h.pack()
            connection.send(connection.encrypt(session, packet) if session.encrypt else packet)
            if not event.wait(5):
                violations.append('oplock break was not acknowledged')
            x.oplock = 0

    def oplock_break(self, r, session, tree, related):
        size, level, _, _ = struct.unpack('<HBBL', r.body[:8])
        event = self.breaks.pop(r.body[8:24], None)
        if size != 24 or level or event is None:
            raise Violation('unexpected oplock break acknowledgment')
        stats['oplock_acks'] += 1
        event.set()
        return 0, r.body[:24]

    def times(self, m, node):
        m['creation_time'], m['last_access_time'], m['last_write_time'], m['change_time'] = node.created, node.accessed, node.written, node.changed
        m['allocation_size'], m['end_of_file'], m['file_attributes'] = -(-node.size // 4096) * 4096, node.size, node.bits

    def created(self, node, file_id, action, oplock):
        m = o.SMB2CreateResponse()
        m['oplock_level'], m['create_action'], m['file_id'] = oplock, action, file_id
        self.times(m, node)
        return m.pack()

    def close(self, r, session, tree, related):
        m = r.parse(o.SMB2CloseRequest)
        file_id, opened = self.file(r, session, related, m['file_id'].get_value())
        del session.opens[file_id]
        reply = o.SMB2CloseResponse()
        if not isinstance(opened, fs.Open):
            return 0, struct.pack('<HHL', 60, 0, 0) + bytes(52)
        tree.volume.close(opened)
        if m['flags'].get_value() & 1:
            reply['flags'] = 1
            self.times(reply, opened.node)
            return 0, reply.pack()
        return 0, struct.pack('<HHL', 60, 0, 0) + bytes(52)

    def flush(self, r, session, tree, related):
        m = r.parse(o.SMB2FlushRequest)
        _, opened = self.file(r, session, related, m['file_id'].get_value())
        opened.need(fs.WRITE_DATA)
        return 0, struct.pack('<HH', 4, 0)

    def read(self, r, session, tree, related):
        m = r.parse(o.SMB2ReadRequest)
        length = m['length'].get_value()
        self.check_payload(r, length)
        _, opened = self.file(r, session, related, m['file_id'].get_value())
        status = 0
        if isinstance(opened, SrvsvcPipe):
            data, more = opened.read(length)
            status = STATUS['BUFFER_OVERFLOW'] if more else 0
        else:
            data = tree.volume.read(opened, m['offset'].get_value(), length)
        return status, struct.pack('<HBBLLL', 17, 80, 0, len(data), 0, 0) + (data or b'\0')

    def write(self, r, session, tree, related):
        size, at, length, offset = struct.unpack('<HHLQ', r.body[:16])
        data = r.raw[at:at + length]
        if size != 49 or at != 112 or len(data) != length or any(r.body[32:48]):
            raise Violation('invalid WRITE')
        self.check_payload(r, length)
        opened = r.begun or self.file(r, session, related, r.body[16:32])[1]
        fails = lambda at: at is not None and offset <= at < offset + length
        if isinstance(opened, SrvsvcPipe):
            opened.write(data)
        elif fails(config['fail_write']):
            raise SmbFailure('DISK_FULL')
        elif fails(config['lose_write']):
            self.lost = 3       # The connection breaks before the client hears of it.
            raise Silence
        else:
            tree.volume.write(opened, offset, data)
            self.lost -= self.lost > 0
            if self.lost == 1:
                self.disconnect()
        m = o.SMB2WriteResponse()
        m['count'] = length
        return 0, m.pack()

    def lock(self, r, session, tree, related):
        m = r.parse(o.SMB2LockRequest)
        _, opened = self.file(r, session, related, m['file_id'].get_value())
        for element in m['locks'].get_value():
            flags = element['flags'].get_value()
            if flags not in (0x1, 0x2, 0x4, 0x11, 0x12):
                raise SmbFailure('INVALID_PARAMETER')
            tree.volume.lock(opened, flags & 1, flags & 4)
        return 0, struct.pack('<HH', 4, 0)

    def query_directory(self, r, session, tree, related):
        m = r.parse(o.SMB2QueryDirectoryRequest)
        limit = m['output_buffer_length'].get_value()
        self.check_payload(r, limit)
        _, opened = self.file(r, session, related, m['file_id'].get_value())
        opened.need(fs.READ_DATA)
        kinds = {1: file_info.FileDirectoryInformation, 2: file_info.FileFullDirectoryInformation, 3: file_info.FileBothDirectoryInformation, 37: file_info.FileIdBothDirectoryInformation, 38: file_info.FileIdFullDirectoryInformation}
        kind = kinds.get(m['file_information_class'].get_value())
        if kind is None:
            raise SmbFailure('INVALID_INFO_CLASS')
        node = opened.node
        if not node.directory:
            raise SmbFailure('INVALID_PARAMETER')
        if opened.listing is None or m['flags'].get_value() & 0x11:
            opened.listing = [('.', node), ('..', node.parent or node), *((x.name, x) for x in node.children.values())]
            pattern = m['buffer'].get_value().decode('utf-16-le')
            if pattern not in ('*', ''):
                opened.listing = [e for e in opened.listing if e[0].lower() == pattern.lower()]
                if not opened.listing:
                    raise SmbFailure('NO_SUCH_FILE')
        out, last = b'', None
        while opened.listing:
            name, child = opened.listing[0]
            entry = kind()
            self.times(entry, child)
            entry['file_name'] = name.encode('utf-16-le')
            if 'ea_size' in entry.fields and child.bits & fs.REPARSE_POINT:
                entry['ea_size'] = 0xA000000C if child.link else 0x8000000A
            packed = entry.pack()
            start = len(out) + (-len(out) % 8)
            if start + len(packed) > limit:
                break
            out = out.ljust(start, b'\0')
            if last is not None:
                out = out[:last] + struct.pack('<L', start - last) + out[last + 4:]
            last = start
            out += packed
            opened.listing.pop(0)
        if not out:
            raise SmbFailure('INFO_LENGTH_MISMATCH' if opened.listing else 'NO_MORE_FILES')
        reply = o.SMB2QueryDirectoryResponse()
        reply['buffer'] = out
        return 0, reply.pack()

    def query_info(self, r, session, tree, related):
        m = r.parse(o.SMB2QueryInfoRequest)
        _, opened = self.file(r, session, related, m['file_id'].get_value())
        kind, level = m['info_type'].get_value(), m['file_info_class'].get_value()
        node = opened.node
        if kind == 3:
            if m['additional_information'].get_value() != 4 or level:
                raise SmbFailure('NOT_SUPPORTED')
            if not config['permissions']:
                raise SmbFailure('INVALID_DEVICE_REQUEST')
            opened.need(fs.READ_CONTROL)
            if len(node.security) > m['output_buffer_length'].get_value():
                raise SmbFailure('BUFFER_TOO_SMALL')
            data = node.security
        elif (kind, level) == (2, 7):
            i = file_info.FileFsFullSizeInformation()
            free = (config['capacity'] - tree.volume.used()) // 4096
            i['total_allocation_units'], i['caller_available_units'], i['actual_available_units'] = config['capacity'] // 4096, free - 1, free
            i['sectors_per_unit'], i['bytes_per_sector'] = 8, 512
            data = i.pack()
        elif (kind, level) == (1, 5):
            i = file_info.FileStandardInformation()
            i['allocation_size'], i['end_of_file'], i['number_of_links'], i['directory'] = node.size, node.size, 1, node.directory
            data = i.pack()
        else:
            raise SmbFailure('INVALID_INFO_CLASS')
        if len(data) > m['output_buffer_length'].get_value():
            raise SmbFailure('INFO_LENGTH_MISMATCH')
        reply = o.SMB2QueryInfoResponse()
        reply['buffer'] = data
        return 0, reply.pack()

    def set_info(self, r, session, tree, related):
        m = r.parse(o.SMB2SetInfoRequest)
        _, opened = self.file(r, session, related, m['file_id'].get_value())
        level, data, volume = m['file_info_class'].get_value(), m['buffer'].get_value(), tree.volume
        if m['info_type'].get_value() == 3 and m['additional_information'].get_value() == 4:
            opened.need(fs.WRITE_DAC)
            opened.node.security = data
            return 0, struct.pack('<H', 2)
        if m['info_type'].get_value() != 1 or m['additional_information'].get_value():
            raise SmbFailure('NOT_SUPPORTED')
        if level == 4:
            if len(data) < 40:
                raise SmbFailure('INFO_LENGTH_MISMATCH')
            *times, attributes, _ = struct.unpack('<QQQQLL', data[:40])
            volume.set_basic(opened, times, attributes)
        elif level == 10:
            if len(data) < 24:
                raise SmbFailure('INFO_LENGTH_MISMATCH')
            replace, root, length = struct.unpack('<B7xQL', data[:20])
            if root:
                raise SmbFailure('INVALID_PARAMETER')
            volume.rename(opened, data[20:20 + length].decode('utf-16-le'), replace)
        elif level == 13:
            volume.set_deletion(opened, data[0])
        elif level == 20:
            volume.resize(opened, struct.unpack('<Q', data[:8])[0])
        else:
            raise SmbFailure('INVALID_INFO_CLASS')
        return 0, struct.pack('<H', 2)

    def ioctl(self, r, session, tree, related):
        m = r.parse(ioctl.SMB2IOCTLRequest)
        code, data, limit = m['ctl_code'].get_value(), m['buffer'].get_value(), m['max_output_response'].get_value()
        file_id = m['file_id'].get_value()
        if m['flags'].get_value() != 1:
            raise SmbFailure('NOT_SUPPORTED')
        self.check_payload(r, max(len(data), limit))
        status = 0
        codes = ioctl.CtlCode
        if code == codes.FSCTL_VALIDATE_NEGOTIATE_INFO:
            if not r.encrypted and not r.flags & 8:
                raise Violation('FSCTL_VALIDATE_NEGOTIATE_INFO must be signed')
            capabilities, guid, mode, count = struct.unpack('<L16sHH', data[:24])
            if (capabilities, guid, mode, list(struct.unpack(f'<{count}H', data[24:]))) != self.client_validation:
                raise Violation('FSCTL_VALIDATE_NEGOTIATE_INFO differs from NEGOTIATE')
            if self.dialect < 0x300 or not config['validates']:
                raise SmbFailure('NOT_SUPPORTED' if config['validates'] is not None else 'ACCESS_DENIED')
            out = struct.pack('<L16sHH', *self.answer)
            if config['tamper'] == 'downgrade':
                out = struct.pack('<L16sHH', self.answer[0] | 0x40, *self.answer[1:3], 0x302)
        elif code == codes.FSCTL_DFS_GET_REFERRALS:
            if file_id != b'\xff' * 16 or tree.volume is not None:
                raise SmbFailure('INVALID_PARAMETER')
            out = self.referral(data)
        else:
            file_id, opened = self.file(r, session, related, file_id)
            if isinstance(opened, SrvsvcPipe):
                if code != codes.FSCTL_PIPE_TRANSCEIVE:
                    raise SmbFailure('INVALID_DEVICE_REQUEST')
                opened.write(data)
                out, more = opened.read(limit)
                status = STATUS['BUFFER_OVERFLOW'] if more else 0
            else:
                status, out = self.file_control(r, code, data, limit, file_id, opened, session, tree)
        if len(out) > limit:
            raise SmbFailure('INVALID_PARAMETER')
        reply = ioctl.SMB2IOCTLResponse()
        reply['ctl_code'], reply['file_id'], reply['input_offset'], reply['output_offset'], reply['output_count'], reply['buffer'] = code, file_id, 112, 112, len(out), out
        return status, reply.pack()

    def file_control(self, r, code, data, limit, file_id, opened, session, tree):
        codes = ioctl.CtlCode
        if code == codes.FSCTL_SRV_REQUEST_RESUME_KEY:
            if not config['copychunk']:
                raise SmbFailure('INVALID_DEVICE_REQUEST')
            return 0, file_id + b'resume##' + bytes(4)
        if code in (codes.FSCTL_SRV_COPYCHUNK, codes.FSCTL_SRV_COPYCHUNK_WRITE):
            m = ioctl.SMB2SrvCopyChunkCopy()
            m.unpack(data)
            chunks = [tuple(x[f].get_value() for f in ('source_offset', 'target_offset', 'length')) for x in m['chunks'].get_value()]
            most, largest, total = config['copy_limits']
            if len(chunks) > most or any(not 0 < x[2] <= largest for x in chunks) or sum(x[2] for x in chunks) > total:
                return STATUS['INVALID_PARAMETER'], struct.pack('<LLL', most, largest, total)
            opened.need(fs.WRITE_DATA | (fs.READ_DATA if code == codes.FSCTL_SRV_COPYCHUNK else 0))
            source = session.opens.get(m['source_key'].get_value()[:16])
            if source is None:
                raise SmbFailure('OBJECT_NAME_NOT_FOUND')
            written = 0
            for start, target, length in chunks:
                part = source[1].volume.read(source[0], start, length)
                if len(part) != length:
                    raise SmbFailure('END_OF_FILE')
                tree.volume.write(opened, target, part)
                written += length
            return 0, struct.pack('<LLL', len(chunks), 0, written)
        if code == codes.FSCTL_SRV_ENUMERATE_SNAPSHOTS:
            tokens = [token_of(x) for x, _ in tree.volume.snapshots]
            text = (''.join(x + '\0' for x in tokens) + '\0').encode('utf-16-le') if tokens else b''
            if 12 + len(text) > limit:
                return 0, struct.pack('<LLL', len(tokens), 0, len(text))
            return 0, struct.pack('<LLL', len(tokens), len(tokens), len(text)) + text
        if code == codes.FSCTL_GET_REPARSE_POINT:
            if not opened.node.link:
                raise SmbFailure('NOT_A_REPARSE_POINT')
            target, relative = opened.node.link
            inner = reparse_point.SymbolicLinkReparseDataBuffer()
            inner.set_name(target if relative or not target.startswith('\\\\') else '\\??\\UNC' + target[1:], target)
            inner['flags'] = 1 if relative else 0
            m = reparse_point.ReparseDataBuffer()
            m['reparse_tag'], m['data_buffer'] = 0xA000000C, inner.pack()
            return 0, m.pack()
        raise SmbFailure('INVALID_DEVICE_REQUEST')

    def referral(self, data):
        m = dfs.DFSReferralRequest()
        m.unpack(data)
        path = m['request_file_name'].get_value()
        if not path.startswith('\\') or path.startswith('\\\\'):
            raise Violation(f'referral requested for {path}')
        parts = path.strip('\\').split('\\')
        targets = consumed = None
        for name, listed in config['namespaces'].items():
            if name.lower() == '\\'.join(parts[:2]).lower():
                targets, consumed = listed, parts[:2]
        volume = volumes.get(parts[1].lower()) if len(parts) > 1 else None
        if volume and config['shares'][next(k for k in config['shares'] if k.lower() == parts[1].lower())].get('dfs'):
            node = volume.root
            for i, name in enumerate(parts[2:]):
                node = node.children.get(name.lower())
                if node is None:
                    break
                if node.referral:
                    targets, consumed = node.referral, parts[:i + 3]
                    break
        if not targets:
            raise SmbFailure('NOT_FOUND')
        consumed = '\\' + '\\'.join(consumed)
        reply = dfs.DFSReferralResponse()
        reply['path_consumed'], reply['number_of_referrals'], reply['referral_header_flags'] = len(consumed) * 2, len(targets), 2
        entries, strings = [], b''
        text = lambda value: (value + '\0').encode('utf-16-le')
        for i, target in enumerate(targets):
            entry = dfs.DFSReferralEntryV3()
            entry['version_number'], entry['size'], entry['time_to_live'], entry['service_site_guid'] = 4, 34, 300, bytes(16)
            entry['referral_entry_flags'] = 4 if i == 0 else 0
            base = 34 * (len(targets) - i) + len(strings)
            entry['dfs_path_offset'] = entry['dfs_alternate_path_offset'] = base
            strings += text(consumed)
            entry['network_address_offset'] = 34 * (len(targets) - i) + len(strings)
            strings += text(target)
            entries.append(entry.pack())
        return struct.pack('<HHL', len(consumed) * 2, len(targets), 2) + b''.join(entries) + strings


# ---- control

def node_at(share, path, parents=True):
    volume = volumes[share.lower()]
    node = volume.root
    names = [n for n in path.split('/') if n]
    for name in names[:-1]:
        node = node.children.get(name.lower()) or node.add(fs.Node(name, True))
    return volume, node, names[-1] if names else ''


def pattern(at, length):
    """Blocks of 1024 bytes that begin with their number and contain no zeros."""
    first, last = at // 1024, (at + length - 1) // 1024
    data = b''.join((b'%010d' % i).ljust(1024, b'#') for i in range(first, last + 1))
    return data[at - first * 1024:][:length]


def control(command):
    kind = command['cmd']
    if kind == 'report':
        return {'violations': violations, 'stats': stats, 'opens': sum(len(x.opens) for k in connections for x in k.sessions.values())}
    if kind == 'set':
        config.update(command['config'])
    elif kind == 'reset':
        violations.clear()
        stats.update({'commands': {}, 'dialects': [], 'auth': []}, **{k: 0 for k in ('signed', 'encrypted', 'canceled', 'oplock_acks', 'max_charge', 'max_parallel', 'compounds', 'replaced')})
    elif kind == 'disconnect':
        for connection in list(connections):
            connection.disconnect()
    elif kind in ('expire', 'forget_trees', 'delete_sessions'):
        for connection in list(connections):
            for session in connection.sessions.values():
                if kind == 'expire':
                    session.expired = True
                elif kind == 'delete_sessions':
                    session.valid = False
                else:
                    session.trees.clear()
    elif kind == 'put':
        volume, parent, name = node_at(command['share'], command['path'])
        node = parent.add(fs.Node(name, command.get('directory', False), command.get('attributes', 0), command.get('text', '').encode()))
        if 'link' in command:
            node.link = (command['link'], command.get('relative', True))
        node.referral = command.get('referral')
        if 'hole' in command:
            node.data = fs.Sparse(command['hole'])
        if 'security' in command:
            node.security = bytes.fromhex(command['security'])
        if 'written' in command:
            node.written = command['written'] * 10000 + fs.EPOCH
    elif kind == 'get':
        volume, parent, name = node_at(command['share'], command['path'])
        node = parent.children.get(name.lower())
        return None if node is None else {'name': node.name, 'size': node.size, 'attributes': node.bits, 'sha256': '' if isinstance(node.data, fs.Sparse) else hashlib.sha256(node.data).hexdigest(), 'written': (node.written - fs.EPOCH) // 10000, 'created': (node.created - fs.EPOCH) // 10000, 'opens': len(node.opens), 'security': node.security.hex()}
    elif kind == 'resize':
        node = node_at(command['share'], command['path'])[1:]
        del node[0].children[node[1].lower()].data[command['size']:]
    elif kind == 'compare':
        # The first byte that differs from a pattern which has no zeros, or None.
        node = node_at(command['share'], command['path'])[1].children.get(command['path'].split('/')[-1].lower())
        if node is None:
            return {'size': 0, 'gap': None}
        block = 1 << 16
        for at in range(0, node.size, block):
            have, want = bytes(node.data[at:at + block]), pattern(at, min(block, node.size - at))
            if have != want:
                return {'size': node.size, 'gap': at + next(i for i in range(len(want)) if have[i] != want[i])}
        return {'size': node.size, 'gap': None}
    elif kind == 'names':
        volume, parent, name = node_at(command['share'], command['path'])
        return [child.name for child in (parent.children[name.lower()] if name else parent).children.values()]
    elif kind == 'snapshot':
        volumes[command['share'].lower()].snapshot(command['time'] * 10000 + fs.EPOCH)
    return True


class Server(socketserver.ThreadingTCPServer):
    daemon_threads = True
    allow_reuse_address = False


def send_negotiate_reply(self, r, packets, plain=Connection.transmit):
    """The preauthentication hash covers replies in their final form."""
    if getattr(self, 'hash_reply', False):
        self.preauth = hashlib.sha512(self.preauth + packets[0]).digest()
        self.hash_reply = False
    session = getattr(r, 'hash_into', None)
    if session:
        session.preauth = hashlib.sha512(session.preauth + packets[0]).digest()
    plain(self, r, packets)


Connection.transmit = send_negotiate_reply

with tempfile.TemporaryDirectory(prefix='uduck-smb-') as folder:
    users = os.path.join(folder, 'users')
    with open(users, 'w', encoding='utf-8') as f:
        for domain, user in ((config['domain'], config['user']), ('CORP', config['user']), ('', config['user'] + '@corp.example')):
            f.write(f"{domain}:{user}:{config['password']}\n")
    os.environ['NTLM_USER_FILE'] = users
    server = Server(('127.0.0.1', 0), Connection)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    print(server.server_address[1], flush=True)
    for line in sys.stdin:
        with lock:
            result = control(json.loads(line))
        print(json.dumps(result), flush=True)
