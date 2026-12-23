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

import posixpath
from collections.abc import (
    AsyncIterator,
    Awaitable,
    Callable,
    Iterable,
    Mapping,
)
from dataclasses import dataclass, field, replace
from datetime import datetime
from enum import Enum, IntFlag, StrEnum
from typing import (
    Annotated,
    Any,
    ClassVar,
    Literal,
    NamedTuple,
    Protocol,
    TypeAlias,
    TypedDict,
    TypeVar,
)

from pydantic import (
    BaseModel,
    ConfigDict,
    Field,
    NonNegativeFloat,
    NonNegativeInt,
    PositiveFloat,
    PositiveInt,
)

from mirage.execution.types import MachineName
from mirage.utils.path import dotted_spelling, resolve_path


class Aggr:
    """Declares how one Limit field aggregates across stacked limits.

    Attach to a field via Annotated[..., Aggr(rule)]; ``rule`` takes the
    list of that field's values across the stacked limits and returns
    the aggregated value. Limit.aggr reads these rules so each
    field's aggregation behavior lives next to the field.

    Args:
        reduce (Callable[[list[Any]], Any]): the per-field
            aggregation rule.
    """

    def __init__(self, reduce: Callable[[list[Any]], Any]) -> None:
        self.reduce = reduce


def _min_positive(values: Iterable[float | int | None]) -> float | int | None:
    positives = [v for v in values if v is not None and v > 0]
    return min(positives) if positives else None


class LsSortBy(str, Enum):
    """`ls` sort keys: NAME is the default, TIME `-t`, SIZE `-S`, VERSION
    `-v`, EXTENSION `-X`, WIDTH `--sort=width`, and NONE `-U`."""

    NAME = "name"
    TIME = "time"
    SIZE = "size"
    VERSION = "version"
    EXTENSION = "extension"
    WIDTH = "width"
    NONE = "none"


class LsTimeKind(str, Enum):
    """Which timestamp `ls` shows and sorts by: `-u`/`--time=atime`,
    `-c`/`--time=ctime`, `--time=birth`, else the modification time."""

    MTIME = "mtime"
    ATIME = "atime"
    CTIME = "ctime"
    BIRTH = "birth"


class LsIndicator(str, Enum):
    """The mark `ls` appends to a name, `--indicator-style`'s words: `-p`
    is `slash`, `--file-type` is `file-type` and `-F` is `classify`."""

    NONE = "none"
    SLASH = "slash"
    FILE_TYPE = "file-type"
    CLASSIFY = "classify"


class LsFormat(str, Enum):
    """How `ls` lays its rows out, `--format`'s words: `-l` is `verbose`,
    `-m` `commas`, `-x` `horizontal`, `-C` `vertical` and `-1`
    `single-column`."""

    VERBOSE = "verbose"
    COMMAS = "commas"
    HORIZONTAL = "horizontal"
    VERTICAL = "vertical"
    SINGLE_COLUMN = "single-column"


class CopyDeref(str, Enum):
    """Which symlinks `cp` follows: every one (`-L`), only the command
    line's (`-H`), or none, copying each link as a link (`-P`, `-d`,
    `-a`, and a recursive copy's default)."""

    ALWAYS = "always"
    COMMAND_LINE = "command_line"
    NEVER = "never"


class LsLinkMode(str, Enum):
    """Which command-line symlinks `ls` resolves before it lists them:
    every one (`-L`, `-H`), only one leading to a directory (the
    default), or none (`-d`, a long format, `-F`)."""

    ALL = "all"
    DIRECTORY = "directory"
    NONE = "none"


class Follow(str, Enum):
    """How a command resolves a command-line operand's last component
    when it is a symlink: never (lstat(2): `rm`, `stat`), always
    (open(2): `cat`, `stat -L`), or only once a stat shows it leads to a
    directory (`ls` with no option that settles it)."""

    NONE = "none"
    LAST = "last"
    DIRECTORY = "directory"


@dataclass(frozen=True, slots=True)
class LineFacts:
    """What one command line does, as its own command reads its options:
    the admission gate, the router and the fan-out ask this instead of
    reading the options themselves.

    Args:
        follows (Follow): how its operands' last component resolves.
        walks (bool): its traversal enters the mounts below its operands
            (`find`, `du`, `grep -r`; not `du -x`).
        walks_links (bool): its walk follows symlinks found below operands.
        reads_subtree (bool): it reads below the paths it names, whether
            or not it crosses a mount (`du -x`, `tar -c`, `cp -r`).
        writes (bool): it may change files; False only when its options
            leave a writing command nothing to change (`sort` without
            `-o`, `tar -t`).
        subtree (bool): an operand is a whole subtree it moves or
            removes (`rm`, `rmdir`, `mv`).
        move_target (str | None): the directory a cp or mv line names
            by option (`mv -t DIR`), resolved in the line's working
            directory; None when it names none.
    """

    follows: Follow = Follow.LAST
    walks: bool = False
    reads_subtree: bool = False
    writes: bool = True
    subtree: bool = False
    move_target: str | None = None
    walks_links: bool = False


@dataclass(frozen=True, slots=True)
class FilterStream:
    """The mirage-rs stream one command line runs as when it reads
    nothing but its standard input, which a loop's walker runs without
    the command path.

    Args:
        kind (str): the stream's name.
        config (Mapping[str, JsonValue]): its configuration, exactly as
            the command's handler opens it.
        requests (bool): it reads its input through requests (``sed``)
            rather than being fed it (``tr``).
    """

    kind: str
    config: "Mapping[str, JsonValue]"
    requests: bool


class MetadataFields(IntFlag):
    """Fields a caller observes. BASIC is mandatory and ALL is the default.

    An optional field can be unknown even when requested. A provider must
    preserve the value (including None) and errors of its ordinary lookup.
    """

    NAME = 1 << 0
    TYPE = 1 << 1
    SIZE = 1 << 2
    MODIFIED = 1 << 3
    MODE = 1 << 4
    UID = 1 << 5
    GID = 1 << 6
    ATIME = 1 << 7
    CTIME = 1 << 8
    BIRTHTIME = 1 << 9
    DEV = 1 << 10
    NLINK = 1 << 11
    BLOCKS = 1 << 12
    FINGERPRINT = 1 << 13
    REVISION = 1 << 14
    CONTENT = 1 << 15
    EXTRA = 1 << 16
    BASIC = NAME | TYPE
    ALL = (1 << 17) - 1


