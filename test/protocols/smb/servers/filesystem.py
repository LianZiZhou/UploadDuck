"""Files in memory with the semantics of NTFS as far as clients can observe them ([MS-FSA], [MS-FSCC])."""
import copy
import time

EPOCH = 116444736000000000
READONLY, HIDDEN, SYSTEM, DIRECTORY, ARCHIVE, NORMAL, REPARSE_POINT = 0x1, 0x2, 0x4, 0x10, 0x20, 0x80, 0x400
READ_DATA, WRITE_DATA, READ_ATTRIBUTES, WRITE_ATTRIBUTES, DELETE, READ_CONTROL, WRITE_DAC = 0x1, 0x2, 0x80, 0x100, 0x10000, 0x20000, 0x40000
# Self-relative security descriptor with an empty, inherited access control list
INHERITED = bytes.fromhex('010004840000000000000000000000001400000002000800' + '00000000')
FORBIDDEN = set('"*/:<>?|') | {chr(i) for i in range(32)}

STATUS = {
    'STOPPED_ON_SYMLINK': 0x8000002D, 'NO_MORE_FILES': 0x80000006, 'BUFFER_OVERFLOW': 0x80000005, 'INVALID_INFO_CLASS': 0xC0000003, 'INFO_LENGTH_MISMATCH': 0xC0000004,
    'INVALID_PARAMETER': 0xC000000D, 'NO_SUCH_FILE': 0xC000000F, 'INVALID_DEVICE_REQUEST': 0xC0000010, 'END_OF_FILE': 0xC0000011, 'MORE_PROCESSING_REQUIRED': 0xC0000016,
    'ACCESS_DENIED': 0xC0000022, 'BUFFER_TOO_SMALL': 0xC0000023, 'OBJECT_NAME_INVALID': 0xC0000033, 'OBJECT_NAME_NOT_FOUND': 0xC0000034, 'OBJECT_NAME_COLLISION': 0xC0000035, 'OBJECT_PATH_NOT_FOUND': 0xC000003A,
    'OBJECT_PATH_SYNTAX_BAD': 0xC000003B, 'SHARING_VIOLATION': 0xC0000043, 'FILE_LOCK_CONFLICT': 0xC0000054, 'LOCK_NOT_GRANTED': 0xC0000055, 'DELETE_PENDING': 0xC0000056,
    'LOGON_FAILURE': 0xC000006D, 'ACCOUNT_DISABLED': 0xC0000072, 'RANGE_NOT_LOCKED': 0xC000007E, 'DISK_FULL': 0xC000007F, 'FILE_IS_A_DIRECTORY': 0xC00000BA, 'NOT_SUPPORTED': 0xC00000BB,
    'NETWORK_NAME_DELETED': 0xC00000C9, 'BAD_NETWORK_NAME': 0xC00000CC, 'DIRECTORY_NOT_EMPTY': 0xC0000101, 'NOT_A_DIRECTORY': 0xC0000103, 'CANCELLED': 0xC0000120, 'CANNOT_DELETE': 0xC0000121,
    'FILE_CLOSED': 0xC0000128, 'USER_SESSION_DELETED': 0xC0000203, 'NOT_FOUND': 0xC0000225, 'PATH_NOT_COVERED': 0xC0000257, 'NOT_A_REPARSE_POINT': 0xC0000275, 'NETWORK_SESSION_EXPIRED': 0xC000035C,
}


class Sparse:
    """Bytes that begin with a long row of zeros, which takes no memory."""
    def __init__(self, hole):
        self.hole, self.tail = hole, bytearray()

    def __len__(self):
        return self.hole + len(self.tail)

    def __getitem__(self, part):
        start, stop, _ = part.indices(len(self))
        zeros = max(0, min(stop, self.hole) - start)
        return bytes(zeros) + bytes(self.tail[max(0, start - self.hole):max(0, stop - self.hole)])

    def __setitem__(self, part, data):
        if part.start < self.hole:
            raise ValueError('the hole cannot be written')
        self.tail[part.start - self.hole:part.stop - self.hole] = data

    def __delitem__(self, part):
        del self.tail[max(0, part.start - self.hole):]
        self.hole = min(self.hole, part.start)

    def extend(self, data):
        self.tail.extend(data)


class SmbFailure(Exception):
    def __init__(self, name, data=b''):
        super().__init__(name)
        self.status = STATUS[name]
        self.data = data


class Symlink(SmbFailure):
    def __init__(self, node, unparsed):
        super().__init__('STOPPED_ON_SYMLINK')
        self.node, self.unparsed = node, unparsed


def now():
    return time.time_ns() // 100 + EPOCH


