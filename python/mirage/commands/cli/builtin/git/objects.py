# ========= Copyright 2026 @ Strukto.AI All Rights Reserved. =========
# Licensed under the Apache License, Version 2.0 (the "License");
# you may not use this file except in compliance with the License.
# You may obtain a copy of the License at
#
#     http://www.apache.org/licenses/LICENSE-2.0
#
# Unless required by applicable law or agreed to in writing, software
# distributed under the License is distributed on an "AS IS" BASIS,
# WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
# See the License for the specific language governing permissions and
# limitations under the License.
# ========= Copyright 2026 @ Strukto.AI All Rights Reserved. =========

import asyncio
import struct
from array import array
from bisect import bisect_right
from collections.abc import AsyncIterator, Iterator
from contextlib import asynccontextmanager
from io import BytesIO

from dulwich.object_format import SHA1
from dulwich.object_store import PackCapableObjectStore
from dulwich.objects import (
    Blob,
    Commit,
    ObjectID,
    RawObjectID,
    ShaFile,
    sha_to_hex,
)
from dulwich.pack import (
    Pack,
    PackData,
    PackIndex,
    PackIndex2,
    UnpackedObject,
    load_pack_index_file,
    read_pack_header_at,
    unpack_object_at,
)
from dulwich.repo import BaseRepo

from mirage.bridge.sync import run_async_from_sync
from mirage.commands.cli.builtin.git.constants import (
    FANOUT_LEN,
    FULL_SHA,
    IDX_SUFFIX,
    OBJECTS_DIR,
    PACK_CACHE_BYTES,
    PACK_DIR,
    SHALLOW_FILE,
)
from mirage.commands.cli.builtin.git.errors import GitError
from mirage.commands.cli.builtin.git.format import abbrev_length
from mirage.commands.cli.builtin.git.io import (
    read_file,
    read_names,
    read_optional,
    read_range,
    remove_file,
    write_file,
    write_once,
)
from mirage.commands.cli.builtin.git.lazyfile import LazyFile
from mirage.shell.bytes import encode_text
from mirage.types import PathSpec
from mirage.utils.remnants import entry_name
from mirage.workspace.files import Files

PACK_SUFFIX = ".pack"
PACK_HEADER = 12
LARGE_OFFSET = 1 << 31
HEX_DIGITS = frozenset(b"0123456789abcdef")
# One rewrite of each ``.git/shallow`` at a time, so fetches running side
# by side keep each other's cuts: a lock and its holders per loop and path,
# dropped when the last holder lets go (an asyncio lock serves one loop).
SHALLOW_WRITERS: dict[
    tuple[asyncio.AbstractEventLoop, str], tuple[asyncio.Lock, int]
] = {}


def loose_path(commondir: PathSpec, oid: ObjectID) -> PathSpec:
    """Where an object id lives when it is loose.

    A pure function of the id, which is why a loose object never has to
    be searched for: the read is attempted and a miss means it is not
    loose.

    Args:
        commondir (PathSpec): absolute virtual path of the shared git
            directory, which owns the object database.
        oid (ObjectID): hex object id.
    """
    name = oid.decode()
    return commondir.join(OBJECTS_DIR, name[:FANOUT_LEN], name[FANOUT_LEN:])


async def store_blob(vfs: Files, commondir: PathSpec, data: bytes) -> ObjectID:
    """Write file contents into the object database as a blob.

    Written straight through the dispatcher rather than through the
    object store, because the store is synchronous and would have to be
    driven from a worker thread; staging reads its files on the event
    loop already, and the loose path is a pure function of the id, so
    there is nothing the store would add here.

    Args:
        vfs (Files): the session's files.
        commondir (PathSpec): absolute virtual path of the shared git
            directory.
        data (bytes): the file's contents.
    """
    blob = Blob.from_string(data)
    await write_once(
        vfs, loose_path(commondir, blob.id), blob.as_legacy_object()
    )
    return blob.id


