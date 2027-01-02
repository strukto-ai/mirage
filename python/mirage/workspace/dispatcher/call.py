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

import dataclasses
import logging
from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass
from typing import Any, cast

from mirage.cache.staged.stage import Stage
from mirage.cache.write_batch import WriteSeat
from mirage.context import Caller
from mirage.errors.fs import eacces, einval, enoent
from mirage.io import OpReport
from mirage.observe.context import finish_record, start_op
from mirage.observe.record import OpRecord
from mirage.policy.types import EntryGate
from mirage.rs.namespace import Spelling, WalkEventRow
from mirage.runtime.types import DispatchFn
from mirage.types import (
    FileStat,
    FileType,
    MetadataFields,
    PathSpec,
    VFSName,
    Visibility,
)
from mirage.utils.filetype import get_extension
from mirage.utils.hidden import landed_below
from mirage.utils.ranges import slice_window
from mirage.workspace.dispatcher.constants import DESTINATION_OPS
from mirage.workspace.dispatcher.stream import _memory_answered
from mirage.workspace.mount import MountEntry

logger = logging.getLogger(__name__)


def lists(listing: list[str], virtual: str) -> bool:
    """Whether a backend listing holds the final name of `virtual`.

    Compared on the final segment, because backends disagree on entry
    shape: bare names, a trailing slash to mark a directory, or full
    paths. The same normalization ``merge_readdir`` dedupes on.

    Args:
        listing (list[str]): the parent's entries.
        virtual (str): the path whose name to look for.
    """
    name = virtual.rstrip("/").rsplit("/", 1)[-1]
    return any(
        str(entry).rstrip("/").rsplit("/", 1)[-1] == name for entry in listing
    )


def acting_session_id(caller: Caller) -> str:
    """The id of the session a call acts as, empty for the unbound host
    view; the same session the hides and modes above read.

    Args:
        caller (Caller): who makes the call.
    """
    return caller.session.session_id if caller.session is not None else ""


def _read_window(kwargs: dict[str, Any]) -> tuple[int, int | None]:
    return kwargs.get("offset", 0), kwargs.get("size")


def validate_read_window(path: PathSpec, kwargs: dict[str, Any]) -> None:
    """Reject invalid byte windows before a read can fall back to a full fetch.

    Args:
        path (PathSpec): requested file.
        kwargs (dict[str, Any]): dispatcher arguments before routing.
    """
    offset, size = _read_window(kwargs)
    if (
        type(offset) is not int
        or not 0 <= offset < 2**53
        or (
            size is not None
            and (
                type(size) is not int
                or not 0 <= size < 2**53
                or offset + size > 2**53
            )
        )
    ):
        raise einval(path)


def whole_read(kwargs: dict[str, Any]) -> dict[str, Any]:
    """A read's keyword arguments with its range, and the version the
    range is pinned to, dropped: the whole file.

    Args:
        kwargs (dict[str, Any]): the op's keyword arguments.
    """
    return {
        k: v
        for k, v in kwargs.items()
        if k not in ("offset", "size", "version")
    }