class Node:
    def __init__(self, name, directory=False, attributes=0, data=b''):
        self.name, self.directory, self.parent = name, directory, None
        self.attributes = attributes & ~(DIRECTORY | NORMAL | REPARSE_POINT)
        self.data = bytearray(data)
        self.children = {}
        self.created = self.accessed = self.written = self.changed = now()
        self.link = None        # (target, relative)
        self.referral = None    # DFS targets
        self.opens = []
        self.locks = []         # (open, shared)
        self.delete_pending = False
        self.security = INHERITED

    def __deepcopy__(self, memo):
        clone = Node(self.name, self.directory, self.attributes, self.data)
        clone.created, clone.accessed, clone.written, clone.changed, clone.link = self.created, self.accessed, self.written, self.changed, self.link
        for child in self.children.values():
            clone.add(copy.deepcopy(child, memo))
        return clone

    @property
    def bits(self):
        bits = self.attributes | (DIRECTORY if self.directory else 0) | (REPARSE_POINT if self.link or self.referral else 0)
        return bits or NORMAL

    @property
    def size(self):
        return len(self.data)

    def add(self, child):
        child.parent = self
        self.children[child.name.lower()] = child
        return child

    def detach(self):
        if self.parent:
            del self.parent.children[self.name.lower()]
            self.parent = None

    def in_use(self):
        """Whether something inside of the folder is open ([MS-FSA] 2.1.4.2)."""
        return any(child.opens or child.in_use() for child in self.children.values())

    def path(self):
        return f'{self.parent.path()}\\{self.name}'.strip('\\') if self.parent else ''


class Open:
    def __init__(self, node, access, share, snapshot):
        self.node, self.access, self.share, self.snapshot = node, access, share, snapshot
        self.oplock = 0
        self.listing = None

    def need(self, access):
        if self.access & access != access:
            raise SmbFailure('ACCESS_DENIED')


def split(path):
    if path.startswith('\\') or path.endswith('\\'):
        raise SmbFailure('INVALID_PARAMETER')
    names = path.split('\\') if path else []
    for name in names:
        if name in ('', '.', '..'):
            raise SmbFailure('OBJECT_PATH_SYNTAX_BAD')
        if FORBIDDEN & set(name) or len(name) > 255:
            raise SmbFailure('OBJECT_NAME_INVALID')
    return names