class LooseObjects:
    """The loose half of an object database, read one object at a time.

    A loose object's path is a pure function of its id, so nothing has to
    be listed to look one up: the read is attempted and a miss means the
    object is not loose. Only enumeration needs the directory walk, and
    that reads names rather than contents.

    Args:
        vfs (Files): the session's files.
        gitdir (PathSpec): absolute virtual path of the ``.git`` directory.
        loop (asyncio.AbstractEventLoop): the loop serving the mount.
    """

    def __init__(
        self,
        vfs: Files,
        gitdir: PathSpec,
        loop: asyncio.AbstractEventLoop,
    ) -> None:
        self._dispatch = vfs
        self._gitdir = gitdir
        self._root = gitdir.join(OBJECTS_DIR)
        self._loop = loop
        self._cache: dict[ObjectID, ShaFile | None] = {}

    def _path(self, oid: ObjectID) -> PathSpec:
        """Where an object id lives when it is loose.

        Args:
            oid (ObjectID): hex object id.
        """
        return loose_path(self._gitdir, oid)

    def get(self, oid: ObjectID) -> ShaFile | None:
        """One loose object, or None when it is not loose here.

        Args:
            oid (ObjectID): hex object id.
        """
        if oid in self._cache:
            return self._cache[oid]
        data = run_async_from_sync(
            read_optional(self._dispatch, self._path(oid)), self._loop
        )
        obj = None if data is None else ShaFile.from_file(BytesIO(data))
        self._cache[oid] = obj
        return obj

    async def ids_under(self, fanout: str) -> list[ObjectID]:
        """Every loose id in one fanout directory, by listing only.

        Args:
            fanout (str): the two-character directory name.
        """
        names = await read_names(self._dispatch, self._root.join(fanout))
        found = []
        for entry in names:
            rest = entry_name(entry)
            if len(fanout) + len(rest) == FULL_SHA:
                found.append(ObjectID(encode_text(f"{fanout}{rest}")))
        return found

    def ids_under_blocking(self, fanout: str) -> list[ObjectID]:
        """``ids_under`` for a dulwich read, waited for off the loop.

        Args:
            fanout (str): the two-character directory name.
        """
        return run_async_from_sync(self.ids_under(fanout), self._loop)

    def ids(self) -> Iterator[ObjectID]:
        """Every loose id, walking the fanout directories by name."""
        for entry in run_async_from_sync(
            read_names(self._dispatch, self._root), self._loop
        ):
            fanout = entry_name(entry)
            if len(fanout) == FANOUT_LEN:
                yield from self.ids_under_blocking(fanout)

    def put(self, obj: ShaFile) -> None:
        """Write one object out loose, where its id says it belongs.

        Objects are written loose and never packed, which is what git
        does for anything it creates as it goes; packing is a separate
        maintenance step (``git gc``) that mirage does not offer.

        Args:
            obj (ShaFile): the object to store.
        """
        oid = obj.id
        run_async_from_sync(
            write_once(
                self._dispatch, self._path(oid), obj.as_legacy_object()
            ),
            self._loop,
        )
        self._cache[oid] = obj

    def hold(self, obj: ShaFile) -> None:
        """Cache an object as if it were loose, without writing it.

        Args:
            obj (ShaFile): the object to hold.
        """
        self._cache[obj.id] = obj


def _packed_under(pack: Pack, prefix: bytes) -> Iterator[ObjectID]:
    """The ids one pack holds under a hex prefix, found through its
    index's fan-out table and sorted names rather than by walking them
    all.

    Args:
        pack (Pack): the pack.
        prefix (bytes): lowercase hex id prefix.
    """
    whole = len(prefix) // 2 * 2
    if not whole:
        yield from (oid for oid in pack if oid.startswith(prefix))
        return
    for raw in pack.index.iter_prefix(bytes.fromhex(prefix[:whole].decode())):
        oid = sha_to_hex(raw)
        if oid.startswith(prefix):
            yield oid


class GraftedCommit(Commit):
    """A shallow repository's boundary commit, parentless as git grafts it.

    Its id and raw bytes are the stored commit's; only the parents it
    reports are gone, however often dulwich parses it again.
    """

    __slots__ = ()

    @property
    def parents(self) -> list[ObjectID]:
        """None: the history ends here."""
        return []

    @parents.setter
    def parents(self, value: list[ObjectID]) -> None:
        raise AttributeError("a grafted commit's parents cannot be set")