class FileType(str, Enum):
    """POSIX file type (the `st_mode` kind), the switch behavior branches on.

    One per entry, always present. Directory and symlink are their own
    kinds; every regular file is FILE and carries its content shape on
    FileStat.content. Distinct from ContentType, which is only a
    rendering hint for a FILE.

    The type follows the backend's stat result, including character and
    block devices, pipes and sockets reported by an SSH mount.
    """

    DIRECTORY = "directory"
    FILE = "file"
    SYMLINK = "symlink"
    CHAR_DEVICE = "char_device"
    BLOCK_DEVICE = "block_device"
    FIFO = "fifo"
    SOCKET = "socket"


class ContentType(str, Enum):
    """A regular file's content shape: the rendering hint (file/ls color).

    Only meaningful for a FILE; a directory or symlink carries none. Not
    a node kind -- nothing branches control flow on it.
    """

    TEXT = "text"
    BINARY = "binary"
    JSON = "json"
    CSV = "csv"
    IMAGE_PNG = "image/png"
    IMAGE_JPEG = "image/jpeg"
    IMAGE_GIF = "image/gif"
    ZIP = "application/zip"
    GZIP = "application/gzip"
    PDF = "application/pdf"


# FileStat.extra key holding a symlink's target, verbatim as it was
# typed. A link has no backend inode, so this is the only place the
# target travels with the stat row.
LINK_TARGET_KEY = "link_target"

# FileStat.extra key holding a device node's logical [major, minor]. A
# character or block device has no size; its identity is these numbers,
# which stat, ls -l, file and tar render in place of a byte length.
DEVICE_NUMBERS_KEY = "device_numbers"

# FileStat.extra key marking a file whose bytes change on their own (a
# generated document): a kernel mount reads it fresh on every read
# rather than holding what an earlier read returned.
LIVE_KEY = "mirage.live"


class SetAttrFields(TypedDict, total=False):
    mode: int
    uid: int | str
    gid: int | str
    atime: str
    mtime: str
    nofollow: bool


@dataclass(frozen=True, slots=True, kw_only=True)
class FileStat:
    name: str
    size: int | None = None
    modified: str | None = None
    fingerprint: str | None = None
    revision: str | None = None
    type: FileType
    content: ContentType | None = None
    mode: int | None = None
    uid: int | str | None = None
    gid: int | str | None = None
    atime: str | None = None
    ctime: str | None = None
    birthtime: str | None = None
    dev: int | None = None
    nlink: int | None = None
    blocks: int | None = None
    extra: dict[str, Any] = field(default_factory=dict)

    def __post_init__(self) -> None:
        # content is a FILE's rendering hint; a directory or symlink has
        # none. None on a FILE means "unknown", which is allowed.
        if self.type is not FileType.FILE and self.content is not None:
            raise ValueError(
                f"content must be None for {self.type.value}, "
                f"got {self.content.value}"
            )


@dataclass(frozen=True, slots=True)
class DirListing:
    """A directory's listing as a backend answers it, when one fetch
    proves more than the directory's own children.

    A backend's ``readdir`` answers a plain list of its children's stats,
    or this when the fetch says more: a day of messages that also lists
    its ``files/`` subdirectory, a board whose lists come with their
    cards. The dispatcher keeps every listing it is handed, so entering a
    seeded directory costs no second identical fetch.

    Args:
        entries (list[FileStat]): the listed directory's own children,
            each filled in as ``stat`` would fill it.
        seeds (Mapping[str, list[FileStat]]): descendant listings the
            same fetch proved, keyed by path relative to the listed
            directory (``files``, ``2026-01-05/Report__17``).
        partial (bool): the entries are a filtered or truncated view (a
            glob the backend narrowed, a fetch it did not finish), so
            they are kept as entries but not as the directory's listing.
            ``seeds`` stay full listings of the children it did report.
        window (bool): the fetch was capped (the newest N messages, the
            last N days), so the entries are everything to show but
            prove nothing absent: a child that drops out of the window
            has not been deleted. Kept as listings that evict nothing.
        version (str | None): the version the listing was read at, for
            a backend that declares a ``listing_version``; a ``fresh``
            mount checks it before serving the listing again.
    """

    entries: list[FileStat]
    seeds: Mapping[str, list[FileStat]] = field(default_factory=dict)
    partial: bool = False
    window: bool = False
    version: str | None = None


# Any value that survives a JSON round trip: what a decoded payload
# holds, what jq evaluates over, what an API field hands back. Recursive
# on purpose -- the alternative, `object`, also admits bytes and every
# other non-JSON value, so each use site has to isinstance its way back
# to the same set. Spelled as a string because a recursive alias needs
# a forward reference until the floor is 3.12 (PEP 695 `type`), so a
# union with it has to be quoted too: `Awaitable["JsonValue | X"]`.
JsonValue: TypeAlias = (
    "None | bool | int | float | str | list[JsonValue] | dict[str, JsonValue]"
)

JsonObject: TypeAlias = dict[str, JsonValue]


# One page request of a cursor-paginated endpoint: receives the cursor to
# resume from (None for the first page) and returns the decoded reply.
PageFetch: TypeAlias = Callable[[str | None], Awaitable[dict[str, Any]]]

ReadStreamFn: TypeAlias = Callable[..., AsyncIterator[bytes]]
# A "polymorphic" reader is the loose `read` contract head/tail/wc
# accept: a backend may hand back materialized bytes, an awaitable of
# bytes, or an async byte stream; ensure_stream normalizes downstream.
PolymorphicReadFn: TypeAlias = Callable[
    ...,
    bytes | AsyncIterator[bytes] | Awaitable[bytes | AsyncIterator[bytes]],
]
CopyFn: TypeAlias = Callable[..., Awaitable[None]]
MoveFn: TypeAlias = Callable[..., Awaitable[None]]
ReaddirFn: TypeAlias = Callable[..., Awaitable[list[str]]]
StatFn: TypeAlias = Callable[..., Awaitable["FileStat"]]


class FindFn(Protocol):
    """The file-or-directory enumeration native copy needs from a backend.

    A directory the walk may not open lands in ``unreadable`` and the
    walk goes on; without it the refusal propagates.
    """

    def __call__(
        self,
        path: "PathSpec",
        /,
        *,
        type: Literal["f", "d"],
        unreadable: list[str] | None = None,
    ) -> Awaitable[list[str]]: ...


@dataclass(frozen=True, slots=True)
class WalkProbe:
    """What proving a running command's ``.`` and ``..`` reads.

    The command tier reaches its backend past the dispatcher, so
    ``Mount.run_command`` binds the dispatcher's facts for it. The kernel walk
    (``follow_paths``) rewrites an operand to its link's target before
    the handler runs; ``follow`` is how that operand is still known for
    the one its dotted spelling names.

    Args:
        stat (StatFn): the dispatcher's stat, raising when nothing is there.
        follow (Callable[[str], str] | None): resolve a path through the
            namespace's links (open(2) semantics), None while it holds
            none.
    """

    stat: StatFn
    follow: Callable[[str], str] | None = None


