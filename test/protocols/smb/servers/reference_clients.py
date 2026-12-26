"""Runs the clients of smbprotocol and impacket against smb3_server.py to verify the server itself.

usage: reference_clients.py <port> <smbprotocol|impacket> <dialect> <encrypt 0|1>      (prints what was negotiated)
"""
import io, sys, uuid

port, client, dialect, encrypt = int(sys.argv[1]), sys.argv[2], int(sys.argv[3], 16), sys.argv[4] == '1'
content = bytes(range(256)) * 700     # Needs more than one credit.

if client == 'smbprotocol':
    import types

    import smbprotocol.session
    import spnego
    from smbprotocol.connection import Connection
    from smbprotocol.file_info import FileInformationClass, FileRenameInformation
    from smbprotocol.open import InfoType, Open, SMB2SetInfoRequest, SMB2SetInfoResponse
    from smbprotocol.session import Session
    from smbprotocol.tree import TreeConnect

    # Never the account of the person who runs the tests: pyspnego would use SSPI on Windows.
    python_only = spnego.NegotiateOptions.use_ntlm | spnego.NegotiateOptions.use_negotiate
    smbprotocol.session.spnego = types.SimpleNamespace(
        client=lambda *a, options, **k: spnego.client(*a, options=options | python_only, **k), NegotiateOptions=spnego.NegotiateOptions, exceptions=spnego.exceptions)

    connection = Connection(uuid.uuid4(), '127.0.0.1', port, require_signing=True)
    connection.connect(dialect)
    session = Session(connection, 'WORKGROUP\\tester', 'secret', require_encryption=encrypt, auth_protocol='negotiate')
    session.connect()
    tree = TreeConnect(session, r'\\127.0.0.1\data')
    tree.connect()
    file = Open(tree, 'reference.bin')
    file.create(2, 0xC0010000, 0x80, 7, 5, 0x40)
    step = 65536 if connection.max_write_size == 65536 else len(content)
    if step > 65536:
        connection.echo(sid=session.session_id, credit_request=64)
    for i in range(0, len(content), step):
        file.write(content[i:i + step], i)
    data = b''.join(file.read(i, min(step, len(content) - i)) for i in range(0, len(content), step))
    assert data == content and file.end_of_file == 0
    rename = FileRenameInformation()
    rename['replace_if_exists'], rename['file_name'] = True, 'renamed.bin'
    request = SMB2SetInfoRequest()
    request['info_type'], request['file_info_class'], request['file_id'], request['buffer'] = 1, 10, file.file_id, rename.pack()
    connection.receive(connection.send(request, session.session_id, tree.tree_connect_id))
    file.close()
    folder = Open(tree, '')
    folder.create(2, 0x81, 0x10, 7, 1, 1)
    names = [e['file_name'].get_value().decode('utf-16-le') for e in folder.query_directory('*', FileInformationClass.FILE_ID_FULL_DIRECTORY_INFORMATION)]
    assert 'renamed.bin' in names, names
    folder.close()
    connection.disconnect(True)
    print(hex(connection.dialect), connection.cipher_id, connection.signing_algorithm_id)
else:
    from impacket import smb3
    from impacket.dcerpc.v5 import srvs, transport
    from impacket.smbconnection import SMBConnection

    connection = SMBConnection('127.0.0.1', '127.0.0.1', sess_port=port, preferredDialect=dialect)
    connection.login('tester', 'secret', 'WORKGROUP')
    connection.putFile('data', 'reference.bin', io.BytesIO(content).read)
    connection.rename('data', 'reference.bin', 'renamed.bin')
    out = io.BytesIO()
    connection.getFile('data', 'renamed.bin', out.write)
    assert out.getvalue() == content
    assert 'renamed.bin' in [f.get_longname() for f in connection.listPath('data', '*')]
    shares = [s['shi1_netname'][:-1] for s in connection.listShares()]
    assert 'data' in shares and 'IPC$' in shares, shares
    low = connection.getSMBServer()
    print(hex(connection.getDialect()), low._Connection['CipherId'], bool(low._Session['SessionFlags'] & 4))
    connection.logoff()