class VfsObjectStore(PackCapableObjectStore):
    """A git object database whose bytes come from a mirage mount.

    Loose objects are fetched by id when something asks for them, so a
    repository with thousands of them costs nothing to open. A pack
    contributes its index, which says whether an object is here and
    where it sits, and its packfile, of which only the objects asked for
    are read (see ``load_packs``).

    Being lazy means the store reflects the backend as it is now rather
    than as it was when the store was built, which is also what git does.

    Writes go back the same way reads come: one loose object per call,
    through the dispatcher, marshalled onto the workspace's loop. That
    is what lets dulwich's own tree builder run against a mount, so
    ``commit`` assembles its trees with the same code a local
    repository would use. Packs stay read-only, which costs nothing:
    git never writes into an existing pack either.

    A shallow repository's boundary commits read as parentless, as git
    grafts them when it parses one: every walk stops there, while the
    raw bytes ``cat-file`` prints keep their ``parent`` lines.

    Args:
        loose (LooseObjects): the loose half, read on demand.
        packs (list[Pack]): every pack, already open.
        shallow (frozenset[bytes]): the commits ``.git/shallow`` lists.
    """

    def __init__(
        self,
        loose: LooseObjects,
        packs: list[Pack],
        shallow: frozenset[bytes] = frozenset(),
    ) -> None:
        self._loose = loose
        self._packs = packs
        self.shallow = shallow
        self.object_format = SHA1

    def hold(self, obj: ShaFile) -> None:
        """Make an object readable for this invocation without writing it.

        What ``git diff`` hashes from the working tree is compared and
        rendered like any blob, but git writes none of it.

        Args:
            obj (ShaFile): the object to hold.
        """
        self._loose.hold(obj)

    @property
    def packed_count(self) -> int:
        """How many objects the packs hold, for the id abbreviation.

        Read off each pack index, which states its own count, so this
        costs nothing already paid for. Loose objects are deliberately
        not counted: git's own estimate ignores them, and matching that
        is what makes an abbreviated id agree with real git.
        """
        return sum(len(pack.index) for pack in self._packs)

    def contains_loose(self, sha: ObjectID | RawObjectID) -> bool:
        """Whether an object id names a loose object here.

        Args:
            sha (ObjectID | RawObjectID): hex object id.
        """
        return self._loose.get(ObjectID(bytes(sha))) is not None

    def __contains__(self, sha: object) -> bool:
        if not isinstance(sha, bytes):
            return False
        oid = ObjectID(sha)
        if any(oid in pack for pack in self._packs):
            return True
        return self.contains_loose(oid)

    def __iter__(self) -> Iterator[ObjectID]:
        for pack in self._packs:
            yield from pack
        yield from self._loose.ids()

    def iter_prefix(self, prefix: bytes) -> Iterator[ObjectID]:
        """Every id starting with a hex prefix, without reading objects.

        Overridden because the inherited version walks the whole store,
        which for a lazy database means fetching every object to answer
        an abbreviated id. A pack index is already in memory and sorted,
        so only the fan-out bucket the prefix falls in is read, and the
        loose half narrows to a single fanout directory. A prefix that is
        not lowercase hex names no object.

        Args:
            prefix (bytes): hex id prefix, as typed.
        """
        if not set(prefix) <= HEX_DIGITS:
            return
        seen: set[ObjectID] = set()
        for pack in self._packs:
            for oid in _packed_under(pack, prefix):
                if oid not in seen:
                    seen.add(oid)
                    yield oid
        if len(prefix) < FANOUT_LEN:
            candidates = list(self._loose.ids())
        else:
            candidates = self._loose.ids_under_blocking(
                prefix[:FANOUT_LEN].decode()
            )
        for oid in candidates:
            if oid.startswith(prefix) and oid not in seen:
                seen.add(oid)
                yield oid

    async def ids_under(self, fanout: str) -> list[ObjectID]:
        """Every id in one fanout bucket, packed or loose, sorted. The
        pack indexes are in memory already (``load_packs``), so the one
        read is the loose directory's listing, awaited on the loop.

        Args:
            fanout (str): two lowercase hex digits.
        """
        found = {
            oid
            for pack in self._packs
            for oid in _packed_under(pack, fanout.encode())
        }
        found.update(await self._loose.ids_under(fanout))
        return sorted(found)

    def get_raw(self, sha: ObjectID | RawObjectID) -> tuple[int, bytes]:
        """The raw (type number, contents) for one object id.

        Args:
            sha (ObjectID | RawObjectID): hex object id.
        """
        oid = ObjectID(bytes(sha))
        for pack in self._packs:
            if oid in pack:
                return pack.get_raw(oid)
        obj = self._loose.get(oid)
        if obj is not None:
            return obj.type_num, obj.as_raw_string()
        raise KeyError(sha)

    def __getitem__(self, sha: ObjectID | RawObjectID) -> ShaFile:
        oid = ObjectID(bytes(sha))
        type_num, raw = self.get_raw(oid)
        obj = ShaFile.from_raw_string(type_num, raw, sha=oid)
        if isinstance(obj, Commit) and oid in self.shallow:
            obj.__class__ = GraftedCommit
        return obj

    def add_object(self, obj: ShaFile) -> None:
        """Store one object, loose.

        Args:
            obj (ShaFile): the object to store.
        """
        self._loose.put(obj)