class CapacityState(StrEnum):
    """How a mount's capacity relates to a df-style report.

    QUOTA: real total/used/available numbers are known (a real disk, a
    provider that exposes a storage quota, or a store's capacity).
    ELASTIC: the backend has no fixed size (object stores like S3 grow
    without a quota). NA: the backend has no filesystem-capacity concept
    (a message/table surface like Slack or Postgres). UNKNOWN: bounded but
    not cheaply measurable, or simply not reported yet. df renders real
    numbers for QUOTA and a literal ``-`` for the rest — never a
    fabricated total.
    """

    QUOTA = "quota"
    ELASTIC = "elastic"
    NA = "na"
    UNKNOWN = "unknown"


@dataclass(frozen=True, slots=True)
class CapacityResult:
    """One mount's capacity for df. All byte counts are None unless the
    state is QUOTA.

    Args:
        state (CapacityState): how to interpret the numbers.
        total (int | None): total bytes.
        used (int | None): used bytes.
        available (int | None): bytes available to the workspace user.
        inodes (int | None): total inodes.
        inodes_used (int | None): used inodes.
        inodes_free (int | None): free inodes.
    """

    state: CapacityState
    total: int | None = None
    used: int | None = None
    available: int | None = None
    inodes: int | None = None
    inodes_used: int | None = None
    inodes_free: int | None = None


@dataclass(frozen=True, slots=True)
class NativeCopy:
    copy: CopyFn
    find: FindFn
    dir_copy: CopyFn | None = None
    # Lets the per-entry policy path (--update/--backup, which cannot use a
    # whole-tree dir_copy) still materialize directories that hold no files.
    mkdir: CopyFn | None = None


@dataclass(frozen=True, slots=True)
class PrimitiveCopy:
    read: ReadStreamFn
    write: CopyFn
    mkdir: CopyFn
    readdir: ReaddirFn
    # A store-to-store copy between two mounts, tried before the bytes
    # move; EXDEV or ENOTSUP from it says the stores cannot.
    copy: CopyFn | None = None


CopyStrategy: TypeAlias = NativeCopy | PrimitiveCopy


@dataclass(frozen=True, slots=True)
class NativeMove:
    rename: MoveFn


@dataclass(frozen=True, slots=True)
class PrimitiveMove:
    read: ReadStreamFn
    write: MoveFn
    mkdir: MoveFn
    readdir: ReaddirFn
    unlink: MoveFn
    rmdir: MoveFn
    check_unlink: "CheckFn | None" = None
    copy: CopyFn | None = None


MoveStrategy: TypeAlias = NativeMove | PrimitiveMove


@dataclass(frozen=True, slots=True)
class SearchQuery:
    """A resource query and its backend-specific arguments.

    Args:
        query (str): the search text, interpreted by the resource.
        options (Mapping[str, JsonValue]): filters, limits, or namespaced
            integration options. The backend validates the keys it supports.
    """

    query: str
    options: Mapping[str, JsonValue] = field(default_factory=dict)


class Effect(StrEnum):
    """What a dispatchable VFS function does to the mount.

    READ returns content and METADATA an entry's metadata; neither
    changes the mount. WRITE changes a file's bytes, CREATE makes a name
    that must not exist yet, REMOVE drops a name, RENAME moves one with
    everything under it, COPY makes its ``dst`` hold what its path holds,
    and ATTR changes an entry's metadata. Every effect but READ and
    METADATA is a write: a read-only mount refuses the call and admission
    judges it as one. A COPY reads its path and writes only its ``dst``.
    """

    READ = "read"
    METADATA = "metadata"
    WRITE = "write"
    CREATE = "create"
    REMOVE = "remove"
    RENAME = "rename"
    COPY = "copy"
    ATTR = "attr"


class Target(StrEnum):
    """What kind of entry a dispatchable function's path names."""

    FILE = "file"
    DIR = "dir"
    LINK = "link"
    ANY = "any"


class VfsCall(NamedTuple):
    """What ``vfs_call`` declares for one function, and what a ``pre_vfs``
    / ``post_vfs`` method sees of the call.

    Args:
        name (str): the function's name (``read``, ``search``, ...).
        effect (Effect): what the call does to the mount.
        target (Target): the kind of entry its path names.
        creates (bool): a WRITE that makes a missing file, as open(2)
            with O_CREAT.
        subtree (bool): the call reaches everything below its paths, as
            a rename, a tree removal or a tree copy does.
    """

    name: str
    effect: Effect
    target: Target
    creates: bool
    subtree: bool = False


class MountMode(str, Enum):
    """What a mount lets commands do, a cumulative ladder.

    READ lists and reads. WRITE also creates, changes and deletes. EXEC
    also lets the interpreter commands (python3, js) run code: a script
    file named as their operand must sit on an EXEC mount, while inline
    code and -m need one somewhere in the workspace (imports are not
    checked by path). Shell scripts need no EXEC, since the shell checks
    each of their commands like a typed one; a ./script whose shebang
    names python3 reaches python3, which does check.
    """

    READ = "read"
    WRITE = "write"
    EXEC = "exec"


class MountBackend(StrEnum):
    """How a mount is exposed to the outside world.

    WORKSPACE is the default: the mount lives only inside mirage's own
    filesystem and is reached through the command surface, with nothing
    registered with the kernel. FUSE and FSKIT additionally expose it as a
    real mountpoint.

    FSKIT is macOS 15.4+ only and needs no kernel extension. It has no
    ``direct_io`` equivalent, so it serves correct reads only for mounts
    that set ``sizes_always_known``; ``mirage.fuse.backend`` warns at mount
    time about mounts whose size-unknown files will read as empty. Writes
    are also limited: appends and metadata ops persist, but the macFUSE
    FSKit shim flushes pages a file did not already have (a new file, or
    truncate-then-write) as NUL bytes, a limit pinned in
    ``integ/fuse/truth_fskit.json``.
    There is deliberately no ``auto``: auto-selecting FSKIT would silently
    degrade every API-backed mount.

    NFS mounts through the operating system's own NFS client, so nothing
    is installed: mirage serves NFSv3 on a local port and runs the system
    ``mount``. Linux and macOS; Linux needs root to mount. It is read-only
    for now, and like FSKIT it reads only as far as the size a file
    reports, so it serves mounts that set ``sizes_always_known``.
    """

    WORKSPACE = "workspace"
    FUSE = "fuse"
    FSKIT = "fskit"
    NFS = "nfs"