@dataclass(slots=True)
class Call:
    """One op on its way through the dispatcher, as the stages hand it on.

    Args:
        name (str): the dispatched op name.
        path (PathSpec): the op's path: walked, then followed.
        typed (PathSpec): the path as the caller named it.
        dst (PathSpec | None): a rename's or a copy's walked
            destination.
        kwargs (dict[str, Any]): the op's arguments, forwarded to the
            backend.
        vis (Visibility | None): the session's view, read once at the
            dispatcher.
        caller (Caller): who makes the op.
        rule_gate (EntryGate | None): the running command's gate.
        report (OpReport | None): the caller's report.
        no_follow (bool): whether the op acts on the final name itself.
        write (bool): whether policy judges the op a write: its POSIX
            name, or the effect the mount's VFS declares for it.
        stream (bool): whether a read is answered as it is pulled.
        consume_all (bool): the reader intends to drain this stream.
        check_remaining (Callable | None): check bytes left in a direct copy.
        direct (bool): whether a read skips the file cache, neither
            served from it nor kept in it.
        warm (bool): whether a read only asks whether the file cache
            holds a copy: True once the caller's rule lets the read
            through, else None; never the bytes, never the backend.
        fresh (bool): whether a stat asks the backend past the mount's
            index, through a throwaway store as a ``read: fresh`` probe
            does, with the index's rows only as hints, and reconciles the
            index and file cache with the answer; it runs under its path's
            writer hold, so no write to the path lands between the two.
        reuse_probe (bool): a size check may use this command's live
            fingerprinted stat under the same writer hold.
        reuse_listing (bool): a size check may take the size from a
            listing this command fetched itself, as a ``fresh`` mount does.
        directory (bool): a walk guard whose caller's stat found a
            directory at the path.
        walked (PathSpec | None): the path before a link at its final
            name was followed, the one a listing's names are spelled
            under; None when nothing was followed.
        read_records (list[OpRecord]): this read's records, published after
            its result gate.
        seat (WriteSeat | None): a write's seat in the batch of writes
            its caller makes together, None for a write on its own.
        names_held (bool): whether the names the write holds are held
            already, by the landing of a staged unit that runs it.
        slots (dict[int, list[PathSpec]]): each path argument as typed,
            walked and followed, by the walk's ``WHICH_*`` or position.
        operands (list[tuple[str, PathSpec]]): a function's other path
            arguments as typed, by keyword.
        walk_args (tuple[int, Spelling, Spelling | None, list[Spelling]]):
            the op as the walk was asked it.
        vis_config (bytes | None): the session's visibility as the walk
            compiles it.
        follow_events (list[WalkEventRow] | None): what the follow of the
            final name and the other arguments' walks found, to apply once
            the op gets there; None to ask again.
        remaining_depth (int): depth advice carried by this directory read.
        metadata_fields (MetadataFields): fields observed by a built-in walk.
        projected (bool): the provider was allowed to return partial metadata.
    """

    name: str
    path: PathSpec
    typed: PathSpec
    dst: PathSpec | None
    kwargs: dict[str, Any]
    vis: Visibility | None
    caller: Caller
    rule_gate: EntryGate | None
    report: OpReport | None
    no_follow: bool
    write: bool
    stream: bool = False
    consume_all: bool = False
    check_remaining: Callable[[int], None] | None = None
    direct: bool = False
    warm: bool = False
    fresh: bool = False
    reuse_probe: bool = False
    reuse_listing: bool = False
    directory: bool = False
    walked: PathSpec | None = None
    read_records: list[OpRecord] = dataclasses.field(default_factory=list)
    seat: WriteSeat | None = None
    names_held: bool = False
    slots: dict[int, list[PathSpec]] = dataclasses.field(default_factory=dict)
    operands: list[tuple[str, PathSpec]] = dataclasses.field(
        default_factory=list
    )
    walk_args: tuple[int, Spelling, Spelling | None, list[Spelling]] = (
        0,
        ("", "", None, False),
        None,
        [],
    )
    vis_config: bytes | None = None
    follow_events: list[WalkEventRow] | None = None
    remaining_depth: int = 1
    metadata_fields: MetadataFields = MetadataFields.ALL
    projected: bool = False

    @property
    def window(self) -> tuple[int, int | None]:
        """The byte window a read asked for, whole file when none."""
        return _read_window(self.kwargs)

    def renders_read(self, mount: MountEntry) -> bool:
        """Whether a filetype renderer answers this read on ``mount``.

        Asked each time, since a renderer can land while the read runs.

        Args:
            mount (MountEntry): the mount serving the path.
        """
        filetype = (
            self.kwargs["filetype"]
            if "filetype" in self.kwargs
            else get_extension(self.path.virtual)
        )
        return mount.renders(filetype)