def _sorted_offsets(index: PackIndex) -> array[int]:
    """Every object's offset in the pack, in pack order.

    A version 2 index keeps its offsets as one big-endian table, which
    unpacks at once; one that points into the large-offset table, or
    another version, is read entry by entry.

    Args:
        index (PackIndex): the pack's index.
    """
    if isinstance(index, PackIndex2):
        table = struct.unpack_from(
            f">{len(index)}I", index._contents, index._pack_offset_table_offset
        )
        if max(table, default=0) < LARGE_OFFSET:
            return array("Q", sorted(table))
    return array("Q", sorted(offset for _, offset, _ in index.iterentries()))


class RangePackData(PackData):
    """A packfile read one object at a time.

    dulwich's own ``PackData`` maps or reads the whole pack when it opens
    it. This one holds the header and trailer read at open and fetches an
    object's bytes when it is asked for: from its offset to the next
    object's, which the index's offsets sorted say, or to the trailer,
    and one byte past, since dulwich's inflater stops only on seeing
    bytes beyond the stream. The sort is done once, at the first object
    read, so a verb that reads none never pays it.

    Anything that walks the pack as one buffer (checksum, indexing,
    iteration) is refused: git's own verbs stream a pack for that
    (``fsck``, ``pack``).

    Args:
        name (str): the pack's file name, without its suffix.
        file (LazyFile): positional reads of the packfile.
        size (int): the packfile's byte length.
        header (bytes): its first 12 bytes.
        trailer (bytes): its last 20 bytes, the checksum.
        index (PackIndex): the pack's index.
    """

    def __init__(
        self,
        name: str,
        file: LazyFile,
        size: int,
        header: bytes,
        trailer: bytes,
        index: PackIndex,
    ) -> None:
        self._filename = name
        self.object_format = SHA1
        self._header_size = PACK_HEADER
        self._file = None  # type: ignore[assignment]
        self._contents = None
        self._size = size
        _, self._num_objects = read_pack_header_at(header)
        self._init_offset_cache(PACK_CACHE_BYTES)
        self._reader = file
        self._trailer = trailer
        self._index = index
        self._ends: array[int] | None = None

    def _buffer(self) -> bytes:
        raise NotImplementedError(
            f"{self._filename} is read by object, not as a whole"
        )

    def get_stored_checksum(self) -> bytes:
        """The checksum the pack's trailer stores."""
        return self._trailer

    def _end_of(self, offset: int) -> int:
        """Where the object at ``offset`` ends: the next object, or the
        trailer.

        Args:
            offset (int): where the object starts.
        """
        if self._ends is None:
            self._ends = _sorted_offsets(self._index)
        at = bisect_right(self._ends, offset)
        if at < len(self._ends):
            return self._ends[at]
        return self._size - len(self._trailer)

    def get_unpacked_object_at(
        self, offset: int, *, include_comp: bool = False
    ) -> UnpackedObject:
        """The object stored at ``offset``, its bytes read alone.

        Args:
            offset (int): where the object starts in the pack.
            include_comp (bool): keep the compressed bytes too.
        """
        assert offset >= self._header_size
        raw = self._reader.read_at(offset, self._end_of(offset) - offset + 1)
        unpacked, _ = unpack_object_at(
            raw, 0, self.object_format.hash_func, include_comp=include_comp
        )
        unpacked.offset = offset
        return unpacked