# Backends that register a real mountpoint with the kernel.
KERNEL_BACKENDS: frozenset[MountBackend] = frozenset(
    {MountBackend.FUSE, MountBackend.FSKIT, MountBackend.NFS}
)


class WritePolicy(str, Enum):
    """Whether a mount's writes carry the version they were based on.

    UNCONDITIONAL replacements use last-write-wins. Shared rewrites that
    observed a missing file require atomic create-only under either policy.
    CONDITIONAL writes send the version the mount last saw for the path
    (the backend's native precondition, If-Match on the S3 family), so a
    write based on a stale read is refused instead of overwriting the newer
    bytes. STAGED holds what a unit (one command, one tool call) writes
    into the mount's files until it ends, then lands it all together,
    checked as CONDITIONAL checks a write; names and folders still change
    at once.
    """

    UNCONDITIONAL = "unconditional"
    CONDITIONAL = "conditional"
    STAGED = "staged"


class ReadPolicy(str, Enum):
    """How a mount decides whether cached bytes may be served.

    FRESH revalidates against the backend's content token before serving
    a cached copy; BOUNDED serves without revalidating, within the
    staleness bound the mount declares.

    PINNED names the content a commit's fingerprint records. There is no
    version layer to pin to, so a mount declaring it is refused at mount
    time rather than quietly degraded to head: the vocabulary is
    published, so someone will type it, and an informative refusal costs
    one branch over a generic invalid-value error.
    """

    FRESH = "fresh"
    BOUNDED = "bounded"
    PINNED = "pinned"


class ListingVersion(StrEnum):
    """What a backend's cached listings can be checked against under fresh.

    NONE: nothing, so a listing the running command did not write itself
    is listed again. MOUNT: one version covers every listing of the mount,
    and a stat of the mount root answers it. FOLDER: each listing carries
    its own folder's version, and a stat of that folder answers it. The
    stored version and the stat's fingerprint must be the same kind of
    token, since the gate compares them with ``==``.
    """

    NONE = "none"
    MOUNT = "mount"
    FOLDER = "folder"


# Maximum lifetime in seconds for cached bodies and listings.
DEFAULT_READ_TTL: int = 600


@dataclass(frozen=True, slots=True)
class ReadSpec:
    """One mount's read policy and the bound that goes with it.

    The bound is set under FRESH too, so every cache entry carries one.
    Two workspaces sharing one Redis cache under different policies would
    otherwise write entries the other refuses to serve, and bounce them
    between cold reads indefinitely.

    It is stamped when the entry is written and enforced by the store, so
    the bound that applies is the writing mount's, not the reading
    mount's. Those are the same mount inside one workspace; they differ
    across a shared cache, a lowered ``ttl`` and a restored snapshot, and
    there the older bound stands until the entry expires. Making the
    reader authoritative needs a write timestamp every store can read
    back, which redis does not keep.
    """

    policy: ReadPolicy = ReadPolicy.BOUNDED
    ttl: int = DEFAULT_READ_TTL


DEFAULT_READ_SPEC = ReadSpec()


@dataclass(frozen=True, slots=True)
class CacheFacts:
    """What the cache write path needs to know about a path's mount.

    Answered per path against the mount table pinned at command start,
    so a fill that lands after the command is stamped with the bound of
    the mount that produced the bytes rather than whatever holds the
    prefix by then. ``cacheable`` is read first and short-circuits, so
    ``ttl`` is never consulted for a path that is not being cached.
    ``keeps_versions`` is whether the mount's writes are conditional, so a line
    keeps a path's version even where it keeps no bytes.
    """

    cacheable: bool
    ttl: int
    keeps_versions: bool = False


MOUNT_MODE_RANK: dict[MountMode, int] = {
    MountMode.READ: 1,
    MountMode.WRITE: 2,
    MountMode.EXEC: 3,
}


def weaker_mode(a: MountMode, b: MountMode) -> MountMode:
    """The weaker of two mount modes on the READ < WRITE < EXEC lattice.

    Args:
        a (MountMode): first mode.
        b (MountMode): second mode.
    """
    return a if MOUNT_MODE_RANK[a] <= MOUNT_MODE_RANK[b] else b


@dataclass(frozen=True, slots=True)
class HiddenPaths:
    """What the dispatcher treats as nonexistent for one session.

    A sibling of ``SessionState.mount_modes``: per-session narrowing that
    the entry points enforce, None-on-the-session means unrestricted. Hiding
    is "does not exist", never "forbidden" — matching paths answer
    ENOENT and drop out of listings, which is what makes a hide the way
    a profile keeps a session away from a mount: naming mounts only
    narrows their modes, and a refusal would hand back the name.

    Args:
        paths (tuple[str, ...]): exact virtual paths. Hiding a path
            hides its whole subtree (a name you cannot see cannot be a
            parent you traverse), so a mount root entry hides the
            mount.
        patterns (tuple[str, ...]): globs. A pattern with no ``/``
            matches any single name component anywhere; a pattern
            containing ``/`` is anchored to the full virtual path, with
            ``*`` crossing slashes exactly as GNU ``find -path`` does.
    """

    paths: tuple[str, ...] = ()
    patterns: tuple[str, ...] = ()


@dataclass(frozen=True, slots=True)
class ShowEntry:
    """One ``show`` entry of a profile's path axis, compiled.

    Args:
        path (str): the entry as written: an exact subtree or an
            anchored pattern, always absolute. A slashless name pattern
            is refused at validation, because a show anchors to a place
            and a name pattern names none.
        mode (MountMode | None): the mode the entry states for its
            subtree; None for a list-form entry, which inherits the
            mount's.
    """

    path: str
    mode: MountMode | None = None


@dataclass(frozen=True, slots=True)
class ShownPaths:
    """The ``show`` half of one session's path axis.

    A sibling of ``HiddenPaths``: per-session state the entry points read,
    None-on-the-session means the document states no show. An entry
    does two things, each on the one anchor-depth rule: it re-opens a
    subtree inside a hidden region when its anchor is deeper than the
    hide's, and it states the mode in force below its anchor when it
    carries one.

    Args:
        entries (tuple[ShowEntry, ...]): the entries, in document
            order.
    """

    entries: tuple[ShowEntry, ...] = ()


