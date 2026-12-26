"""S3 test server: moto behind a gate that is as strict as Amazon.

moto accepts any signature and region. The gate recomputes every signature with botocore, verifies payload hashes, chunk
signatures and checksums, and answers requests for the wrong region with the errors of the real service.
"""
import base64, datetime, hashlib, hmac, json, re, sys, threading, zlib
from urllib.parse import parse_qsl, unquote, urlsplit
from xml.etree import ElementTree

from botocore.auth import HmacV1Auth, HmacV1QueryAuth, S3SigV4Auth, S3SigV4QueryAuth
from botocore.awsrequest import AWSRequest
from botocore.credentials import Credentials
from moto.moto_server.werkzeug_app import DomainDispatcherApplication, MotoRequestHandler, create_backend_app
from moto.s3.models import s3_backends
from werkzeug.serving import make_server

KEYS = {'AKIAIOSFODNN7EXAMPLE': 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY'}
# Changed through /_gate: clock offset in seconds, tokens that are expired, whether only plain path style requests are accepted.
STATE = {'skew': 0, 'expired': [], 'log': [], 'offline': []}


class Reject(Exception):
    def __init__(self, status, code, message, extra='', headers=()):
        self.status, self.code, self.message, self.extra, self.headers = status, code, message, extra, list(headers)


def crc64nvme(data):
    try:
        from awscrt import checksums
        return checksums.crc64nvme(data).to_bytes(8, 'big')
    except ImportError:
        crc, table = 0xFFFFFFFFFFFFFFFF, TABLE64
        for b in data:
            crc = table[(crc ^ b) & 0xFF] ^ (crc >> 8)
        return (crc ^ 0xFFFFFFFFFFFFFFFF).to_bytes(8, 'big')


def _table(poly, n=256):
    out = []
    for i in range(n):
        for _ in range(8):
            i = (i >> 1) ^ poly if i & 1 else i >> 1
        out.append(i)
    return out


TABLE64 = _table(0x9A6C9329AC4BC9B5)
CHECKSUMS = {
    'crc32': lambda d: zlib.crc32(d).to_bytes(4, 'big'),
    'sha1': lambda d: hashlib.sha1(d).digest(),
    'sha256': lambda d: hashlib.sha256(d).digest(),
    'crc64nvme': crc64nvme,
}


def check_checksum(name, value, data):
    algorithm = name.lower().removeprefix('x-amz-checksum-')
    if algorithm in CHECKSUMS and base64.b64encode(CHECKSUMS[algorithm](data)).decode() != value:
        raise Reject(400, 'BadDigest', f'The {algorithm} you specified did not match the calculated checksum.')


def decode_chunks(body, headers, auth):
    """Verifies framing, signatures and trailer of an aws-chunked body and returns the content."""
    mode = headers['x-amz-content-sha256']
    signed = mode.startswith('STREAMING-AWS4')
    pos, data, previous = 0, b'', auth.get('signature')

    def sign(kind, *lines):
        text = '\n'.join([f'AWS4-HMAC-SHA256-{kind}', headers['x-amz-date'], auth['scope'], previous, *lines])
        key = auth['signer']
        k = ('AWS4' + key.credentials.secret_key).encode()
        for part in auth['scope'].split('/'):
            k = hmac.new(k, part.encode(), hashlib.sha256).digest()
        return hmac.new(k, text.encode(), hashlib.sha256).hexdigest()

    while True:
        end = body.index(b'\r\n', pos)
        size, _, extension = body[pos:end].decode().partition(';')
        size = int(size, 16)
        chunk = body[end + 2:end + 2 + size]
        if signed:
            expected = sign('PAYLOAD', hashlib.sha256(b'').hexdigest(), hashlib.sha256(chunk).hexdigest())
            if extension != 'chunk-signature=' + expected:
                raise Reject(403, 'SignatureDoesNotMatch', 'Chunk signature does not match')
            previous = expected
        pos = end + 2 + size
        if size == 0:
            break
        if size < 8192 and body[pos + 2:pos + 4] not in (b'0;', b'0\r'):
            raise Reject(400, 'InvalidChunkSizeError', 'Only the last chunk is allowed to have a size less than 8192 bytes')
        data += chunk
        assert body[pos:pos + 2] == b'\r\n'
        pos += 2
    trailer = dict(line.split(':', 1) for line in body[pos:].decode().split('\r\n') if line)
    if str(len(data)) != headers['x-amz-decoded-content-length']:
        raise Reject(400, 'IncompleteBody', 'Wrong x-amz-decoded-content-length')
    if mode.endswith('-TRAILER'):
        name = headers['x-amz-trailer']
        if signed and trailer.get('x-amz-trailer-signature') != sign('TRAILER', hashlib.sha256(f'{name}:{trailer[name]}\n'.encode()).hexdigest()):
            raise Reject(403, 'SignatureDoesNotMatch', 'Trailer signature does not match')
        check_checksum(name, trailer[name], data)
    return data


def verify(environ, body):
    """Returns (region of the signature, decoded body); raises Reject."""
    headers = {k[5:].replace('_', '-').lower(): v for k, v in environ.items() if k.startswith('HTTP_')}
    for k in ('CONTENT_TYPE', 'CONTENT_LENGTH'):
        if environ.get(k):
            headers[k.replace('_', '-').lower()] = environ[k]
    raw = environ['RAW_URI']
    url = f"http://{headers['host']}{raw}"
    query = dict(parse_qsl(urlsplit(raw).query, keep_blank_values=True))
    authorization = headers.get('authorization', '')
    now = datetime.datetime.now(datetime.timezone.utc) + datetime.timedelta(seconds=STATE['skew'])

    def credentials(key):
        if key not in KEYS:
            raise Reject(403, 'InvalidAccessKeyId', 'The AWS Access Key Id you provided does not exist in our records.')
        token = headers.get('x-amz-security-token') or query.get('X-Amz-Security-Token')
        if token in STATE['expired']:
            raise Reject(400, 'ExpiredToken', 'The provided token has expired.')
        return Credentials(key, KEYS[key], token)

    def compare(expected, actual):
        if expected != actual:
            raise Reject(403, 'SignatureDoesNotMatch', 'The request signature we calculated does not match the signature you provided.')

    if authorization.startswith('AWS4-HMAC-SHA256') or 'X-Amz-Signature' in query:
        if authorization:
            m = re.fullmatch(r'AWS4-HMAC-SHA256 Credential=([^/]+)/(.+?), ?SignedHeaders=([^,]+), ?Signature=([0-9a-f]{64})', authorization)
            key, scope, names, signature = m.groups()
            stamp = headers['x-amz-date']
            unsigned = [h for h in headers if h.startswith('x-amz-') and h not in names.split(';')]
            if unsigned or 'host' not in names.split(';'):
                raise Reject(403, 'AccessDenied', f'There were headers present in the request which were not signed: {unsigned}')
            if 'x-amz-content-sha256' not in headers:
                raise Reject(400, 'InvalidRequest', 'Missing required header for this request: x-amz-content-sha256')
        else:
            key, scope = query['X-Amz-Credential'].split('/', 1)
            names, signature, stamp = query['X-Amz-SignedHeaders'], query['X-Amz-Signature'], query['X-Amz-Date']
        day, region, service, terminator = scope.split('/')
        moment = datetime.datetime.strptime(stamp, '%Y%m%dT%H%M%SZ').replace(tzinfo=datetime.timezone.utc)
        if authorization and abs((now - moment).total_seconds()) > 900:
            raise Reject(403, 'RequestTimeTooSkewed', 'The difference between the request time and the current time is too large.',
                         f"<RequestTime>{stamp}</RequestTime><ServerTime>{now.strftime('%Y-%m-%dT%H:%M:%SZ')}</ServerTime><MaxAllowedSkewMilliseconds>900000</MaxAllowedSkewMilliseconds>")
        assert (day, service, terminator) == (stamp[:8], 's3', 'aws4_request')
        kept = {n: headers[n] for n in names.split(';')}
        if authorization:
            signer = S3SigV4Auth(credentials(key), 's3', region)
            request = AWSRequest(environ['REQUEST_METHOD'], url, headers=kept)
        else:
            if not 0 < int(query['X-Amz-Expires']) <= 604800:
                raise Reject(400, 'AuthorizationQueryParametersError', 'X-Amz-Expires must be less than a week (in seconds)')
            if now > moment + datetime.timedelta(seconds=int(query['X-Amz-Expires'])):
                raise Reject(403, 'AccessDenied', 'Request has expired')
            signer = S3SigV4QueryAuth(credentials(key), 's3', region)
            request = AWSRequest('GET' if environ['REQUEST_METHOD'] == 'HEAD' else environ['REQUEST_METHOD'], re.sub(r'&X-Amz-Signature=[0-9a-f]+', '', url), headers=kept)
        request.context['timestamp'] = stamp
        canonical = signer.canonical_request(request)
        compare(signer.signature(signer.string_to_sign(request, canonical), request), signature)
        payload = headers.get('x-amz-content-sha256', 'UNSIGNED-PAYLOAD')
        if payload.startswith('STREAMING-'):
            body = decode_chunks(body, headers, {'signature': signature, 'scope': scope, 'signer': signer})
        elif payload != 'UNSIGNED-PAYLOAD' and hashlib.sha256(body).hexdigest() != payload:
            raise Reject(400, 'XAmzContentSHA256Mismatch', "The provided 'x-amz-content-sha256' header does not match what was computed.")
    elif authorization.startswith('AWS ') or 'AWSAccessKeyId' in query:
        region = None
        path = urlsplit(raw).path
        bucket = bucket_in_host(headers['host'])
        request = AWSRequest(environ['REQUEST_METHOD'], url, headers={k: v for k, v in headers.items() if k != 'authorization'})
        request.auth_path = (f'/{bucket}' if bucket else '') + path
        if authorization:
            key, signature = authorization[4:].split(':')
            signer = HmacV1Auth(credentials(key))
            signer._get_date = lambda: headers.get('date', '')
            compare(signer.get_signature(request.method, urlsplit(url), request.headers, auth_path=request.auth_path), signature)
        else:
            signer = HmacV1QueryAuth(credentials(query['AWSAccessKeyId']))
            signer._get_date = lambda: query['Expires']
            compare(signer.get_signature('GET' if request.method == 'HEAD' else request.method, urlsplit(url), {'Date': query['Expires']}, auth_path=request.auth_path), query['Signature'])
            if now.timestamp() > int(query['Expires']):
                raise Reject(403, 'AccessDenied', 'Request has expired')
    else:
        region = None
        if not public(environ, headers):
            raise Reject(403, 'AccessDenied', 'Access Denied')
    if 'content-md5' in headers and base64.b64encode(hashlib.md5(body).digest()).decode() != headers['content-md5']:
        raise Reject(400, 'BadDigest', 'The Content-MD5 you specified did not match what we received.')
    for name, value in headers.items():
        if re.fullmatch(r'x-amz-checksum-(crc32|sha1|sha256|crc64nvme)', name) and environ['REQUEST_METHOD'] == 'PUT':
            check_checksum(name, value, body)
    return region, body


def bucket_in_host(host):
    m = re.fullmatch(r'(.+)\.s3[.-].*amazonaws\.com(\.cn)?(:\d+)?', host) or re.fullmatch(r'(.+)\.s3\.store\.test(:\d+)?', host)
    return m and m.group(1)


def bucket_of(environ, host):
    return bucket_in_host(host) or unquote(urlsplit(environ['RAW_URI']).path).split('/')[1] or None


def backend_bucket(name):
    for partition in s3_backends['123456789012'].values():
        if name in partition.buckets:
            return partition.buckets[name]


def public(environ, headers):
    """Anonymous access: whole buckets named public-*, and objects whose ACL allows it."""
    name = bucket_of(environ, headers['host'])
    if name and name.startswith('public-'):
        return environ['REQUEST_METHOD'] in ('GET', 'HEAD')
    bucket = name and backend_bucket(name)
    if not bucket or environ['REQUEST_METHOD'] not in ('GET', 'HEAD'):
        return False
    path = unquote(urlsplit(environ['RAW_URI']).path).lstrip('/')
    key = bucket.keys.get(path if bucket_in_host(headers['host']) else path.partition('/')[2])
    return bool(key and key.acl and key.acl.public_read)


def check_region(environ, host, region):
    name = bucket_of(environ, host)
    bucket = name and backend_bucket(name)
    actual = bucket.region_name if bucket else None
    addressed = re.search(r's3(?:-fips)?(?:\.dualstack)?[.-]([a-z]{2}(?:-[a-z]+)+-\d)\.', host)
    if not actual or 'amazonaws' not in host:
        return
    extra = [('x-amz-bucket-region', actual)]
    if addressed and addressed.group(1) != actual:
        raise Reject(301, 'PermanentRedirect', 'The bucket you are attempting to access must be addressed using the specified endpoint.', f'<Endpoint>{name}.s3.{actual}.amazonaws.com</Endpoint><Bucket>{name}</Bucket>', extra)
    if region and region != actual:
        raise Reject(400, 'AuthorizationHeaderMalformed', f"The authorization header is malformed; the region '{region}' is wrong; expecting '{actual}'", f'<Region>{actual}</Region>', extra)


def grant_headers(body):
    root = ElementTree.fromstring(body)
    ns, xsi = '{http://s3.amazonaws.com/doc/2006-03-01/}', '{http://www.w3.org/2001/XMLSchema-instance}'
    assert root.tag == ns + 'AccessControlPolicy' and root.find(f'{ns}Owner/{ns}ID').text
    names = {'CanonicalUser': ('ID', 'id'), 'Group': ('URI', 'uri'), 'AmazonCustomerByEmail': ('EmailAddress', 'emailAddress')}
    headers = {}
    for grant in root.find(ns + 'AccessControlList'):
        grantee = grant.find(ns + 'Grantee')
        element, kind = names[grantee.get(xsi + 'type')]
        name = 'HTTP_X_AMZ_GRANT_' + grant.find(ns + 'Permission').text
        headers[name] = ','.join(filter(None, [headers.get(name), f'{kind}="{grantee.find(ns + element).text}"']))
    return headers


class Gate:
    def __init__(self, app):
        self.app = app

    def __call__(self, environ, start_response):
        import io
        body = environ['wsgi.input'].read(int(environ.get('CONTENT_LENGTH') or 0))
        host = environ['HTTP_HOST']
        if environ['RAW_URI'].startswith('/_gate'):
            result = dict(STATE)
            if environ['REQUEST_METHOD'] == 'POST':
                STATE.update(json.loads(body))
            start_response('200 OK', [('Content-Type', 'application/json')])
            return [json.dumps(result).encode()]
        STATE['log'].append(f"{environ['REQUEST_METHOD']} {host} {environ['RAW_URI']}")
        try:
            region, body = verify(environ, body)
            check_region(environ, host, region)
        except Reject as e:
            xml = f'<?xml version="1.0" encoding="UTF-8"?>\n<Error><Code>{e.code}</Code><Message>{e.message}</Message>{e.extra}<RequestId>TEST</RequestId></Error>'.encode()
            head = environ['REQUEST_METHOD'] == 'HEAD'
            start_response(f'{e.status} Rejected', [('Content-Type', 'application/xml'), ('Content-Length', '0' if head else str(len(xml))), *e.headers])
            return [b'' if head else xml]
        # The content is verified; moto gets it without framing.
        if environ.get('HTTP_X_AMZ_CONTENT_SHA256', '').startswith('STREAMING-'):
            environ['HTTP_X_AMZ_CONTENT_SHA256'] = 'UNSIGNED-PAYLOAD'
            encoding = [v for v in environ.get('HTTP_CONTENT_ENCODING', '').split(',') if v and v != 'aws-chunked']
            environ.pop('HTTP_CONTENT_ENCODING', None)
            if encoding:
                environ['HTTP_CONTENT_ENCODING'] = ','.join(encoding)
            trailer = environ.pop('HTTP_X_AMZ_TRAILER', None)
            if trailer:
                algorithm = trailer.removeprefix('x-amz-checksum-')
                if environ.get('HTTP_X_AMZ_SDK_CHECKSUM_ALGORITHM', '').lower() != algorithm:
                    raise AssertionError('x-amz-sdk-checksum-algorithm does not fit the trailer')
                environ['HTTP_' + trailer.upper().replace('-', '_')] = base64.b64encode(CHECKSUMS[algorithm](body)).decode()
        if environ['REQUEST_METHOD'] == 'PUT' and 'acl' in urlsplit(environ['RAW_URI']).query.split('&') and body:
            # moto reads ACLs of objects from headers only.
            environ.update(grant_headers(body))
        if 'HTTP_X_AMZ_COPY_SOURCE' in environ:
            # moto demands a checksum for copies into locked buckets; the service model of CopyObject has none.
            environ.setdefault('HTTP_CONTENT_MD5', '1B2M2Y8AsgTpgAmY7PhCfg==')
        if environ.get('HTTP_AUTHORIZATION', '').startswith('AWS '):
            # moto takes a signature of version 2 with exactly four slashes for a scope of version 4 and answers 500.
            environ['HTTP_AUTHORIZATION'] = environ['HTTP_AUTHORIZATION'].split(':')[0] + ':verified'
        environ['wsgi.input'] = io.BytesIO(body)
        environ['CONTENT_LENGTH'] = str(len(body))
        # moto knows one compatible host name only.
        if host.endswith('store.test') or '.store.test:' in host:
            name = bucket_in_host(host)
            environ['HTTP_HOST'] = 's3.amazonaws.com'
            if name:
                environ['RAW_URI'] = f"/{name}{environ['RAW_URI']}"
                environ['REQUEST_URI'] = environ['RAW_URI']
                environ['PATH_INFO'] = f"/{name}{environ['PATH_INFO']}"
        elif 'amazonaws.com' in host:
            name = bucket_in_host(host)
            environ['HTTP_HOST'] = re.sub(r'\.dualstack', '', host)
        return self.app(environ, start_response)


app = DomainDispatcherApplication(create_backend_app)
server = make_server('127.0.0.1', 0, Gate(app), threaded=True, request_handler=MotoRequestHandler)
print(f'PORT {server.server_port}', flush=True)
# Ends together with the test process that holds the other end of stdin.
threading.Thread(target=lambda: (sys.stdin.read(), server.shutdown()), daemon=True).start()
server.serve_forever()