class Volume:
    def __init__(self, capacity):
        self.root = Node('', True)
        self.capacity = capacity
        self.snapshots = []     # (time, root)

    def used(self, node=None):
        node = node or self.root
        return node.size + sum(self.used(c) for c in node.children.values())

    def snapshot(self, time_of_snapshot):
        self.snapshots.append((time_of_snapshot, copy.deepcopy(self.root)))

    def walk(self, names, root=None, follow=True):
        """Returns parent, last name and node (None when missing)."""
        node = root or self.root
        parent, name = None, ''
        for i, name in enumerate(names):
            last = i == len(names) - 1
            if node.referral:
                raise SmbFailure('PATH_NOT_COVERED')
            parent, node = node, node.children.get(name.lower())
            if node is None:
                if last:
                    return parent, name, None
                raise SmbFailure('OBJECT_PATH_NOT_FOUND')
            if node.link and (follow or not last):
                raise Symlink(node, ''.join('\\' + n for n in names[i + 1:]))
            if not last and not node.directory:
                raise SmbFailure('OBJECT_PATH_NOT_FOUND')
        if node.referral:
            raise SmbFailure('PATH_NOT_COVERED')
        return parent, name, node

    def open(self, path, access, share, disposition, options, attributes, snapshot=None, readonly=False):
        """CreateFile. Returns the open file and the action: 0 superseded, 1 opened, 2 created, 3 overwritten."""
        directory, plain, reparse = options & 0x1, options & 0x40, options & 0x200000
        root = None
        if snapshot is not None:
            root = next((r for t, r in self.snapshots if t == snapshot), None)
            if root is None:
                raise SmbFailure('OBJECT_NAME_NOT_FOUND')
        writes = access & (WRITE_DATA | WRITE_ATTRIBUTES | DELETE)
        if (snapshot is not None or readonly) and (writes or disposition != 1):
            raise SmbFailure('ACCESS_DENIED')
        parent, name, node = self.walk(split(path), root, not reparse)
        if node and node.delete_pending:
            raise SmbFailure('DELETE_PENDING')
        action = 1
        if node is None:
            if disposition in (1, 4):
                raise SmbFailure('OBJECT_NAME_NOT_FOUND')
            node = parent.add(Node(name, bool(directory), attributes if directory else attributes | ARCHIVE))
            parent.written = parent.changed = now()
            action = 2
        else:
            if disposition == 2:
                raise SmbFailure('OBJECT_NAME_COLLISION')
            if node.directory and plain:
                raise SmbFailure('FILE_IS_A_DIRECTORY')
            if not node.directory and directory:
                raise SmbFailure('NOT_A_DIRECTORY')
            if node.attributes & READONLY and not node.directory and (access & WRITE_DATA or disposition in (0, 4, 5)):
                raise SmbFailure('ACCESS_DENIED')
            overwrite = disposition in (0, 4, 5)
            if overwrite and node.directory:
                raise SmbFailure('OBJECT_NAME_COLLISION')
            if overwrite and (node.attributes & ~attributes) & (HIDDEN | SYSTEM):
                raise SmbFailure('ACCESS_DENIED')
            wanted = access | (WRITE_DATA if overwrite else 0)
            for other in node.opens:
                for bit, mode in ((READ_DATA, 1), (WRITE_DATA, 2), (DELETE, 4)):
                    if wanted & bit and not other.share & mode or other.access & bit and not share & mode:
                        raise SmbFailure('SHARING_VIOLATION')
            if overwrite:
                node.data = bytearray()
                node.attributes = attributes & ~NORMAL | ARCHIVE
                node.written = node.changed = now()
                action = 3
        opened = Open(node, access, share, snapshot is not None)
        node.opens.append(opened)
        return opened, action

    def close(self, opened):
        node = opened.node
        node.opens.remove(opened)
        node.locks = [entry for entry in node.locks if entry[0] is not opened]
        if node.delete_pending and not node.opens:
            node.detach()

    def check_lock(self, opened, writing):
        for owner, shared in opened.node.locks:
            # A shared lock keeps everyone from writing, an exclusive one keeps out all others.
            if writing if shared else owner is not opened:
                raise SmbFailure('FILE_LOCK_CONFLICT')

    def read(self, opened, offset, length):
        opened.need(READ_DATA)
        if opened.node.directory:
            raise SmbFailure('INVALID_DEVICE_REQUEST')
        self.check_lock(opened, False)
        data = bytes(opened.node.data[offset:offset + length])
        if not data and length:
            raise SmbFailure('END_OF_FILE')
        return data

    def write(self, opened, offset, data):
        opened.need(WRITE_DATA)
        self.check_lock(opened, True)
        node = opened.node
        end = offset + len(data)
        if end > node.size:
            if self.used() + end - node.size > self.capacity:
                raise SmbFailure('DISK_FULL')
            node.data.extend(b'\0' * (end - node.size))
        node.data[offset:end] = data
        if not getattr(opened, 'times_set', False):
            node.written = node.changed = now()

    def resize(self, opened, size):
        opened.need(WRITE_DATA)
        self.check_lock(opened, True)
        node = opened.node
        del node.data[size:]
        node.data.extend(b'\0' * (size - node.size))
        node.written = node.changed = now()

    def set_basic(self, opened, times, attributes):
        opened.need(WRITE_ATTRIBUTES)
        node = opened.node
        for field, value in zip(('created', 'accessed', 'written', 'changed'), times):
            if value:
                setattr(node, field, value)
                opened.times_set = opened.__dict__.get('times_set') or field == 'written'
        if attributes:
            node.attributes = attributes & ~(DIRECTORY | NORMAL | REPARSE_POINT)

    def set_deletion(self, opened, delete):
        opened.need(DELETE)
        node = opened.node
        if delete and node.attributes & READONLY:
            raise SmbFailure('CANNOT_DELETE')
        if delete and node.children:
            raise SmbFailure('DIRECTORY_NOT_EMPTY')
        node.delete_pending = bool(delete)

    def rename(self, opened, path, replace):
        opened.need(DELETE)
        node = opened.node
        if node.in_use():
            raise SmbFailure('ACCESS_DENIED')
        parent, name, existing = self.walk(split(path), None, False)
        if existing is not None and existing is not node:
            if not replace:
                raise SmbFailure('OBJECT_NAME_COLLISION')
            if existing.directory or existing.opens or existing.attributes & READONLY:
                raise SmbFailure('ACCESS_DENIED')
            existing.detach()
        above = parent
        while above:
            if above is node:
                raise SmbFailure('SHARING_VIOLATION')
            above = above.parent
        node.detach()
        node.name = name
        parent.add(node)

    def lock(self, opened, shared, unlock):
        node = opened.node
        if unlock:
            if not any(owner is opened for owner, _ in node.locks):
                raise SmbFailure('RANGE_NOT_LOCKED')
            node.locks = [entry for entry in node.locks if entry[0] is not opened]
            return
        if any(not (shared and other) for _, other in node.locks):
            raise SmbFailure('LOCK_NOT_GRANTED')
        node.locks.append((opened, shared))