@dataclass(frozen=True, slots=True)
class HiddenVars:
    """What the session view treats as unset for one session.

    Enforced where env leaves the session: ``get`` misses, ``snapshot``
    omits, expansion sees unset. Field names differ from
    ``HiddenPaths`` on purpose — the planes' matching semantics differ,
    so the specs are not interchangeable.

    Args:
        names (tuple[str, ...]): exact variable names.
        patterns (tuple[str, ...]): globs over names (``AWS_*``).
    """

    names: tuple[str, ...] = ()
    patterns: tuple[str, ...] = ()


ProcessScope = Literal["session", "workspace"]


@dataclass(frozen=True, slots=True)
class Visibility:
    """What exists for one session, compiled once from its profile.

    The one answer to "is this here?" for everything a session touches:
    paths (hides, re-opened by deeper shows), variables and processes.
    The views filter what they list through it and the op
    boundary answers a hidden path as absent from it; nothing else asks
    the profile what exists. The default hides nothing.

    Args:
        paths (HiddenPaths | None): the hidden paths, None for none.
        shown (ShownPaths | None): the show entries, which re-open a
            hidden subtree and state a subtree's mode.
        vars (HiddenVars | None): the hidden variable names.
        processes (ProcessScope): whose processes the session sees.
    """

    paths: HiddenPaths | None = None
    shown: ShownPaths | None = None
    vars: HiddenVars | None = None
    processes: ProcessScope = "session"


DEFAULT_VISIBILITY = Visibility()


MOUNT_MODE_ALIASES: dict[str, MountMode] = {
    "r": MountMode.READ,
    "rw": MountMode.WRITE,
    "rwx": MountMode.EXEC,
}


def parse_mount_mode(value: MountMode | str) -> MountMode:
    """Coerce a mount mode, accepting cumulative filesystem aliases.

    The mode ladder is cumulative (exec implies write implies read),
    so only the cumulative spellings ``r``, ``rw``, ``rwx`` alias the
    modes; bit-style forms like ``w`` or ``x`` are rejected.

    Args:
        value (MountMode | str): a mode name ("read", "write", "exec")
            or its filesystem alias ("r", "rw", "rwx").
    """
    if isinstance(value, MountMode):
        return value
    alias = MOUNT_MODE_ALIASES.get(value)
    return alias if alias is not None else MountMode(value)


class OnExceed(str, Enum):
    ERROR = "error"
    TRUNCATE = "truncate"


def _prefer_error(values: Iterable["OnExceed"]) -> "OnExceed":
    return (
        OnExceed.ERROR
        if any(v is OnExceed.ERROR for v in values)
        else OnExceed.TRUNCATE
    )


def _min_bound(values: Iterable[int | None]) -> int | None:
    bounds = [v for v in values if v is not None]
    return min(bounds) if bounds else None


def _tightest_walk(values: Iterable[int | None]) -> int | None:
    present = [v for v in values if v is not None]
    caps = [v for v in present if v >= 0]
    return min(caps) if caps else (-1 if present else None)


def _every_pattern(
    values: Iterable[tuple[str, ...] | None],
) -> tuple[str, ...] | None:
    present = [v for v in values if v is not None]
    if not present:
        return None
    return tuple(dict.fromkeys(glob for globs in present for glob in globs))


class Limit(BaseModel):
    """A bound on a result: the policy layer's limit arm and the shape
    every cap config parses into.

    Carries its fields inline (the Deny precedent: an action is its
    payload). ``kind`` is the wire discriminant; ``aggr`` is the
    composition law (AND to the tightest per bound, ANY on error mode)
    and ``layered`` the resolution law (each field from the most
    specific layer that sets it). ``walk_limit`` caps the entries one
    walk lists on a mount, -1 for no cap. ``exclude`` names the files a
    recursive grep or rg leaves unread: shell patterns matched against a
    file's name, as grep's ``--exclude`` matches the files it finds below
    a folder.
    """

    kind: ClassVar[str] = "limit"

    model_config = ConfigDict(extra="forbid")

    max_bytes: Annotated[NonNegativeInt | None, Aggr(_min_bound)] = None
    max_lines: Annotated[NonNegativeInt | None, Aggr(_min_bound)] = None
    timeout_seconds: Annotated[
        NonNegativeFloat | None,
        Field(allow_inf_nan=False),
        Aggr(_min_positive),
    ] = None
    walk_limit: Annotated[int | None, Field(ge=-1), Aggr(_tightest_walk)] = (
        None
    )
    exclude: Annotated[tuple[str, ...] | None, Aggr(_every_pattern)] = None
    on_exceed: Annotated[OnExceed, Aggr(_prefer_error)] = OnExceed.TRUNCATE

    @classmethod
    def aggr(
        cls,
        limits: "Iterable[Limit | None]",
    ) -> "Limit | None":
        """Aggregate several limits using each field's declared rule.

        Every field carries an Aggr(rule) in its annotation; this applies
        that rule to the field's values across the present limits. Returns
        None when nothing is configured. Used wherever bounds stack
        (policy composition, cross-mount fan-out, layered configs).

        Args:
            limits (Iterable[Limit | None]): limits to merge.
        """
        present = [s for s in limits if s is not None]
        if not present:
            return None
        kwargs: dict[str, Any] = {}
        for name, info in cls.model_fields.items():
            if not any(name in s.model_fields_set for s in present):
                continue
            rule = next(
                (m for m in info.metadata if isinstance(m, Aggr)), None
            )
            values = [getattr(s, name) for s in present]
            kwargs[name] = (
                rule.reduce(values) if rule is not None else values[0]
            )
        return cls(**kwargs)

    @classmethod
    def layered(cls, limits: "Iterable[Limit | None]") -> "Limit | None":
        """Each field from the first limit that names it, most specific
        first: a layer naming one bound inherits the others from the
        layers below it, and one naming a bound as None lifts it. Returns
        None when nothing is configured.

        Args:
            limits (Iterable[Limit | None]): layers, most specific first.
        """
        present = [s for s in limits if s is not None]
        if not present:
            return None
        kwargs: dict[str, Any] = {}
        for name in cls.model_fields:
            for layer in present:
                if name in layer.model_fields_set:
                    kwargs[name] = getattr(layer, name)
                    break
        return cls(**kwargs)


class Ceilings(BaseModel):
    """The most any workspace a host serves may set, which no config,
    profile document or snapshot passes: a value past a ceiling, or one
    that lifts its bound, holds at the ceiling. None leaves that bound to
    the workspace.

    Args:
        max_memory (int | None): the most bytes a workspace's
            ``max_memory`` reaches.
        max_processes (int | None): the most a session's
            ``processes.max`` reaches.
        max_line_seconds (float | None): the most seconds a line's
            ``@line`` ``timeout_seconds`` reaches.
    """

    model_config = ConfigDict(extra="forbid", frozen=True)

    max_memory: PositiveInt | None = None
    max_env: PositiveInt | None = None
    max_processes: PositiveInt | None = None
    max_line_seconds: Annotated[
        PositiveFloat | None, Field(allow_inf_nan=False)
    ] = None


