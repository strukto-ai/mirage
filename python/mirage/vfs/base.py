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

from collections.abc import (
    AsyncIterator,
    Awaitable,
    Callable,
    Mapping,
    Sequence,
)
from types import MappingProxyType
from typing import Any

from pydantic import BaseModel

from mirage.accessor.base import Accessor
from mirage.cache.types import ConditionSupport, ReplaceRequest
from mirage.errors.fs import MissingPathError, enotsup
from mirage.events.base import DeltaHook
from mirage.io.stream import close_quietly
from mirage.io.types import ByteSource, CommandOutput
from mirage.types import (
    CapacityResult,
    CapacityState,
    DirListing,
    Effect,
    FileEntry,
    FileRead,
    FileSearchQuery,
    FileStat,
    FileType,
    ListingVersion,
    PathSpec,
    SearchQuery,
    Target,
)
from mirage.vfs.call import vfs_call
from mirage.vfs.capacity import StorageUsage
from mirage.vfs.constants import UNSEARCHABLE, WALK_LIMIT
from mirage.vfs.secrets import redacted_config_dump
from mirage.vfs.types import (
    BatchStream,
    FileSearchControls,
    MountCommand,
    WriteResult,
)


class BaseVFS:
    """A backend: an accessor, the facts about it, and its functions.

    Implement ``readdir``, ``read`` and ``stat`` first. Built-in commands
    handle flags, output and traversal across mounts. Optional methods
    can answer more than one file per request.

    - ``read_tree`` lists every entry and its metadata below a directory.
    - ``search_files`` finds possible content matches below a directory.
    - ``read_many`` batches metadata or bytes for known paths.
    - ``walk_tree`` streams ``read_tree``'s rows in a walk's order.

    A method marked ``@vfs_call`` is also reachable by name through the
    dispatcher. Overrides inherit the mark. An operation with no available
    implementation or fallback reports ``Operation not supported``.

    Everything a tree needs to run one (the placement, the index store,
    the registered commands, the reference it was built from) lives on
    the mount, so an author never sees it.

    Snapshots and versions see one of two things, and a subclass picks
    which by what it owns. Content the VFS holds itself (an in-memory
    store) is mirage-owned state: override ``get_state`` and
    ``load_state`` to carry it, register the class under its name, and
    a snapshot or a version rebuilds the mount with that content and
    no override. Content that lives in a remote service is only
    observed: keep the default state, set ``supports_snapshot`` and
    fill ``FileStat.fingerprint``, and a snapshot pins what it read
    while ``Workspace.load`` asks for the live VFS back.
    """

    @property
    def condition_support(self) -> ConditionSupport:
        return {}

    name: str = "base"
    accessor: Accessor = Accessor()
    vfs_md: str = ""

    # Companion-CLI notes keyed by program; ``{cli}`` is the installed head.
    cli_md: Mapping[str, str] = MappingProxyType({})

    # Read-only names looked up in FileStat.extra on explicit request.
    # These identify the source, so dumps and copies omit them.
    stat_xattrs: Mapping[str, str] = MappingProxyType({})

    # How long the mount's index keeps a listing or a stat, in seconds,
    # when no index config says otherwise.
    index_ttl: float = 600

    # Whether reads may be served from and written to the file cache.
    # A read-mostly network store sets it; a live source (a database
    # collection, a chat channel) leaves it off so ``tail -f`` and the
    # like are never masked by a cached snapshot.
    caches_reads: bool = False

    # How many of its files a read-ahead fetches at once, which is the
    # most one batch warming the file cache names: a few for a service
    # that limits its callers' rate, more for an object store, which
    # serves many reads in parallel. A walk lists as many folders at once,
    # beside the files a search reads.
    concurrent_reads: int = 8

    # Whether this VFS carries enough version information for
    # snapshot+replay drift detection. When True, the VFS's stat()
    # must populate FileStat.fingerprint with a stable per-path marker
    # (ETag, md5, commit SHA, etc.) that distinguishes content versions.
    # When False (the default), reads are treated as live-only at replay
    # time: no fingerprint is recorded at snapshot, no drift check fires
    # at load. See docs/home/snapshot.mdx for the contract.
    supports_snapshot: bool = False

    # Whether stat() can size every regular file without fetching its
    # content, i.e. FileStat.size is None only for directories. True for
    # byte stores that keep a length in their metadata (ram, disk, redis,
    # s3, gridfs); False for mounts that render content on read, where
    # the size is unknowable until the bytes exist (slack, gmail, notion,
    # postgres rows.jsonl).
    #
    # The FUSE path does not need this: direct_io + attr_timeout=0 +
    # hydrate-on-open make size-unknown files read correctly anyway. FSKit
    # has no direct_io equivalent, so a mount there is driven entirely by
    # the reported size and a False VFS serves silent empty files.
    # The mount-time check (fuse/backend.py check_sizes) names such
    # mounts in a warning rather than refusing; see
    # docs/python/setup/fuse.mdx.
    sizes_always_known: bool = False

    # Whether nothing but this workspace writes the store, so every change
    # passes the dispatcher and is noted (``RecentChanges``): mirage-fuse
    # then keeps the mount's answers until a change is pushed. True for a
    # store held in this process (ram) or one only this workspace opens.
    sole_writer: bool = False

    # Whether a `read: fresh` mount can actually be revalidated against
    # this backend: stat() and read must stamp FileStat.fingerprint /
    # the read record with the *same kind* of content token, so the gate
    # can compare them with ==. False (the default) is refused at mount
    # time rather than degraded, because a mount that declares fresh and
    # silently serves bounded is the bug the policy exists to prevent.
    #
    # Distinct from supports_snapshot, which asks whether a token exists
    # at all, and from caches_reads, which asks whether the gate can
    # fire. A backend can have a token on both sides and still fail this
    # one, by stamping two different kinds.
    #
    # A declarer must stamp the token on every read, not only while a
    # recorder is active: tests/vfs/test_read_revalidatable.py holds each
    # one to that (#1165). onedrive and sharepoint qualify because every
    # unpinned byte read fetches the item's cTag before its bytes, recorded
    # or not; a stream stamps only under a recorder, the one place its token
    # can land.
    read_revalidatable: bool = False

    # What a `read: fresh` mount checks a cached listing against before it
    # lists again: nothing (NONE, the default), one version for the whole
    # mount answered by a stat of its root (MOUNT), or each folder's own
    # version answered by a stat of that folder (FOLDER). A declarer stores
    # with each listing it writes a version no newer than its rows: taken
    # from the same response (github's tree names its head), or read first
    # and the rows then read at it or after it (hf walks the tree at the
    # commit its revision request answered; disk stats a folder before it
    # scans), so a change in between leaves the stored version behind and
    # the next check re-lists. Its stat must answer the same kind of token:
    # tests/vfs/test_listing_version.py holds each one to that.
    listing_version: ListingVersion = ListingVersion.NONE

    # The version every listing of this mount is pinned at, when its ref
    # names a commit outright (github's full-sha ref; see
    # ``github._pin_of`` for why that cannot move). A stored listing
    # whose version equals it is served without a check. It depends on the
    # mount's config, so an instance sets it; None pins nothing.
    listings_pin: str | None = None

    # Whether ``read`` accepts offset and size. Otherwise the mount takes
    # the requested window from the bytes or stream the backend returns.
    reads_ranges: bool = False

    @property
    def _pins_ranges(self) -> bool:
        """Whether a ranged read refuses a different version than the
        fingerprint of the stat that sized the file."""
        return False

    @property
    def _read_proves_file(self) -> bool:
        """Whether a successful whole read, even empty, rules out a directory."""
        return False

    @property
    def _windowed_batches_only(self) -> bool:
        """Whether read_many always declines whole-file batches."""
        return False

    @property
    def _batches_stats(self) -> bool:
        """Whether read_many can answer metadata-only requests."""
        return True

    # Allow read-ahead without listing sizes. Bound read_many by inline_bytes
    # before downloading files, or, on a read-only hook, serve only small
    # files that fit the parallel window. See docs/home/integration/lines.mdx.
    bounded_read_ahead: bool = False

    # True when read_many(first_lines=0) makes one separate request for
    # each operand. A names-only listing can then avoid speculative stats.
    individual_stat_requests: bool = False

    # Whether ``mkdir`` itself refuses a taken name as mkdir(2) does: any
    # entry without ``parents``, a file with it. The mount looks the name
    # up before the create only for a VFS that leaves this False.
    refuses_taken: bool = False

    # Whether a name may hold a byte that is not UTF-8, as one on a Linux
    # disk may. A store whose names are text has no such file: the mount
    # answers a look at one with ENOENT and refuses to make one with
    # EINVAL, as Linux answers both on a FAT disk.
    byte_names: bool = False

    # Whether the data lives on the host filesystem, which lets a command
    # aggregate on the host instead of streaming through mirage.
    local: bool = False

    # The store's capacity and counted bytes, set by a backend whose
    # config caps it; None when uncapped.
    usage: StorageUsage | None = None

    # The files ``search_files`` and ``files_containing`` cover, as mount-relative
    # globs matched segment by segment (a glob naming a directory covers
    # what is below it); None for every file. grep and rg read any other
    # file whatever the answer, as a full scan would.
    searchable: tuple[str, ...] | None = None
    # The file names its search leaves out, as globs matched against a
    # file's name: grep and rg read such a file whatever the answer, as a
    # full scan would. A backend whose search reads every file's bytes
    # leaves none out.
    unsearchable: tuple[str, ...] = UNSEARCHABLE
    # Search covers every ordinary file, binary ones included, and files in
    # nested directories.
    # Omitted entries have no per-file access failures. With search_files
    # this also promises that skipping other entries preserves traversal
    # order and diagnostics. Include ignore files and repository markers
    # that may change which files rg searches.
    search_covers_tree: bool = False

    # A covering search can end at any complete prefix. Yield unique paths
    # in traversal order, with no ignore rules or late errors that could
    # change an earlier result. See docs/home/integration/search.mdx.
    search_in_walk_order: bool = False

    # Word indexes can narrow literal grep and rg searches with -w or -x.
    whole_word_search: bool = False

    # ``files_containing`` asks the service only under a walk limit; with
    # none (-1) a search reads every file.
    search_needs_walk_limit: bool = False

    # The most files one command walks under a directory of this mount:
    # grep -r, rg and git grep stop reading there, find, ls -R, tree, du
    # and getfattr -R stop listing, git status and the other verbs that
    # walk a work tree fail, a glob matching more is refused, and so are
    # tar -c, zip -r, cp -r, rm -r, chmod -R, chown -R, chgrp -R, mv to
    # another mount and diff -r of a directory holding more
    # (``before_full_walk``); -1 for no cap. This is the backend's own
    # value: the mount's ``"@all"`` command limit, else the workspace's,
    # replaces it when the VFS is mounted.
    walk_limit: int = WALK_LIMIT

    # A finite candidate cap can be tightened by a command limit.
    # None shares walk_limit.
    search_limit: int | None = None

    # Extensions whose ``read`` is a rendering rather than the stored
    # bytes, each to the name of the method that renders it, which takes
    # ``read``'s arguments, window included. A rendered read is never
    # served from or kept in the file cache, and a ``raw`` read asks for
    # ``read`` itself.
    renderers: Mapping[str, str] = MappingProxyType({})

    _closed: bool = False

    def __init__(
        self,
        *,
        name: str | None = None,
        accessor: Accessor | None = None,
        vfs_md: str | None = None,
        commands: Sequence[
            MountCommand | Callable[..., Awaitable[CommandOutput | None]]
        ]
        | None = None,
        caches_reads: bool | None = None,
        sizes_always_known: bool | None = None,
        supports_snapshot: bool | None = None,
        read_revalidatable: bool | None = None,
    ) -> None:
        """Set the facts a subclass does not declare as attributes.

        Every argument is optional, so a class that declares its facts
        as attributes calls ``super().__init__()`` bare.

        Args:
            name (str | None): VFS name commands register under; also
                the registry key when the class is exposed through
                ``register_vfs`` or a ``mirage.vfs`` entry point. None
                keeps the class attribute.
            accessor (Accessor | None): backend handle the functions use.
            vfs_md (str | None): this VFS's part of VFS.md, in
                Markdown: its layout and file formats, ``{prefix}``
                standing for the mount path. None keeps the class
                attribute.
            commands (Sequence[MountCommand | Callable] | None): extra
                ``@command`` functions, ``Command`` values or ``CLI`` trees.
                A CLI serves its verbs under its root name. A custom
                command takes precedence over a generic one of the same name.
            caches_reads (bool | None): serve repeat reads from the file
                cache; enable only for stable, read-mostly content.
            sizes_always_known (bool | None): whether ``stat`` sizes every
                regular file without fetching it, which is also what
                makes the mount legal on FSKit.
            supports_snapshot (bool | None): whether ``stat`` fills
                ``FileStat.fingerprint`` with a stable per-path marker.
                Setting it without that is not drift detection.
            read_revalidatable (bool | None): whether ``stat`` and the
                read record stamp the same kind of content token, so a
                ``read: fresh`` mount can compare them. Setting it without
                that makes every read verdict stale; a mount declaring
                ``fresh`` on a backend that leaves it False is refused.
        """
        # Cooperative, so a mixin beside this class in a subclass's bases
        # (the RAM cache store's key locks) still initializes.
        super().__init__()
        if name is not None:
            if not name:
                raise ValueError("a VFS needs a non-empty name")
            self.name = name
        if accessor is not None:
            self.accessor = accessor
        if vfs_md is not None:
            self.vfs_md = vfs_md
        if caches_reads is not None:
            self.caches_reads = caches_reads
        if sizes_always_known is not None:
            self.sizes_always_known = sizes_always_known
        if supports_snapshot is not None:
            self.supports_snapshot = supports_snapshot
        if read_revalidatable is not None:
            self.read_revalidatable = read_revalidatable
        self._commands = list(commands or [])

    def supports(self, name: str) -> bool:
        """Whether this VFS defines the function ``name``.

        A function the base declares is supported once a subclass or the
        instance itself replaces it; one only a subclass declares (a
        custom ``@vfs_call``) is supported because it exists, and
        candidate searches that require a walk limit are unavailable
        on an unlimited mount.

        Args:
            name (str): the function name.
        """
        unlimited = self.search_needs_walk_limit and self.walk_limit < 0
        if unlimited and name in {"files_containing", "search_files"}:
            return False
        own = getattr(self, name, None)
        fn = getattr(own, "__func__", own)
        return callable(own) and fn is not getattr(BaseVFS, name, None)

    def commands(
        self,
    ) -> list[MountCommand | Callable[..., Awaitable[CommandOutput | None]]]:
        """The ``@command`` functions, ``Command`` values and ``CLI``
        trees this VFS was handed."""
        return list(self._commands)

    @vfs_call(effect=Effect.READ, target=Target.DIR)
    async def readdir(self, path: PathSpec) -> list[FileStat] | DirListing:
        """List the children of a directory, each as its stat answers it.

        A provider can implement just ``readdir(path)`` or explicitly accept
        ``*, options: ReadDirOptions = ReadDirOptions()``. If it stops at
        ``options.limit`` before completing the listing, it answers
        ``DirListing(rows, partial=True)``. A backend that filters by
        ``path.pattern`` also answers ``partial=True``.

        Args:
            path (PathSpec): the directory.
        """
        raise enotsup(self.name, "readdir", path)

    @property
    def supports_metadata_projection(self) -> bool:
        """Opt in to field hints on stat and readdir for uncached walks.

        Accept a keyword-only metadata_fields on stat or inspect
        options.metadata_fields on readdir. Always supply name and type,
        preserve symlinks, errors and requested values (including unknowns),
        and return normal rows by default. Extra fields are fine.
        """
        return False

    @property
    def listing_stat_version(self) -> int | None:
        """Return None to require stat, or a version for a zero-TTL walk.

        A sole writer can reuse rows that preserve stat metadata and
        errors while this version is unchanged. Return zero if workspace
        events cover every write. Individual rows can decline in listed_stat.
        """
        return None

    def listed_stat(self, row: FileStat) -> FileStat | None:
        """Return the same row if it answers stat, or None to ask the backend.

        Args:
            row (FileStat): one child returned by readdir.
        """
        if (
            row.size is None
            and row.type is FileType.FILE
            and self.sizes_always_known
        ):
            return None
        return row

    @vfs_call(effect=Effect.READ, target=Target.FILE)
    def read(
        self, path: PathSpec
    ) -> Awaitable[ByteSource] | AsyncIterator[bytes]:
        """Read a file's bytes.

        Answer with the bytes, or with an async iterator that hands them
        out as the caller pulls, so a large file never sits in memory: an
        ``async def`` that returns either, or one that yields chunks.
        Mirage collects a stream for a caller that needs the bytes whole
        and hands bytes to a streaming caller as one chunk. A VFS that
        sets ``reads_ranges`` also takes ``offset`` (the window's first
        byte) and ``size`` (its length, None through the end) keywords;
        otherwise the mount takes the window from the returned bytes or
        stream. A streaming implementation should release resources in
        a finally block so a consumer can stop before EOF. The workspace
        handles the caller's stream option. A read declaring the optional
        keyword ``consume_all`` receives True when the reader expects to
        consume every byte. It may still be cancelled. For a direct
        copy, a reader declaring ``check_remaining`` may call it with the
        verified number of bytes left before fetching more. Propagate
        any exception it raises and release the stream as on close.
        A ranged read that takes ``version`` receives the fingerprint of
        the stat its reader sized the file by. If that version has
        changed, the read fails with EIO so a reader never combines
        windows from different file versions.
        Raise MissingPathError(path) only if the key also rules out a
        directory, including one implied by deeper keys.

        Args:
            path (PathSpec): the file.
        """
        raise enotsup(self.name, "read", path)

    @vfs_call(effect=Effect.METADATA)
    async def stat(self, path: PathSpec) -> FileStat:
        """Describe a path or raise FileNotFoundError.

        Describe a directory implied by deeper keys as a directory. A miss
        is final, as a lookup's ENOENT is: raise FileNotFoundError (or
        MissingPathError) only if no file or directory exists.

        Args:
            path (PathSpec): the path.
        """
        raise enotsup(self.name, "stat", path)

    async def exists(self, path: PathSpec) -> bool:
        """Whether anything is at ``path``; derived from ``stat`` when
        not defined.

        Args:
            path (PathSpec): the path.
        """
        raise enotsup(self.name, "exists", path)

    @vfs_call(effect=Effect.READ, target=Target.FILE)
    async def first_lines(self, path: PathSpec, n: int) -> bytes | None:
        """The first ``n`` lines of a file, without reading the rest.

        ``head -n N`` asks this before it reads, so a backend that can
        fetch the start of a file on its own (a ``LIMIT`` on a table)
        does not send the whole file. The answer stands in for the file:
        exactly the first ``n`` lines a read gives, each with its newline,
        and the whole file when it has fewer. A file the read cache holds
        is read instead. Return None to have the file read the usual way;
        raise the file's read error otherwise (``EFBIG`` when the answer
        passes a ceiling on one read, such as ``max_read_rows``).

        Args:
            path (PathSpec): the file.
            n (int): how many lines, at least 1.
        """
        raise enotsup(self.name, "first_lines", path)

    @vfs_call(effect=Effect.READ, target=Target.FILE)
    async def last_lines(self, path: PathSpec, n: int) -> bytes | None:
        """The last ``n`` lines of a file, without reading the rest.

        ``tail -n N`` asks this before it reads, and ``tail -f`` for its
        first print. The answer stands in for the file: exactly the last
        ``n`` lines a read gives, each with its newline, and the whole
        file when it has fewer. A file the read cache holds is read
        instead. Return None to have the file read the usual way; raise
        the file's read error otherwise (``EFBIG`` when the answer passes
        a ceiling on one read).

        Args:
            path (PathSpec): the file.
            n (int): how many lines, at least 1.
        """
        raise enotsup(self.name, "last_lines", path)

    @vfs_call(effect=Effect.READ, target=Target.FILE)
    async def line_count(self, path: PathSpec) -> int | None:
        """How many newlines a read of the file gives, without reading it.

        ``wc -l`` asks this before it reads (a ``COUNT(*)`` on a table),
        and only when it counts lines alone. A file the read cache holds
        is read instead. Return None to have the file read the usual way;
        raise the file's read error otherwise.

        Args:
            path (PathSpec): the file.
        """
        raise enotsup(self.name, "line_count", path)

    @vfs_call(effect=Effect.READ, target=Target.FILE)
    async def checksum(
        self,
        path: PathSpec,
        algorithm: str,
    ) -> str | None:
        """The digest the backend keeps for a file, without reading it.

        ``md5sum`` and its siblings ask this before they read, except
        under ``-c``, which checks the bytes themselves, so a backend
        that stores a file's digest (an object's MD5 ETag, a drive's
        ``md5Checksum``) does not send the file. Answer only a digest of
        exactly the bytes a read gives, in lowercase hex: a stored value
        that can be anything else (a multipart or encrypted object's
        ETag) is None. A file the read cache holds is read instead.
        Return None to have the file read and hashed; raise the file's
        read error otherwise.

        Args:
            path (PathSpec): the file.
            algorithm (str): the hashlib name, ``md5``, ``sha1``,
                ``sha224``, ``sha256``, ``sha384``, ``sha512`` or
                ``blake2b``, or ``blake2b-N`` for BLAKE2b at N bits.
        """
        raise enotsup(self.name, "checksum", path)

    @vfs_call(effect=Effect.READ, target=Target.FILE)
    async def follow(
        self,
        path: PathSpec,
        n: int,
        interval: float,
    ) -> AsyncIterator[bytes] | None:
        """The last ``n`` lines of a file, then each line added to it, as
        it lands.

        ``tail -f`` on one file asks this for all it prints, so a backend
        that can be told about new data (a change stream) does not have
        to be polled, one that can be asked for only what is new does not
        read the whole file again on each poll, and the lines it prints
        first and the ones it follows meet at one point: none is lost or
        printed twice. The stream yields whole lines, each with its
        newline, in the order a read would show them, and ends only when
        the caller closes it. Return None to have ``tail`` read the file
        and poll it every ``-s`` seconds; raise the file's read error
        otherwise.

        Args:
            path (PathSpec): the file.
            n (int): how many of its last lines come first, 0 for none.
            interval (float): ``tail -s``, the seconds between two asks
                for what is new; a change stream has no use for it.
        """
        raise enotsup(self.name, "follow", path)

    @vfs_call(effect=Effect.READ, target=Target.DIR, subtree=True)
    async def read_tree(
        self,
        path: PathSpec,
    ) -> dict[str, FileStat] | None:
        """List a subtree in one request, without reading file contents.

        Return every file and directory below ``path`` keyed by its relative
        name (``a``, ``a/b.txt``), with the metadata ``stat`` would return.
        Return None to use ``readdir``, or raise the directory's listing
        error. An override accepting ``limit: int | None`` can decline
        when more entries exist than the walk can use.

        ``find``, ``du``, ``ls -R``, ``tree``, ``zip -r`` and ``tar -c``
        use this for recursive walks. A depth-limited walk can ask for
        individual listings. Recursive grep and rg can skip this call
        when ``search_files`` covers the tree.

        Args:
            path (PathSpec): root directory, excluded from the answer.
        """
        raise enotsup(self.name, "read_tree", path)

    @vfs_call(effect=Effect.READ, target=Target.DIR, subtree=True)
    def walk_tree(
        self,
        path: PathSpec,
    ) -> BatchStream[list[tuple[str, FileStat]]]:
        """Stream a subtree as ``read_tree`` lists it, without reading
        file contents, as the listing goes.

        Hand back ``read_tree``'s rows, keyed below ``path``, a batch at a
        time in the order a walk visits them: a directory's names sorted,
        and a directory's own entries right after it
        (``core.object_store.fs.readdir.walk_key``), so a walk that stops
        early (``find | head``, ``-quit``) lists no further. Once the
        listing is complete, end with the root's own row under ``""``;
        without it, a walk that needs the whole tree asks ``read_tree``.
        Return None to leave the walk to ``read_tree`` and ``readdir``.

        ``find`` takes this for an expression that reads no more than
        names, types and paths.

        Args:
            path (PathSpec): root directory, excluded from the answer.
        """
        raise enotsup(self.name, "walk_tree", path)

    @vfs_call(effect=Effect.READ, target=Target.DIR, subtree=True)
    def search_files(
        self,
        scope: PathSpec,
        query: FileSearchQuery,
        *,
        controls: FileSearchControls,
    ) -> BatchStream[FileEntry]:
        """Stream possible hits in any order unless search_in_walk_order is set.

        Return None before streaming to decline. An empty stream means
        no candidates. Include every possible match even when the byte
        allowance runs out. The command checks extra candidates. Raise on
        failure instead of silently truncating the stream.

        Raise ValueError to refuse the search: grep and rg print
        ``prog: operand: message`` for the scope's operand, read nothing
        below it and search the other operands, with the status of an
        operand they cannot read (2, or 0 under -q once a line matched).
        A pattern typed on the line with no literal of 3 or more
        characters asks with empty ``texts`` and its ``patterns``; a
        search no index can narrow (-v, an output mode such as rg
        --stats, or patterns read from a file with -f) asks with empty
        ``texts`` and no ``patterns`` before it reads every file. Return
        None to let the walk read the files.

        Args:
            scope (PathSpec): directory on this mount. Name each file
                with ``mounted_path(scope, "/" + key)``.
            query (FileSearchQuery): use compatible original patterns or match any
                literal in ``texts``. Decline if neither is usable. With
                ``whole_word``, match whole words. With ``ignore_case``, include
                all Unicode simple case variants (including ſ for s and K
                for k) or decline. Apply path checks to scope-relative keys.
            controls (FileSearchControls): the aggregate inline byte budget.
                Omit content to save space.
        """
        return None

    def read_many(
        self,
        paths: Sequence[PathSpec],
        *,
        first_lines: int | None = None,
        last_lines: int | None = None,
    ) -> BatchStream[FileRead | MissingPathError]:
        """Read regular files together, in any order.

        Return None to decline. Omit uncertain paths so ordinary reads
        can report their errors. Yield MissingPathError(path) for a key
        that holds no file or explicit or implicit directory. Only return
        a line window when requested.
        Preserve line endings and count a final unterminated line.
        ``first_lines=0`` asks for each file's stat alone: a row without
        a stat answers nothing. An opted-in provider can declare a
        keyword-only ``metadata_fields`` for this case. It defaults to
        ``MetadataFields.ALL``, just as for stat. An override that accepts
        ``inline_bytes: int | None`` gets the batch's byte budget; rows
        past it are dropped and read again. Set ``bounded_read_ahead``
        only if the hook can enforce that limit before fetching bytes.
        A bounded hook may answer a whole file larger than the remaining
        allowance with ``FileRead(path, b"", stat)``, setting ``stat.size``
        to the full length so the caller can stream its bytes separately.

        Args:
            paths (Sequence[PathSpec]): requested files on this mount.
            first_lines (int | None): return only the first N lines.
            last_lines (int | None): return only the last N lines.
        """
        return None

    async def _replace(self, request: ReplaceRequest) -> WriteResult:
        await close_quietly(request.body)
        raise enotsup(self.name, "conditional replacement", request.path)

    @vfs_call(effect=Effect.WRITE, target=Target.FILE, creates=True)
    async def write(self, path: PathSpec, data: ByteSource) -> WriteResult:
        """Replace a file's bytes, creating it when missing.

        ``data`` is the whole content, or an async iterator that hands it
        over as it is produced (a program's output redirected into the
        file); ``materialize(data)`` collects it for a store that takes
        one body. A stream that lands as it arrives lets a reader watch
        the file grow. A write that also takes ``atomic: bool`` is asked,
        with it, to show nothing until the stream has ended whole; any
        other write is handed the collected bytes for that.

        Args:
            path (PathSpec): the file.
            data (ByteSource): its new content, consumed once.
        """
        raise enotsup(self.name, "write", path)

    @vfs_call(effect=Effect.WRITE, target=Target.FILE, creates=True)
    async def append(self, path: PathSpec, data: ByteSource) -> WriteResult:
        """Add bytes to the end of a file, creating it when missing.

        ``data`` is bytes or a stream, as ``write`` takes it. A VFS that
        defines ``write`` and not this is appended to by reading the file
        and writing it back.

        Args:
            path (PathSpec): the file.
            data (ByteSource): the bytes to add, consumed once.
        """
        raise enotsup(self.name, "append", path)

    @vfs_call(effect=Effect.WRITE, target=Target.FILE, creates=True)
    async def pwrite(
        self, path: PathSpec, data: bytes, offset: int
    ) -> WriteResult:
        """Write bytes at an offset, keeping every byte outside them.

        As pwrite(2): a gap past the end reads back as zeros and a missing
        file is created. A VFS that defines ``write`` and not this is
        written by reading the file and writing it back.

        Args:
            path (PathSpec): the file.
            data (bytes): the bytes to write.
            offset (int): where they start.
        """
        raise enotsup(self.name, "pwrite", path)

    @vfs_call(effect=Effect.WRITE, target=Target.FILE, creates=True)
    async def create(self, path: PathSpec) -> WriteResult:
        """Create an empty file, leaving an existing one as it is.

        Args:
            path (PathSpec): the file.
        """
        raise enotsup(self.name, "create", path)

    @vfs_call(effect=Effect.CREATE, target=Target.DIR)
    async def mkdir(
        self, path: PathSpec, parents: bool = False
    ) -> WriteResult:
        """Make a directory.

        Args:
            path (PathSpec): the directory.
            parents (bool): make missing parents too, as ``mkdir -p``.
        """
        raise enotsup(self.name, "mkdir", path)

    @vfs_call(effect=Effect.REMOVE, target=Target.FILE)
    async def unlink(self, path: PathSpec) -> None:
        """Remove a file.

        Args:
            path (PathSpec): the file.
        """
        raise enotsup(self.name, "unlink", path)

    @vfs_call(effect=Effect.REMOVE, target=Target.DIR)
    async def rmdir(self, path: PathSpec) -> None:
        """Remove an empty directory.

        A store that checks emptiness, then deletes, looks again after:
        a child written in between keeps the directory, which stays as
        it was, and the call raises ENOTEMPTY.

        Args:
            path (PathSpec): the directory.
        """
        raise enotsup(self.name, "rmdir", path)

    @vfs_call(effect=Effect.REMOVE, target=Target.DIR, subtree=True)
    async def rm_r(self, path: PathSpec) -> list[str] | None:
        """Remove a subtree in one call instead of entry by entry.

        A store that lists, then deletes, looks again after: a child
        written under the root since its listing stays, inside its
        directories, and the call raises ENOTEMPTY on the root, never
        success over a key it left.

        Args:
            path (PathSpec): the subtree's root.
        """
        raise enotsup(self.name, "rm_r", path)

    @vfs_call(effect=Effect.RENAME, subtree=True)
    async def rename(self, src: PathSpec, dst: PathSpec) -> WriteResult:
        """Move a name within this VFS.

        A store that moves a directory by listing it moves only what it
        listed: a child written under ``src`` since stays there, inside
        its directories, and the call raises ENOTEMPTY on ``src``.

        Args:
            src (PathSpec): the current name.
            dst (PathSpec): the new name.
        """
        raise enotsup(self.name, "rename", src)

    @vfs_call(effect=Effect.COPY, target=Target.FILE)
    async def copy(self, src: PathSpec, dst: PathSpec) -> WriteResult:
        """Copy a file within this VFS without moving its bytes through
        mirage.

        Args:
            src (PathSpec): the file.
            dst (PathSpec): the copy.
        """
        raise enotsup(self.name, "copy", dst)

    async def copy_from(
        self, source: "BaseVFS", src: PathSpec, dst: PathSpec
    ) -> None:
        """Copy a file from another mount onto this one without moving
        its bytes through mirage.

        ``cp`` and ``mv`` between two mounts ask this before they read
        the file and write it here, once the dispatcher has judged the
        source as a read and the destination as a create. It is no
        dispatcher call of its own, so nothing reaches it unjudged.
        Raise EXDEV when this backend cannot copy from ``source`` (another
        kind of store, other credentials, a refusal), and the bytes move
        through the read and the write instead.

        Args:
            source (BaseVFS): the source mount's VFS.
            src (PathSpec): the file, on ``source``.
            dst (PathSpec): the copy, on this VFS.
        """
        raise enotsup(self.name, "copy_from", dst)

    @vfs_call(effect=Effect.COPY, target=Target.DIR, subtree=True)
    async def dir_copy(self, src: PathSpec, dst: PathSpec) -> WriteResult:
        """Copy a directory tree within this VFS in one call.

        Args:
            src (PathSpec): the directory.
            dst (PathSpec): the copy.
        """
        raise enotsup(self.name, "dir_copy", dst)

    @vfs_call(effect=Effect.WRITE, target=Target.FILE, creates=True)
    async def truncate(
        self, path: PathSpec, length: int, no_create: bool = False
    ) -> WriteResult:
        """Resize a file, padding with zeros or cutting the end.

        Args:
            path (PathSpec): the file.
            length (int): its new size.
            no_create (bool): refuse a missing file instead of creating
                it; a VFS that cannot hold that atomically raises ENOTSUP
                before writing.
        """
        raise enotsup(self.name, "truncate", path)

    @vfs_call(effect=Effect.ATTR)
    async def setattr(
        self,
        path: PathSpec,
        *,
        mode: int | None = None,
        uid: int | str | None = None,
        gid: int | str | None = None,
        atime: str | None = None,
        mtime: str | None = None,
    ) -> dict[str, int | str]:
        """Store metadata fields the backend keeps itself.

        Returns the fields it stored; the rest land in the namespace's
        attribute overlay.

        Args:
            path (PathSpec): the path.
            mode (int | None): permission bits.
            uid (int | str | None): owner.
            gid (int | str | None): group.
            atime (str | None): access time.
            mtime (str | None): modification time.
        """
        raise enotsup(self.name, "setattr", path)

    @vfs_call(effect=Effect.READ, subtree=True)
    async def search(
        self,
        path: PathSpec,
        query: SearchQuery,
    ) -> list[tuple[str, str]] | None:
        """Search the resource under ``path``; None declines, [] is none.

        One ``(path, record)`` pair per hit: the hit's virtual path, which
        the dispatcher drops the hit for when the session hides it, and
        the record the ``search`` CLI prints, a header line naming
        the path (``path:score`` where the store ranks) and then the
        hit's text. Errors and incomplete results are raised, never
        answered as a miss.

        Args:
            path (PathSpec): the scope.
            query (SearchQuery): the query and its options.
        """
        raise enotsup(self.name, "search", path)

    async def search_many(
        self,
        paths: list[PathSpec],
        query: SearchQuery,
    ) -> list[tuple[str, str]] | None:
        """Search several scopes as one ranked query.

        Args:
            paths (list[PathSpec]): the scopes.
            query (SearchQuery): the query and its options.
        """
        raise enotsup(self.name, "search", paths[0] if paths else "")

    async def batch_read(
        self, paths: list[PathSpec], limit: int
    ) -> dict[str, bytes]:
        """Read several whole files in one request, for a read-ahead.

        Keyed by each answered path's ``virtual``. A file may be left out
        (one larger than ``limit`` bytes, one the request could not
        read), and its own read answers it later; an error of the whole
        request is raised. Each file read is recorded as ``read`` records
        it, fingerprint included, so the read cache keeps its token. A VFS
        that needs what the listings hold takes ``entries`` (what is at
        each path) or ``parents`` (what is at each path's folder), each in
        the order of ``paths``. One that takes ``room`` is handed the most
        bytes the files it answers may come to together, None for no
        bound, and leaves out a file that would pass it before fetching
        its bytes.

        Args:
            paths (list[PathSpec]): the files, all on this mount.
            limit (int): the most bytes worth fetching for one file.
        """
        raise enotsup(self.name, "read", paths[0] if paths else "")

    async def batch_write(self, files: list[tuple[PathSpec, bytes]]) -> None:
        """Replace several whole files in one request.

        For a call that writes several files at once (the write and edit
        tools' lists), once the dispatcher has admitted each as the write
        it is. Every file lands or none does: one that cannot (a missing
        parent, a directory in its place, the store's capacity) refuses
        the batch before any byte goes, raised as that file's error. Each
        file is recorded as ``write`` records it, fingerprint included.
        A VFS without one has each file written on its own.

        Args:
            files (list[tuple[PathSpec, bytes]]): each file, on this
                mount, with its whole content; no path twice.
        """
        raise enotsup(self.name, "write", files[0][0] if files else "")

    @vfs_call(effect=Effect.READ, target=Target.DIR, subtree=True)
    async def files_containing(
        self,
        path: PathSpec,
        text: str,
        *,
        whole_word: bool,
        ignore_case: bool,
    ) -> list[PathSpec] | None:
        """Files under ``path`` whose content may contain ``text``.

        During a walk, grep and rg compare candidates by ``vfs_path``
        without case and read files outside ``searchable`` as usual. With
        ``search_covers_tree``, a search can replace the walk. Return the
        exact virtual spelling of every candidate in that case. Use
        ``mounted_path(path, "/" + key)`` for a mount-relative key.
        With ``search_in_walk_order`` or ``bounded_read_ahead``, every hit
        must name a regular file under real directories, never a symlink.

        Extra candidates cost reads. Missing candidates change results.
        Include files that may match after decoding, such as UTF-16 files
        with a byte order mark. Return None to scan when the index cannot
        guarantee complete results, for example after a recent write.
        Raise to refuse the command. The dispatcher drops files hidden
        from the session.

        Args:
            path (PathSpec): a directory walked: one of grep's directory
                operands under -r or -R, or of rg's operands or the cwd;
                asked once per directory.
            text (str): plain text every match holds, never a pattern:
                the pattern or each -e of grep and rg, or for a regex a
                fixed piece every match contains: at least three
                characters, or two where rg cuts a caseless text at a
                letter whose case fold leaves ASCII. Asked once per text;
                a file any answer holds is read. Answer None for a text
                too short to answer completely.
            whole_word (bool): True under -w or -x with a plain-text
                pattern, where ``text`` is a whole word of every match;
                False otherwise, where it may sit inside a word.
            ignore_case (bool): True under -i, and under rg -S with a
                lowercase pattern, where ASCII letters compare without
                case whatever the store's locale; folding case when False
                is fine.
        """
        return None

    @vfs_call(effect=Effect.READ, target=Target.FILE)
    async def lines_containing(
        self,
        path: PathSpec,
        text: str,
        *,
        ignore_case: bool,
    ) -> ByteSource | None:
        """The lines of ``path`` that may contain ``text``, in file order.

        grep and rg match each line themselves, so an extra line is fine
        and a missing one is a wrong answer. Each line keeps the newline
        the file has, whole or streamed. The lines stand in for the file
        when the output shows no line positions (no -n, -b, --column,
        --vimgrep), no context (no -A, -B, -C) and there is one text;
        otherwise the file is read only when some answer holds a line,
        and only a stream's first chunk is pulled. None reads the file;
        answer None for a file that may hold a NUL byte, since grep and rg
        call such a file binary from bytes outside its matching lines.
        Raise to refuse the command.

        Args:
            path (PathSpec): the file.
            text (str): plain text every match holds, as
                ``files_containing`` gets it.
            ignore_case (bool): True under -i, and under rg -S with a
                lowercase pattern.
        """
        return None

    @vfs_call(effect=Effect.READ, target=Target.DIR)
    async def before_full_walk(
        self,
        path: PathSpec,
        *,
        files: int | None = None,
    ) -> None:
        """Called before a command acts on every file under ``path``.

        Once per directory a command copies, compares, changes or removes
        whole, before the first file it touches there: tar -c, zip -r,
        cp -r, mv across mounts, diff -r, rm -r, chmod -R, chown -R and
        chgrp -R. Return to let the walk run; raise ValueError to refuse
        it, and its message is what the command prints. A file-system
        error is left to the command's walk, which meets and reports it
        as GNU's does (a directory it cannot list). The dispatcher has
        already refused more than the command's ``walk_limit`` files, so
        the default lets the walk run. Searches and listings are never
        refused: they stop after ``walk_limit`` files.

        Args:
            path (PathSpec): the directory about to be walked.
            files (int | None): how many files the session sees under
                ``path``, with every hidden file dropped: the mount's
                ``read_tree``, or under a ``walk_limit`` a walk of
                its listings that stops one file past it; None when
                neither counts, and the guard counts them itself.
        """
        return None

    def is_mounted(self) -> bool:
        """Whether the backend is there to answer at all."""
        return True

    def storage_location(self) -> str | None:
        """Where this driver's bytes live, as one string a person can read.

        ``disk:/srv/data``, ``s3:aws:my-bucket/prefix``. Two mounts with
        the same location address the same bytes, which is how ``cp`` and
        ``mv`` across mounts refuse to copy a file onto itself. None, the
        default, means unknown, and the mount then treats this instance
        as a location of its own, which is the safe direction to be wrong
        in: a false "different" only keeps the pre-existing behavior,
        while a false "same" would refuse a legitimate move. A driver
        whose config pins the storage (a disk root, a bucket and key
        prefix) overrides this so two instances pointing at one target
        compare equal.
        """
        return None

    def call_machine(self) -> str | None:
        """The machine whose files a call on this mount acts on, as far
        as the mount tells before the call runs; None for a mount that is
        no machine's files. A mount of one machine's files names it; one
        over several names the machine the running command is about,
        which a name another machine holds may still lead away from.
        """
        return None

    def filesystem(self) -> str:
        """What ``df`` names this mount's filesystem: the driver's name,
        or for a machine's files the machine and the path there, as an
        NFS mount names its server and export.
        """
        return self.name

    async def capacity(self) -> CapacityResult:
        """How much space this backend has, for ``df``.

        The default is UNKNOWN, which ``df`` renders as ``-``. A driver
        that can answer truthfully (a real filesystem, a provider that
        exposes a storage quota) overrides this. Never fabricate a number:
        report QUOTA only with real values, else ELASTIC/NA/UNKNOWN.
        """
        return CapacityResult(state=CapacityState.UNKNOWN)

    def delta_hook(self) -> DeltaHook | None:
        """Hook a consumer calls when the backend pings it, or None.

        A backend whose push says only that something changed (a ping)
        answers it with one read of its own change feed from the last
        checkpoint. None means it has no such feed, which is most of
        them; a subclass that has one overrides this and narrows the
        return to ``DeltaHook``.
        """
        return None

    def get_state(self) -> dict[str, Any]:
        """What a snapshot records for this driver.

        The default carries the type and ``needs_override``: the base
        cannot know a subclass's constructor, so both loaders then
        require the mount to be handed back live (``mounts=``;
        ``Workspace.copy`` does this itself). A builtin that owns nothing
        records only its type, which is enough to rebuild it; a driver
        that owns its content (an in-memory store) overrides this and
        ``load_state`` to carry it; a driver over a remote service keeps
        the default and pins what it read through ``supports_snapshot``
        fingerprints instead.
        """
        return {"type": self.name, "needs_override": True}

    def config_state(self, config: BaseModel, **extra: Any) -> dict[str, Any]:
        """``get_state`` for a driver rebuilt from a config: the type and
        the config with its secrets redacted.

        Args:
            config (BaseModel): the config the driver was built from.
            **extra (Any): further keys to record beside it.
        """
        cfg = redacted_config_dump(config)
        return {
            "type": self.name,
            "config": cfg,
            **extra,
        }

    def load_state(self, state: dict[str, Any]) -> None:
        """Take back what ``get_state`` put out.

        A no-op by default, which is right for every VFS whose bytes live
        in the remote service: its state is a redacted config, and the
        restored mount reaches its data through that config alone. Only a
        VFS holding content of its own (ram, disk, redis) overrides this.

        Args:
            state (dict[str, Any]): the payload ``get_state`` produced.
        """

    @property
    def is_closed(self) -> bool:
        """Whether this instance has completed its VFS lifecycle."""
        return self._closed

    async def close(self) -> None:
        """Release what this driver owns, exactly once: its accessor.

        A driver with handles of its own (a pool, a channel) overrides
        this and calls ``super().close()``.
        """
        if self._closed:
            return
        await self.accessor.close()
        self._closed = True