async def load_packs(
    vfs: Files, gitdir: PathSpec, loop: asyncio.AbstractEventLoop
) -> list[Pack]:
    """Open every packfile under ``.git/objects/pack``.

    The index is read whole, because dulwich unpacks it through the
    buffer protocol and it is the small half. Of the packfile only the
    header and the trailer are read here; each object is read by range
    when it is asked for (``RangePackData``). A backend that cannot
    report a size has no trailer to find, so its pack is read up front
    instead. The objects dulwich resolves are cached within the same
    budget as the TypeScript bridge's, not dulwich's 96 MiB default,
    which a checkout otherwise fills with blobs it has already written.

    Args:
        vfs (Files): the session's files.
        gitdir (PathSpec): absolute virtual path of the ``.git`` directory.
        loop (asyncio.AbstractEventLoop): the loop serving the mount.
    """
    root = gitdir.join(PACK_DIR)
    packs: list[Pack] = []
    for entry in await read_names(vfs, root):
        name = entry_name(entry)
        if not name.endswith(IDX_SUFFIX):
            continue
        stem = name[: -len(IDX_SUFFIX)]
        idx_bytes = await read_file(vfs, root.join(name))
        index = load_pack_index_file(name, BytesIO(idx_bytes), SHA1)
        pack_path = root.join(f"{stem}{PACK_SUFFIX}")
        size = (await vfs.stat(pack_path)).size
        if size is None:
            raw = await read_file(vfs, pack_path)
            data = PackData(
                stem,
                SHA1,
                file=BytesIO(raw),
                size=len(raw),
                delta_base_cache_limit=PACK_CACHE_BYTES,
            )
        else:
            if size < PACK_HEADER + SHA1.oid_length:
                raise GitError(f"truncated pack: {pack_path.virtual}")
            data = RangePackData(
                stem,
                LazyFile(vfs, pack_path, size, loop),
                size,
                await read_range(vfs, pack_path, 0, PACK_HEADER),
                await read_range(
                    vfs, pack_path, size - SHA1.oid_length, SHA1.oid_length
                ),
                index,
            )
        packs.append(Pack.from_objects(data, index))
    return packs


async def load_object_store(vfs: Files, gitdir: PathSpec) -> VfsObjectStore:
    """Assemble the object database for one repository.

    Args:
        vfs (Files): the session's files.
        gitdir (PathSpec): absolute virtual path of the ``.git`` directory.
    """
    loop = asyncio.get_running_loop()
    shallow = await read_optional(vfs, gitdir.join(SHALLOW_FILE))
    return VfsObjectStore(
        LooseObjects(vfs, gitdir, loop),
        await load_packs(vfs, gitdir, loop),
        frozenset((shallow or b"").split()),
    )


@asynccontextmanager
async def _shallow_held(path: PathSpec) -> AsyncIterator[None]:
    """Hold one ``.git/shallow`` against other rewrites of it.

    Args:
        path (PathSpec): the shallow file.
    """
    key = (asyncio.get_running_loop(), path.virtual)
    lock, users = SHALLOW_WRITERS.get(key, (asyncio.Lock(), 0))
    SHALLOW_WRITERS[key] = (lock, users + 1)
    try:
        async with lock:
            yield
    finally:
        _, users = SHALLOW_WRITERS[key]
        if users == 1:
            del SHALLOW_WRITERS[key]
        else:
            SHALLOW_WRITERS[key] = (lock, users - 1)


async def add_shallow(
    vfs: Files,
    commondir: PathSpec,
    oids: tuple[str, ...],
    unshallow: tuple[str, ...] = (),
) -> None:
    """Apply the fetch's changes to ``.git/shallow`` together, one id a line.

    Args:
        vfs (Files): the session's files.
        commondir (PathSpec): absolute virtual path of the shared git
            directory.
        oids (tuple[str, ...]): the commits a fetch cut.
        unshallow (tuple[str, ...]): previous cuts it crossed.
    """
    if not oids and not unshallow:
        return
    path = commondir.join(SHALLOW_FILE)
    async with _shallow_held(path):
        held = (await read_optional(vfs, path) or b"").decode().split()
        lines = sorted({*held, *oids}.difference(unshallow))
        if not lines:
            await remove_file(vfs, path)
            return
        await write_file(
            vfs, path, encode_text("".join(f"{oid}\n" for oid in lines))
        )


def abbrev_for(repo: BaseRepo) -> int:
    """How many hex digits this repository abbreviates an id to.

    Args:
        repo (BaseRepo): an opened repository.
    """
    store = repo.object_store
    packed = store.packed_count if isinstance(store, VfsObjectStore) else 0
    return abbrev_length(packed)