_Bound = TypeVar("_Bound", int, float)


def under_ceiling(
    value: _Bound | None, ceiling: _Bound | None
) -> _Bound | None:
    """A bound held to its ceiling: the lower of the two, the ceiling for
    a bound that is lifted (None), the bound itself under no ceiling.

    Args:
        value (int | float | None): the bound a workspace set, None for
            none.
        ceiling (int | float | None): the host's ceiling, None for none.
    """
    if ceiling is None:
        return value
    return ceiling if value is None else min(value, ceiling)


@dataclass(frozen=True, slots=True)
class Producer:
    """Provenance of a result: who produced it, and where.

    Rides the IO envelope from the dispatch site to the workspace
    boundary; merge keeps the rightmost producer, so this names the
    last command that ran, not every byte of a list. Post-layer policies
    (output caps today; budgets and attribution later) read it as
    context. Facts only: no policy reads a decision off the
    envelope; the one a chain hands down is written beside it as
    ``IOResult.decision`` after the last method has spoken.

    Args:
        command (str): the producing command's name.
        prefixes (tuple[str, ...]): mount prefixes the command spanned.
        declared (Limit | None): the bound the command's own
            registration declared, when the dispatch site knows it
            (e.g. a CLI leaf); None for commands with no declaration.
        native (bool): a native program a runtime runs produced it,
            writing as it goes, so a redirect writes it as it arrives.
        machine (MachineName | None): the machine whose program produced
            it, one Mirage handed a command of its own to included; a
            redirect lands it there and never on another machine. None
            for output Mirage produced.
    """

    command: str
    prefixes: tuple[str, ...] = ()
    declared: Limit | None = None
    native: bool = False
    machine: MachineName | None = None


PolicyDecisionKind = Literal["deny", "pending", "failed"]

# What the kernel walk answers for a path it cannot resolve at all: the
# empty name (POSIX never resolves a null pathname) or a symlink loop.
WalkErrno = Literal["ENOENT", "ELOOP", "ENOTDIR"]


@dataclass(frozen=True, slots=True)
class Matched:
    """What fired in a profile rule: the subcommand path and the options
    of the tree node whose leaf decided the line, and the operand and
    value keys on the way to that leaf.

    Args:
        command (tuple[str, ...]): the command name and its canonical
            subcommands, as the pattern names them.
        flags (tuple[str, ...]): the options the pattern names, by
            canonical spelling; empty when it names none.
        keys (tuple[str, ...]): the operand and value keys the tree
            names on the way to the leaf, as written (``secret*``);
            empty when it names none.
    """

    command: tuple[str, ...]
    flags: tuple[str, ...] = ()
    keys: tuple[str, ...] = ()


@dataclass(frozen=True, slots=True)
class PolicyDecision:
    """Why a line did not run, for the caller that reads the result.

    stderr keeps bash's voice (``<cmd>: Permission denied``), which
    says nothing about who refused or why; this record carries that
    beside the envelope, so a host or an agent adapter can show the
    reason without the shell having to. None on every run that was
    not refused, and absent on the 127 ``command not found`` row,
    which must not reveal that the word names anything.

    Args:
        kind (PolicyDecisionKind): ``deny`` for a policy's refusal, ``pending``
            for an ask the host has not answered, ``failed`` for a
            policy that raised and so refused by default.
        reason (str): the policy's own words, or the ask's.
        policy (str): the class name of the policy that spoke; empty
            for an ask, which belongs to the host rather than a policy.
        ask_id (str | None): the approval id to quote, for ``pending``.
        matched (Matched | None): what fired in the profile rule that
            refused, for ``deny``; None for any other refusal.
    """

    kind: PolicyDecisionKind
    reason: str
    policy: str = ""
    ask_id: str | None = None
    matched: Matched | None = None


class VFSName(StrEnum):
    DISK = "disk"
    S3 = "s3"
    RAM = "ram"
    GITHUB = "github"
    WANDB = "wandb"
    LINEAR = "linear"
    GCAL = "gcal"
    GDOCS = "gdocs"
    GSHEETS = "gsheets"
    GSLIDES = "gslides"
    GDRIVE = "gdrive"
    SLACK = "slack"
    DISCORD = "discord"
    GMAIL = "gmail"
    TRELLO = "trello"
    MONGODB = "mongodb"
    GRIDFS = "gridfs"
    POSTGRES = "postgres"
    NOTION = "notion"
    LANGFUSE = "langfuse"
    JAEGER = "jaeger"
    MCP = "mcp"
    SSH = "ssh"
    MACHINE = "machine"
    REDIS = "redis"
    SQL = "sql"
    GCS = "gcs"
    OCI = "oci"
    R2 = "r2"
    SUPABASE = "supabase"
    MINIO = "minio"
    CEPH = "ceph"
    SEAWEEDFS = "seaweedfs"
    WASABI = "wasabi"
    BACKBLAZE = "backblaze"
    DIGITALOCEAN = "digitalocean"
    TENCENT = "tencent"
    ALIYUN = "aliyun"
    SCALEWAY = "scaleway"
    QINGSTOR = "qingstor"
    EMAIL = "email"
    DIFY = "dify"
    MEM0 = "mem0"
    CHROMA = "chroma"
    DATABRICKS_VOLUME = "databricks_volume"
    TIDB_FILESYSTEM = "tidb_filesystem"
    HF_BUCKETS = "hf_buckets"
    HF_DATASETS = "hf_datasets"
    HF_MODELS = "hf_models"
    HF_SPACES = "hf_spaces"
    NEXTCLOUD = "nextcloud"
    LANCEDB = "lancedb"
    ONEDRIVE = "onedrive"
    ONENOTE = "onenote"
    OUTLOOK = "outlook"
    DROPBOX = "dropbox"
    QDRANT = "qdrant"
    SHAREPOINT = "sharepoint"
    BOX = "box"
    AIRTABLE = "airtable"


