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

from collections.abc import AsyncIterator, Awaitable, Callable, Mapping
from dataclasses import dataclass, field
from typing import Any, Literal, Protocol, TypeVar, overload, runtime_checkable

from mirage.io.types import ByteSource, IOResult
from mirage.shell.variable import ShellValue, VarAttr
from mirage.types import (
    FileStat,
    Limit,
    MetadataFields,
    MountMode,
    PathSpec,
    Visibility,
)

T = TypeVar("T")


class WalkRows(dict[str, FileStat]):
    """A walk's filtered rows, or just names when each stat needs dispatch.

    Args:
        rows (dict[str, FileStat]): complete child stats keyed by name.
        current (Callable): whether the original policies still apply.
        names (list[str] | None): names from a listing without usable stats.
    """

    def __init__(
        self,
        rows: dict[str, FileStat],
        current: Callable[[], Awaitable[bool]],
        names: list[str] | None = None,
    ) -> None:
        super().__init__(rows)
        self.current = current
        self.names = names


@dataclass(frozen=True, slots=True)
class _WalkMetadata:
    """The fields a built-in walk can observe at this path."""

    path: PathSpec
    fields: MetadataFields


@dataclass(frozen=True, slots=True)
class _DirectoryReadDepth:
    """A built-in walk's advice, bound to its dispatch path."""

    path: PathSpec
    depth: int


# Stat one virtual path through the workspace rather than one backend, so
# a path under another mount still answers; None when nothing is there.
# What a traversal command asks about its own start point, which decides
# whether a walk is possible at all.
StatPath = Callable[[str | PathSpec], Awaitable["FileStat | None"]]
# readdir one virtual path through the workspace rather than one backend.
# What a walker whose output is a single document (tree) reads once it
# reaches a mount boundary, since the subtree below it lives in another
# VFS that the walker's own client cannot open.
ReaddirPath = Callable[[str], Awaitable[list[str]]]
# The mount prefix serving a virtual path. A mount boundary is a
# filesystem boundary, which is where git stops looking for a repository
# (GIT_DISCOVERY_ACROSS_FILESYSTEM); crossing it would probe an
# unrelated backend.
MountRoot = Callable[[str], str]
# The mount roots strictly under a virtual path, in prefix order,
# without their trailing slash.
MountDescendants = Callable[[str], list[str]]
# Whether a virtual path IS a mount's root, rather than a directory the
# backend holds.
MountIsRoot = Callable[[str], bool]
# lstat for one path: the link's own stat, None when not a link.
LinkStat = Callable[[str], "FileStat | None"]
# Links at any depth under a directory, as (absolute virtual path, the
# link's own stat), for walkers.
LinkSubtree = Callable[[str], list[tuple[str, FileStat]]]
# Fully resolve a path through the link table (open(2) semantics).
LinkResolve = Callable[[str], str]
# Whether a virtual path names anything, resolved through the workspace
# rather than one backend, so a link across mounts answers correctly.
LinkExists = Callable[[str], Awaitable[bool]]
# The stat of what a link points at, None when it dangles or loops.
LinkTargetStat = Callable[[str | PathSpec], Awaitable["FileStat | None"]]
# The pathname resolution a command line gives its operands: every link
# above an operand's final name followed, and the final name too where
# the command follows it. A glob's matches take it as typed words would.
FollowOperands = Callable[
    [list["str | PathSpec"]], Awaitable[list["str | PathSpec"]]
]
# Child names the namespace owes a directory: nested mounts AND links,
# session-filtered. A nested mount is invisible to the parent mount's
# backend and a link is invisible to every backend, so a listing command
# is handed the names from above, the same names the ops surface merges
# into its own readdir.
ChildMounts = Callable[[str], list[str]]
# One session variable's value, None when unset. Sync: expansion-grade
# reads must stay dict lookups.
EnvGet = Callable[[str], "str | None"]
# A process-view copy of the whole environment.
EnvSnapshot = Callable[[], dict[str, str]]
# Write one variable through the session plane (readonly and hidden names
# refused).
# General over variable shapes: a string stores a scalar, a ShellArray
# stores a whole array, and the session view keeps the two storages exclusive.
# Writers with richer mechanics (subscripts, appends, holes) compute the
# resulting value on a copy and hand it here, so a denial never leaves a
# half-applied write. A Protocol rather than a Callable alias so the
# optional keyword is part of the type: `follow_ref` is how `declare -n`
# and `unset -n` reach the reference's own record.