def joined(call: Call, data: bytes, token: str | None) -> None:
    """Answer a whole read another cold read of its file fetched as a
    warm hit is answered: from memory, counting the window it asked for,
    recorded with the token that read kept, so the reader's session holds
    the version it read.

    Args:
        call (Call): the read that joined.
        data (bytes): the whole file the other read fetched.
        token (str | None): the token it kept them with.
    """
    moved = len(slice_window(data, *call.window))
    _memory_answered(call.report, moved)
    call.read_records = [
        finish_record(
            "read",
            call.path.virtual,
            VFSName.RAM,
            moved,
            start_op(),
            fingerprint=token,
        )
    ]


def line_names(call: Call) -> bool:
    """Whether a lookup is of a path the running command's line names.

    Under ``read: fresh`` such a path is checked against the backend the
    first time the command looks it up (``Reconciler.reconcile_read``),
    whatever it asks first (``ls`` lists its operand before it stats it):
    a metadata command reads no bytes, so the cache gate never checks its
    operand, and a copy the backend replaced would stay cached. The answer
    is kept for the command, so its later lookups and the cache gate reuse
    it. The entries a walk reaches are left to their listings.

    Args:
        call (Call): the admitted op.
    """
    # A lookup meets no rule (``METADATA_OPS``), so the command's gate
    # rides on its caller rather than on the call.
    gate = call.caller.rule_gate
    return (
        call.name in ("stat", "readdir", "exists")
        and not call.fresh
        and gate is not None
        and (call.path.virtual.rstrip("/") or "/") in gate.judged
    )


def check_moved(
    call: Call, src: str, dst: str, names: Sequence[str] = ("",)
) -> list[str]:
    """Judge names in a folder a rename moves by both of their places,
    and return those with something below them still to judge.

    Refused is a name that would land where the session sees nothing, or
    that a path rule covers at one of the two places only.

    Args:
        call (Call): the rename.
        src (str): absolute virtual path of the folder.
        dst (str): absolute virtual path it moves to.
        names (Sequence[str]): names in it the session sees; an empty one
            is the folder itself.
    """
    below = landed_below(call.vis, src, dst, names)
    if below is None:
        raise eacces(call.path.virtual)
    if call.rule_gate is not None:
        below += call.rule_gate.check_moved(src, dst, names)
    return list(dict.fromkeys(below))


def probe_answer(call: Call, mount: MountEntry) -> FileStat | None:
    """What the freshness probe of the running command got from the
    backend for a stat's path, None when it asked nothing.

    Under ``read: fresh`` the probe already asked the backend about the
    command's operand; asking again resolves through listings the command
    has not re-checked. A fresh stat asks again unless a size check can
    pin the read to this command's probe. A cache drop or a write
    retires that probe before it can answer.

    Args:
        call (Call): the admitted op.
        mount (MountEntry): the mount serving its path.
    """
    manager = mount.cache_manager
    if call.name != "stat" or manager is None:
        return None
    if call.fresh and not (
        call.reuse_probe
        and mount.vfs._pins_ranges
        and mount.reads_ranges(call.path.virtual)
    ):
        return None
    row = manager.probed_stat(call.path)
    if call.fresh and row is not None:
        if not row.fingerprint or (
            row.size == 0 and not mount.vfs._read_proves_file
        ):
            return None
    return row


def spelled_under(call: "Call", entries: list[str]) -> list[str]:
    """A listing's names spelled under the directory the caller asked for.

    Listing a link to a directory, or a directory below one, lists the
    directory it reaches, and readdir names its children under the path
    it was handed, every link on it kept, as a walk through the links
    spells them. A path typed with ``..`` may name another directory once
    its links are followed first, so its children keep the walked name.

    Args:
        call (Call): the readdir that ran.
        entries (list[str]): its names, under the followed directory.
    """
    reached = call.path.virtual.rstrip("/")
    asked = call.typed.virtual.rstrip("/")
    if asked != reached and ".." in (call.typed.dotted or "").split("/"):
        asked = (call.walked or call.path).virtual.rstrip("/")
    if asked == reached:
        return entries
    return [
        asked + entry[len(reached) :]
        if entry.startswith(reached + "/")
        else entry
        for entry in entries
    ]