@dataclass(frozen=True, init=False)
class PathSpec:
    virtual: str
    directory: str
    vfs_path: str
    raw_path: str
    pattern: str | None = None
    resolved: bool = True
    # Absolute spelling before dot normalization; excluded from identity.
    dotted: str | None = field(default=None, compare=False)
    # What the kernel walk already answered for an operand it cannot
    # resolve at all, known before the command runs: ENOENT for the
    # empty name, whose `virtual` reads as the working directory, and
    # ELOOP for one a symlink loop stands in, which `follow_paths`
    # leaves unrewritten. Every op that reaches it refuses
    # (`walk_refusal`), so each command words the refusal as its own.
    # Out of equality, like `dotted`.
    walk_error: WalkErrno | None = field(default=None, compare=False)

    def __init__(
        self,
        virtual: str,
        directory: str,
        vfs_path: str,
        pattern: str | None = None,
        resolved: bool = True,
        raw_path: str | None = None,
        dotted: str | None = None,
        walk_error: WalkErrno | None = None,
    ) -> None:
        """Create a path whose stored spelling is always concrete.

        Args:
            virtual (str): Absolute path in the workspace.
            directory (str): Directory containing the path.
            vfs_path (str): Path relative to the mounted VFS.
            pattern (str | None): Unresolved glob pattern.
            resolved (bool): Whether glob resolution is complete.
            raw_path (str | None): Spelling supplied by the user; defaults
                to ``virtual`` only at the construction boundary.
            dotted (str | None): The absolute spelling a dot walk proves,
                from ``dotted_spelling``.
            walk_error (WalkErrno | None): The walk's verdict on an
                operand it cannot resolve, None when it can.
        """
        object.__setattr__(self, "virtual", virtual)
        object.__setattr__(self, "directory", directory)
        object.__setattr__(self, "vfs_path", vfs_path)
        object.__setattr__(self, "pattern", pattern)
        object.__setattr__(self, "resolved", resolved)
        object.__setattr__(
            self, "raw_path", virtual if raw_path is None else raw_path
        )
        object.__setattr__(self, "dotted", dotted)
        object.__setattr__(self, "walk_error", walk_error)

    @property
    def mount_path(self) -> str:
        """Mount-relative path with a leading slash.

        Pure formatting of ``vfs_path`` ("" -> "/", "sub/x" ->
        "/sub/x"); used for byte-accounting keys and path arithmetic that
        work in slash-framed mount-relative space.
        """
        return "/" + self.vfs_path

    @property
    def dir(self) -> "PathSpec":
        """Directory PathSpec, carrying pattern for readdir filtering."""
        # The directory's vfs_path is its virtual form with this
        # path's mount prefix removed; the prefix length is recovered from
        # the (virtual, vfs_path) pair. Idempotent for specs that are
        # already directories.
        cut = len(self.virtual.rstrip("/")) - len(self.vfs_path)
        return PathSpec(
            virtual=self.directory,
            directory=self.directory,
            pattern=self.pattern,
            resolved=False,
            vfs_path=self.directory[cut:].strip("/"),
        )

    def child(self, name: str) -> str:
        return self.virtual.rstrip("/") + "/" + name

    def join(self, *parts: str) -> "PathSpec":
        """Join components for workspace dispatch, preserving the unproven walk.

        Args:
            parts (str): Components; an absolute component resets the base.
        """
        word = posixpath.join(*parts) if parts else ""
        path = PathSpec.from_str_path(word or ".", cwd=self)
        return replace(path, raw_path=path.dotted or path.virtual)

    @property
    def parent(self) -> "PathSpec":
        """Lexical parent with its spelled ancestors, for workspace dispatch."""
        return PathSpec.from_str_path(
            posixpath.dirname((self.dotted or self.virtual).rstrip("/"))
            or "/",
            cwd="/",
        )

    @staticmethod
    def from_str_path(
        path: "str | PathSpec",
        vfs_path: str | None = None,
        *,
        cwd: "str | PathSpec | None" = None,
    ) -> "PathSpec":
        """Wrap a resolved path, or resolve a supplied spelling against cwd.

        Args:
            path (str | PathSpec): Path string or an existing spec to retain.
            vfs_path (str | None): Explicit backend key; defaults to the
                virtual path without surrounding slashes for strings.
            cwd (str | PathSpec | None): When supplied, resolve relative
                strings and retain spelling, dotted walks and inherited
                errors. Omit for an already resolved virtual path.
        """
        if isinstance(path, PathSpec):
            return (
                path if vfs_path is None else replace(path, vfs_path=vfs_path)
            )
        base = (
            (cwd.dotted or cwd.virtual) if isinstance(cwd, PathSpec) else cwd
        )
        virtual = resolve_path(path, base) if base is not None else path
        dotted = None
        walk_error: WalkErrno | None = None
        if base is not None:
            dotted = (
                dotted_spelling(posixpath.join(base, path))
                if isinstance(cwd, PathSpec) and cwd.dotted
                else dotted_spelling(path, base)
            )
            if path == "":
                walk_error = "ENOENT"
            elif isinstance(cwd, PathSpec) and not path.startswith("/"):
                walk_error = cwd.walk_error
        return PathSpec(
            virtual=virtual,
            directory=virtual[: virtual.rfind("/") + 1] or "/",
            vfs_path=virtual.strip("/") if vfs_path is None else vfs_path,
            raw_path=path,
            dotted=dotted,
            walk_error=walk_error,
        )


CheckFn: TypeAlias = Callable[[PathSpec], None]


def word_text(word: "str | PathSpec") -> str:
    """Shell-text form of an argv word.

    Text words pass through; paths render as spelled (``raw_path``).
    Use wherever a word re-enters string space (env values, function
    args, the argv text view). Mount I/O keeps using ``virtual``.

    Args:
        word (str | PathSpec): text argument or path.
    """
    if isinstance(word, PathSpec):
        return word.raw_path
    return word


class SearchSyntax(StrEnum):
    RIPGREP = "ripgrep"  # rg regex
    RIPGREP_FIXED = "ripgrep-fixed"  # rg -F
    GREP_BASIC = "grep-basic"  # grep or grep -G
    GREP_EXTENDED = "grep-extended"  # grep -E
    GREP_FIXED = "grep-fixed"  # grep -F


class SearchMode(StrEnum):
    INSENSITIVE = (
        "insensitive"  # Ignore case after resolving -i and smart case.
    )
    WORD = "word"  # Match whole words.
    LINE = "line"  # Match a whole record.
    MULTILINE = "multiline"  # Allow matches across records.
    DOTALL = "dotall"  # Let dot match newlines in multiline mode.
    BYTES = "bytes"  # Use byte-oriented matching rules.
    CRLF = "crlf"  # Recognize CRLF record boundaries.
    NUL_RECORDS = "nul-records"  # Separate records with NUL.
    TEXT = "text"  # Search binary input as text.
    BINARY = "binary"  # Apply rg's explicit --binary policy.
    SKIP_BINARY = "skip-binary"  # Apply grep's binary-without-match policy.
    NO_BOM = "no-bom"  # Disable rg's automatic BOM handling.