class EnvSet(Protocol):
    """Store one variable through the session plane; ``assigned`` names
    the elements an array write assigns, and ``added`` is an integer
    ``+=``'s text, which they evaluate after their held one."""

    def __call__(
        self,
        name: str,
        value: ShellValue,
        follow_ref: bool = True,
        *,
        assigned: frozenset[int | str] | None = None,
        added: str | None = None,
    ) -> Awaitable[None]: ...


class EnvUnset(Protocol):
    """Drop one variable through the session plane; a missing name is
    quiet."""

    def __call__(
        self, name: str, follow_ref: bool = True
    ) -> Awaitable[None]: ...


# Turn one attribute on or off through the session plane, or with a None
# attribute declare the name and change nothing. Separate from `EnvSet`
# because it writes no value: `export NAME`, `readonly NAME` and a bare
# `local NAME` on a fresh name leave it *unset* and merely declared,
# which is a state `EnvSet` cannot express. Gated all the same -- a mark
# is a session write, so a hidden name refuses.
# `follow_ref` is `EnvSet`'s: `declare -rn r` marks the reference itself.


class EnvMark(Protocol):
    """Turn one attribute on or off through the session plane."""

    def __call__(
        self,
        name: str,
        attr: VarAttr | None,
        on: bool,
        follow_ref: bool = True,
    ) -> Awaitable[None]: ...


class EnvIsReadonly(Protocol):
    """Whether ``readonly`` has marked the name; ``follow_ref`` asks
    about a ``declare -n`` reference's target rather than itself."""

    def __call__(self, name: str, follow_ref: bool = True) -> bool: ...


# The name of the profile the session runs under, None for an
# unrestricted session. What an owner-rendering command (ls -l, stat %g,
# find -printf %g) prints in the group column: the profile is the
# permission set the session acts with, which is what a group is.
ProfileName = Callable[[], "str | None"]


@dataclass(frozen=True)
class SessionView:
    """The session-plane facts a command may consult, as one injected object.

    The ``LinkView`` pattern on the session plane: every field answers
    through the plane's own writers (``workspace/session/state``), so
    reads arrive exactly as the shell sees them and writes clear
    readonly and the hidden names. The plain ``env``
    kwarg every command already receives stays the frozen process-view
    snapshot; this view is the live, gated handle for the command that
    needs one, and it is the whole capability: no field reaches the raw
    session behind it.

    Delivered as the ``session`` field of a handler's ``Context``; a
    command or CLI opts in by reading it, and one that never reads it
    cannot write the session. ``env`` stays the snapshot. ``cwd`` is the
    session's working directory, the one an operand resolves against.
    ``session_id`` names the session, and ``access`` reads its access
    and shell settings (hides, umask, shell options) as they stand.
    """

    get: EnvGet
    snapshot: EnvSnapshot
    set: EnvSet
    unset: EnvUnset
    mark: EnvMark
    is_readonly: EnvIsReadonly
    profile: ProfileName
    cwd: Callable[[], str]
    session_id: str
    access: "Callable[[], SessionAccess]"


