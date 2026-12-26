"""The named pipe `srvsvc` with NetrShareEnum, encoded by impacket."""
import struct

from impacket import uuid
from impacket.dcerpc.v5 import rpcrt, srvs

FRAGMENT = 1024     # Small, so that answers consist of several fragments.
NDR = ('8a885d04-1ceb-11c9-9fe8-08002b104860', '2.0')


class SrvsvcPipe:
    def __init__(self, config):
        self.config = config
        self.output = []

    def write(self, data):
        header = rpcrt.MSRPCHeader(data)
        if header['type'] == rpcrt.MSRPC_BIND:
            bind = rpcrt.MSRPCBind(header['pduData'])
            item = rpcrt.CtxItem(bind['ctx_items'])
            if bind['ctx_num'] != 1 or uuid.bin_to_uuidtup(item['AbstractSyntax']) != ('4B324FC8-1670-01D3-1278-5A47BF6EE188', '3.0') or uuid.bin_to_uuidtup(item['TransferSyntax'])[0].lower() != NDR[0]:
                raise ValueError('unexpected bind')
            ack = rpcrt.MSRPCBindAck()
            ack['type'], ack['flags'], ack['frag_len'], ack['auth_len'], ack['auth_data'] = rpcrt.MSRPC_BINDACK, header['flags'], 0, 0, b''
            ack['call_id'], ack['max_tfrag'], ack['max_rfrag'], ack['assoc_group'] = header['call_id'], 4280, 4280, 0x1234
            ack['SecondaryAddr'], ack['SecondaryAddrLen'], ack['ctx_num'] = '\\PIPE\\srvsvc', len('\\PIPE\\srvsvc') + 1, 1
            ack['Pad'] = b'A' * ((4 - ((ack['SecondaryAddrLen'] + rpcrt.MSRPCBindAck._SIZE) % 4)) % 4)
            result = rpcrt.CtxItemResult()
            result['Result'], result['Reason'], result['TransferSyntax'] = 0, 0, uuid.uuidtup_to_bin(NDR)
            ack['ctx_items'] = result.getData()
            ack['frag_len'] = len(ack.getData())
            self.output.append(ack.getData())
            return
        request = rpcrt.MSRPCRequestHeader(data)
        if request['op_num'] != 15:
            raise ValueError('unexpected operation')
        call = srvs.NetrShareEnum(request['pduData'])
        if call['InfoStruct']['Level'] != 1:
            raise ValueError('unexpected level')
        answer = srvs.NetrShareEnumResponse()
        answer['InfoStruct']['Level'] = 1
        answer['InfoStruct']['ShareInfo']['tag'] = 1
        shares = [('IPC$', 0x80000003, 'Remote IPC'), ('printer', 1, '')]
        shares += [(name, 0x80000000 if s.get('special') else 0, s.get('comment', '')) for name, s in self.config['shares'].items() if not s.get('unlisted')]
        shares += [(f'extra{i:03}', 0, 'Padding ' * (i % 5)) for i in range(self.config['share_padding'])]
        answer['InfoStruct']['ShareInfo']['Level1']['EntriesRead'] = answer['TotalEntries'] = len(shares)
        for name, kind, comment in shares:
            info = srvs.SHARE_INFO_1()
            info['shi1_netname'], info['shi1_type'], info['shi1_remark'] = name + '\0', kind, comment + '\0'
            answer['InfoStruct']['ShareInfo']['Level1']['Buffer'].append(info)
        answer['ErrorCode'] = 0
        stub = answer.getData()
        parts = [stub[i:i + FRAGMENT] for i in range(0, len(stub), FRAGMENT)]
        for i, part in enumerate(parts):
            r = rpcrt.MSRPCRespHeader()
            r['type'], r['call_id'], r['alloc_hint'], r['pduData'] = rpcrt.MSRPC_RESPONSE, request['call_id'], len(stub), part
            r['flags'] = (1 if i == 0 else 0) | (2 if i == len(parts) - 1 else 0)
            r['frag_len'] = 24 + len(part)
            self.output.append(r.getData())

    def read(self, length):
        """One message at a time; the second value tells whether some of it is left."""
        if not self.output:
            return b'', False
        data = self.output.pop(0)
        if len(data) > length:
            self.output.insert(0, data[length:])
            return data[:length], True
        return data, False