@dataclass(frozen=True, slots=True)
class FileSearchQuery:
    """What to search for and which files are eligible.

    When available, ``patterns`` contains the original arguments in order.
    ``syntax`` and ``modes`` describe how to match them. All three are None
    when withheld. An empty modes tuple means the syntax defaults.

    A literal index can decline when ``texts`` is empty; an empty answer
    then reads the files, as a decline does. Keep ignore files
    and repository markers. Mirage verifies each candidate.

    Look for any of the literal strings in ``texts``. Pass paths relative
    to the search scope to the file and directory checks. False lets the
    mount skip the file or the entire subtree. ``max_filesize`` limits
    regular files by size in bytes. None means no size limit.
    """

    texts: tuple[str, ...]
    whole_word: bool
    ignore_case: bool
    should_search_file: Callable[[str], bool] = field(
        default=lambda _key: True
    )
    should_enter_directory: Callable[[str], bool] = field(
        default=lambda _key: True
    )
    max_filesize: int | None = None
    patterns: tuple[str, ...] | None = None
    syntax: SearchSyntax | None = None
    modes: tuple[SearchMode, ...] | None = None

    def __post_init__(self) -> None:
        if not _valid_originals(self):
            raise ValueError("Supply patterns, syntax and modes together")


def _valid_originals(query: FileSearchQuery) -> bool:
    if query.patterns is query.syntax is query.modes is None:
        return True
    return (
        isinstance(query.patterns, tuple)
        and bool(query.patterns)
        and all(isinstance(pattern, str) for pattern in query.patterns)
        and isinstance(query.syntax, SearchSyntax)
        and isinstance(query.modes, tuple)
        and all(isinstance(mode, SearchMode) for mode in query.modes)
        and query.modes == tuple(sorted(set(query.modes)))
    )


def _file_search_query_arg(value: FileSearchQuery | None) -> FileSearchQuery:
    if not isinstance(value, FileSearchQuery):
        raise TypeError("search_files() needs a FileSearchQuery")
    return value


@dataclass(frozen=True, slots=True)
class FileEntry:
    """A candidate returned by a mount's search.

    Args:
        path (PathSpec): mounted path of a regular file under the scope
            or a parent directory with a stat row and no content.
        stat (FileStat | None): metadata as the file's stat would return it.
        content (bytes | None): complete stored bytes, including empty files.
    """

    path: PathSpec
    stat: FileStat | None = None
    content: bytes | None = None


@dataclass(frozen=True, slots=True)
class FileRead:
    """One regular file answered by a batch read.

    Args:
        path (PathSpec): one of the requested paths.
        data (bytes): the requested lines, or the complete file by default.
        stat (FileStat | None): metadata for the complete file.
    """

    path: PathSpec
    data: bytes
    stat: FileStat | None = None


class FileChangeKind(StrEnum):
    """Kind of an externally observed file change.

    Shared vocabulary of the events feature; the public surface
    (``Workspace.events`` / ``notify``) and the event machinery both
    carry it, so it lives here as a leaf type next to ``PathSpec``.

    Values:
        CREATE: path appeared since the previous checkpoint.
        UPDATE: path content or metadata changed.
        DELETE: path disappeared.
        MOVE: path was renamed; reserved for sources that can express
            it, poll-diff sources emit DELETE + CREATE instead.
        UNKNOWN: precision was lost (queue overflow, checkpoint reset);
            everything under the path must be re-inventoried.
    """

    CREATE = "create"
    UPDATE = "update"
    DELETE = "delete"
    MOVE = "move"
    UNKNOWN = "unknown"


@dataclass(frozen=True, slots=True)
class FileMetadata:
    """Post-change metadata a change source can attach to an event.

    Every field is optional: producers fill only what their signal
    honestly carries (a payload that describes the file knows
    fingerprint/size/modified; a ping knows none). Growth point for future
    backend facts (owner, inode) as sources that can supply them
    appear.

    Args:
        fingerprint (str | None): Content fingerprint after the change
            (same concept as ``FileStat.fingerprint``: ETag/rev, or the
            mtime|size composite), so consumers can skip no-op
            reprocessing.
        size (int | None): Content size in bytes after the change.
        modified (str | None): Last-modified stamp after the change.
    """

    fingerprint: str | None = None
    size: int | None = None
    modified: str | None = None


@dataclass(frozen=True, slots=True)
class FileEvent:
    """One externally observed change to a mounted file path.

    Level-triggered: an event tells the consumer *what is dirty*, not
    every intermediate edit. Consumers read current content through the
    workspace after receiving an event; the event runtime guarantees
    caches were invalidated before delivery, so that read is fresh.

    Args:
        kind (FileChangeKind): What happened to the path.
        path (PathSpec): Virtual path of the changed entry.
        timestamp (datetime): UTC time the change was observed (not
            when it happened; webhook lag and poll cadence sit in
            between).
        previous_path (PathSpec | None): Prior path for MOVE events.
        metadata (FileMetadata | None): Post-change metadata when the
            source carries it; None otherwise.
    """

    kind: FileChangeKind
    path: PathSpec
    timestamp: datetime
    previous_path: PathSpec | None = None
    metadata: FileMetadata | None = None


@dataclass(frozen=True, slots=True)
class Delta:
    """Result of one checkpointed delta pull.

    Args:
        changes (tuple[FileEvent, ...]): Changes since the given
            checkpoint; empty on a baseline pull.
        checkpoint (str | None): Opaque serialized state to pass to the
            next pull.
    """

    changes: tuple[FileEvent, ...]
    checkpoint: str | None


class OverflowPolicy(StrEnum):
    """Behaviour of an event queue when pending changes exceed its cap.

    Values:
        COLLAPSE: drop all pending entries and replace them with one
            UNKNOWN change at the event root (default; level-triggered
            "rescan" semantics).
        DROP_OLDEST: evict the oldest pending entry.
        ERROR: surface QueueOverflowError to the consumer iterator.
    """

    COLLAPSE = "collapse"
    DROP_OLDEST = "drop_oldest"
    ERROR = "error"


class DriftPolicy(StrEnum):
    """Behaviour when a remote VFS's live fingerprint differs from
    the value recorded at snapshot time.

    Values:
        STRICT: raise ContentDriftError on mismatch (default).
        OFF: skip drift checks entirely.
    """

    STRICT = "strict"
    OFF = "off"