@dataclass(frozen=True)
class MountView:
    """Where the mount boundaries are, as one injected object.

    A command runs bound to one backend, and that backend cannot see a
    mount nested inside its own tree: the child's keys live in another
    VFS entirely, so the parent's ``readdir`` never lists it. A
    walker that must account for the whole subtree therefore has to be
    told, the same way ``LinkView`` tells it about symlinks.

    A walk that spans mounts (find, du over a nested mount) lets each
    mount's own command answer for its part and composes the parts
    (find's rows, du's measurement); ls -R runs once over the
    dispatcher, whose listings already name the mounts below. Each
    part, like any command bound to one backend (tar, zip, du -x),
    reads the boundaries here and says what it did with them: du
    excludes a descendant's subtree while accounting, since its totals
    would otherwise count the parent backend's shadowed keys.

    Two questions, two methods, because one name for both is what let a
    hidden mount reach a user. **Avoiding** a boundary needs every mount
    under the path, whatever the session can see: one it cannot see
    still shadows the parent backend's keys, and those keys must stay
    out of a walk's entries and a directory's total, or the size alone
    reports the subtree. **Naming** a boundary needs only the mounts the
    session may be told about: a member in an archive, a row in a tree,
    a "different filesystem" warning all hand back a name, and a hidden
    mount's name is the one thing the hide exists to withhold. A caller
    that needs both (``tar`` prunes by one and warns by the other) reads
    both fields.

    Read off a command's files (``mounts_of(ctx)``).
    """

    # Every mount root strictly under a path, for a caller avoiding one.
    descendants: MountDescendants
    # The ones this session may be told about, for a caller naming one.
    visible_descendants: MountDescendants
    # Whether a path is a mount root itself.
    is_root: MountIsRoot
    # The mount serving a path, so a walker can tell "still mine" from
    # "another backend" before it tries to read something it cannot.
    root_of: MountRoot
    # Where a path lands, every link on it followed, so a walk through a
    # link asks about the mount it leads to; a link loop stays as named.
    landing: Callable[[str], str] | None = None
    # Whether the VFS of the mount serving a path answers a function
    # itself (``read_tree``, ``checksum``, ``read_range``, ...), so a
    # command asks for a one-call answer only where one exists.
    answers: Callable[[str, str], bool] | None = None
    # The globs its ``files_containing`` covers; None for every file.
    searchable: Callable[[str], tuple[str, ...] | None] | None = None
    # The file names the search of the mount serving a path leaves out
    # (its VFS's ``unsearchable``): grep and rg read them whatever it says.
    unsearchable: Callable[[str], tuple[str, ...]] | None = None
    # The most files one command walks under a directory of the mount
    # serving a path (its VFS's ``walk_limit``), -1 for no cap, so a
    # walk that crosses mounts charges each entry to its own backend.
    walk_limit: Callable[[str], int] | None = None
    # Only mounts with an explicit default for grouped candidates set it.
    search_limit: Callable[[str], int | None] | None = None
    # The bytes a line's searches of the mount serving a path may carry (its
    # VFS's ``search_inline_bytes``), None for the usual budget.
    search_inline_bytes: Callable[[str], int | None] | None = None
    # The name patterns a recursive grep or rg leaves unread under a path:
    # its mount's ``exclude`` for the command running.
    exclude: Callable[[str], tuple[str, ...]] | None = None
    # Whether what a path leads to may be a pipe another process writes, so
    # a command about to leave it half read asks what it is first.
    named_pipes: Callable[[str], bool] | None = None
    # Whether the mount serving a path keeps listings past the command
    # that fetched them, so a stat it answers may be as old as one.
    keeps_listings: Callable[[str], bool] | None = None
    # Whether those listings answer a stat of a path, so that it costs no
    # call.
    keeps_stat: Callable[[str], Awaitable[bool]] | None = None
    # Whether the mount serving a path answers a read from cached bytes
    # without asking the backend first, so the bytes may be older than a
    # stat taken beside the read.
    keeps_bodies: Callable[[str], bool] | None = None
    concurrent_reads: Callable[[str], int] | None = None
    # Whether the mount serving a path lists from its own store, so a walk
    # that asks for a folder at a time costs no request.
    local: Callable[[str], bool] | None = None
    # Whether the mount serving a path pins it to an older version (a
    # restore's revisions), so the length its stat gives need not be the
    # bytes its read serves.
    pinned: Callable[[str], bool] | None = None