def unfollowed(call: "Call", result: Any) -> Any:
    """``result``, unless it is a following stat's answer of a link the
    store reports itself: only the namespace follows a link, so such a
    link answers as one whose target is gone.

    Args:
        call (Call): the call answered.
        result (Any): the store's answer.
    """
    if (
        call.name == "stat"
        and not call.no_follow
        and isinstance(result, FileStat)
        and result.type is FileType.SYMLINK
    ):
        raise enoent(call.path.virtual)
    return result


def seen_held(stage: Stage | None, call: "Call", result: Any) -> Any:
    """``result`` as the unit that holds files on its mount sees it: a
    listing names the files it holds there, spelled as the listing spells
    its own (``spelled_under``).

    Args:
        stage (Stage | None): the unit's stage, None for a call that
            lands at once.
        call (Call): the call answered.
        result (Any): the store's answer.
    """
    if not stage or call.name != "readdir" or not isinstance(result, list):
        return result
    names = spelled_under(
        call,
        [
            virtual
            for virtual in stage.names_in(call.path.virtual)
            if not lists(result, virtual)
        ],
    )
    return [*result, *names] if names else result


@dataclass(frozen=True, slots=True)
class SearchAnswer:
    """What a grouped answer was asked under, which its rows are checked
    against.

    Args:
        call (Call): the search or read.
        mount (MountEntry): the mount asked.
        explicit (bool): the files were named, not searched for.
        scope (str): the folder it covers.
        prefix (str): the mount's prefix, without a trailing slash.
        version (int | None): the store's version for named files, None for
            a search.
        count (int): the changes the workspace had seen.
        links (Mapping[str, str]): the links it held.
        covering (Callable[[], bool]): whether the answer may stand in for
            listing the scope.
        policy_generation (int): the policies it was admitted under.
        let_go (Callable[[], None]): stop counting the rows, once the command
            has dropped them.
    """

    call: "Call"
    mount: MountEntry
    explicit: bool
    scope: str
    prefix: str
    version: int | None
    count: int
    links: Mapping[str, str]
    covering: Callable[[], bool]
    policy_generation: int
    let_go: Callable[[], None]


def operands(name: str, kwargs: dict[str, Any]) -> list[tuple[str, PathSpec]]:
    """A custom function's other path arguments, by keyword.

    A rename's or a copy's destination is walked on its own and is not
    one.

    Args:
        name (str): the dispatched function name.
        kwargs (dict[str, Any]): its arguments.
    """
    if name in DESTINATION_OPS:
        return []
    return [
        (key, value)
        for key, value in kwargs.items()
        if isinstance(value, PathSpec)
    ]


async def is_directory(mount: MountEntry, path: PathSpec) -> bool:
    """Whether a walk guard's path is a directory: a file or a missing
    name has nothing below it to walk.

    Args:
        mount (MountEntry): the mount serving the path.
        path (PathSpec): the guard's path.
    """
    try:
        found = await mount.call("stat", path.virtual)
    except (FileNotFoundError, NotADirectoryError) as exc:
        logger.debug("walk guard at %s: %s", path.virtual, exc)
        return False
    return found is not None and found.type is FileType.DIRECTORY


async def walk_stat(
    dispatch: DispatchFn, caller: Caller, path: PathSpec, fresh: bool = False
) -> FileStat:
    """The dispatcher's own stat in the shape a chain walk reads.

    Raises when nothing is there, so a dot walk judges a name through
    every plane the dispatcher does: the node table, a mount root, another
    mount, a link it follows.

    Args:
        dispatch (DispatchFn): the dispatcher.
        caller (Caller): who walks.
        path (PathSpec): the path to stat.
        fresh (bool): ask the backend past the mount's index.

    Raises:
        FileNotFoundError: nothing is there.
    """
    row, _ = await dispatch("stat", path, caller=caller, fresh=fresh)
    if row is None:
        raise enoent(path)
    return cast(FileStat, row)