@runtime_checkable
class NamespaceLinks(Protocol):
    """The symlink surface a namespace offers to lower layers.

    The workspace Namespace satisfies this structurally; FUSE and the
    session's files consume it through this seam so the dependency points
    downward (workspace injects, lower layers never import workspace
    modules).

    Read-only, and the TypeScript twin declares the same eight members
    in the same order. A link is created and removed through the
    dispatcher (``Files.symlink``, ``Files.unlink``), never here: the
    dispatcher is the only layer that sees both planes, so it is where
    symlink(2)'s refusal to overwrite an occupied name is decided, and where
    session grants, admission policies and the op log fire. A mutator on
    this seam is a write at a layer no session view covers, which is
    how a session-scoped kernel mount came to delete a link on a mount
    its profile hides. Routing through the dispatcher costs a caller nothing:
    the dispatcher already answers ``unlink`` on a link path, because
    ``unlink`` is in ``LINK_ENTRY_OPS``.
    """

    def follow(self, path: str) -> str:
        """Resolve symlink prefixes in ``path`` (identity when none).

        Args:
            path (str): absolute virtual path.
        """
        ...

    def follow_parent(self, path: str) -> str:
        """``path`` with every link above its final name followed, the
        walk a call that acts on the name itself is given.

        Args:
            path (str): absolute virtual path.
        """
        ...

    def is_link(self, path: str) -> bool:
        """Whether ``path`` names a symlink entry.

        Args:
            path (str): absolute virtual path.
        """
        ...

    def readlink(self, path: str) -> str | None:
        """The stored target for a link path, None when not a link.

        Args:
            path (str): absolute virtual path.
        """
        ...

    def link_stat_at(self, path: str) -> FileStat | None:
        """The link's own stat row (lstat), None when not a link.

        A link has no backend inode, so this table is the only
        authority for one.

        Args:
            path (str): absolute virtual path.
        """
        ...

    def symlink_targets(self) -> Mapping[str, str]:
        """Every link path to its stored target, the whole table."""
        ...

    def link_stats_below(self, directory: str) -> list[tuple[str, FileStat]]:
        """Every link at any depth under ``directory``, each with its own
        row, which a walk that reads a subtree in one call merges in.

        Args:
            directory (str): absolute virtual directory path.
        """
        ...

    def link_names_under(self, directory: str) -> set[str]:
        """The names of the links directly under ``directory``, which a
        listing's link marks need; a link prefix resolves first, as the
        listing itself does.

        Args:
            directory (str): absolute virtual directory path.
        """
        ...

    def has_xattrs(self, path: str) -> bool:
        """Whether ``path`` may have extended attributes,
        which a client that answers "none" for the rest needs.

        Args:
            path (str): absolute virtual path, already followed.
        """
        ...


@dataclass(frozen=True)
class LinkView:
    """The symlink facts a command may consult, as one injected object.

    Symlinks live in the workspace namespace and no backend can see
    them, so a command that must report them has to be handed the facts
    from above. Bundling them means a command that grows a new symlink
    need does not also grow a new keyword on ``run_command``, every
    builder in the chain, and the generic; it reads another field off
    the view it already receives.

    Read off a command's files (``links_of(ctx)``).
    """

    # lstat one path (a link operand: `ls -l link`, `stat link`).
    stat_at: LinkStat
    # The links under a directory, which the dispatcher lists and reads
    # with the backend's own.
    subtree: LinkSubtree
    # Where a path really points, and whether anything is there. Both
    # are needed to tell a live link from a broken one.
    resolve: LinkResolve
    exists: LinkExists
    # What a link points at (`-L` reports the target's identity, not the
    # link's), resolved through the workspace so a link that crosses
    # mounts still answers.
    target_stat: LinkTargetStat


# Run one facade op as a session: ``(session_id, run) -> result``, None
# naming the workspace's default session as it is when the op runs. The
# workspace supplies it, so the facade binds the session the way a
# shell line does without holding the session manager itself.
class SessionBind(Protocol):
    """Run work as one session without changing the type of its answer."""

    def __call__(
        self, session_id: str | None, run: Callable[[], Awaitable[T]]
    ) -> Awaitable[T]: ...


@dataclass(frozen=True, slots=True)
class SessionAccess:
    """The calling session's read-only access and shell settings."""

    session_id: str
    visibility: Visibility | None
    umask: int
    shopts: Mapping[str, bool]
    mount_modes: Mapping[str, MountMode] | None
    command_limits: Mapping[str, Limit] = field(default_factory=dict)


class FileView(Protocol):
    """The public file operations a consumer uses, independent of the dispatcher.

    ``Files`` implements this shape. Policy and command types depend on the
    capability, so the dispatcher can apply those policies without importing
    its own concrete facade through their context types.
    """

    @property
    def session_id(self) -> str | None: ...

    def mount_prefixes(self) -> list[str]: ...

    def mount_of(self, path: str | PathSpec) -> str | None: ...

    def is_mount(self, path: str | PathSpec) -> bool: ...

    def submounts(self, path: str | PathSpec) -> list[str]: ...

    async def dispatch(
        self, name: str, path: PathSpec, /, **kwargs: Any
    ) -> tuple[Any, IOResult]: ...

    @overload
    async def read(
        self,
        path: str | PathSpec,
        offset: int = 0,
        size: int | None = None,
        raw: bool = False,
        *,
        stream: Literal[False] = False,
        session_id: str | None = None,
    ) -> bytes: ...

    @overload
    async def read(
        self,
        path: str | PathSpec,
        offset: int = 0,
        size: int | None = None,
        raw: bool = False,
        *,
        stream: Literal[True],
        session_id: str | None = None,
    ) -> AsyncIterator[bytes]: ...

    @overload
    async def read(
        self,
        path: str | PathSpec,
        offset: int = 0,
        size: int | None = None,
        raw: bool = False,
        *,
        stream: bool,
        session_id: str | None = None,
    ) -> bytes | AsyncIterator[bytes]: ...

    async def write(
        self,
        path: str | PathSpec,
        data: ByteSource,
        *,
        session_id: str | None = None,
    ) -> None: ...

    async def append(
        self,
        path: str | PathSpec,
        data: ByteSource,
        *,
        session_id: str | None = None,
    ) -> None: ...

    async def pwrite(
        self,
        path: str | PathSpec,
        data: ByteSource,
        offset: int,
        *,
        session_id: str | None = None,
    ) -> None: ...

    async def stat(
        self,
        path: str | PathSpec,
        *,
        nofollow: bool = False,
        fresh: bool = False,
        session_id: str | None = None,
    ) -> FileStat: ...

    async def readdir(
        self, path: str | PathSpec, *, session_id: str | None = None
    ) -> list[str]: ...

    async def exists(
        self, path: str | PathSpec, *, session_id: str | None = None
    ) -> bool: ...

    async def is_dir(
        self, path: str | PathSpec, *, session_id: str | None = None
    ) -> bool: ...

    async def is_file(
        self, path: str | PathSpec, *, session_id: str | None = None
    ) -> bool: ...

    async def list_files(
        self, path: str | PathSpec, *, session_id: str | None = None
    ) -> list[str]: ...

    async def mkdir(
        self, path: str | PathSpec, *, session_id: str | None = None
    ) -> None: ...

    async def unlink(
        self, path: str | PathSpec, *, session_id: str | None = None
    ) -> None: ...

    async def rmdir(
        self, path: str | PathSpec, *, session_id: str | None = None
    ) -> None: ...

    async def rename(
        self,
        src: str | PathSpec,
        dst: str | PathSpec,
        *,
        session_id: str | None = None,
    ) -> None: ...

    async def create(
        self, path: str | PathSpec, *, session_id: str | None = None
    ) -> None: ...

    async def symlink(
        self,
        path: str | PathSpec,
        target: str,
        *,
        session_id: str | None = None,
    ) -> None: ...

    async def readlink(
        self, path: str | PathSpec, *, session_id: str | None = None
    ) -> str: ...

    async def setattr(
        self,
        path: str | PathSpec,
        *,
        mode: int | None = None,
        uid: int | str | None = None,
        gid: int | str | None = None,
        atime: str | None = None,
        mtime: str | None = None,
        nofollow: bool = False,
        session_id: str | None = None,
    ) -> dict[str, int | str]: ...

    async def getxattr(
        self,
        path: str | PathSpec,
        name: str,
        *,
        nofollow: bool = False,
        session_id: str | None = None,
    ) -> bytes: ...

    async def listxattr(
        self,
        path: str | PathSpec,
        *,
        nofollow: bool = False,
        session_id: str | None = None,
    ) -> list[str]: ...

    async def setxattr(
        self,
        path: str | PathSpec,
        name: str,
        value: bytes,
        *,
        create: bool = False,
        replace: bool = False,
        nofollow: bool = False,
        session_id: str | None = None,
    ) -> None: ...

    async def removexattr(
        self,
        path: str | PathSpec,
        name: str,
        *,
        nofollow: bool = False,
        session_id: str | None = None,
    ) -> None: ...

    async def truncate(
        self,
        path: str | PathSpec,
        length: int,
        *,
        session_id: str | None = None,
    ) -> None: ...
