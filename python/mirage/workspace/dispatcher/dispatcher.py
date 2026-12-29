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
import dataclasses
import errno
import functools
import logging
import posixpath
import uuid
from collections.abc import (
    AsyncIterator,
    Awaitable,
    Callable,
    Collection,
    Iterable,
    Iterator,
    Mapping,
    Sequence,
)
from contextlib import AbstractAsyncContextManager, AsyncExitStack
from dataclasses import dataclass, replace
from datetime import datetime
from enum import Enum
from typing import Any, Literal, cast, overload

from mirage.cache.errors import Unshared
from mirage.cache.file import io as cache_io
from mirage.cache.file.mixin import FileCacheMixin
from mirage.cache.index.ram import ListingCheckStore
from mirage.cache.lock import KeyLock
from mirage.cache.manager import CacheManager
from mirage.cache.staged.constants import KEPT_TTL
from mirage.cache.staged.stage import Stage
from mirage.cache.staged.types import (
    LandedFile,
    LandingMemory,
    StagedFile,
    StagedLanding,
)
from mirage.cache.staged.utils import (
    held_stat,
    kept_key,
    rewritten,
    rewritten_size,
)
from mirage.cache.types import Measured, OwnRead
from mirage.cache.write_batch import WriteBatch, WriteSeat
from mirage.commands.builtin.utils.paths import (
    entry_kind,
    read_hit_a_dir,
    walk_spelling,
)
from mirage.concurrency.limiter import ConcurrencyLimiter
from mirage.context import (
    Caller,
    bind_caller,
    current_caller,
    hidden_refusal,
    named_open,
    reset_caller,
    while_paused,
)
from mirage.context.session_context import (
    ListingRead,
    effective_path_mode,
    in_landing,
    session_access,
)
from mirage.core.generic.rewrite import expect_offset
from mirage.errors.constants import FS_ERRORS, MISS_ERRORS
from mirage.errors.fs import (
    MissingPathError,
    confirm_missing,
    dot_walk_error,
    eacces,
    ebusy,
    edquot,
    eexist,
    einval,
    eisdir,
    eloop,
    enoent,
    enotdir,
    enotempty,
    enotsup,
    erofs,
    exdev,
    is_confirmed_missing,
    no_mount,
    no_xattr,
    stale_write,
    walk_declined,
    walk_refusal,
)
from mirage.errors.posix import posix_phrase
from mirage.errors.types import FsCondition, SearchIndexError
from mirage.io import IOResult, OpReport
from mirage.io.errors import MemoryExhausted, PipeClosed
from mirage.io.gateway import run_with_egress
from mirage.io.memory import run_with_memory
from mirage.io.stream import close_quietly, ensure_stream
from mirage.io.types import (
    ByteSource,
    OpenedStat,
    PipeStream,
    materialize,
)
from mirage.io.yield_budget import task_turn
from mirage.observe.context import (
    RecordingScope,
    active_lost,
    adopt,
    command_records,
    finish_record,
    fresh_recorder,
    mark_lost,
    record,
    recording_active,
    revision_for,
    set_mount_context,
    start_op,
)
from mirage.observe.record import (
    RETRACT_FINGERPRINT_OPS,
    WRITE_FINGERPRINT_OPS,
    OpRecord,
)
from mirage.policy.boundary import Boundary
from mirage.policy.builtin.output_cap import walk_bound
from mirage.policy.constants import METADATA_OPS
from mirage.policy.errors import PolicyDenied, PolicyError
from mirage.policy.types import EntryGate
from mirage.rs.namespace import (
    WHICH_DST,
    WHICH_PATH,
    Checked,
    Spelling,
    StatFields,
    Subject,
    SubjectKind,
    WalkEvent,
    WalkEventRow,
    WalkOps,
    WalkRefusal,
)
from mirage.rs.policy import visibility_config
from mirage.shell.bytes import encode_text
from mirage.shell.constants import (
    DESCRIPTOR_FOLDER_LINK,
    DESCRIPTOR_FOLDER_TARGET,
    DESCRIPTOR_PATHS,
    DESCRIPTOR_ROOTS,
    FD_STDIN,
)
from mirage.shell.descriptors import FileDescription, opened_stats
from mirage.types import (
    DEFAULT_READ_TTL,
    LINK_TARGET_KEY,
    CacheFacts,
    CapacityResult,
    CapacityState,
    Effect,
    FileChangeKind,
    FileEntry,
    FileStat,
    FileType,
    MetadataFields,
    MountMode,
    PathSpec,
    ReadPolicy,
    Target,
    VfsCall,
    VFSName,
    Visibility,
    WritePolicy,
)
from mirage.utils.abort import MirageAbortError
from mirage.utils.clock import run_with_system_clock, system_now
from mirage.utils.dates import Made, epoch_to_iso, now_iso
from mirage.utils.filetype import get_extension
from mirage.utils.hidden import (
    hidden_under,
    landed_below,
    move_reveals,
    path_visible,
    visible_links,
)
from mirage.utils.key_prefix import mount_key, under_path
from mirage.utils.path import (
    CycleError,
    norm,
    norm_dir,
    owner_prefix,
    parent,
)
from mirage.utils.ranges import slice_window
from mirage.utils.remnants import (
    entry_name,
    remove_remnants,
    visible_below,
)
from mirage.vfs.base import VFS
from mirage.vfs.call import declared
from mirage.vfs.constants import WRITE_EFFECTS
from mirage.view.constants import (
    WALK_METADATA_FIELDS,
    WALK_REMAINING_DEPTH,
)
from mirage.view.namespace_view import merge_readdir, namespace_listing
from mirage.view.types import WalkRows, _DirectoryReadDepth, _WalkMetadata
from mirage.workspace.dispatcher.constants import (
    CALLS,
    COPY_OPS,
    DESTINATION_OPS,
    DIRECTORY_OPEN_OPS,
    DISPATCH_READ_OPS,
    DISPATCH_WRITE_OPS,
    ENTRY_CREATE_OPS,
    FILE_CREATE_OPS,
    HELD_DECLINED_OPS,
    HELD_WRITE_OPS,
    HIDDEN_CREATE_OPS,
    HIDE_FILTERED_OPS,
    LINK_ENTRY_OPS,
    MISS_OPS,
    NAMESPACE_TABLE_OPS,
    NATIVE_WALK_OPS,
    NO_FOLLOW_OPS,
    OPENING_OPS,
    POLICY_WRITE_OPS,
    READ_SHORTCUT_OPS,
    READ_STAND_IN_OPS,
    SERIAL_WRITE_OPS,
    SETATTR_KEYS,
    STAMP_WRITE_OPS,
    UNLINKING_OPS,
    XATTR_OPS,
)
from mirage.workspace.dispatcher.read_batch import (
    READ_AHEAD_BYTES,
    READ_AHEAD_HELD,
    HeldFile,
    ReadBatch,
)
from mirage.workspace.dispatcher.reader import sees
from mirage.workspace.dispatcher.search_batch import (
    BatchCollector,
    FileBatch,
    PageOrder,
    SearchCursor,
    SearchPage,
    trace_search,
    walk_place,
)
from mirage.workspace.dispatcher.stream import (
    _LentPayload,
    _memory_answered,
    _primed,
    _served,
    _with_memory,
)
from mirage.workspace.mount import MountEntry
from mirage.workspace.mount.namespace import Namespace
from mirage.workspace.mount.write_policy import keeps_versions
from mirage.workspace.reconcile import Reconciler
from mirage.workspace.snapshot.drift import DriftQueue

logger = logging.getLogger(__name__)


def _requested_metadata(advice: Any, path: PathSpec) -> MetadataFields:
    """Only accept a built-in command's hint for its original operand."""
    if (
        isinstance(advice, _WalkMetadata)
        and advice.path is path
        and isinstance(advice.fields, MetadataFields)
        and 0 < advice.fields < MetadataFields.ALL
    ):
        return advice.fields | MetadataFields.BASIC
    return MetadataFields.ALL


async def _sized(mount: MountEntry, path: PathSpec, row: Any) -> Any:
    """A stat row with the length the file cache holds, when the backend
    named none.

    An API mount cannot size a file without fetching it, so once a read
    kept its bytes, their length is the size, for every caller of the
    dispatcher (a command, ``ws.vfs``, FUSE, a runtime's ``os.stat``). The
    length alone, read without revalidating: it serves no content.

    Args:
        mount (MountEntry): the mount that answered the stat.
        path (PathSpec): the path it answered for.
        row (Any): the stat's answer.
    """
    manager = mount.cache_manager
    if (
        not isinstance(row, FileStat)
        or row.type is not FileType.FILE
        or row.size is not None
        or manager is None
    ):
        return row
    [size] = await manager.cached_sizes([path])
    return row if size is None else replace(row, size=size)


async def _sized_tree(
    mount: MountEntry, path: PathSpec, tree: dict[str, FileStat]
) -> dict[str, FileStat]:
    """A subtree read with each row sized as ``_sized`` sizes a stat, so
    a walk answered from it reads the sizes its stats would, in one ask of
    the file cache.

    Args:
        mount (MountEntry): the mount that answered the read.
        path (PathSpec): the directory it answered for.
        tree (dict[str, FileStat]): the answer, keyed below ``path``.
    """
    manager = mount.cache_manager
    unsized = [
        rel
        for rel, row in tree.items()
        if row.type is FileType.FILE and row.size is None
    ]
    if manager is None or not unsized:
        return tree
    base = path.virtual.rstrip("/")
    sizes = await manager.cached_sizes(
        [PathSpec.from_str_path(f"{base}/{rel}") for rel in unsized]
    )
    found = {
        rel: replace(tree[rel], size=size)
        for rel, size in zip(unsized, sizes, strict=True)
        if size is not None
    }
    return {rel: found.get(rel, row) for rel, row in tree.items()}


def _appends_nothing(name: str, kwargs: dict[str, Any]) -> bool:
    """Whether a completed write op was an append of no bytes.

    That is an open for appending (``true >> f``): it may create the
    file, but it leaves an existing one's times as they were.

    Args:
        name (str): the write op that ran.
        kwargs (dict[str, Any]): its kwargs; an append's ``data``.
    """
    return name == "append" and not kwargs.get("data")


async def _mkdir_on_read_only(
    stat: Callable[[PathSpec], Awaitable[FileStat]],
    prefix: str,
    mode: MountMode,
    path: PathSpec,
    parents: bool,
    caller: Caller,
) -> None:
    """Answer a mkdir on a read-only region the way the filesystem would.

    A read-only filesystem refuses only a create it would really make,
    so the answer is whatever the create runs into first, walking the
    components from the mount root: a missing one is refused with EROFS,
    a file in the chain is ENOTDIR, an existing leaf is EEXIST, and
    ``mkdir -p`` of a directory that is already there succeeds. The
    blamed path is the first component that would have been made, as
    GNU's ``mkdir -p`` names it (``'/ro/n'`` for ``/ro/n/m``). Pinned
    against GNU coreutils 9.7 on a read-only tmpfs.

    Args:
        stat (Callable[[PathSpec], Awaitable[FileStat]]): the
            dispatcher's own stat, raising when nothing is there.
        prefix (str): the mount prefix.
        mode (MountMode): the mount's mode.
        path (PathSpec): the directory to make.
        parents (bool): ``-p``.
        caller (Caller): who makes it, whose grants decide the blame.
    """
    base = prefix.rstrip("/")
    leaf = path.virtual.rstrip("/") or "/"
    if leaf != base and not leaf.startswith(base + "/"):
        raise erofs(path.virtual)
    parts = [part for part in leaf[len(base) :].split("/") if part]
    chain = [
        PathSpec.from_str_path(f"{base}/{'/'.join(parts[:depth])}")
        for depth in range(1, len(parts) + 1)
    ]
    for index, component in enumerate(chain):
        try:
            row = await stat(component)
        except FileNotFoundError as exc:
            if not parents and index < len(chain) - 1:
                raise enoent(path) from exc
            blame = next(
                (
                    spec
                    for spec in chain[index:]
                    if effective_path_mode(
                        spec.virtual,
                        prefix,
                        mode,
                        session_access(caller.session),
                    )
                    == MountMode.READ
                ),
                path,
            )
            raise erofs(blame.virtual) from exc
        if row.type is not FileType.DIRECTORY:
            if index == len(chain) - 1:
                raise eexist(path)
            raise enotdir(component if parents else path)
    if not parents:
        raise eexist(path)


async def _made_above(
    stat: Callable[[PathSpec], Awaitable[FileStat]],
    prefix: str,
    path: PathSpec,
) -> list[PathSpec]:
    """The directories above ``path`` a ``mkdir -p`` makes, outermost
    first: each missing name between the path and the nearest one that
    exists on its mount. Asked before the create, since after it a
    directory it made and one that was there look alike. A name that
    answers anything but ENOENT (a file in the chain) ends the walk, and
    the create names it.

    Args:
        stat (Callable[[PathSpec], Awaitable[FileStat]]): the
            dispatcher's own stat, raising when nothing is there.
        prefix (str): the mount prefix.
        path (PathSpec): the directory to make.
    """
    base = prefix.rstrip("/")
    made: list[PathSpec] = []
    node = parent(path.virtual.rstrip("/"))
    while node.startswith(base + "/"):
        spec = PathSpec.from_str_path(node)
        try:
            await stat(spec)
        except FileNotFoundError:
            made.append(spec)
            node = parent(node)
            continue
        except OSError as exc:
            logger.debug("mkdir -p walk stops at %s: %s", node, exc)
        break
    return made[::-1]


def _visible_entries(
    entries: list[str], parent: str, vis: Visibility | None
) -> list[str]:
    """Drop listing entries the bound session hides.

    Entry shapes vary by backend (bare names, trailing-slash names,
    full paths), so each is keyed by its final segment against the
    listed directory, the same normalization ``merge_readdir`` dedups
    by.

    Args:
        entries (list[str]): the merged listing.
        parent (str): the directory that was listed, as a virtual path.
        vis (Visibility | None): the session's view.
    """
    if vis is None or vis.paths is None:
        return entries
    base = parent.rstrip("/")
    return [
        e
        for e in entries
        if path_visible(vis, f"{base}/{e.rstrip('/').rsplit('/', 1)[-1]}")
    ]


def _visible_answer(
    name: str, vis: Visibility | None, path: PathSpec, result: Any
) -> Any:
    """A one-call read's answer without the entries the session hides.

    What the walk the read stands in for would see, since every call it
    makes reads a hidden path as absent: a ``read_tree`` answer keeps the
    visible entries keyed below ``path``, and ``files_containing`` keeps
    the visible files.

    Args:
        name (str): the op, one of ``HIDE_FILTERED_OPS``.
        vis (Visibility | None): the session's visibility.
        path (PathSpec): the directory the read answered for.
        result (Any): the backend's answer.
    """
    if name == "read_tree":
        base = path.virtual.rstrip("/")
        return {
            key: st
            for key, st in result.items()
            if path_visible(vis, f"{base}/{key}")
        }
    return [hit for hit in result if path_visible(vis, hit.virtual)]


def _guards_walks(vfs: VFS, limit: int) -> bool:
    """Whether a mount may refuse a command that reads every file under a
    directory: its VFS defines ``before_full_walk``, or the command walks
    it under a ``walk_limit``.

    Args:
        vfs (VFS): the mount's VFS.
        limit (int): the command's ``walk_limit`` there, -1 for none.
    """
    return vfs.supports("before_full_walk") or limit >= 0


def _answer_paths(result: Any) -> list[str] | None:
    """The virtual path each item of a custom function's answer names,
    None when the answer is not a list of paths or of records with a
    ``path`` (an attribute, or a key of a mapping).

    Args:
        result (Any): the function's answer.
    """
    if not isinstance(result, (list, tuple)):
        return None
    named: list[str] = []
    for item in result:
        path: Any
        if isinstance(item, PathSpec):
            path = item
        elif isinstance(item, Mapping):
            path = item.get("path")
        else:
            path = getattr(item, "path", None)
        if not isinstance(path, PathSpec):
            return None
        named.append(path.virtual)
    return named


def _fits_read_ahead(entry: FileStat | None, batched: bool) -> bool:
    """Whether a read-ahead fetches a retained entry: a file its listing
    sizes within ``READ_AHEAD_BYTES``, and where
    the store reads a batch, also a file the listing does not size.

    Args:
        entry (FileStat | None): the retained index row, if any.
        batched (bool): whether the store reads a batch.
    """
    if entry is not None and entry.type is FileType.DIRECTORY:
        return False
    if entry is None or entry.size is None:
        return batched
    return entry.size <= READ_AHEAD_BYTES


async def _answered(
    batch: Awaitable[dict[str, bytes]], virtual: str
) -> bytes | None:
    """The bytes a batch read answered for ``virtual``, None when it left
    the file out. A failed batch is ``Unshared``: a read of the file that
    joined the read-ahead fetches its own, since the file's own read can
    succeed where the batch failed.

    Args:
        batch (Awaitable[dict[str, bytes]]): the batch read, shared by
            every file it was asked for.
        virtual (str): the file's virtual path.
    """
    try:
        answers = await batch
    except Exception as exc:
        raise Unshared(f"read-ahead batch failed: {exc}") from exc
    return answers.get(virtual)


async def _is_directory(mount: MountEntry, path: PathSpec) -> bool:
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


def _record_of(
    records: list[OpRecord], ops: Collection[str], virtual: str
) -> OpRecord | None:
    """The last of a write's records that one of ``ops`` made at
    ``virtual``.

    Args:
        records (list[OpRecord]): the records the write emitted.
        ops (Collection[str]): the op names to look for.
        virtual (str): the path the write ran on.
    """
    return next(
        (
            rec
            for rec in reversed(records)
            if rec.op in ops and rec.path == virtual
        ),
        None,
    )


def _lists(listing: list[str], virtual: str) -> bool:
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


class _Unheld(Enum):
    """A call a staged unit's stage leaves to the store."""

    UNHELD = "unheld"


_UNHELD = _Unheld.UNHELD


async def _collected(data: ByteSource, limit: int, path: PathSpec) -> bytes:
    """A streamed write's bytes, whole, for a unit to hold: a stream
    longer than every unit may hold together refuses the write with
    EDQUOT before the rest is read. Each chunk is copied as it comes, so a
    producer that reuses its buffer does not change what is held.

    Args:
        data (ByteSource): the write's bytes.
        limit (int): the workspace's ``staged_limit``.
        path (PathSpec): the file written, for the refusal.
    """
    if isinstance(data, bytes):
        return data
    chunks: list[bytes] = []
    size = 0
    try:
        async for chunk in data:
            size += len(chunk)
            if size > limit:
                raise edquot(path)
            chunks.append(bytes(chunk))
    finally:
        await close_quietly(data)
    return b"".join(chunks)


async def _folder_held(mount: MountEntry, path: str, name: str) -> Checked:
    """What ``mount``'s store holds at the folder ``name`` the namespace
    adds below ``path``: nothing there says the folder is the
    namespace's, and a folder the store cannot be asked about is left to
    the store's count.

    Args:
        mount (MountEntry): the mount whose store answered the stat.
        path (str): the directory statted.
        name (str): the folder below it.
    """
    base = path.rstrip("/")
    try:
        held = await mount.call("stat", f"{base}/{name}")
    except MISS_ERRORS as exc:
        logger.debug("%s/%s is the namespace's: %s", base, name, exc)
        return Checked.MISSING
    except FS_ERRORS as exc:
        logger.debug("%s/%s not checked: %s", base, name, exc)
        return Checked.UNCHECKED
    if held.type == FileType.DIRECTORY:
        return Checked.DIRECTORY
    return Checked.OTHER


def _patched(row: FileStat, fields: StatFields) -> FileStat:
    """``row`` with the fields the namespace sets on it, its modified time
    written as the stamp a row carries.

    Args:
        row (FileStat): the row.
        fields (StatFields): the namespace's fields.
    """
    modified = fields.get("modified")
    if modified is not None:
        fields["modified"] = epoch_to_iso(float(modified))
    return replace(row, **fields)


def _unfollowed(call: "_Call", result: Any) -> Any:
    """``result``, unless it is a following stat's answer of a link the
    store reports itself: only the namespace follows a link, so such a
    link answers as one whose target is gone.

    Args:
        call (_Call): the call answered.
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


def _seen_held(stage: Stage | None, call: "_Call", result: Any) -> Any:
    """``result`` as the unit that holds files on its mount sees it: a
    listing names the files it holds there, spelled as the listing spells
    its own (``_spelled_under``).

    Args:
        stage (Stage | None): the unit's stage, None for a call that
            lands at once.
        call (_Call): the call answered.
        result (Any): the store's answer.
    """
    if not stage or call.name != "readdir" or not isinstance(result, list):
        return result
    names = _spelled_under(
        call,
        [
            virtual
            for virtual in stage.names_in(call.path.virtual)
            if not _lists(result, virtual)
        ],
    )
    return [*result, *names] if names else result


def _cut_short(files: list[StagedFile], mounts: dict[str, MountEntry]) -> bool:
    """Whether a crash could cut a landing off with some of its files
    written: it takes more than one request. One file takes one, and so
    does one mount whose store writes every file in one batch.

    Args:
        files (list[StagedFile]): the files about to land.
        mounts (dict[str, MountEntry]): their mounts, by prefix.
    """
    if len(files) == 1:
        return False
    if len(mounts) > 1:
        return True
    mount = next(iter(mounts.values()))
    return not mount.batches_write() or any(held.appended for held in files)


def _opened_path(path: PathSpec, caller: Caller) -> PathSpec:
    """Where a descriptor's name leads (``/dev/stdout``): the file the
    running command has open there, or its stream's entry in ``/dev``. Any
    other path is itself.

    Args:
        path (PathSpec): the path an op names.
        caller (Caller): who makes the op.

    Raises:
        FileNotFoundError: the command's stdout or stderr is closed.
    """
    opened = named_open(path.virtual, caller)
    if opened is None:
        if (
            caller.enclosing is not None
            and DESCRIPTOR_PATHS.get(path.virtual, FD_STDIN) != FD_STDIN
        ):
            raise enoent(path)
        return path
    if not isinstance(opened, PathSpec):
        opened = PathSpec.from_str_path(
            path.virtual.replace(
                DESCRIPTOR_FOLDER_TARGET, DESCRIPTOR_FOLDER_LINK, 1
            )
        )
    return replace(opened, raw_path=path.raw_path)


def _written_files(caller: Caller) -> list[FileDescription]:
    """The files the redirects and the shells around a call write
    (``Caller.streamed``), each once.

    Args:
        caller (Caller): the caller.
    """
    found: dict[int, FileDescription] = {}
    for files in caller.streamed:
        for file in files.descriptions():
            found[id(file)] = file
    return list(found.values())


async def _await_all(work: Iterable[Awaitable[None]]) -> None:
    """Await every write of a landing, then raise what the first that
    failed raised: none outlives the names the landing holds, so a later
    write to one of them never lands under an earlier one still running.

    Args:
        work (Iterable[Awaitable[None]]): the writes, started together.
    """
    results = await asyncio.gather(*work, return_exceptions=True)
    for result in results:
        if isinstance(result, BaseException):
            raise result


def _landing_location(mount: MountEntry) -> str:
    """Where a mount keeps the bytes a landing writes, as its storage
    location names it; empty for a backend that names none (Box,
    Dropbox), which a restart cannot tell from another account or folder
    of the same service, so it writes nothing there.

    Args:
        mount (MountEntry): the mount.
    """
    return mount.vfs.storage_location() or ""


def _opened(caller: Caller) -> list[OpenedStat]:
    """The stats of the files the caller's redirects and its session's
    ``exec`` opened to read.

    Args:
        caller (Caller): who makes the op.
    """
    held = list(caller.reading)
    if caller.session is not None:
        held.extend(
            opened_stats(
                slot.source for slot in caller.session.descriptors.values()
            )
        )
    return held


async def _losing_name(
    reading: list[OpenedStat], src: str, to: str | None
) -> list[tuple[OpenedStat, FileStat | None]]:
    """The opened files an op is about to take the name from, each with
    the stat it has while the name still leads to it: one the op
    removes, itself or through a directory above, and one another file
    is renamed over.

    Args:
        reading (list[OpenedStat]): the caller's opened files.
        src (str): what the op renames or removes.
        to (str | None): where a rename puts it, None for a removal.
    """
    taken = []
    for stat in reading:
        at = stat.where.virtual
        removed = to is None and owner_prefix((src,), at) is not None
        replaced = (
            to is not None
            and owner_prefix((src,), at) is None
            and owner_prefix((to,), at) is not None
        )
        if removed or replaced:
            taken.append((stat, await stat()))
    return taken


def _carry_opened(
    reading: list[OpenedStat],
    taken: list[tuple[OpenedStat, FileStat | None]],
    src: str,
    to: str | None,
) -> None:
    """Once the op ran: each opened file it took the name from keeps the
    stat it had, and each a rename moved, itself or through a directory
    above, is asked at its new name, as a descriptor holds its file
    wherever the name goes.
    shortcut: only the line's own ops are seen, as ``_carry`` sees them.

    Args:
        reading (list[OpenedStat]): the caller's opened files.
        taken (list[tuple[OpenedStat, FileStat | None]]): the files
            that lost their name, each with the stat it had.
        src (str): what the op renamed or removed.
        to (str | None): where a rename put it, None for a removal.
    """
    for stat, found in taken:
        stat.keep(found)
    if to is None:
        return
    for stat in reading:
        at = stat.where.virtual
        if owner_prefix((src,), at) is not None:
            stat.where = PathSpec.from_str_path(to + at[len(src) :])


def _session_id(caller: Caller) -> str:
    """The id of the session a call acts as, empty for the unbound host
    view; the same session the hides and modes above read.

    Args:
        caller (Caller): who makes the call.
    """
    return caller.session.session_id if caller.session is not None else ""


def _read_window(kwargs: dict[str, Any]) -> tuple[int, int | None]:
    return kwargs.get("offset", 0), kwargs.get("size")


def _validate_read_window(path: PathSpec, kwargs: dict[str, Any]) -> None:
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


def _whole_read(kwargs: dict[str, Any]) -> dict[str, Any]:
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


@dataclass(frozen=True, slots=True)
class _MountChannel:
    """The ops plane's remnant channel: every step goes through
    ``Mount.call``, the same entry point a first-class op takes, so the
    mode axis refuses a protected path exactly as normal dispatch
    would. Only the dispatcher's own visibility filter sits above that
    entry point, which is what lets the cascade see hidden entries.

    Each deletion answers the same pre-vfs admission a dispatched op
    answers, with its own child path, and the running command's path
    rules: the gate that admitted the rmdir judged the directory, not
    what the cascade found under it, and a policy or rule that protects
    one of those paths must refuse its deletion exactly as it would
    refuse a first-class op. Each deletion also
    discharges the dispatcher's own write invalidation, the way normal
    dispatch does for its one op and the TS ``fencedCall`` does per
    call: ``call`` runs outside the cache-manager context command
    execution establishes, so the cores' invalidation cannot land, and
    the dispatch-level invalidation of the rmdir target covers the root
    and its ancestors, never the cascade's descendants. Invalidation
    runs even when the op fails: a missing-path failure means the tree
    changed under the walk, and the walk's own earlier listing is
    exactly the entry that must not survive.

    Args:
        mount (MountEntry): the mount owning the subtree.
        boundary (Boundary): the dispatcher's op boundary for that
            mount; its admit raises to refuse a deletion. A deletion is
            not completed through post_vfs, which could only refuse
            after the entry is gone and strand the cascade.
        invalidate (Callable): the dispatcher's write invalidation,
            bound to that mount.
        rule_gate (EntryGate | None): the running command's gate, None
            for a call no command issued.
    """

    mount: MountEntry
    boundary: Boundary
    invalidate: Callable[[PathSpec], Awaitable[None]]
    rule_gate: EntryGate | None

    async def readdir(self, spec: PathSpec) -> list[str]:
        return await self.mount.call("readdir", spec.virtual)

    async def stat(self, spec: PathSpec) -> FileStat:
        return await self.mount.call("stat", spec.virtual)

    async def unlink(self, spec: PathSpec) -> None:
        if self.rule_gate is not None:
            self.rule_gate.check(spec.virtual)
        await self.boundary.admit(CALLS["unlink"], spec, True)
        try:
            await self.mount.call("unlink", spec.virtual)
        finally:
            await self.invalidate(spec)

    async def rmdir(self, spec: PathSpec) -> None:
        if self.rule_gate is not None:
            self.rule_gate.check(spec.virtual)
        await self.boundary.admit(CALLS["rmdir"], spec, True)
        try:
            await self.mount.call("rmdir", spec.virtual)
        finally:
            await self.invalidate(spec)


def _facts_of(mount: MountEntry | None) -> CacheFacts:
    """The cache facts of the mount that owns a path.

    Args:
        mount (MountEntry | None): the owning mount, None when there is
            none (or it is no longer the one the command started with).
    """
    if mount is None or mount.retiring or not mount.caches_reads:
        return CacheFacts(cacheable=False, ttl=DEFAULT_READ_TTL)
    return CacheFacts(
        cacheable=True,
        ttl=mount.read.ttl,
        keeps_versions=keeps_versions(mount.write),
    )


def _judge(gate: EntryGate, *paths: PathSpec | None) -> None:
    """Ask a command's gate once about each distinct path an op reaches.

    Args:
        gate (EntryGate): the gate the command was admitted under.
        *paths (PathSpec | None): the spellings in the order the dispatcher
            met them; None (no rename destination) is skipped.
    """
    for virtual in dict.fromkeys(
        p.virtual for p in paths if isinstance(p, PathSpec)
    ):
        gate.check(virtual)


def _index_walk_ops() -> dict[str, int]:
    """Index each operation by all the path-walk rules it requires."""
    ops: dict[str, int] = {}
    for member, names in (
        (WalkOps.NO_FOLLOW, NO_FOLLOW_OPS),
        (WalkOps.HIDDEN_CREATE, HIDDEN_CREATE_OPS),
        (WalkOps.DESTINATION, DESTINATION_OPS),
        (WalkOps.COPY, COPY_OPS),
        (WalkOps.FILE_CREATE, FILE_CREATE_OPS),
        (WalkOps.ENTRY_CREATE, ENTRY_CREATE_OPS),
        (WalkOps.DIRECTORY_OPEN, DIRECTORY_OPEN_OPS),
    ):
        for name in names:
            ops[name] = ops.get(name, 0) | int(member)
    return ops


_WALK_OPS = _index_walk_ops()


def _spelling(path: PathSpec) -> Spelling:
    """A path's spellings as the walk reads them.

    Args:
        path (PathSpec): the path as the caller named it.
    """
    return (
        path.virtual,
        path.raw_path,
        path.dotted,
        path.walk_error is not None,
    )


def _refusal(code: int, subject: PathSpec | str) -> OSError:
    """The error a walk refusal raises.

    Args:
        code (int): the refusal, a ``WalkRefusal``.
        subject (PathSpec | str): what it names.
    """
    match WalkRefusal(code):
        case WalkRefusal.ENOENT:
            return enoent(subject)
        case WalkRefusal.EACCES:
            return eacces(subject)
        case WalkRefusal.EISDIR:
            return eisdir(subject)
        case WalkRefusal.ENOTDIR:
            return enotdir(subject)
        case WalkRefusal.EINVAL:
            return einval(subject)
        case WalkRefusal.EEXIST:
            return eexist(subject)
        case WalkRefusal.ELOOP:
            return eloop(subject)
        case WalkRefusal.DOT_ENOENT:
            return dot_walk_error(subject, FsCondition.ENOENT)
        case WalkRefusal.DOT_ENOTDIR:
            return dot_walk_error(subject, FsCondition.ENOTDIR)
        case WalkRefusal.WALK:
            return walk_refusal(cast(PathSpec, subject))


def _subject_of(
    subject: Subject, slots: dict[int, list[PathSpec]]
) -> PathSpec | str:
    """What a walk event names: an argument as typed, walked or followed,
    or a spelling of its own.

    Args:
        subject (Subject): the event's subject.
        slots (dict[int, list[PathSpec]]): each argument as typed, walked
            and followed so far.
    """
    kind, named = subject
    if kind == SubjectKind.TEXT:
        return cast(str, named)
    return slots[cast(int, named)][kind]


def _apply_event(
    event: WalkEventRow,
    slots: dict[int, list[PathSpec]],
    gate: EntryGate | None,
) -> None:
    """Apply one walk event that names arguments: the gate's question, a
    refusal, or an argument's walked or followed spelling.

    Args:
        event (WalkEventRow): the event.
        slots (dict[int, list[PathSpec]]): each argument as typed, walked
            and followed so far, updated in place.
        gate (EntryGate | None): the running command's gate.
    """
    tag = event[0]
    if tag == WalkEvent.JUDGE:
        if gate is not None:
            subjects = cast(tuple[int, list[Subject]], event)[1]
            _judge(
                gate,
                *(cast(PathSpec, _subject_of(s, slots)) for s in subjects),
            )
    elif tag == WalkEvent.REFUSE:
        code, subject = cast(tuple[int, int, Subject], event)[1:]
        raise _refusal(code, _subject_of(subject, slots))
    elif tag == WalkEvent.WALKED:
        which, text = cast(tuple[int, int, str], event)[1:]
        slot = slots[which]
        slot[1] = slot[2] = PathSpec.from_str_path(text)
    elif tag == WalkEvent.FOLLOWED:
        which, text = cast(tuple[int, int, str], event)[1:]
        slots[which][2] = PathSpec.from_str_path(text)


def _retracted(virtual: str) -> bool:
    """Whether the running line's newest word on ``virtual`` is that a
    change it made took the path's version (a copy, a move, a removal).

    Bytes cached before that change are not served: a later step of the
    same op can still be running, and the path is evicted only once the
    op ends. A read or write since stamps a newer record.

    Args:
        virtual (str): the path read.
    """
    recorder = current_caller().recorder
    if recorder is None:
        return False
    rec = recorder.index.newest_version(virtual)
    return rec is not None and rec.op in RETRACT_FINGERPRINT_OPS


def _spelled_under(call: "_Call", entries: list[str]) -> list[str]:
    """A listing's names spelled under the directory the caller asked for.

    Listing a link to a directory, or a directory below one, lists the
    directory it reaches, and readdir names its children under the path
    it was handed, every link on it kept, as a walk through the links
    spells them. A path typed with ``..`` may name another directory once
    its links are followed first, so its children keep the walked name.

    Args:
        call (_Call): the readdir that ran.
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


def _operands(name: str, kwargs: dict[str, Any]) -> list[tuple[str, PathSpec]]:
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


@dataclass(frozen=True, slots=True)
class _SearchAnswer:
    """What a grouped answer was asked under, which its rows are checked
    against.

    Args:
        call (_Call): the search or read.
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

    call: "_Call"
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


@dataclass(slots=True)
class _Call:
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


def _joined(call: _Call, data: bytes, token: str | None) -> None:
    """Answer a whole read another cold read of its file fetched as a
    warm hit is answered: from memory, counting the window it asked for,
    recorded with the token that read kept, so the reader's session holds
    the version it read.

    Args:
        call (_Call): the read that joined.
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


def _names(call: _Call) -> bool:
    """Whether a lookup is of a path the running command's line names.

    Under ``read: fresh`` such a path is checked against the backend the
    first time the command looks it up (``Reconciler.reconcile_read``),
    whatever it asks first (``ls`` lists its operand before it stats it):
    a metadata command reads no bytes, so the cache gate never checks its
    operand, and a copy the backend replaced would stay cached. The answer
    is kept for the command, so its later lookups and the cache gate reuse
    it. The entries a walk reaches are left to their listings.

    Args:
        call (_Call): the admitted op.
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


def _check_moved(
    call: _Call, src: str, dst: str, names: Sequence[str] = ("",)
) -> list[str]:
    """Judge names in a folder a rename moves by both of their places,
    and return those with something below them still to judge.

    Refused is a name that would land where the session sees nothing, or
    that a path rule covers at one of the two places only.

    Args:
        call (_Call): the rename.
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


def _probed(call: _Call, mount: MountEntry) -> FileStat | None:
    """What the freshness probe of the running command got from the
    backend for a stat's path, None when it asked nothing.

    Under ``read: fresh`` the probe already asked the backend about the
    command's operand; asking again resolves through listings the command
    has not re-checked. A fresh stat asks again unless a size check can
    pin the read to this command's probe. A cache drop or a write
    retires that probe before it can answer.

    Args:
        call (_Call): the admitted op.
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


async def _fill_alone(
    manager: CacheManager,
    mount: MountEntry,
    path: PathSpec,
    limiter: ConcurrencyLimiter,
) -> None:
    """Warm the read cache with one file's own read, holding a permit of
    the mount's ``limiter`` while it reads.

    Args:
        manager (CacheManager): the mount's cache.
        mount (MountEntry): the mount serving the file.
        path (PathSpec): the file.
        limiter (ConcurrencyLimiter): how many such reads run at once.
    """
    async with limiter.acquire():
        await manager.fill(
            path, functools.partial(mount.call, "read", path.virtual)
        )


def _without_content(entry: FileEntry) -> FileEntry:
    """A search hit's row without its bytes, once they are served or let go.

    Args:
        entry (FileEntry): the hit.
    """
    return FileEntry(entry.path, entry.stat)


AdmitWrite = Callable[[Caller], AbstractAsyncContextManager[Caller]]


class Dispatcher:
    """Route a single VFS op to its mount and keep the file cache + index
    consistent.

    Owns the cache/IO coordination: cache lookups for read-caching
    backends, post-write file-cache eviction, and parent index
    invalidation. Constructed with the namespace (for
    addressing), cache store, and consistency policy; holds no other
    workspace state. The snapshot drift queue rides along because this
    is the one dispatcher: a strict restore's pending fingerprint checks must
    run before ANY op can touch a mount, and FUSE and ``ws.vfs``
    reach here without passing Workspace.dispatch. So does the
    workspace's write admission, which holds a write while a capture
    reads.
    """

    def __init__(
        self,
        namespace: Namespace,
        cache: FileCacheMixin,
        drift: DriftQueue | None = None,
        admit_write: AdmitWrite | None = None,
    ) -> None:
        self._namespace = namespace
        self._cache = cache
        self._reconciler = Reconciler(cache, namespace)
        self._drift = drift
        self._admit_write = admit_write
        self._writers = KeyLock()
        self._made = Made()
        self._landings: LandingMemory | None = None

    def set_landings(self, memory: LandingMemory | None) -> None:
        """Where landings under way are recorded, so a restart after a
        crash finishes the ones it cut off.

        Args:
            memory (LandingMemory | None): the workspace's record; None
                records none.
        """
        self._landings = memory

    def _boundary(self, mount: MountEntry | None, caller: Caller) -> Boundary:
        """The policy boundary for an op on a path ``mount`` owns.

        The mount's prefix and mode, or for a path above every mount an
        empty prefix and full write, governed by ``/``
        (``MountModePolicy``).

        Args:
            mount (MountEntry | None): the mount owning the path, None
                when no mount does.
            caller (Caller): who makes the op.
        """
        return Boundary(
            self._namespace.registry.policies,
            mount.prefix if mount is not None else "",
            mount.mode if mount is not None else MountMode.WRITE,
            self._namespace.registry.decisions,
            caller,
            mount.vfs.call_machine() if mount is not None else None,
        )

    @property
    def reconciler(self) -> Reconciler:
        return self._reconciler

    def _namespace_result(
        self, name: str, virtual: str, vis: Visibility | None
    ) -> list[str] | FileStat | None:
        """The namespace's own answer for a path no backend serves.

        Child mounts and symlinks are structure the dispatcher owns, so a
        directory that exists only because a mount or link sits below it
        still lists and stats. None for any other op, or when the
        namespace knows nothing at ``virtual``.

        Args:
            name (str): the dispatched op name.
            virtual (str): the virtual path being answered.
            vis (Visibility | None): the session's view.
        """
        if name == "readdir":
            prefixes = [
                m.prefix for m in self._namespace.registry.visible_mounts()
            ]
            return namespace_listing(vis, prefixes, self._namespace, virtual)
        if name == "stat":
            made = self._namespace.namespace_stat(virtual, vis)
            if made is None:
                return None
            named, nlink = made
            return FileStat(
                name=named,
                type=FileType.DIRECTORY,
                modified=self._made.iso(),
                nlink=nlink,
            )
        return None

    async def _gated_namespace(
        self,
        name: str,
        path: PathSpec,
        fallback: "list[str] | FileStat",
        report: OpReport | None,
        caller: Caller,
    ) -> Any:
        """Gate a namespace-served answer exactly like a backend one.

        The answer has no owning prefix (the gates see ""), but
        admission still fires: a policy that bounds readdir or stat by
        path must cover the synthetic answer too.

        Args:
            name (str): the dispatched op name.
            path (PathSpec): the op's path scope.
            fallback (list[str] | FileStat): the namespace's answer.
            report (OpReport | None): the caller's report, stamped when
                the answer is in hand.
            caller (Caller): who makes the op.
        """
        boundary = self._boundary(None, caller)
        write = name in POLICY_WRITE_OPS
        # A pre gate refuses before the answer exists, so it is not a
        # completed op and stays before the stamp.
        await boundary.admit(CALLS[name], path, write)
        _memory_answered(report)
        if name == "readdir" and isinstance(fallback, list):
            fallback = _visible_entries(
                fallback, path.virtual, caller.visibility
            )
        return await boundary.complete(CALLS[name], path, write, fallback)

    async def dispatch(
        self,
        name: str,
        path: PathSpec,
        /,
        *,
        caller: Caller | None = None,
        report: OpReport | None = None,
        **kwargs: Any,
    ) -> tuple[Any, IOResult]:
        """Run one op as ``caller`` on the mount that serves its path,
        under the workspace's ``max_memory``, which FUSE and ``ws.vfs``
        writes reach only here.

        An op of a command whose line was aborted does not begin. The
        cancel that ends the command's task is turns of the loop away
        from the event that asked for it (the line's waiter, then each
        shell waiting on the child that runs the command), and a busy
        command is back from its own turn sooner: it would start its
        next op, a whole tree's listing as soon as a ``stat``, before
        the cancel lands. The refusal is the one the shell makes between
        two commands, and TypeScript's ``guardDispatch`` makes for an op.
        What a stopped command wrote still lands (``run_landing``), as a
        killed program's writes stay in its files. A refused write closes
        the stream it was handed, as one that ran does, and records
        nothing.

        Args:
            name (str): the op.
            path (PathSpec): the path it names.
            caller (Caller | None): who makes the op; None for the caller
                bound here, as a host call outside any line is.
            report (OpReport | None): the caller's report.
            **kwargs (Any): the op's own arguments.

        Raises:
            MirageAbortError: the caller's line was aborted before the
                op began.
        """
        if caller is None:
            caller = current_caller()
        await task_turn()
        await while_paused(caller)
        if not in_landing():
            for event in caller.aborts or ():
                if event.is_set():
                    if name in ("write", "append", "pwrite"):
                        await close_quietly(kwargs.get("data"))
                    raise MirageAbortError()
        memory = self._namespace.registry.memory
        network = self._namespace.registry.network
        system_clock = self._namespace.registry.system_clock
        policies = self._namespace.registry.policies
        try:
            if name in OPENING_OPS and path.virtual.startswith(
                DESCRIPTOR_ROOTS
            ):
                path = _opened_path(path, caller)
            moved = None
            reading = _opened(caller) if name in UNLINKING_OPS else []
            taken: list[tuple[OpenedStat, FileStat | None]] = []
            written = _written_files(caller)
            if written:
                await self._hand_over(caller, written, name, path, kwargs)
            if (
                name in UNLINKING_OPS
                and (written or reading)
                and not kwargs.get("admit_only")
            ):
                dst = kwargs.get("dst")
                moved = (
                    self._spelled(path, last=False),
                    None if dst is None else self._spelled(dst, last=False),
                )
                taken = await _losing_name(reading, *moved)
            if self._admit_write is None or name not in POLICY_WRITE_OPS:
                answer = await run_with_system_clock(
                    system_clock,
                    run_with_egress(
                        network,
                        policies,
                        run_with_memory(
                            memory,
                            self._bound(name, path, caller, report, kwargs),
                            body=self._namespace.registry.body_limit,
                        ),
                        None
                        if caller.session is None
                        else caller.session.session_id,
                        op=True,
                    ),
                )
            else:
                async with self._admit_write(caller) as held:
                    answer = await run_with_system_clock(
                        system_clock,
                        run_with_egress(
                            network,
                            policies,
                            run_with_memory(
                                memory,
                                self._bound(name, path, held, report, kwargs),
                                body=self._namespace.registry.body_limit,
                            ),
                            None
                            if caller.session is None
                            else caller.session.session_id,
                            op=True,
                        ),
                    )
            if moved is not None:
                self._carry(written, *moved)
                _carry_opened(reading, taken, *moved)
            return answer
        finally:
            if name in POLICY_WRITE_OPS:
                changes = self._namespace.registry.changes
                dst = kwargs.get("dst")
                changed = [] if name in COPY_OPS else [path]
                if isinstance(dst, PathSpec):
                    changed.append(dst)
                for spec in changed:
                    changes.note(spec.virtual)
                    changes.note(self._spelled(spec))
            if name in ("write", "append", "pwrite"):
                await close_quietly(kwargs.get("data"))

    async def _hand_over(
        self,
        caller: Caller,
        written: list[FileDescription],
        name: str,
        path: PathSpec,
        kwargs: dict[str, Any],
    ) -> None:
        """Have a redirect, or a shell its ``exec`` moved, that writes a
        file this op reaches, by any spelling or, for a rename or removal,
        through a directory above it, commit what its command wrote so
        far, so the op finds what a descriptor's writes would have left
        there (``{ seq 3; wc -l < f; } > f``).

        Args:
            caller (Caller): the caller, whose ``streamed`` write them.
            written (list[FileDescription]): the caller's written files.
            name (str): the op.
            path (PathSpec): the op's path.
            kwargs (dict[str, Any]): its arguments, a destination among
                them.
        """
        reached = {
            self._spelled(p)
            for p in (
                path,
                *(v for v in kwargs.values() if isinstance(v, PathSpec)),
            )
        }
        for file in written:
            target = self._followed(file.where.virtual)
            if target in reached or (
                name in UNLINKING_OPS
                and owner_prefix(reached, target) is not None
            ):
                for files in caller.streamed:
                    await files.hold(file)

    def _carry(
        self,
        written: list[FileDescription],
        src: str,
        to: str | None,
    ) -> None:
        """Move each written description along a rename of its file or
        a directory above it; lose it to a removal of either or to a file
        renamed over it, as a descriptor keeps writing an unlinked file.
        The op's names are walked before it runs, as the kernel walks
        them, a final link itself: a rename can change the links that
        spelled them.
        shortcut: only the line's own ops are seen, so a change from
        another session or through FUSE leaves the old name bound; carry
        a backend's file identity once every VFS reports one.

        Args:
            written (list[FileDescription]): the caller's written files.
            src (str): what the op renamed or removed.
            to (str | None): where a rename put it, None for a removal.
        """
        for file in written:
            at = file.where.virtual
            if owner_prefix((src,), at) is not None:
                if to is None:
                    file.lost = True
                else:
                    file.landed = PathSpec.from_str_path(to + at[len(src) :])
            elif to is not None and owner_prefix((to,), at) is not None:
                file.lost = True

    def _followed(self, virtual: str) -> str:
        try:
            return self._namespace.follow(virtual)
        except CycleError:
            return virtual

    def _spelled(self, path: PathSpec, last: bool = True) -> str:
        """Where a path leads walked as typed, links before ``..``, its
        final link followed only when ``last``; a loop of links leaves
        it as typed.

        Args:
            path (PathSpec): the path as the caller named it.
            last (bool): whether to follow a link at the final name.
        """
        spelled = walk_spelling(path, self._namespace.follow)
        try:
            walked = (
                self._namespace.follow(spelled)
                if last
                else self._namespace.follow_parent(spelled)
            )
        except CycleError:
            walked = spelled
        return posixpath.normpath(walked)

    async def _bound(
        self,
        name: str,
        path: PathSpec,
        caller: Caller,
        report: OpReport | None,
        kwargs: dict[str, Any],
    ) -> tuple[Any, IOResult]:
        """Run one op with ``caller`` bound, so what runs below the
        dispatcher (a policy, a backend's record) reads the caller the
        dispatcher judges by. Its rule gate stays here: a policy's own
        read below is no call of the command's.

        Args:
            name (str): the op.
            path (PathSpec): the path it names.
            caller (Caller): who makes the op.
            report (OpReport | None): the caller's report.
            kwargs (dict[str, Any]): the op's own arguments.
        """
        token = bind_caller(caller.changed({"rule_gate": None}))
        try:
            if name == "read" and kwargs:
                _validate_read_window(path, kwargs)
            if (
                name == "read"
                and not kwargs.get("warm")
                and "retained" not in kwargs
            ):
                result, io = await self._read_refusing_dirs(
                    path, caller, report, kwargs
                )
            else:
                result, io = await self._dispatch(
                    name, path, caller, report=report, **kwargs
                )
            if hasattr(result, "__aiter__"):
                result = _with_memory(
                    result,
                    self._namespace.registry.memory,
                    self._namespace.registry.body_limit,
                )
            return result, io
        finally:
            reset_caller(token)

    async def _read_refusing_dirs(
        self,
        path: PathSpec,
        caller: Caller,
        report: OpReport | None,
        kwargs: dict[str, Any],
    ) -> tuple[Any, IOResult]:
        """A read that refuses a directory with GNU's EISDIR, at the path
        it was handed.

        A store answers a read of a directory in its own voice: ENOENT
        from a keyed store, whose directory is a set of keys rather than
        an object, an opaque error or no bytes from some drivers.
        So a read that fails or answers no bytes asks whether its path is
        a directory (``read_hit_a_dir``), and any other answer stands. A
        stream is judged as it is pulled; a live pipe is no directory.

        Args:
            path (PathSpec): the path as the caller named it.
            caller (Caller): who makes the read.
            report (OpReport | None): the caller's report.
            kwargs (dict[str, Any]): the read's own arguments.
        """
        try:
            data, io = await self._dispatch(
                "read", path, caller, report=report, **kwargs
            )
        except Exception as exc:
            if await self._read_hit_a_dir(path, caller, exc):
                raise eisdir(path) from None
            raise
        if isinstance(data, PipeStream):
            return data, io
        if hasattr(data, "__aiter__"):
            drained = self._drain_refusing_dirs(path, caller, data)
            await anext(drained)
            return drained, io
        if not data and await self._read_hit_a_dir(path, caller, None):
            raise eisdir(path)
        return data, io

    async def _drain_refusing_dirs(
        self, path: PathSpec, caller: Caller, source: AsyncIterator[bytes]
    ) -> AsyncIterator[bytes]:
        """A streamed read that refuses a directory once it fails or
        ends with no bytes.

        Run to its empty first step before it is handed on, as
        ``_primed`` runs a stream, so a caller that closes it before
        pulling still closes the read.

        Args:
            path (PathSpec): the path as the caller named it.
            caller (Caller): who makes the read.
            source (AsyncIterator[bytes]): the read's stream.
        """
        empty = True
        try:
            yield b""
            async for chunk in source:
                empty = empty and not chunk
                yield chunk
        except PipeClosed:
            raise
        except Exception as exc:
            if await self._read_hit_a_dir(path, caller, exc):
                raise eisdir(path) from None
            raise
        finally:
            await close_quietly(source)
        if empty and await self._read_hit_a_dir(path, caller, None):
            raise eisdir(path)

    async def _read_hit_a_dir(
        self, path: PathSpec, caller: Caller, exc: BaseException | None
    ) -> bool:
        """Whether a read of ``path`` that failed or answered no bytes
        reached a directory, probed as the caller.

        The probes are the dispatcher's own, no call of the command's, so
        its path rules do not judge them; the caller's hides do. A
        policy's refusal is the dispatcher's own answer rather than a
        store's, so it stands, and a dry run asks the gates only, so it
        probes nothing.

        Args:
            path (PathSpec): the path as the caller named it.
            caller (Caller): who made the read.
            exc (BaseException | None): the failure, None for no bytes.
        """
        if (
            caller.explaining is not None
            or isinstance(exc, (PolicyDenied, PolicyError))
            or is_confirmed_missing(exc, path)
        ):
            return False
        # A name the caller cannot see, or one whose walk crosses hidden
        # space, stays missing: probing past it, to its link's target,
        # would tell that it is there.
        if not sees(caller.visibility, self._namespace, path.virtual):
            return False
        prober = caller.changed({"rule_gate": None})
        # A read follows a final link, so the kind is its target's, as
        # GNU's cat calls a link to a directory one; the error keeps the
        # name as typed.
        try:
            followed = self._namespace.follow(path.virtual)
        except CycleError:
            return False
        return await read_hit_a_dir(
            functools.partial(
                self._lstat,
                prober,
                recheck_empty=isinstance(
                    exc, (FileNotFoundError, PermissionError)
                ),
            ),
            (
                path
                if followed == path.virtual
                else PathSpec.from_str_path(followed)
            ),
            exc,
        )

    async def _lstat(
        self, caller: Caller, path: PathSpec, *, recheck_empty: bool
    ) -> FileStat:
        """The entry at ``path`` itself, as lstat answers; raises when
        nothing is there.

        Args:
            caller (Caller): who asks.
            path (PathSpec): the path.
            recheck_empty (bool): a missing or denied key may now be a
                prefix, even when the seek probe saw an empty file.
        """
        fresh = False
        if recheck_empty:
            mount = self._namespace.try_mount_for(path.virtual)
            if mount is not None and mount.cache_manager is not None:
                probe = mount.cache_manager.probed_stat(path)
                fresh = (
                    probe is not None
                    and probe.type is FileType.FILE
                    and probe.size == 0
                    and mount.vfs._read_proves_file
                )
        row, _ = await self.dispatch(
            "stat", path, caller=caller, nofollow=True, fresh=fresh
        )
        if not isinstance(row, FileStat):
            raise enoent(path)
        return row

    async def _dispatch(
        self,
        name: str,
        path: PathSpec,
        caller: Caller,
        /,
        *,
        report: OpReport | None = None,
        **kwargs: Any,
    ) -> tuple[Any, IOResult]:
        # The dispatcher's own keywords: a read answered as it is pulled, a
        # read of what the backend holds now, past the file cache, a read
        # of what the file cache alone holds, and a stat of what the
        # backend holds now, past the mount's index.
        admit_only = name in {"write", "stat", "rename"} and bool(
            kwargs.pop("admit_only", False)
        )
        has_retained = "retained" in kwargs
        retained = kwargs.pop("retained", None)
        if has_retained and not (
            (name == "read" and isinstance(retained, bytes))
            or (name == "stat" and isinstance(retained, FileStat))
        ):
            raise TypeError(
                "retained is only valid for read bytes or a stat row"
            )
        prune = name == "files_containing" and kwargs.pop("prune", False)
        grouped = name == "search_files"
        search_prune = grouped and bool(kwargs.pop("prune", False))
        # A policy installed during admission or mount setup must also
        # invalidate permission to skip omitted files.
        search_policy_generation = (
            self._namespace.registry.policies.generation if grouped else None
        )
        seat: WriteSeat | None = kwargs.pop("batch", None)
        stream = name == "read" and bool(kwargs.pop("stream", False))
        consume_all = stream and kwargs.pop("consume_all", False) is True
        check_remaining = (
            kwargs.pop("check_remaining", None) if stream else None
        )
        direct = name == "read" and bool(kwargs.pop("direct", False))
        warm = name == "read" and bool(kwargs.pop("warm", False))
        fresh = name == "stat" and bool(kwargs.pop("fresh", False))
        reuse_probe = (
            name == "stat" and kwargs.pop("reuse_probe", False) is True
        )
        reuse_listing = (
            name == "stat" and kwargs.pop("reuse_listing", False) is True
        )
        metadata = kwargs.pop(WALK_METADATA_FIELDS, None)
        depth = kwargs.pop(WALK_REMAINING_DEPTH, None)
        if name == "readdir" and "options" in kwargs:
            raise TypeError(
                "readdir() got an unexpected keyword argument 'options'"
            )
        listing = name == "readdir" or (
            name == "read_tree" and bool(kwargs.get("level"))
        )
        if listing:
            kwargs.pop("_read_depth", None)
        # The command's gate judges its own calls; a metadata call passes,
        # as its guards let stat pass, unless it only asks admission, and a
        # walk guard reads nothing: the rule judges each read it guards. A
        # warm read is judged in the cache stage, held or not: its answer
        # stands in for the read (a search's ruled-out file is read as
        # empty), so it meets the rule the read would.
        rule_gate = (
            None
            if (name in METADATA_OPS and not admit_only)
            or name == "before_full_walk"
            or warm
            else caller.rule_gate
        )
        if name == "read_many":
            offered = await self._read_many(
                [path, *kwargs.pop("paths", ())],
                caller,
                kwargs.get("first_lines"),
                kwargs.get("last_lines"),
                _requested_metadata(metadata, path),
            )
            return offered, IOResult()
        if name == "batch_read":
            batch = await self._batch_read(
                [path, *kwargs.pop("paths", ())],
                caller,
                kwargs.pop("stats", {}),
                kwargs.pop("hold", True),
            )
            return batch, IOResult()
        await self._prepare(caller)
        # With no walk guard on any mount, no path reaches one to ask.
        if name == "before_full_walk" and not any(
            _guards_walks(m.vfs, self._walk_bound(m, caller))
            for m in self._namespace.registry.mounts()
        ):
            return None, IOResult()
        call = await self._walk(
            name, path, kwargs, rule_gate, report, caller, fresh
        )
        call.stream = stream
        call.consume_all = consume_all
        call.check_remaining = check_remaining
        call.direct = direct
        call.warm = warm
        call.fresh = fresh
        call.reuse_probe = fresh and reuse_probe
        call.reuse_listing = fresh and reuse_listing
        call.seat = seat if name == "write" else None
        if (
            listing
            and isinstance(depth, _DirectoryReadDepth)
            and depth.path is path
            and type(depth.depth) is int
            and depth.depth > 1
        ):
            call.remaining_depth = depth.depth
        if (name == "stat" or listing) and metadata is not None:
            call.metadata_fields = _requested_metadata(metadata, path)
        if not admit_only:
            await self._refuse_rename(call)
        if report is not None:
            report.path = call.path.virtual
        if has_retained:
            return await self._judge_held(call, retained), IOResult()
        if admit_only:
            self._follow(call)
            if name == "stat":
                serving = self._namespace.try_mount_for(call.path.virtual)
                if report is not None and serving is not None:
                    key = mount_key(
                        call.path.virtual, serving.prefix.rstrip("/")
                    )
                    report.store = f"{id(serving.vfs)}:{key}"
                _memory_answered(report)
                return None, IOResult()
            mount = self._namespace.try_mount_for(call.path.virtual)
            if mount is None:
                raise enoent(call.path.virtual)
            if name == "rename":
                await self._refuse_cross_mount(call, mount)
            await self._admit(call, mount, CALLS[name])
            await self._refuse_escapes(call, mount)
            _memory_answered(report)
            return None, IOResult()
        if self._table_answers(name, call.path.virtual, kwargs):
            return (
                self._on_device(
                    name,
                    call.path.virtual,
                    await self._table_call(
                        name, call.path, kwargs, report, caller
                    ),
                ),
                IOResult(),
            )
        self._follow(call)
        if report is not None:
            report.path = call.path.virtual
        await self._walk_operands(call)
        if name in XATTR_OPS:
            return (
                await self._answer_xattr(
                    name, call.path, kwargs, report, caller
                ),
                IOResult(),
            )
        if name == "statfs":
            return await self._statfs(call.path, caller), IOResult()
        mount = self._namespace.try_mount_for(call.path.virtual)
        if (
            name == "rmdir"
            and mount is not None
            and mount.prefix == norm_dir(call.path.virtual)
        ):
            raise ebusy(call.path)
        # A cross-mount search has no per-file revision map to check
        # before trusting a miss from the current-content index.
        if (
            name == "files_containing"
            and caller.mount is None
            and mount is not None
            and mount.revisions
        ):
            return None, IOResult()
        if grouped and (
            mount is None
            or mount.retiring
            or not mount.vfs.supports(name)
            or keeps_versions(mount.write)
            or caller.explaining is not None
        ):
            return None, IOResult()
        if prune and (
            mount is None
            or not mount.vfs.search_covers_tree
            or mount.caches_reads
            or mount.vfs.searchable is not None
            or mount.revisions
            or self._namespace.registry.descendant_mounts(call.path.virtual)
            or hidden_under(call.vis, call.path.virtual)
            or (
                caller.rule_gate and caller.rule_gate.scopes(call.path.virtual)
            )
        ):
            return None, IOResult()
        # A mount with no walk guard has nothing to refuse, so a command
        # asks every mount it walks and only a guard costs a call.
        if name == "before_full_walk" and (
            mount is None
            or not _guards_walks(mount.vfs, self._walk_bound(mount, caller))
        ):
            return None, IOResult()
        # The cache stage answers first where the file cache decides: a
        # call standing in for a read gives way to the read for a file it
        # holds, which is judged, and a warm read answers whether it holds
        # one, judged as the read it stands in for. A content shortcut
        # also gives way when a post_vfs policy would judge its answer:
        # a count or a checksum carries none of the bytes it would judge.
        # Line queries see current content. Version-aware checksums and
        # follow streams receive the revision through their mount.
        if (
            name in READ_SHORTCUT_OPS
            and (
                (
                    name not in {"checksum", "follow"}
                    and mount is not None
                    and call.path.virtual in mount.revisions
                )
                or await self._namespace.registry.policies.wants_for(
                    "post_vfs", _session_id(caller)
                )
            )
        ) or (name in READ_STAND_IN_OPS and await self._held(call, mount)):
            _memory_answered(report)
            return None, IOResult()
        if warm:
            held = await self._held(call, mount)
            if caller.rule_gate is not None:
                _judge(caller.rule_gate, call.typed, call.walked, call.path)
            _memory_answered(report)
            return (True if held else None), IOResult()
        if mount is None:
            return (
                self._on_device(
                    name, call.path.virtual, await self._answer_unmounted(call)
                ),
                IOResult(),
            )
        namespace = self._namespace
        registry = namespace.registry
        policies = registry.policies
        level_state = (
            (
                policies.generation,
                registry.version,
                registry.changes.count,
                namespace.symlink_targets(),
                mount.vfs.listing_stat_version,
            )
            if name == "read_tree"
            and kwargs.get("level")
            and mount.index.ttl <= 0
            else None
        )
        across = self._copy_target(call, mount)
        if across is None:
            await self._refuse_cross_mount(call, mount)
        if await self._declines(call):
            if across is not None:
                raise exdev(call.path)
            if call.name in ("files_containing", "search_files"):
                return None, IOResult()
            raise walk_declined(str(mount.vfs.name), call.name, call.path)
        mark = declared(type(mount.vfs), name) or CALLS.get(name)
        if mark is None:
            raise enotsup(str(mount.vfs.name), name, call.path)
        # mkdir(2) looks its name up first, so on a read-only region that
        # lookup answers for the mode, after every other policy has spoken.
        # A dry run never looks, so it explains the mode's refusal.
        looks_up = (
            name == "mkdir"
            and caller.explaining is None
            and effective_path_mode(
                call.path.virtual,
                mount.prefix,
                mount.mode,
                session_access(caller.session),
            )
            == MountMode.READ
        )
        # A content shortcut stands in for a read and is admitted as one,
        # as a warm read is, so a policy that judges reads judges it; the
        # backend still answers the shortcut.
        admitted = (
            declared(type(mount.vfs), "read") or CALLS["read"]
            if name in READ_SHORTCUT_OPS
            else mark
        )
        boundary = await self._admit(
            call, mount, admitted, judge_mode=not looks_up
        )
        if name == "read" and call.kwargs:
            mount.refuse_keywords(name, call.kwargs)
        if looks_up:
            await _mkdir_on_read_only(
                functools.partial(self._walk_stat, caller),
                mount.prefix,
                mount.mode,
                call.path,
                bool(call.kwargs.get("parents")),
                caller,
            )
            await boundary.complete(mark, call.path, call.write, None)
            return None, IOResult()
        if across is not None:
            await self._copy_across(call, mount, across)
            await boundary.complete(mark, call.path, call.write, None)
            return None, IOResult()
        await mount.ensure_ready()
        for named in (call.path, call.kwargs.get("dst")):
            if isinstance(named, PathSpec) and not mount.spells(named.virtual):
                await self._refuse_unspelled(call, mount, named)
        stage = (
            caller.stage
            if mount.write is WritePolicy.STAGED
            and caller.stage is not None
            and caller.stage.open
            else None
        )
        if stage is not None:
            held = await self._staged(call, mount, stage, boundary, mark)
            if held is not _UNHELD:
                return held, IOResult()
        served = await self._serve_cached(call, mount, boundary, mark)
        if served is not None:
            return _seen_held(
                stage, call, _unfollowed(call, served)
            ), IOResult()
        if search_policy_generation is not None or name == "files_containing":
            collect = functools.partial(
                self._perform,
                name,
                kwargs,
                caller,
                call,
                mount,
                boundary,
                mark,
            )
            if search_policy_generation is not None:
                candidates = await trace_search(
                    name,
                    lambda: self._file_batch(
                        call,
                        mount,
                        search_prune,
                        search_policy_generation,
                        collect,
                    ),
                )
                return candidates, IOResult()
            result = await trace_search(name, collect)
        else:
            result = await self._perform(
                name, kwargs, caller, call, mount, boundary, mark
            )
        if level_state is not None and result is not None:
            # Recheck the listed directory before each use. A link above
            # it can redirect the walk without touching the old target.
            policy_generation, mount_version, count, links, version = (
                level_state
            )
            listed = (call.path.virtual,)
            vis = call.vis
            session_id = _session_id(caller)
            coded_only = call.rule_gate is not None

            async def current() -> bool:
                return (
                    not await policies.wants_for(
                        "pre_vfs", session_id, coded_only=coded_only
                    )
                    and not await policies.wants_for("post_vfs", session_id)
                    and policies.generation == policy_generation
                    and registry.version == mount_version
                    and namespace.symlink_targets() is links
                    and version is not None
                    and mount.vfs.listing_stat_version == version
                    and not registry.changes.reached_since(count, listed)
                    and caller.visibility is vis
                )

            if not await current():
                return None, IOResult()
            if isinstance(result, list):
                names = [entry.rsplit("/", 1)[-1] for entry in result]
                result = WalkRows({}, current, names)
            elif isinstance(result, dict):
                result = WalkRows(result, current)
        if prune and result is None:
            raise walk_declined(str(mount.vfs.name), name, call.path)
        return _seen_held(stage, call, _unfollowed(call, result)), IOResult()

    async def _read_many(
        self,
        paths: list[PathSpec],
        caller: Caller,
        first_lines: int | None,
        last_lines: int | None,
        metadata_fields: MetadataFields,
    ) -> FileBatch | None:
        """Admit explicit reads before any grouped request to the mount."""
        policies = self._namespace.registry.policies
        generation = policies.generation
        if (
            caller.explaining is not None
            or await policies.wants_for("pre_vfs", _session_id(caller))
            or await policies.wants_for("post_vfs", _session_id(caller))
        ):
            return None
        await self._prepare(caller)
        mount = self._namespace.try_mount_for(paths[0].virtual)
        if (
            mount is None
            or mount.retiring
            or not mount.vfs.supports("read_many")
            or (first_lines == 0 and not mount.vfs._batches_stats)
            or (
                first_lines is None
                and last_lines is None
                and mount.vfs._windowed_batches_only
            )
            or not (
                mount.vfs.supports("read")
                or (
                    first_lines == 0
                    and mount.vfs.supports_metadata_projection
                    and mount.vfs.supports("stat")
                )
            )
            or mount.caches_reads
            or keeps_versions(mount.write)
            or mount.read.policy is ReadPolicy.FRESH
        ):
            return None
        await mount.ensure_ready()
        if (
            first_lines != 0
            or mount.index.ttl != 0
            or mount.revisions
            or not mount.vfs.supports_metadata_projection
        ):
            metadata_fields = MetadataFields.ALL
        mark = declared(type(mount.vfs), "read") or CALLS["read"]
        admitted: dict[str, _Call] = {}
        for path in paths:
            if path.virtual in admitted:
                continue
            call = await self._batch_read_call(path, mount, caller, mark)
            if call is not None:
                admitted[path.virtual] = call
        if (
            not admitted
            or policies.generation != generation
            or mount.retiring
            or any(
                self._namespace.try_mount_for(name) is not mount
                or not self._batch_readable(name, mount, caller)
                for name in admitted
            )
        ):
            return None
        try:
            batch = await self._file_batch(
                next(iter(admitted.values())),
                mount,
                False,
                generation,
                lambda: mount.read_many(
                    list(admitted),
                    READ_AHEAD_BYTES,
                    first_lines,
                    last_lines,
                    explicit=True,
                    metadata_fields=metadata_fields,
                ),
                explicit=True,
            )
            # Named files are read as one answer, never a page at a time.
            return batch if isinstance(batch, FileBatch) else None
        except FS_ERRORS + (MemoryExhausted,) as exc:
            logger.debug("read-ahead on %s dropped: %s", mount.prefix, exc)
            return None

    async def _batch_read_call(
        self, path: PathSpec, mount: MountEntry, caller: Caller, mark: VfsCall
    ) -> _Call | None:
        """The read of ``path`` a grouped request to ``mount`` may fetch
        bytes for, walked and admitted now, or None to leave the path to
        its own read.

        Args:
            path (PathSpec): the file, as the command names it.
            mount (MountEntry): the mount the grouped request goes to.
            caller (Caller): the command reading it.
            mark (VfsCall): what the mount's VFS declares for a read.
        """
        virtual = path.virtual
        gate = caller.rule_gate
        if (
            virtual.endswith("/")
            or path.raw_path.endswith("/")
            or path.walk_error is not None
            or path.dotted is not None
            or not path.resolved
            or self._namespace.try_mount_for(virtual) is not mount
            or self._table_answers("read", virtual, {})
            or (gate is not None and gate.scopes(virtual))
            or not self._batch_readable(virtual, mount, caller)
        ):
            return None
        try:
            call = await self._walk(
                "read", path, {"filetype": None}, gate, None, caller
            )
            self._follow(call)
            if call.path.virtual != virtual or call.renders_read(mount):
                return None
            await self._refuse_cross_mount(call, mount)
            await self._admit(call, mount, mark)
        except FS_ERRORS as exc:
            logger.debug("read-ahead passes over %s: %s", path, exc)
            return None
        return call

    def _batch_readable(
        self, virtual: str, mount: MountEntry, caller: Caller
    ) -> bool:
        """Whether the mount's stored bytes can answer this path now."""
        key = mount_key(virtual, mount.prefix.rstrip("/"))
        stage = caller.stage
        return (
            sees(caller.visibility, self._namespace, virtual)
            and self._stored_batch_path(virtual)
            and virtual not in mount.revisions
            and revision_for(virtual) is None
            and not mount.holds_live_pipe(virtual)
            and not self._writers.held(f"{id(mount.vfs)}:{key}")
            and not self._batch_redirected(virtual, caller)
            and (stage is None or not stage.open or not stage.under(virtual))
        )

    def _can_confirm_missing(self, call: _Call, mount: MountEntry) -> bool:
        """Whether a stored-key miss would be the namespace's answer too."""
        path = call.typed
        virtual = call.path.virtual
        caller = current_caller()
        owner = f"{id(mount.vfs)}:"
        key = "/" + mount_key(virtual, mount.prefix.rstrip("/"))

        def overlaps(held: str) -> bool:
            if not held.startswith(owner):
                return False
            other = "/" + held[len(owner) :]
            return under_path(key, other) or under_path(other, key)

        return (
            virtual == path.virtual
            and not path.raw_path.endswith("/")
            and path.walk_error is None
            and path.dotted is None
            and path.resolved
            and norm_dir(virtual) != mount.prefix
            and not mount.retiring
            and self._namespace.try_mount_for(virtual) is mount
            and caller.session is call.caller.session
            and caller.visibility is call.vis
            and not self._namespace.namespace_stat(virtual, call.vis)
            and self._batch_readable(virtual, mount, caller)
            and not self._writers.any_held(overlaps)
            and not (call.name == "read" and call.renders_read(mount))
        )

    async def _file_batch(
        self,
        call: _Call,
        mount: MountEntry,
        prune: bool,
        policy_generation: int,
        collect: Callable[
            [],
            Awaitable[
                list[FileEntry | MissingPathError]
                | AsyncIterator[SearchPage]
                | None
            ],
        ],
        *,
        explicit: bool = False,
    ) -> FileBatch | SearchCursor | None:
        """Capture freshness before running a grouped search or read."""
        prefix = mount.prefix.rstrip("/")
        scope = (prefix or "/") if explicit else call.path.virtual
        # A versioned driver may be changed outside workspace operations.
        version = mount.vfs.listing_stat_version if explicit else None
        changes = self._namespace.registry.changes
        policies = self._namespace.registry.policies

        def covering() -> bool:
            return (
                prune
                and mount.vfs.search_covers_tree
                and mount.vfs.searchable is None
                and not mount.caches_reads
                and not mount.revisions
                and not current_caller().revisions
                and not mount.holds_live_pipe(scope)
                and call.typed.virtual == scope
                and not self._namespace.registry.descendant_mounts(scope)
                and not self._namespace.link_stats_below(scope)
                and not hidden_under(call.vis, scope)
                and not self._batch_redirected(scope, current_caller())
            )

        collector = call.kwargs.get("search_budget")
        if isinstance(collector, BatchCollector) and not covering():
            collector.page_files = None

        def let_go() -> None:
            if isinstance(collector, BatchCollector):
                collector.let_go()

        async def ask() -> tuple[
            _SearchAnswer, list[Any] | SearchCursor | None
        ]:
            answer = _SearchAnswer(
                call,
                mount,
                explicit,
                scope,
                prefix,
                version,
                changes.count,
                self._namespace.symlink_targets(),
                covering,
                policy_generation,
                let_go,
            )
            result = await collect()
            if (
                result is None
                or isinstance(result, list)
                or not isinstance(collector, BatchCollector)
            ):
                return answer, cast("list[Any] | None", result)
            collector.cursor = SearchCursor(
                result, functools.partial(self._held_batch, answer)
            )
            await collector.cursor.turn()
            return answer, collector.cursor

        answer, result = await ask()
        # A change below the scope leaves a paged answer, a snapshot, what it
        # was. One at the scope or above it, a cache drop, leaves nothing the
        # answer holds fit to read.
        paged = isinstance(result, SearchCursor)
        if (
            result is not None
            and not explicit
            and changes.reached_since(answer.count, (scope,), above=paged)
            and policies.generation == policy_generation
            and current_caller().visibility is call.vis
            and not mount.retiring
            and self._namespace.try_mount_for(scope) is mount
            and not await policies.wants_for(
                "pre_vfs", _session_id(current_caller())
            )
            and not await policies.wants_for(
                "post_vfs", _session_id(current_caller())
            )
        ):
            # The change landed while the mount searched, so the answer
            # cannot stand in for the walk. Ask once more, which costs one
            # search where the walk reads every file, as long as the search
            # is still admitted as it was (no policy, hide or mount changed
            # since) and no file policy applies to the session now, which a
            # fresh search would have to answer to.
            if isinstance(result, SearchCursor):
                await result.aclose()
            if isinstance(collector, BatchCollector):
                collector.drop_page()
            answer, result = await ask()
        if result is None or isinstance(result, SearchCursor):
            return result
        if self._namespace.try_mount_for(scope) is not mount:
            return None
        return self._held_batch(answer, result)

    def _held_batch(
        self,
        answer: _SearchAnswer,
        rows: Sequence[FileEntry | MissingPathError],
        after: PageOrder | None = None,
    ) -> FileBatch | None:
        """Hold the rows of one answer, or of one page of it, for the walk.

        Args:
            answer (_SearchAnswer): what the rows were asked under.
            rows (Sequence[FileEntry | MissingPathError]): the rows.
            after (PageOrder | None): the rows before a page, which its rows
                must follow: a page has let earlier files go unread, so a
                row that breaks the index's promise cannot be repaired and
                fails the search. None for a whole answer.
        """
        call, mount, explicit = answer.call, answer.mount, answer.explicit
        scope, prefix, version = answer.scope, answer.prefix, answer.version
        count, links, covering = answer.count, answer.links, answer.covering
        policy_generation = answer.policy_generation
        changes = self._namespace.registry.changes
        policies = self._namespace.registry.policies
        held: dict[str, FileEntry | MissingPathError | None] = {}
        # The host may have hidden more since the search began.
        vis = current_caller().visibility
        complete = True
        scope_key = scope[len(prefix) :].strip("/")
        if (
            after is not None
            and self._namespace.try_mount_for(scope) is not mount
        ):
            raise SearchIndexError(posix_phrase(FsCondition.ENOENT))
        for entry in rows:
            key = entry.path.vfs_path
            # A page may name the searched folder itself, which the walk is
            # in already.
            if after is not None and key == scope_key:
                continue
            if "\0" in key or any(
                part in {"", ".", ".."} for part in key.split("/")
            ):
                if after is not None:
                    raise SearchIndexError(
                        f"search index named an invalid path: '{key}'"
                    )
                complete = False
                continue
            virtual = prefix + "/" + key
            if (
                not under_path(virtual, scope)
                or self._namespace.try_mount_for(virtual) is not mount
                or not sees(vis, self._namespace, virtual)
                or not self._stored_batch_path(virtual)
            ):
                continue
            if after is not None:
                after.follow(key)
            # A duplicate or inconsistently named hit is only a candidate.
            if virtual in held or entry.path.virtual not in {
                virtual,
                "/" + key,
            }:
                held[virtual] = None
            else:
                held[virtual] = entry

        scope_checked_at = count
        scope_clean = True

        def unchanged_within_scope(virtual: str) -> bool:
            nonlocal scope_checked_at, scope_clean
            current_count = changes.count
            if scope_clean and current_count != scope_checked_at:
                scope_clean = not changes.reached_since(
                    scope_checked_at, (scope,)
                )
                scope_checked_at = current_count
            # The caller has confined the path to this scope. A dirty
            # subtree still permits individual files that no write reached.
            return scope_clean or (
                virtual != scope
                and not changes.reached_since(count, (virtual,))
            )

        def candidates_current(path: PathSpec | None = None) -> bool:
            if (
                version is not None
                and mount.vfs.listing_stat_version != version
            ):
                return False
            virtual = scope if path is None else path.virtual
            # Hits go through live admission. Omissions skip it, so their
            # original permission to skip a read must still hold.
            if (path is None or virtual not in held) and (
                not mount.vfs.search_covers_tree
                or policies.generation != policy_generation
            ):
                return False
            caller = current_caller()
            stage = caller.stage
            return (
                complete
                and (not explicit or policies.generation == policy_generation)
                and caller.session is call.caller.session
                and caller.visibility is call.vis
                and under_path(virtual, scope)
                and self._namespace.try_mount_for(virtual) is mount
                and not mount.retiring
                and self._namespace.symlink_targets() is links
                and (
                    (path is None and after is not None)
                    or unchanged_within_scope(virtual)
                )
                and (
                    self._batch_readable(virtual, mount, caller)
                    if path is not None
                    else stage is None
                    or not stage.open
                    or not stage.under(virtual)
                )
            )

        def can_prune() -> bool:
            return covering() and candidates_current()

        # File hits a search named without their bytes, read together when
        # the command reaches the first of them: the hit it asks for, then
        # the ones after it in name order, the order a walk reads them in,
        # as many as a held read-ahead reads (``READ_AHEAD_HELD`` files
        # whose known sizes fit in ``READ_AHEAD_BYTES``) and the reader may
        # still read (``ahead``, the files its walk limit leaves). Each is admitted
        # as its own read would be before its bytes are fetched, and none
        # is fetched while a file policy watches reads; a hit left out is
        # read on its own. The bytes of one such read are held until
        # served, and let go when the next one starts.
        unread: set[str] = set()
        tried: set[str] = set()
        if (
            not explicit
            and mount.vfs.supports("read_many")
            and not mount.vfs._windowed_batches_only
            and mount.vfs.supports("read")
            and not mount.caches_reads
            and not keeps_versions(mount.write)
            and mount.read.policy != ReadPolicy.FRESH
        ):
            unread = {
                virtual
                for virtual, entry in held.items()
                if isinstance(entry, FileEntry)
                and entry.content is None
                and (
                    entry.stat is None or entry.stat.type != FileType.DIRECTORY
                )
            }
        read_mark = declared(type(mount.vfs), "read") or CALLS["read"]
        # The hits in walk order (``walk_order``: depth first, each
        # folder's entries by name), ordered once: each fetch looks on from
        # its first hit, and back from ``earliest``, before which no hit is
        # unread, so a fetch never sorts what is left.
        order = sorted(unread, key=walk_place)
        position = {name: at for at, name in enumerate(order)}
        earliest = 0
        fetched: list[str] = []
        fetching = asyncio.Lock()

        def walk_from(first: str) -> Iterator[str]:
            nonlocal earliest
            at = position[first]
            yield first
            for later in range(at + 1, len(order)):
                yield order[later]
            while earliest < at and order[earliest] not in unread:
                earliest += 1
            for before in range(earliest, at):
                yield order[before]

        async def fetchable(caller: Caller) -> bool:
            return not (
                caller.explaining is not None
                or await policies.wants_for("pre_vfs", _session_id(caller))
                or await policies.wants_for("post_vfs", _session_id(caller))
            )

        def known_size(virtual: str) -> int | None:
            entry = held.get(virtual)
            if isinstance(entry, FileEntry) and entry.stat is not None:
                return entry.stat.size
            return None

        async def window(
            first: PathSpec, caller: Caller, ahead: int | None, generation: int
        ) -> list[str]:
            chosen: list[str] = []
            left = READ_AHEAD_BYTES
            most = (
                READ_AHEAD_HELD
                if ahead is None
                else min(READ_AHEAD_HELD, ahead + 1)
            )
            for name in walk_from(first.virtual):
                if len(chosen) == most:
                    break
                if name != first.virtual and name not in unread:
                    continue
                size = known_size(name)
                if size is not None and size > left:
                    if size <= READ_AHEAD_BYTES:
                        break
                    unread.discard(name)
                    continue
                path = (
                    first
                    if name == first.virtual
                    else PathSpec.from_str_path(name)
                )
                if (
                    not candidates_current(path)
                    or await self._batch_read_call(
                        path, mount, caller, read_mark
                    )
                    is None
                ):
                    unread.discard(name)
                    continue
                chosen.append(name)
                left -= size or 0
            # The admissions above awaited: what they admitted holds only
            # while no policy landed and each hit is still current. The
            # generation is compared after the awaited check, so a policy
            # added while it ran is seen too.
            if (
                not await fetchable(caller)
                or policies.generation != generation
            ):
                return []
            return [
                name
                for name in chosen
                if candidates_current(
                    first
                    if name == first.virtual
                    else PathSpec.from_str_path(name)
                )
            ]

        async def fetch(first: PathSpec, ahead: int | None) -> None:
            nonlocal earliest
            for virtual in fetched:
                entry = held.get(virtual)
                if isinstance(entry, FileEntry) and entry.content is not None:
                    held[virtual] = _without_content(entry)
                    unread.add(virtual)
                    earliest = min(earliest, position[virtual])
            fetched.clear()
            caller = current_caller()
            generation = policies.generation
            if not await fetchable(caller):
                unread.clear()
                return
            unread.discard(first.virtual)
            names = await window(first, caller, ahead, generation)
            if not names or policies.generation != generation:
                return
            tried.update(names)
            try:
                rows = await mount.read_many(
                    names, READ_AHEAD_BYTES, None, None
                )
            except FS_ERRORS + (MemoryExhausted,) as exc:
                logger.debug("hits on %s read one by one: %s", scope, exc)
                rows = None
            kept = 0
            for row in rows or ():
                if isinstance(row, MissingPathError) or row.content is None:
                    continue
                entry = held.get(row.path.virtual)
                if (
                    not isinstance(entry, FileEntry)
                    or entry.content is not None
                ):
                    continue
                # The read's own row describes the bytes it answered,
                # which may be newer than the search's.
                held[row.path.virtual] = replace(
                    entry,
                    stat=entry.stat if row.stat is None else row.stat,
                    content=row.content,
                )
                unread.discard(row.path.virtual)
                fetched.append(row.path.virtual)
                kept += 1
            if not kept:
                unread.clear()

        async def read(
            path: PathSpec, ahead: int | None = None, *, take: bool = False
        ) -> bytes | None:
            if path.virtual in unread:
                async with fetching:
                    if path.virtual in unread:
                        await fetch(path, ahead)
            entry = held.get(path.virtual)
            if entry is None or (
                isinstance(entry, FileEntry) and entry.content is None
            ):
                return None
            if take and isinstance(entry, FileEntry):
                held[path.virtual] = _without_content(entry)
            answer = await self._batch_hit(
                "read", path, entry, mount, candidates_current
            )
            if path.virtual in fetched and isinstance(entry, FileEntry):
                fetched.remove(path.virtual)
                if not take:
                    held[path.virtual] = _without_content(entry)
            return answer if isinstance(answer, bytes) else None

        async def retained_read(path: PathSpec) -> bytes | None:
            entry = held.get(path.virtual)
            if not isinstance(entry, FileEntry) or entry.content is None:
                return None
            extension = get_extension(path.virtual)

            def current(p: PathSpec | None) -> bool:
                return not mount.renders(extension) and candidates_current(p)

            answer = await self._batch_hit("read", path, entry, mount, current)
            return answer if isinstance(answer, bytes) else None

        async def stat(path: PathSpec) -> FileStat | None:
            entry = held.get(path.virtual)
            if entry is None or (
                isinstance(entry, FileEntry) and entry.stat is None
            ):
                return None
            answer = await self._batch_hit(
                "stat", path, entry, mount, candidates_current
            )
            return answer if isinstance(answer, FileStat) else None

        def leaves(path: PathSpec) -> bool:
            entry = held.get(path.virtual)
            if isinstance(entry, MissingPathError):
                return False
            if entry is not None and entry.content is not None:
                return not candidates_current(path)
            return path.virtual not in unread and path.virtual not in tried

        def fetches(path: PathSpec) -> bool:
            return path.virtual in unread

        if explicit and not held:
            return None
        paths = dict.fromkeys(
            name
            for name, entry in held.items()
            if not isinstance(entry, MissingPathError)
        ).keys()
        return FileBatch(
            paths,
            candidates_current,
            read,
            stat,
            retained_read,
            can_prune,
            leaves,
            fetches,
            answer.let_go,
        )

    def _stored_batch_path(self, virtual: str) -> bool:
        """Whether a search hit names the backend path its read reaches."""
        try:
            return self._namespace.follow(virtual) == virtual
        except CycleError as exc:
            logger.debug(
                "search candidate %s reaches a link loop: %s", virtual, exc
            )
            return False

    def _batch_redirected(self, virtual: str, caller: Caller) -> bool:
        """Whether an output descriptor can replace a search answer."""
        for file in _written_files(caller):
            if under_path(self._followed(file.where.virtual), virtual):
                return True
        return caller.output_file is not None and under_path(
            self._followed(caller.output_file), virtual
        )

    async def _batch_hit(
        self,
        name: Literal["read", "stat"],
        path: PathSpec,
        entry: FileEntry | MissingPathError,
        mount: MountEntry,
        current: Callable[[PathSpec | None], bool],
    ) -> bytes | FileStat | None:
        """Use a retained value through the ordinary per-file boundary."""
        if not current(path):
            return None
        caller = current_caller()
        await while_paused(caller)
        await self._prepare(caller)
        call = await self._walk(
            name,
            path,
            {"filetype": None} if name == "read" else {},
            caller.rule_gate if name == "read" else None,
            None,
            caller,
        )
        if (
            call.path.virtual != path.virtual
            or not current(path)
            or (name == "read" and not mount.vfs.supports("read"))
            or (
                name == "stat"
                and (
                    (mount.read.policy is ReadPolicy.FRESH and _names(call))
                    or _probed(call, mount) is not None
                )
            )
        ):
            return None

        if isinstance(entry, MissingPathError):
            if not self._can_confirm_missing(
                call, mount
            ) or not mount.vfs.supports(name):
                return None
            await self._admit(
                call, mount, declared(type(mount.vfs), name) or CALLS[name]
            )

            def still_missing() -> bool:
                return current(path) and self._can_confirm_missing(call, mount)

            if still_missing():
                raise confirm_missing(path, still_missing)
            return None

        answer = entry.stat if name == "stat" else entry.content
        if answer is None:
            return None

        async def as_served(held: bytes | FileStat) -> bytes | FileStat | None:
            if isinstance(held, bytes):
                return None if await self._held(call, mount) else held
            row = await self._stat_row(
                call, mount, await _sized(mount, call.path, held)
            )
            return row if isinstance(row, FileStat) else None

        def still_current(followed: PathSpec) -> bool:
            return followed.virtual == path.virtual and current(path)

        token = bind_caller(caller.changed({"rule_gate": None}))
        try:
            result = await self._judge_held(
                call, answer, current=still_current, prepare=as_served
            )
            if result is None or not current(path):
                return None
            await mount.observe_batch_hit(path)
            if not current(path):
                return None
            if isinstance(answer, bytes):
                recording = set_mount_context(mount.mount_id)
                try:
                    record(
                        name,
                        call.path.virtual,
                        str(mount.vfs.name),
                        len(answer),
                        start_op(),
                        fingerprint=entry.stat.fingerprint
                        if entry.stat
                        else None,
                        revision=entry.stat.revision if entry.stat else None,
                    )
                finally:
                    reset_caller(recording)
            return result
        finally:
            reset_caller(token)

    async def _perform(
        self,
        name: str,
        kwargs: dict[str, Any],
        caller: Caller,
        call: _Call,
        mount: MountEntry,
        boundary: Boundary,
        mark: VfsCall,
    ) -> Any:
        """Make the call on the backend and settle what it changed.

        Args:
            name (str): the op.
            kwargs (dict[str, Any]): its keywords.
            caller (Caller): who makes it.
            call (_Call): the walked call.
            mount (MountEntry): the mount that serves it.
            boundary (Boundary): the admission to complete.
            mark (VfsCall): the op's declaration.
        """
        settles = (
            name in DISPATCH_WRITE_OPS
            or (call.write and name not in POLICY_WRITE_OPS)
        ) and name not in SERIAL_WRITE_OPS
        made = (
            await _made_above(
                functools.partial(self._walk_stat, caller),
                mount.prefix,
                call.path,
            )
            if name == "mkdir" and kwargs.get("parents")
            else []
        )
        if (
            call.reuse_listing
            and mount.cache_manager is not None
            and mount.cache_manager.listed_this_command(
                parent(call.path.virtual)
            )
        ):
            call.fresh = False
        registry = self._namespace.registry
        absence_snapshot = (
            (
                registry.changes.count,
                registry.policies.generation,
                self._namespace.symlink_targets(),
            )
            if name in {"read", "stat"}
            else None
        )
        try:
            with command_records() as records:
                ran = await (
                    self._fresh_call(call, mount)
                    if call.fresh
                    else self._call(call, mount, self._filler(call, mount))
                )
            if not call.read_records:
                call.read_records = records
        except BaseException as exc:
            if (
                isinstance(exc, FileNotFoundError)
                and name in MISS_OPS
                and mount.cache_manager is not None
            ):
                mount.cache_manager.observe_miss(call.path, call.caller)
            if settles:
                await self._evict_failed_write(mount, name, call.path, kwargs)
            try:
                await self._date_made(caller, mount, made, failed=True)
            except Exception as cleanup:
                logger.debug("timing after a failed %s: %s", name, cleanup)
            # A stat's miss is final, as a lookup's ENOENT is: the store
            # describes a directory deeper keys imply. A read's needs a
            # MissingPathError, since a keyed store reads a directory as
            # a missing key.
            if absence_snapshot is not None and (
                isinstance(exc, MissingPathError)
                or (name == "stat" and isinstance(exc, FileNotFoundError))
            ):
                virtual = call.path.virtual
                count, generation, links = absence_snapshot
                policies = registry.policies

                def current() -> bool:
                    return (
                        policies.generation == generation
                        and self._namespace.symlink_targets() is links
                        and not registry.changes.reached_since(
                            count, (virtual,)
                        )
                        and self._can_confirm_missing(call, mount)
                    )

                if (
                    (
                        not isinstance(exc, MissingPathError)
                        or exc.path.virtual == virtual
                        and exc.path.vfs_path
                        == mount_key(virtual, mount.prefix.rstrip("/"))
                    )
                    and not (
                        name == "read"
                        and self._filler(call, mount) is not None
                    )
                    and not await policies.wants_for(
                        "pre_vfs", _session_id(caller)
                    )
                    and not await policies.wants_for(
                        "post_vfs", _session_id(caller)
                    )
                    and current()
                ):
                    raise confirm_missing(call.typed, current) from None
            raise
        result = self._filter(call, ran)
        if settles:
            await self._settle_write(
                mount, name, call.path, kwargs, call.vis, created=ran
            )
        await self._date_made(caller, mount, made, failed=False)
        if name not in CALLS:
            result = self._custom_answer(call, mount, result)
        if (
            call.projected
            and name in ("stat", "read_tree")
            and result is not None
        ):
            # Make one decision for the projected row. A second scope
            # check in complete() could suspend on a different snapshot.
            policies = boundary.policies
            generation = policies.generation
            if (
                not await policies.wants_for("post_vfs", boundary.session_id)
                and policies.generation == generation
            ):
                return result
            call.metadata_fields = MetadataFields.ALL
            # Decline a held level so every child is admitted again.
            result = (
                self._filter(call, await self._call(call, mount, None))
                if name == "stat"
                else None
            )
        try:
            result = await boundary.complete(
                mark, call.path, call.write, result
            )
        except BaseException:
            # No caller gets a refused stream, which holds its mount until it
            # closes.
            if hasattr(result, "__aiter__"):
                await close_quietly(result)
            raise
        if name in DISPATCH_READ_OPS or name in READ_SHORTCUT_OPS:
            if (
                name in DISPATCH_READ_OPS
                and call.stream
                and keeps_versions(mount.write)
                and isinstance(result, bytes)
            ):
                result = ensure_stream(result)
            if hasattr(result, "__aiter__"):
                if name in DISPATCH_READ_OPS and not isinstance(
                    result, PipeStream
                ):
                    observed = self._observe_stream(call, mount, result)
                    await anext(observed)
                    result = observed
            else:
                self._observe_reads(
                    call,
                    mount,
                    delivered=isinstance(result, bytes) and bool(result),
                )
        return result

    def _observe_reads(
        self, call: _Call, mount: MountEntry, *, delivered: bool
    ) -> None:
        """Publish an admitted read's own records for its captured caller.

        Args:
            call (_Call): the read that passed its result gate.
            mount (MountEntry): the mount that supplied its records.
            delivered (bool): the caller received bytes from this read.
        """
        manager = mount.cache_manager
        if manager is not None:
            for rec in call.read_records:
                if (
                    rec.op == "read"
                    and rec.path == call.path.virtual
                    and (
                        (call.window == (0, None) and rec.complete)
                        or (delivered and rec.fingerprint is not None)
                    )
                ):
                    manager.observe(rec, call.caller)

    async def _observe_stream(
        self, call: _Call, mount: MountEntry, source: AsyncIterator[bytes]
    ) -> AsyncIterator[bytes]:
        """Publish a read when its stream supplies bytes or completes empty.

        Args:
            call (_Call): the admitted read.
            mount (MountEntry): the supplying mount.
            source (AsyncIterator[bytes]): its owned stream.
        """
        delivered = False
        try:
            yield b""
            async for chunk in source:
                delivered = delivered or bool(chunk)
                self._observe_reads(call, mount, delivered=delivered)
                yield chunk
            self._observe_reads(call, mount, delivered=delivered)
        finally:
            await close_quietly(source)

    async def _batch_read(
        self,
        typed: list[PathSpec],
        caller: Caller,
        stats: Mapping[str, FileStat],
        hold: bool,
    ) -> ReadBatch:
        """Read ahead the small files ``typed`` names, for the reads a
        command is about to make of them.

        On a mount that keeps reads this keeps them in the read cache, and
        the answer's ``kept`` says it did, so a caller warms no more of a
        run that keeps none. Each read that follows still meets every
        check of its own and is served what this kept. On a mount that
        holds its data locally (``local``), and on a store whose reads a
        cache would keep (``caches_reads``) in a workspace that keeps none,
        this reads them for the caller instead, as ``_read_held`` says, and
        the answer holds the bytes; unless ``hold`` is False, where it
        reads none and only answers whether it would (``holds``), for a
        caller that does not know yet whether its files are on such a
        mount and reads nothing ahead there until it does. A live source,
        whose reads no cache keeps, is read for the caller the same way:
        in one request for the batch when it reads named files together
        (``read_many``), and otherwise each file by its own read, as many
        at once as the mount reads at once, which asks no more of it than
        the reads that follow would and waits on them together; a file
        that runs past ``READ_AHEAD_BYTES`` is left to its own read. The
        answer's ``concurrent_reads`` then says how many that is, so the
        caller asks for no more at a time and a read waits on no more
        than the reads that went out beside its own.

        Nothing is fetched where a check could refuse a read before its
        backend is asked: nothing in a dry run or while a coded pre_vfs
        policy speaks for the session (the rule a one-call walk meets in
        ``_declines``), no path the session hides or a path rule reaches,
        and no file the caller's unit holds a write of, whose read its
        stage serves. A file already kept, one a renderer answers and one
        pinned to a revision is passed over, and so is one on a mount that
        holds its data locally and keeps reads too, whose read the read
        cache answers. A mount whose writes are conditional keeps reads
        (it is refused at load otherwise), so each read there publishes
        the version it saw for the write that follows. A store that reads
        a batch
        (``batch_read``) is asked once for the rest of its files; any other
        is asked for each file its listing, or the stat the caller made of
        it, sizes within ``READ_AHEAD_BYTES``. A failure is logged and
        dropped: the read that follows meets it itself.

        Args:
            typed (list[PathSpec]): the files, as the caller named them.
            caller (Caller): who makes the reads.
            stats (Mapping[str, FileStat]): the caller's stats of them, by
                path.
            hold (bool): whether to read the files on a mount whose reads
                the read-ahead holds.
        """
        policies = self._namespace.registry.policies
        if caller.explaining is not None or await policies.wants_for(
            "pre_vfs",
            _session_id(caller),
        ):
            return ReadBatch()
        await self._prepare(caller)
        gate = caller.rule_gate
        changes = self._namespace.registry.changes
        count = changes.count
        generation = policies.generation
        vis = caller.visibility
        links = self._namespace.symlink_targets()
        judged = await policies.wants_for("post_vfs", _session_id(caller))
        holdable = False
        alone: list[int] = []
        redirected = {
            self._followed(file.where.virtual)
            for file in _written_files(caller)
        }
        stage = caller.stage if caller.stage and caller.stage.open else None
        batches: dict[
            str, tuple[MountEntry, CacheManager, list[PathSpec]]
        ] = {}
        to_hold: dict[
            str, tuple[MountEntry, list[tuple[PathSpec, _Call]]]
        ] = {}
        for path in typed:
            try:
                call = await self._walk("read", path, {}, None, None, caller)
                self._follow(call)
            except OSError as exc:
                logger.debug("read-ahead passes over %s: %s", path, exc)
                continue
            mount = self._namespace.try_mount_for(call.path.virtual)
            if (
                mount is None
                or mount.retiring
                or call.path.virtual in mount.revisions
                or (stage is not None and stage.held(call.path.virtual))
                or (
                    gate is not None
                    and (
                        gate.scopes(path.virtual)
                        or gate.scopes(call.path.virtual)
                    )
                )
            ):
                continue
            manager = self._filler(call, mount)
            if (
                mount.vfs.local
                or (mount.vfs.caches_reads and not mount.caches_reads)
                or manager is None
            ):
                if (
                    not judged
                    and manager is None
                    and self._spelled(path) not in redirected
                    and not self._table_answers("read", call.path.virtual, {})
                    and not call.renders_read(mount)
                    and mount.vfs.supports("read")
                    and not mount.holds_live_pipe(call.path.virtual)
                ):
                    holdable = True
                    if not mount.vfs.local and not (
                        mount.vfs.supports("batch_read")
                        or mount.vfs.supports("read_many")
                    ):
                        alone.append(mount.vfs.concurrent_reads)
                    if hold:
                        to_hold.setdefault(mount.prefix, (mount, []))[
                            1
                        ].append((path, call))
                continue
            batches.setdefault(mount.prefix, (mount, manager, []))[2].append(
                call.path
            )
        held: dict[str, HeldFile] = {}
        for mount, pairs in to_hold.values():
            held_bytes = sum(len(file.data) for file in held.values())
            held.update(await self._read_held(mount, pairs, stats, held_bytes))
        batch = ReadBatch(
            kept=bool(batches),
            holds=holdable,
            held=held,
            changes=changes if held else None,
            count=count,
            links=links if held else None,
            current_links=self._namespace.symlink_targets if held else None,
            checks_stand=(
                lambda: (
                    policies.generation == generation
                    and caller.visibility is vis
                )
            )
            if held
            else None,
            concurrent_reads=min(
                [
                    *(m.vfs.concurrent_reads for m, _, _ in batches.values()),
                    *alone,
                ],
                default=None,
            ),
        )
        if not batches:
            return batch
        scope = RecordingScope(
            active=not recording_active(),
            clock=self._namespace.clock,
        )
        token = bind_caller(current_caller().changed({"version_reads": False}))
        try:
            for mount, manager, paths in batches.values():
                await mount.ensure_ready()
                batched = mount.vfs.supports("batch_read")
                together = batched or mount.vfs.supports("read_many")
                entries = await mount.index.get_many(
                    [p.virtual for p in paths]
                )
                wanted = [
                    p
                    for p in paths
                    if _fits_read_ahead(
                        entries.get(p.virtual) or stats.get(p.virtual), batched
                    )
                    and not await manager.is_cached(p)
                ]
                if not wanted:
                    continue
                answers: asyncio.Future[dict[str, bytes]] = (
                    asyncio.get_running_loop().create_future()
                )
                # One read per file goes out at most as many at once as
                # the mount reads at once, as its own batch read would.
                limiter = ConcurrencyLimiter(
                    1
                    if mount.vfs.local
                    else max(1, mount.vfs.concurrent_reads)
                )
                fills = [
                    asyncio.ensure_future(
                        manager.fill(
                            p,
                            functools.partial(_answered, answers, p.virtual),
                        )
                        if together
                        else _fill_alone(manager, mount, p, limiter)
                    )
                    for p in wanted
                ]
                try:
                    if together:
                        # Each fill takes its generation, and the place its
                        # records start, before the one request goes out: a
                        # write landing while it runs keeps none of it.
                        await asyncio.sleep(0)
                        try:
                            answers.set_result(
                                await mount.batch_read(
                                    [p.virtual for p in wanted],
                                    READ_AHEAD_BYTES,
                                )
                            )
                        except Exception as exc:
                            logger.debug("read-ahead batch failed: %s", exc)
                            answers.set_exception(exc)
                            answers.exception()
                    for failure in await asyncio.gather(
                        *fills, return_exceptions=True
                    ):
                        if isinstance(failure, BaseException):
                            logger.debug("read-ahead dropped: %s", failure)
                finally:
                    answers.cancel()
                    for fill in fills:
                        fill.cancel()
        finally:
            reset_caller(token)
            scope.close()
        return batch

    async def _read_held(
        self,
        mount: MountEntry,
        pairs: list[tuple[PathSpec, _Call]],
        stats: Mapping[str, FileStat],
        held_bytes: int,
    ) -> dict[str, HeldFile]:
        """Read files for the caller on a mount whose reads the read-ahead
        holds, each past the checks its own read meets: admitted as that
        read is, its answer completed through the same boundary.

        A file the mount's index or the caller's stat does not size as a
        file of at most ``READ_AHEAD_BYTES``, an empty one (whose read asks
        whether a directory is there), one past the room the batch has
        left, one the walk declines and one refused here is left to its
        own read. The mount reads the rest in one call
        (``MountEntry.batch_read``), which observes its index once for all
        of them and keeps only what fits together in the room the batch
        had left, a file no row sized included.

        Args:
            mount (MountEntry): the mount, which holds its data locally or
                is a store in a workspace that keeps no reads.
            pairs (list[tuple[PathSpec, _Call]]): each file as the caller
                named it, with its walked and followed read.
            stats (Mapping[str, FileStat]): the caller's stats of them, by
                the path it named.
            held_bytes (int): the bytes the batch already holds from the
                mounts read before this one.
        """
        await mount.ensure_ready()
        entries = await mount.index.get_many(
            [call.path.virtual for _, call in pairs]
        )
        mark = declared(type(mount.vfs), "read") or CALLS["read"]
        admitted: list[tuple[PathSpec, _Call, Boundary]] = []
        total = READ_AHEAD_BYTES - held_bytes
        room = total
        # A live source reads named files together (``read_many``), which
        # bounds what it answers, or each file by its own read, which stops
        # past ``READ_AHEAD_BYTES``, so a file no row sizes joins it.
        unsized = not mount.vfs.local and not mount.vfs.caches_reads
        for path, call in pairs:
            row = entries.get(call.path.virtual) or stats.get(path.virtual)
            size = None if row is None else row.size
            if row is not None and row.type is not FileType.FILE:
                continue
            if size is None:
                if not unsized:
                    continue
            elif not size or size > room:
                continue
            try:
                await self._refuse_cross_mount(call, mount)
                if await self._declines(call):
                    continue
                boundary = await self._admit(call, mount, mark)
            except Exception as exc:
                logger.debug("read-ahead leaves %s to its read: %s", path, exc)
                continue
            room -= size or 0
            admitted.append((path, call, boundary))
        if not admitted:
            return {}
        try:
            read = await mount.batch_read(
                [call.path.virtual for _, call, _ in admitted],
                READ_AHEAD_BYTES,
                held_bytes,
                total,
            )
        except Exception as exc:
            logger.debug("read-ahead on %s dropped: %s", mount.prefix, exc)
            return {}
        held: dict[str, HeldFile] = {}
        for path, call, boundary in admitted:
            data = read.get(call.path.virtual)
            if not data:
                continue
            try:
                answer = await boundary.complete(
                    mark, call.path, False, self._filter(call, data)
                )
            except Exception as exc:
                logger.debug("read-ahead leaves %s to its read: %s", path, exc)
                continue
            if isinstance(answer, bytes) and answer:
                held[path.virtual] = HeldFile(call.path.virtual, answer)
        return held

    async def _prepare(self, caller: Caller) -> None:
        """Load the namespace and run what a snapshot restore left owed.

        Pending fingerprint checks from a strict snapshot restore run
        before the op can touch a mount, whichever surface called: FUSE
        and ``ws.vfs`` come straight here, so a drain that lived any
        higher would let a first write clobber drifted state. drain()
        clears pending before it stats, so its own probes cannot recurse
        into it. A dry run leaves them pending, its policies' reads
        included: the check is no policy's answer, and the op that does
        run still owes it.

        Args:
            caller (Caller): who makes the op.
        """
        await self._namespace.ensure_loaded()
        if (
            self._drift is not None
            and self._drift.pending
            and caller.explaining is None
        ):
            await self._drift.drain(self._namespace.registry.try_mount_for)

    async def _walk(
        self,
        name: str,
        path: PathSpec,
        kwargs: dict[str, Any],
        rule_gate: EntryGate | None,
        report: OpReport | None,
        caller: Caller,
        fresh: bool = False,
    ) -> _Call:
        """Walk the op's path, as the kernel does before a call sees it.

        Hidden paths answer before anything else can: the typed path is
        checked so a link inside hidden space cannot be followed out of
        it, a link that leads into hidden space answers as hidden under
        the name it was reached by, the followed path is re-checked
        (``_follow``) so a visible link cannot lead in, and a rename's or
        a copy's destination is a create. Every
        link above the final name is then followed, whatever the op does
        with the name: command dispatch walks the operands it classifies,
        and this is the same walk for every other caller (a relative word
        ln resolves itself, ``ws.vfs``, a runtime's os.symlink), so a
        link made, read or removed under a linked directory lands in the
        directory the link names.

        Args:
            name (str): the dispatched op name.
            path (PathSpec): the path as the caller named it.
            kwargs (dict[str, Any]): the op's arguments; a rename's or a
                copy's ``dst`` is replaced by its walked spelling.
            rule_gate (EntryGate | None): the running command's gate.
            report (OpReport | None): the caller's report.
            caller (Caller): who makes the op.
            fresh (bool): whether the names the walk checks are asked of
                the backend past the mount's index, as a fresh stat asks.
        """
        vis = caller.visibility
        dst = kwargs.get("dst") if name in DESTINATION_OPS else None
        typed_dst = dst if isinstance(dst, PathSpec) else None
        operands = _operands(name, kwargs)
        args = (
            _WALK_OPS.get(name, 0),
            _spelling(path),
            None if typed_dst is None else _spelling(typed_dst),
            [_spelling(typed) for _, typed in operands],
        )
        config = visibility_config(vis)
        nofollow = bool(kwargs.get("nofollow"))
        nodes = self._namespace.nodes
        events = nodes.walk(*args, nofollow, config, [])
        if events and events[-1][0] == WalkEvent.PROBE:
            events = await self._probed(
                events,
                lambda probed: nodes.walk(*args, nofollow, config, probed),
                caller,
                fresh,
            )
        slots: dict[int, list[PathSpec]] = {WHICH_PATH: [path, path, path]}
        if typed_dst is not None:
            slots[WHICH_DST] = [typed_dst, typed_dst, typed_dst]
        for at, (_, typed) in enumerate(operands):
            slots[at] = [typed, typed, typed]
        no_follow = False
        rest: list[WalkEventRow] = []
        for at, event in enumerate(events):
            tag = event[0]
            if tag == WalkEvent.FOLLOW:
                rest = events[at + 1 :]
                break
            if tag == WalkEvent.KEEP_FOLLOWING:
                kwargs.pop("nofollow", None)
            elif tag == WalkEvent.NO_FOLLOW:
                no_follow = True
            else:
                _apply_event(event, slots, rule_gate)
        walked = slots[WHICH_PATH][1]
        walked_dst = slots[WHICH_DST][1] if typed_dst is not None else None
        if typed_dst is not None:
            kwargs["dst"] = walked_dst
        for checked in (walked, walked_dst):
            if checked is not None:
                self._refuse_machine_changed(checked.virtual)
        return _Call(
            name=name,
            path=walked,
            typed=path,
            dst=walked_dst,
            kwargs=kwargs,
            vis=vis,
            caller=caller,
            rule_gate=rule_gate,
            report=report,
            no_follow=no_follow,
            write=name in POLICY_WRITE_OPS,
            slots=slots,
            operands=operands,
            walk_args=args,
            vis_config=config,
            follow_events=rest,
        )

    async def _probed(
        self,
        events: list[WalkEventRow],
        ask: Callable[[list[tuple[str, bool, bool]]], list[WalkEventRow]],
        caller: Caller,
        fresh: bool,
    ) -> list[WalkEventRow]:
        """Ask the walk again from its first round's events until it
        needs no more probes, answering each with the dispatcher's own
        stat, as a chain walk reads one.

        Args:
            events (list[WalkEventRow]): the first round's events.
            ask (Callable[[list[tuple[str, bool, bool]]],
                list[WalkEventRow]]): the walk, handed every probe so far
                with its answer; a probe keeps the answers still asked.
            caller (Caller): who walks.
            fresh (bool): ask the backend past the mount's index.
        """
        stat = functools.partial(self._walk_stat, caller, fresh=fresh)
        probed: list[tuple[str, bool, bool]] = []
        while events and events[-1][0] == WalkEvent.PROBE:
            _, probe, kept = cast(tuple[int, str, int], events[-1])
            del probed[kept:]
            exists, is_dir = await entry_kind(
                stat, PathSpec.from_str_path(probe)
            )
            probed.append((probe, exists, is_dir))
            events = ask(probed)
        return events

    def _refuse_machine_changed(self, virtual: str) -> None:
        """Refuse a host call at a path a machine changed under a ``sync:
        never`` mount, or above or below one: only the machine holds it
        now. The machine's own client reading the store is let through.

        Args:
            virtual (str): the walked path.

        Raises:
            DirtyOnMachineError: a machine changed it.
        """
        mount = self._namespace.try_mount_for(virtual)
        if mount is not None and mount.machine_changes is not None:
            mount.machine_changes.check(virtual)

    async def _refuse_rename(self, call: _Call) -> None:
        """Refuse a rename the namespace forbids before any backend runs.

        A rename re-anchors everything below its source while the hides
        stay where they are written, so hidden content would land at
        paths the session can see. Destroying hidden content is silent
        (rm_r, the remnant rmdir); relocating it into view is refused.
        Only a directory has anything below it to re-anchor, so a file
        source passes. rename(2) also replaces a destination directory
        only when it is empty, and the node table is half of what empty
        means here: a link is invisible to every backend, so a
        destination the backend reads as empty can still hold one. Left
        to the backend the rename succeeded and the purge then deleted
        the link with it, losing namespace state silently where POSIX
        promises ENOTEMPTY.

        Args:
            call (_Call): the walked op.
        """
        dst = call.dst
        if call.name != "rename" or dst is None:
            return
        if move_reveals(call.vis, call.path.virtual, dst.virtual):
            # The probe lets other calls run: the follow is walked again
            # once the rename gets there.
            call.follow_events = None
            if await self._moved_source_is_dir(call.path):
                raise eacces(call.path.virtual)
        if self._namespace.link_stats_below(dst.virtual):
            raise enotempty(dst.virtual)

    async def _refuse_escapes(self, call: _Call, mount: MountEntry) -> None:
        """Refuse a rename that takes an entry of the folder out from under
        a path rule, or puts one under a rule or where it is hidden.

        The walk judged the folder's own two names, and everything in the
        folder changes its name with it. So each entry is judged by both
        of its names too (``_check_moved``), from a listing the backend
        answers now: what a cached one leaves out would move unasked. A
        rename asks under its names' hold, so what a rename ahead of it
        put there is seen; a file another job writes there after the
        listing still goes along. A folder is listed only while a rule or
        a hide could tell its two places apart, and an entry the session
        cannot see is passed over, since a refusal would name it.

        Args:
            call (_Call): the admitted op.
            mount (MountEntry): the mount serving both of its names.
        """
        dst = call.dst
        if call.name != "rename" or dst is None:
            return
        if not _check_moved(call, call.path.virtual, dst.virtual):
            return
        await self._changed(
            mount, call.path, FileChangeKind.UNKNOWN, times=False
        )
        mounts = [m.prefix for m in self._namespace.registry.visible_mounts()]
        pending = [(call.path.virtual.rstrip("/"), dst.virtual.rstrip("/"))]
        while pending:
            folder, landing = pending.pop()
            try:
                entries = await mount.call("readdir", folder)
            except (FileNotFoundError, NotADirectoryError) as exc:
                logger.debug("no folder to judge at %s: %s", folder, exc)
                continue
            merged = merge_readdir(
                call.vis, entries, mounts, self._namespace, folder
            )
            names = [
                entry_name(entry)
                for entry in _visible_entries(merged, folder, call.vis)
            ]
            for name in _check_moved(call, folder, landing, names):
                child = PathSpec.from_str_path(f"{folder}/{name}")
                if await _is_directory(mount, child):
                    pending.append((child.virtual, f"{landing}/{name}"))

    def _follow(self, call: _Call) -> None:
        """Follow the final name, unless the op acts on the name itself.

        ``nofollow`` is the caller's AT_SYMLINK_NOFOLLOW: an op that acts
        on a link entry itself (chown -h writing the link's own attrs)
        keeps the typed path. Consumed here, never forwarded. A copy
        writes its destination as a write does, through a link at the
        final name; a rename moves the name itself. A copy whose two ends
        then name one file is refused: a backend that replaces its
        destination would delete the source first. A write can pin an
        ``expected_target`` across an await. Compare it to the final
        destination of this same walk, after checking the typed path.

        Args:
            call (_Call): the walked op; its ``path`` becomes the target.
        """
        nofollow = bool(call.kwargs.pop("nofollow", False))
        events = call.follow_events
        if events is None:
            events = self._namespace.nodes.follow_later(
                *call.walk_args,
                (
                    call.path.virtual,
                    None if call.dst is None else call.dst.virtual,
                    nofollow,
                    call.no_follow,
                ),
                call.vis_config,
                [],
            )
        for at, event in enumerate(events):
            if event[0] == WalkEvent.OPERANDS:
                call.follow_events = events[at:]
                break
            _apply_event(event, call.slots, call.rule_gate)
        slot = call.slots[WHICH_PATH]
        if slot[2] is not slot[1]:
            call.walked = slot[1]
            call.path = slot[2]
            # The walk checked the link's own name; the link reaches a
            # path a machine may have changed.
            self._refuse_machine_changed(call.path.virtual)
        if call.name == "write":
            expected = call.kwargs.pop("expected_target", None)
            if expected is not None and call.path.virtual != expected:
                raise eacces(call.typed.virtual)
        if call.dst is not None:
            call.dst = call.kwargs["dst"] = call.slots[WHICH_DST][2]
            self._refuse_machine_changed(call.dst.virtual)

    async def _walk_operands(self, call: _Call) -> None:
        """Walk and follow each other path argument as the path is.

        The same hides, spelling checks and rule gate apply, so a second
        path is no way around them; the followed spelling replaces it.

        Args:
            call (_Call): the followed op; its path arguments are walked.
        """
        events = call.follow_events or []
        if not events or events[-1][0] not in (
            WalkEvent.FOLLOW_LATER,
            WalkEvent.PROBE,
        ):
            for event in events[1:]:
                _apply_event(event, call.slots, call.rule_gate)
        else:
            # Each argument is judged before the next one's dots are
            # probed, as one walk after another judged them: a round goes
            # on from the events the last one applied while it opens with
            # them, and walks every argument again where the table changed
            # under a probe, so no argument's refusal is passed over.
            nodes = self._namespace.nodes
            stat = functools.partial(self._walk_stat, call.caller)
            probed: list[tuple[str, bool, bool]] = []
            applied: list[WalkEventRow] = []
            while True:
                events = nodes.follow_later(
                    *call.walk_args, None, call.vis_config, probed
                )
                if events[: len(applied)] != applied:
                    for at, (_, typed) in enumerate(call.operands):
                        call.slots[at] = [typed, typed, typed]
                    probed, applied = [], []
                    continue
                probe: tuple[int, str, int] | None = None
                for event in events[len(applied) :]:
                    if event[0] == WalkEvent.PROBE:
                        probe = cast(tuple[int, str, int], event)
                        break
                    _apply_event(event, call.slots, call.rule_gate)
                    applied.append(event)
                if probe is None:
                    break
                _, path, kept = probe
                del probed[kept:]
                exists, is_dir = await entry_kind(
                    stat, PathSpec.from_str_path(path)
                )
                probed.append((path, exists, is_dir))
        for at, (key, _) in enumerate(call.operands):
            call.kwargs[key] = call.slots[at][2]

    async def _answer_unmounted(self, call: _Call) -> Any:
        """Answer an op on a path no mount serves.

        The namespace may still know a directory there (a deeper mount,
        a link). No mount means no cache to keep straight. The merged
        names are session-filtered individually. A setattr lands in the
        overlay (a link above every mount still takes chown -h), gated
        exactly like the mounted overlay write.

        Args:
            call (_Call): the followed op.
        """
        if call.name == "setattr":
            boundary = self._boundary(None, call.caller)
            await boundary.admit(CALLS["setattr"], call.path, True)
            applied = await self._overlay_setattr(call.path, call.kwargs)
            _memory_answered(call.report)
            await boundary.complete(CALLS["setattr"], call.path, True, applied)
            return applied
        fallback = self._namespace_result(
            call.name, call.path.virtual, call.vis
        )
        if fallback is None:
            raise no_mount(call.path.virtual)
        return await self._gated_namespace(
            call.name, call.path, fallback, call.report, call.caller
        )

    def _copy_target(
        self, call: _Call, mount: MountEntry
    ) -> MountEntry | None:
        """The mount a copy's destination is on, when that is another
        mount whose store may copy from this one's; None otherwise.

        Args:
            call (_Call): the followed op.
            mount (MountEntry): the mount serving its path.
        """
        if call.name != "copy" or call.dst is None:
            return None
        other = self._namespace.try_mount_for(call.dst.virtual)
        if (
            other is None
            or other is mount
            or not other.vfs.supports("copy_from")
        ):
            return None
        return other

    async def _copy_across(
        self, call: _Call, mount: MountEntry, other: MountEntry
    ) -> None:
        """Copy a file onto another mount, store to store.

        Admission judged the source as a read and the destination as a
        create under its own mount's mode, as for a copy within one
        mount. The destination's store copies from the source's where it
        can (one bucket to another under one set of credentials);
        otherwise it answers EXDEV, as a copy between two mounts always
        did, and the caller moves the bytes itself. The destination's
        name is held, and its caches settled, on its own mount.

        Args:
            call (_Call): the admitted copy.
            mount (MountEntry): the mount serving its source.
            other (MountEntry): the mount serving its destination.
        """
        dst = call.dst
        if dst is None:
            raise exdev(call.path)
        await mount.ensure_ready()
        await other.ensure_ready()
        if not await other.can_copy_from(mount, call.path.virtual):
            raise exdev(call.path)
        key = f"{id(other.vfs)}:{mount_key(dst.virtual, other.prefix.rstrip('/'))}"
        async with self._writers.with_lock(key):
            try:
                await other.copy_from(mount, call.path.virtual, dst.virtual)
            except BaseException:
                await self._evict_failed_write(
                    other, "copy", call.path, {"dst": dst}
                )
                raise
            await self._settle_write(
                other,
                "copy",
                call.path,
                {"dst": dst},
                call.vis,
                created=None,
            )

    async def _refuse_cross_mount(
        self, call: _Call, mount: MountEntry
    ) -> None:
        """Answer EXDEV for a rename or a copy between two mounts.

        A mount is a filesystem boundary: rename(2) moves a name within
        one and answers EXDEV across two, before any permission is
        weighed, so `mv` falls back to copy and unlink instead of the
        source's backend taking the destination for one of its keys; a
        backend copies only within itself, the same way. It resolves
        both parent directories first, so a missing one is ENOENT
        (ENOTDIR through a file) ahead of EXDEV.

        Args:
            call (_Call): the followed op.
            mount (MountEntry): the mount serving its path.
        """
        dst = call.dst
        if (
            dst is not None
            and self._namespace.try_mount_for(dst.virtual) is not mount
        ):
            # A copy between two stores that cannot make it is the caller's
            # cue to move the bytes, whose read and write word any missing
            # parent themselves, so it asks the backends nothing.
            if call.name == "copy":
                raise exdev(call.path)
            refusal = await self._parent_refusal(call.path, call.caller)
            refusal = refusal or await self._parent_refusal(dst, call.caller)
            raise refusal or exdev(call.path)
        # A function runs on one backend, so every path it is handed
        # must be on the mount that serves it.
        for _, other in _operands(call.name, call.kwargs):
            if self._namespace.try_mount_for(other.virtual) is not mount:
                raise exdev(other)

    async def _declines(self, call: _Call) -> bool:
        """Whether a one-call walk gives way to the caller's own walk.

        A backend's find, du, search, tree copy or tree removal answers
        for every entry under its path in one call, past the checks each
        entry would meet on its own. Path rules and file policies decline
        that shortcut so the caller walks, entry by entry, through calls
        that are each judged, including inside commands. A path rule
        declines no ``files_containing`` on its own: its
        answer only rules files out of a walk that still lists every one,
        and each file it rules out meets the rule as a warm read, so one
        the rule refuses reports ``Permission denied`` as its read would.
        A hide declines the copies and the removal, which
        would reach hidden entries; a read in ``HIDE_FILTERED_OPS`` runs
        and ``_filter`` drops what the session hides from its answer. A
        file copy is declined the same way: the bytes it moves never pass
        through a read. A tree copy is declined too when a link stands
        below its destination: the backend writes each child name as it
        is, where the walk's copies follow the link; and a file copy onto
        a descriptor's name (``/dev/stderr``), whose write opens what the
        descriptor has open.

        Args:
            call (_Call): the followed op.
        """
        if call.name not in NATIVE_WALK_OPS:
            return False
        if (
            call.name == "dir_copy"
            and call.dst is not None
            and self._namespace.link_stats_below(call.dst.virtual)
        ):
            return True
        paths = [call.path] if call.dst is None else [call.path, call.dst]
        if call.name not in HIDE_FILTERED_OPS and any(
            hidden_under(call.vis, p.virtual) for p in paths
        ):
            return True
        if (
            call.rule_gate is not None
            and call.name != "files_containing"
            and any(call.rule_gate.scopes(p.virtual) for p in paths)
        ):
            return True
        # A file copy names both its ends, and admission judges each, the
        # source as a read. Only a post_vfs hook needs the bytes, and then
        # the caller moves them through a read and a write, so the bytes it
        # judges are the bytes that land.
        if call.name == "copy":
            return (
                call.dst is not None
                and named_open(call.dst.virtual, call.caller) is not None
            ) or await self._namespace.registry.policies.wants_for(
                "post_vfs", _session_id(call.caller)
            )
        # Inside a line the gate above answered for the profile's path
        # rules, scoped to these paths; only a coded hook is left to ask.
        policies = self._namespace.registry.policies
        return await policies.wants_for(
            "pre_vfs",
            _session_id(call.caller),
            coded_only=call.rule_gate is not None,
        ) or (
            call.name in {"dir_copy", "files_containing", "search_files"}
            and await policies.wants_for("post_vfs", _session_id(call.caller))
        )

    async def _admit(
        self,
        call: _Call,
        mount: MountEntry,
        mark: VfsCall,
        judge_mode: bool = True,
    ) -> Boundary:
        """Run admission for an op on a mounted path.

        Admission policies fire at the dispatcher, before the warm-cache early
        return: a cached read must be refused exactly like a cold one, or
        the cache becomes a policy bypass. A rename's or a copy's
        destination is a create there: it passes the same gate as the
        source, so a path rule holds against moving or copying into a
        protected scope (or onto the directory that holds one) the way it
        holds against writing there, under the mode of the mount that owns
        it. A copy only reads its source.

        Args:
            call (_Call): the followed op.
            mount (MountEntry): the mount serving its path.
            mark (VfsCall): what the mount's VFS declares for the call.
            judge_mode (bool): whether the mount's mode is judged here;
                False when the op answers for it itself.

        Returns:
            Boundary: the boundary the op completes through.
        """
        # A function the VFS declares a write is judged as one, whatever
        # its name: the POSIX names are known here, a custom one only to
        # the VFS that defines it.
        call.write = call.write or mark.effect in WRITE_EFFECTS
        boundary = self._boundary(mount, call.caller)
        if not judge_mode:
            boundary = dataclasses.replace(boundary, mode=None)
        # A file copy reads its source, whatever the backend does with it,
        # so the source is admitted as the read a policy judges reads by.
        source = (
            declared(type(mount.vfs), "read") or CALLS["read"]
            if call.name == "copy"
            else mark
        )
        await boundary.admit(
            source,
            call.path,
            call.write and call.name not in COPY_OPS,
            final=call.dst is None,
        )
        if call.dst is not None:
            await self._boundary(
                self._namespace.try_mount_for(call.dst.virtual), call.caller
            ).admit(mark._replace(creates=True), call.dst, True)
        for _, other in _operands(call.name, call.kwargs):
            await boundary.admit(mark, other, call.write)
        if call.name == "rmdir" and any(
            sees(call.vis, self._namespace, link)
            for link, _ in self._namespace.link_stats_below(call.path.virtual)
        ):
            raise enotempty(call.path.virtual)
        return boundary

    async def _held(self, call: _Call, mount: MountEntry | None) -> bool:
        """Whether the file cache holds a copy of the call's path.

        Asked of the store without fetching the bytes or checking the
        copy against the backend: a read of a held file is checked as it
        is served.

        Args:
            call (_Call): the followed op.
            mount (MountEntry | None): the mount serving its path.
        """
        manager = mount.cache_manager if mount is not None else None
        return manager is not None and await manager.is_cached(call.path)

    async def _judge_held(
        self,
        call: _Call,
        held: bytes | FileStat,
        *,
        current: Callable[[PathSpec], bool] | None = None,
        prepare: Callable[
            [bytes | FileStat], Awaitable[bytes | FileStat | None]
        ]
        | None = None,
    ) -> bytes | FileStat | None:
        """Judge bytes or a row its caller already holds, as a cache hit.

        A runtime descriptor and a kernel mount's handle keep what they
        fetched; each later read or stat of it meets the hides, the rules
        and the file policies in force now, through the boundary a fetch
        and the file cache answer through, and nothing is fetched. The
        bytes were recorded when they were fetched, so this is not.

        Args:
            call (_Call): the walked read or stat.
            held (bytes | FileStat): what the caller would answer with.
            current (Callable[[PathSpec], bool] | None): recheck a search
                hit's freshness across awaits.
            prepare (Callable | None): apply cache precedence or overlay
                metadata to an internally held answer after admission.
        """
        self._follow(call)
        if current is not None and not current(call.path):
            return None
        mount = self._namespace.try_mount_for(call.path.virtual)
        mark = (
            declared(type(mount.vfs), call.name) if mount is not None else None
        ) or CALLS[call.name]
        if mount is None:
            boundary = self._boundary(None, call.caller)
            await boundary.admit(mark, call.path, False)
        else:
            boundary = await self._admit(call, mount, mark)
        answer = held if prepare is None else await prepare(held)
        if answer is None or (current is not None and not current(call.path)):
            return None
        _memory_answered(
            call.report, len(answer) if isinstance(answer, bytes) else 0
        )
        return await boundary.complete(mark, call.path, call.write, answer)

    async def _serve_cached(
        self,
        call: _Call,
        mount: MountEntry,
        boundary: Boundary,
        mark: VfsCall,
    ) -> ByteSource | None:
        """Answer a read from the file cache, or None to read the backend.

        The file cache holds what commands read, keyed on the path alone:
        the stored bytes, which are the rendering for a VFS with no
        ``read`` of its own. A read through a filetype renderer (whoever
        registered it) asks for a different value under the same key, so
        it is neither served from that cache nor kept in it, and neither
        is a direct read (``direct=True``), which asks for what the
        backend holds now: a follow's poll for bytes the cached copy
        cannot have yet. The cache holds the whole object, so a ranged
        read is answered by slicing it, never by handing back the whole
        file: the window is what the caller asked for instead of the
        file, and git reads pack indexes this way. slice_window is the
        same helper the ranged read op falls back to, so warm and cold
        agree. A window pinned to a version is answered only by a copy
        of that version.

        Args:
            call (_Call): the admitted op.
            mount (MountEntry): the mount serving its path.
            boundary (Boundary): the boundary the op completes through.
            mark (VfsCall): what the mount's VFS declares for the call.
        """
        if (
            call.direct
            or not mount.caches_reads
            or call.name not in DISPATCH_READ_OPS
        ):
            return None
        held = await self._cache.get_versioned(call.path.virtual)
        cached = held[0] if held is not None else None
        pinned = call.kwargs.get("version")
        if (
            cached is None
            or (pinned is not None and held is not None and held[1] != pinned)
            or _retracted(call.path.virtual)
            or not await self._reconciler.may_serve_cached(
                mount, call.path.virtual
            )
            or call.renders_read(mount)
            or mount.retiring
            or self._namespace.try_mount_for(call.path.virtual) is not mount
        ):
            return None
        offset, size = call.window
        served = slice_window(cached, offset, size)
        # Nothing crossed the network, and neither a gate nor a hard cap
        # leaves the caller able to tell: without the stamp a refused
        # warm read is recorded against the backend and counted as
        # traffic that never happened.
        _memory_answered(call.report, len(served))
        result = await boundary.complete(mark, call.path, call.write, served)
        if keeps_versions(mount.write) and mount.cache_manager is not None:
            call.read_records = [
                finish_record(
                    "read",
                    call.path.virtual,
                    "ram",
                    len(served),
                    start_op(),
                    fingerprint=held[1] if held is not None else None,
                )
            ]
            if call.stream:
                observed = self._observe_stream(
                    call, mount, ensure_stream(result)
                )
                await anext(observed)
                return observed
            self._observe_reads(call, mount, delivered=bool(result))
        return result

    def _filler(self, call: _Call, mount: MountEntry) -> CacheManager | None:
        """The cache manager a cold read fills, or None to keep nothing.

        A cold read keeps the whole file it fetched for the next reader,
        through the mount's own manager, the one a command's read fills:
        a write racing the fetch retires its generation, so the bytes it
        read are not kept. Without native ranges, eager reads share one
        whole fetch. A bounded stream leaves the window on the mount so
        it can close a source as soon as those bytes arrive. A raw read
        uses the store's range support even when the file has a renderer.
        A renderer can register while the mount opens, so the fill checks
        again before keeping any bytes.

        Args:
            call (_Call): the admitted op.
            mount (MountEntry): the mount serving its path.
        """
        offset, size = call.window
        if (
            mount.caches_reads
            and not call.direct
            and call.name in DISPATCH_READ_OPS
            and size != 0
            and (size is None or not call.stream)
            and ((offset, size) == (0, None) or not mount.vfs.reads_ranges)
            and not call.renders_read(mount)
        ):
            return mount.cache_manager
        return None

    async def _can_project_metadata(
        self, call: _Call, mount: MountEntry
    ) -> bool:
        """Limit reduced metadata to unobserved walks without a reusable index."""
        if (
            mount.index.ttl != 0
            or not mount.vfs.supports_metadata_projection
            or mount.revisions
            or mount.read.policy is ReadPolicy.FRESH
            or call.fresh
            or "index" in call.kwargs
            or call.path.pattern is not None
            or call.caller.explaining is not None
            or call.path.virtual != call.typed.virtual
        ):
            return False
        policies = self._namespace.registry.policies
        session_id = _session_id(call.caller)
        return not await policies.wants_for(
            "pre_vfs", session_id, coded_only=call.rule_gate is not None
        ) and not await policies.wants_for("post_vfs", session_id)

    async def _admit_directory_depth(
        self, call: _Call, mount: MountEntry
    ) -> Callable[[], int] | None:
        path = call.path.virtual
        caller = call.caller
        gate = caller.rule_gate or caller.gate
        if (
            mount.index.ttl <= 0
            or caller.explaining is not None
            or call.path.pattern is not None
            or path != call.typed.virtual
            or hidden_under(call.vis, path)
            or (gate is not None and gate.scopes(path))
        ):
            return None
        registry = self._namespace.registry
        policies = registry.policies
        generation = policies.generation
        guarded = await policies.wants_for(
            "pre_vfs", _session_id(caller), coded_only=gate is not None
        ) or await policies.wants_for("post_vfs", _session_id(caller))
        if any(event.is_set() for event in caller.aborts or ()):
            raise MirageAbortError()
        if guarded:
            return None

        def on_miss() -> int:
            if any(event.is_set() for event in caller.aborts or ()):
                raise MirageAbortError()
            stage = caller.stage
            links = self._namespace.symlink_targets()
            below = path.rstrip("/") + "/"
            if (
                policies.generation != generation
                or call.vis is not caller.visibility
                or mount.retiring
                or self._namespace.try_mount_for(path) is not mount
                or (stage is not None and stage.open and stage.under(path))
                or len(links) != len(self._namespace.nodes)
                or any(under_path(link, path) for link in links)
                or any(
                    other is not mount and other.prefix.startswith(below)
                    for other in registry.mounts()
                )
            ):
                return 1
            return call.remaining_depth

        return on_miss

    async def _call(
        self,
        call: _Call,
        mount: MountEntry,
        filler: CacheManager | None,
    ) -> Any:
        """Run the op on its mount and stamp what it moved.

        Args:
            call (_Call): the admitted op.
            mount (MountEntry): the mount serving its path.
            filler (CacheManager | None): the manager a cold read fills.

        Returns:
            Any: the op's answer (each op has its own shape).
        """
        kwargs = call.kwargs
        # A listing cut at a walk's limit is filtered after the backend
        # answers, so under a hide it could come back short of the limit
        # and read as the whole folder: the walk then lists in full.
        if call.name in DIRECTORY_OPEN_OPS and hidden_under(
            call.vis, call.path.virtual
        ):
            kwargs.pop("limit", None)
        # Every path argument beside the path (a rename's destination, a
        # custom function's other paths) is addressed against the same
        # mount, so the backend sees a mount-relative path.
        prefix = mount.prefix.rstrip("/")
        for key, value in list(kwargs.items()):
            if isinstance(value, PathSpec):
                kwargs[key] = PathSpec(
                    virtual=value.virtual,
                    directory=value.virtual.rsplit("/", 1)[0] or "/",
                    vfs_path=mount_key(value.virtual, prefix),
                )
        result: Any
        # A fill keeps the token its backend records with the read; a
        # read outside a line (FUSE, ws.vfs) records into a scope of its
        # own for that.
        scope = RecordingScope(
            active=filler is not None and not recording_active(),
            clock=self._namespace.clock,
        )
        # A read past the file cache, a poll and a stat that checks a listing
        # want what the service holds now, past what its client keeps too.
        live = (
            call.direct
            or call.name == "follow"
            or (call.fresh and not call.reuse_probe)
        )
        direct = (
            bind_caller(
                current_caller().changed(
                    {"listing_read": ListingRead(direct=True)}
                )
            )
            if live
            else None
        )
        try:
            if call.name == "setattr":
                result = await self._apply_setattr(
                    mount, call.path, kwargs, call.vis
                )
            elif await self._streams(call, mount):
                return await self._open_stream(call, mount, filler)
            elif filler is not None:
                offset, size = call.window
                kept = await filler.fill(
                    call.path,
                    cast(
                        Callable[[], Awaitable[bytes]],
                        functools.partial(
                            mount.call,
                            call.name,
                            call.path.virtual,
                            **_whole_read(kwargs),
                        ),
                    ),
                    keep=lambda: not call.renders_read(mount),
                    fresh=mount.read.policy is ReadPolicy.FRESH,
                    joined=functools.partial(_joined, call),
                )
                result = (
                    kept
                    if (offset, size) == (0, None)
                    else slice_window(kept, offset, size)
                )
            elif call.name in SERIAL_WRITE_OPS:
                result = await self._serial_write(call, mount)
            elif (
                call.name == "read_tree"
                and kwargs.get("level")
                and mount.index.ttl <= 0
                and (
                    self._namespace.registry.descendant_mounts(
                        call.path.virtual
                    )
                    or await self._namespace.registry.policies.wants_for(
                        "post_vfs", _session_id(call.caller)
                    )
                )
            ):
                # A single backend cannot see nested mounts or judge
                # each child's stat through the session's policies.
                result = None
            elif call.name == "before_full_walk" and not await _is_directory(
                mount, call.path
            ):
                result = None
            elif call.name == "before_full_walk" and not mount.vfs.supports(
                call.name
            ):
                await self._full_walk_files(mount, call)
                result = None
            else:
                if call.name == "before_full_walk":
                    kwargs["files"] = await self._full_walk_files(mount, call)
                if call.fresh:
                    kwargs["index"] = ListingCheckStore(hints=mount.index)
                if _names(call):
                    await self._reconciler.reconcile_read(
                        mount, call.path.virtual
                    )
                if call.remaining_depth > 1:
                    advice = await self._admit_directory_depth(call, mount)
                    if advice is not None:
                        kwargs = {**kwargs, "_read_depth": advice}
                if (
                    "metadata_fields" in kwargs
                    and call.name in ("stat", "readdir")
                    and mount.vfs.supports_metadata_projection
                ):
                    raise TypeError(
                        f"{call.name}() got an unexpected keyword argument "
                        "'metadata_fields'"
                    )
                project = (
                    call.metadata_fields != MetadataFields.ALL
                    and await self._can_project_metadata(call, mount)
                )
                if project:
                    call.projected = True
                    # A partial row must never seed a full-stat probe or index.
                    kwargs = {
                        **kwargs,
                        "index": ListingCheckStore(),
                        WALK_METADATA_FIELDS: call.metadata_fields,
                    }
                probed = _probed(call, mount)
                result = (
                    probed
                    if probed is not None
                    else await mount.call(
                        call.name,
                        call.path
                        if call.name == "readdir"
                        else call.path.virtual,
                        **kwargs,
                    )
                )
                if call.fresh:
                    await self._reconciler.on_fresh_stat(
                        mount, call.path.virtual, result
                    )
                if call.name == "stat":
                    result = await self._stat_row(
                        call, mount, await _sized(mount, call.path, result)
                    )
                elif call.name == "read_tree" and isinstance(result, dict):
                    result = await _sized_tree(mount, call.path, result)
        except (FileNotFoundError, NotADirectoryError):
            result = (
                await self._stat_row(call, mount, None)
                if call.name == "stat"
                else self._namespace_result(
                    call.name, call.path.virtual, call.vis
                )
            )
            if result is None:
                if call.fresh:
                    await self._reconciler.on_fresh_stat(
                        mount, call.path.virtual, None
                    )
                else:
                    await self._reconciler.on_enoent(
                        mount, call.name, call.path.virtual
                    )
                raise
            _memory_answered(call.report)
        except OSError as exc:
            if call.name != "rmdir" or exc.errno not in (
                errno.ENOTEMPTY,
                errno.EEXIST,
            ):
                raise
            await self._rmdir_remnants(
                mount, call.path, exc, call.rule_gate, call.caller
            )
            result = None
            if call.report is not None:
                call.report.served(None, None)
        else:
            # The op ran, whatever invalidation, the post gate, or an
            # output cap do next: stamped here so a failure in any of
            # them cannot erase a transfer the backend already made.
            _served(call.report, result)
        finally:
            if direct is not None:
                reset_caller(direct)
            scope.close()
        return result

    async def _fresh_call(self, call: _Call, mount: MountEntry) -> Any:
        """Run a fresh stat under its path's writer hold.

        No local write to the path lands between the backend's answer and
        its reconcile. The wait for the hold is bounded by the stat's own
        timeout, since a write the clock gave up on may still hold the
        path; once admitted, the backend call keeps its own timeout and
        the reconcile runs to its end under the hold, so a deadline never
        stops it between dropping a version and keeping it.

        Args:
            call (_Call): the admitted fresh stat.
            mount (MountEntry): the mount serving its path.
        """
        prefix = mount.prefix.rstrip("/")
        key = f"{id(mount.vfs)}:{mount_key(call.path.virtual, prefix)}"
        async with AsyncExitStack() as held:
            await held.enter_async_context(self._writers.with_lock(key))
            return await self._call(call, mount, self._filler(call, mount))

    def _walk_bound(self, mount: MountEntry, caller: Caller) -> int:
        """The running command's ``walk_limit`` on ``mount``
        (``walk_bound``): its entry, its declared limit and the session's
        profile over the mount's and the workspace's.

        Args:
            mount (MountEntry): the mount walked.
            caller (Caller): who makes the op.
        """
        session = caller.session
        return walk_bound(
            mount,
            caller.command,
            caller.declared,
            self._namespace.registry.command_limits,
            session.command_limits if session is not None else None,
        )

    async def _full_walk_files(
        self, mount: MountEntry, call: _Call
    ) -> int | None:
        """The files a walk guard's path holds, once the command's own
        ``walk_limit`` lets the walk run: past it the walk is refused
        before any backend rule is asked.

        Args:
            mount (MountEntry): the mount serving the path.
            call (_Call): the guard's call.

        Raises:
            ValueError: the path holds more files than the limit.
        """
        limit = self._walk_bound(mount, call.caller)
        files = await self._visible_files(mount, call, limit)
        if limit >= 0 and files is not None and files > limit:
            raise ValueError(
                f"more than {limit} files in scope (walk_limit); "
                "narrow the path"
            )
        return files

    async def _visible_files(
        self, mount: MountEntry, call: _Call, limit: int
    ) -> int | None:
        """How many files the session sees under a walk guard's path.

        Counted off the mount's ``read_tree`` with every hidden file
        dropped, and every file a nested mount covers, so a guard's
        refusal never counts what the command would not read. Without
        one, or where it cannot read the whole tree,
        a mount with a ``walk_limit`` is walked listing by listing,
        hidden entries skipped, until one file past the limit; a folder
        below the path it cannot open counts nothing, as the command
        reports it itself. None otherwise. Each read is handed the
        ``limit`` it can still use, so a large folder costs the backend
        no more than the count needs: a listing that may have been cut
        is listed in full only once what lies below it left the count
        short.

        Args:
            mount (MountEntry): the mount serving the path.
            call (_Call): the guard's call.
            limit (int): the command's ``walk_limit`` there, -1 for none.
        """
        root = call.path.virtual
        own = mount.prefix.rstrip("/") + "/"
        covered = tuple(
            prefix
            for prefix in (
                m.prefix.rstrip("/") + "/"
                for m in self._namespace.registry.mounts()
            )
            if prefix != own and prefix.startswith(own)
        )

        def counted(virtual: str) -> bool:
            return path_visible(call.vis, virtual) and not (
                virtual.rstrip("/") + "/"
            ).startswith(covered)

        if mount.vfs.supports("read_tree"):
            try:
                found = await mount.call(
                    "read_tree",
                    root,
                    **({} if limit < 0 else {"limit": limit + 1}),
                )
            except OSError as exc:
                logger.debug("walk count of %s lists instead: %s", root, exc)
                found = None
            if found is not None:
                base = root.rstrip("/")
                return sum(
                    st.type is FileType.FILE
                    for key, st in found.items()
                    if counted(f"{base}/{key}")
                )
        if limit < 0:
            return None
        count = 0
        pending: list[tuple[str, bool]] = [(root, False)]
        seen: dict[str, set[str]] = {}
        while pending and count <= limit:
            directory, whole = pending.pop()
            asked = None if whole else limit - count + 1
            try:
                entries = await mount.call(
                    "readdir",
                    directory,
                    **({} if asked is None else {"limit": asked}),
                )
            except OSError as exc:
                if directory == root:
                    raise
                logger.debug("walk count skips %s: %s", directory, exc)
                continue
            if asked is not None and len(entries) >= asked:
                # Maybe cut: listed in full once what is below it is
                # counted, if the count is still short then.
                pending.append((directory, True))
            known = seen.setdefault(directory, set())
            for entry in entries:
                child = entry.rstrip("/")
                if child in known:
                    continue
                known.add(child)
                if not counted(child):
                    continue
                try:
                    row = await mount.call("stat", child)
                except OSError as exc:
                    logger.debug("walk count skips %s: %s", child, exc)
                    continue
                if row.type is FileType.DIRECTORY:
                    pending.append((child, False))
                elif row.type is FileType.FILE:
                    count += 1
                    if count > limit:
                        break
        return count

    async def _streams(self, call: _Call, mount: MountEntry) -> bool:
        """Whether a read is answered as it is pulled.

        A whole read of stored bytes streams as the VFS's ``read``
        answers it, a stream as it is pulled and bytes as one chunk. A
        window, a rendering, a VFS with no ``read`` of its own and a
        post_vfs policy that may read the result each get the whole bytes
        instead, which are a stream of one chunk, including reads made
        inside commands and runtimes.

        Args:
            call (_Call): the admitted read.
            mount (MountEntry): the mount serving its path.
        """
        if not (
            call.stream
            and call.window == (0, None)
            and mount.vfs.supports("read")
            and not call.renders_read(mount)
        ):
            return False
        # A live pipe answers what its writer has sent, and a bounded
        # reader leaves the rest for the next: collecting it whole would
        # wait for the writer to close. Its bytes come from the line's own
        # writer, whose reads met the gates already.
        if mount.holds_live_pipe(call.path.virtual):
            return True
        return not (
            await self._namespace.registry.policies.wants_for(
                "post_vfs", _session_id(call.caller)
            )
        )

    async def _open_stream(
        self,
        call: _Call,
        mount: MountEntry,
        filler: CacheManager | None,
    ) -> AsyncIterator[bytes]:
        """Open a streamed read, its first chunk pulled before it returns.

        A cold read fills the cache as it is pulled; one of a file another
        cold stream is reading joins it, answered from memory with that
        stream's records. A live pipe's read is neither pulled nor cached:
        it answers as a ``PipeStream``.

        Args:
            call (_Call): the admitted read.
            mount (MountEntry): the mount serving its path.
            filler (CacheManager | None): the manager a cold read fills.
        """

        def opener() -> tuple[AsyncIterator[bytes], list[OpRecord]]:
            with command_records() as records:
                source = mount.read_stream(
                    call.path.virtual,
                    consume_all=call.consume_all
                    and (filler is None or call.check_remaining is None),
                    check_remaining=call.check_remaining
                    if filler is None
                    else None,
                )
                return source, records

        if filler is not None and mount.live_pipe(call.path.virtual) is None:
            stream, call.read_records, joined = filler.fill_stream(
                call.path,
                opener,
                keep=lambda: not call.renders_read(mount),
                fresh=mount.read.policy is ReadPolicy.FRESH,
            )
            primed = await _primed(
                stream, call.report, source=VFSName.RAM if joined else None
            )
            if joined:
                _memory_answered(call.report)
            return primed
        stream, call.read_records = opener()
        pipe = mount.live_pipe(call.path.virtual)
        if pipe is not None:
            live = PipeStream(
                await _primed(stream, call.report, pull=False), call.path, pipe
            )
            pipe.readers.add(live)
            return live
        return await _primed(stream, call.report)

    async def _serial_write(self, call: _Call, mount: MountEntry) -> Any:
        """Run a write with its names held, one writer at a time per name.

        Held per VFS object and mount-relative name, so writes to one name
        of one backend run one at a time; a rename holds both of its names,
        taken in one order so two renames between the same pair cannot
        deadlock. What the write
        changes beside the store (caches, the node table's links and
        attributes) changes under the same hold: a chain of renames
        finishing out of order would move one name's attributes onto
        another. A streamed write drops what the read cache keeps of its
        file and notes the file changed as it starts, not only once it
        ends, so nothing read before it is served while its bytes land.
        A pwrite that fails stamps the caller's report with the
        bytes its store's own pwrites landed, from their records: what a
        store that pwrites lands window by window, and nothing for one
        that rewrites the file.

        Args:
            call (_Call): the admitted write.
            mount (MountEntry): the mount serving its path.
        """
        kwargs = call.kwargs
        names = {call.path.virtual}
        if isinstance(kwargs.get("dst"), PathSpec):
            names.add(kwargs["dst"].virtual)
            if any(mount.live_pipe(name) is not None for name in names):
                # A copy meeting a live pipe holds no name: the pipe's other
                # end may need it (`cp f >(cat > f)`).
                names = set()
        prefix = mount.prefix.rstrip("/")
        keys = {f"{id(mount.vfs)}:{mount_key(name, prefix)}" for name in names}
        joins = self._joins_batch(call, mount, keys)
        async with AsyncExitStack() as held:
            holds = (
                []
                if call.names_held
                else [
                    await held.enter_async_context(
                        self._writers.with_lock(key)
                    )
                    for key in sorted(keys)
                ]
            )
            await self._refuse_escapes(call, mount)
            before = await self._cached_before(call, mount)
            payload = (
                _LentPayload(
                    kwargs["data"],
                    holds,
                    self._cache.drain_budget
                    if _facts_of(mount).cacheable
                    else 0,
                )
                if call.name in ("write", "append", "pwrite")
                and not isinstance(kwargs.get("data"), bytes)
                else None
            )
            if payload is not None:
                self._namespace.registry.changes.note(call.path.virtual)
                await self._invalidate_stream(mount, call.path)
                kwargs = {**kwargs, "data": payload.chunks()}
            scope = RecordingScope(
                active=not recording_active(),
                clock=self._namespace.clock,
            )
            try:
                with command_records() as mine:
                    if joins and call.seat is not None:
                        adopt(
                            await call.seat.join(
                                mount.prefix,
                                functools.partial(self._flush_batch, mount),
                                call.path.virtual,
                                kwargs["data"],
                            )
                        )
                        result = None
                    else:
                        result = await mount.call(
                            call.name, call.path.virtual, **kwargs
                        )
            except BaseException:
                if call.name == "pwrite" and call.report is not None:
                    call.report.bytes = sum(
                        rec.bytes
                        for rec in mine
                        if rec.op == "pwrite" and rec.path == call.path.virtual
                    )
                await self._evict_failed_write(
                    mount, call.name, call.path, kwargs
                )
                raise
            finally:
                scope.close()
                if payload is not None:
                    await self._invalidate_stream(mount, call.path)
            _served(
                call.report,
                result,
                None if payload is None else payload.moved,
            )
            await self._settle_write(
                mount, call.name, call.path, kwargs, call.vis, created=result
            )
            await self._keep_written(
                call,
                mount,
                mine,
                before if payload is None or payload.moved else None,
                call.kwargs.get("data")
                if payload is None
                else payload.whole(),
            )
        return result

    def _joins_batch(
        self, call: _Call, mount: MountEntry, keys: set[str]
    ) -> bool:
        """Whether a write joins the batch its caller makes, or leaves it
        to land on its own.

        It joins when its bytes are whole, its mount writes a batch
        (``MountEntry.batches_write``) and can hold its name, and no other
        write holds that name:
        a write that would wait for a name leaves first, so a batch never
        waits on a write that waits on the batch. A staged unit's landing
        holds every name of its batch itself, so its writes wait on none.

        Args:
            call (_Call): the write about to run.
            mount (MountEntry): the mount it runs on.
            keys (set[str]): the names it holds while it runs.
        """
        seat = call.seat
        if seat is None or not seat.open:
            return False
        if (
            isinstance(call.kwargs.get("data"), bytes)
            and mount.batches_write()
            and mount.spells(call.path.virtual)
            and (
                call.names_held
                or not any(self._writers.held(key) for key in keys)
            )
        ):
            return True
        seat.leave()
        return False

    async def _flush_batch(
        self, mount: MountEntry, files: list[tuple[str, bytes]]
    ) -> dict[str, list[OpRecord]]:
        """Write the files a batch collected on ``mount`` in one request,
        and answer what it recorded for each path.

        The request records into a recorder of its own, as it runs on
        behalf of every write in the batch; each write takes its own
        records back where it runs.

        Args:
            mount (MountEntry): the mount the files are on.
            files (list[tuple[str, bytes]]): each file's virtual path and
                whole content.
        """
        own = fresh_recorder(clock=self._namespace.clock)
        token = bind_caller(
            current_caller().changed({"recorder": own, "command_sink": None})
        )
        try:
            await mount.batch_write(files)
        finally:
            reset_caller(token)
        recorded: dict[str, list[OpRecord]] = {}
        for rec in own.sink:
            recorded.setdefault(rec.path, []).append(rec)
        return recorded

    async def _staged(
        self,
        call: _Call,
        mount: MountEntry,
        stage: Stage,
        boundary: Boundary,
        mark: VfsCall,
    ) -> Any:
        """Serve an admitted call on a staged mount from its unit's stage
        where the stage answers it, ``_UNHELD`` where the store does.

        A write of a file's bytes is held (``_hold``). Any other change
        lands at once, but only once the held files it touches have
        landed, so it finds them as the unit left them. A read of a held
        file is the bytes the unit holds, and a read the store answers in
        a way of its own gives way to anything held under its path, so
        its caller reads plainly. A listing or a stat goes on to the store
        and takes in what the unit holds after (``_seen_held``).

        Args:
            call (_Call): the admitted call.
            mount (MountEntry): the staged mount serving it.
            stage (Stage): the unit's stage.
            boundary (Boundary): the admission to complete.
            mark (VfsCall): the op's declaration.
        """
        if call.name in HELD_WRITE_OPS:
            return await self._hold(call, mount, stage, boundary, mark)
        if call.write:
            await self._land_touched(
                stage,
                call.caller,
                [call.path, call.dst, call.kwargs.get("dst")],
            )
            return _UNHELD
        if not stage.under(call.path.virtual):
            return _UNHELD
        held = stage.held(call.path.virtual)
        if call.name in DISPATCH_READ_OPS and held is not None:
            offset, size = call.window
            served = (
                b""
                if size == 0
                else slice_window(
                    await self._held_bytes(held, mount), offset, size
                )
            )
            _memory_answered(call.report, len(served))
            result = await boundary.complete(
                mark, call.path, call.write, served
            )
            return ensure_stream(result) if call.stream else result
        if call.name == "stat" and held is not None:
            stored = await self._stored_stat(mount, call.path)
            size = len(held.data)
            if held.appended and stored is not None:
                size += stored.size or 0
            return await boundary.complete(
                mark,
                call.path,
                call.write,
                await self._stat_row(
                    call, mount, held_stat(call.path, size, stored, now_iso())
                ),
            )
        if call.name in HELD_DECLINED_OPS:
            _memory_answered(call.report)
            return None
        return _UNHELD

    async def _land_touched(
        self, stage: Stage, caller: Caller, touched: list[Any]
    ) -> None:
        """Land the held files a change at once touches, each held for it
        (``Stage.writing``) from the moment it is chosen until it is given
        up: a write of one waits and builds on what the landing left, and
        two changes that touch one file land it once.

        Args:
            stage (Stage): the unit's stage.
            caller (Caller): the unit's caller.
            touched (list[Any]): the change's paths; anything not a
                PathSpec is skipped.
        """
        virtuals = sorted(
            {
                held.path.virtual
                for path in touched
                if isinstance(path, PathSpec)
                for held in stage.under(path.virtual)
            }
        )
        if not virtuals:
            return
        async with AsyncExitStack() as holds:
            for virtual in virtuals:
                await holds.enter_async_context(stage.writing(virtual))
            files = [
                held
                for virtual in virtuals
                if (held := stage.held(virtual)) is not None
            ]
            if files:
                await self.write_out(stage, caller, files)

    async def _hold(
        self,
        call: _Call,
        mount: MountEntry,
        stage: Stage,
        boundary: Boundary,
        mark: VfsCall,
    ) -> Any:
        """Hold a write of a file's bytes in its unit's stage.

        The file is checked as the write would be: a folder there, no
        folder to make it in, or a name the mount cannot hold refuses it
        now. An append to a file the
        unit has not otherwise written holds only what it adds, so it
        lands as an append; any other write holds the whole content, made
        from what the unit holds or the store has, with the version the
        session had seen of it. A copy holds its source's bytes at its
        destination, and a create of a file that is there changes
        nothing. One write of a file is held at a time, so two at once
        each build on what the other left; a streamed write is read
        before it waits its turn, so a stream that writes the same file
        does not wait on itself. A resize past the room left is refused
        before its bytes are made.

        Args:
            call (_Call): the admitted write.
            mount (MountEntry): the staged mount serving it.
            stage (Stage): the unit's stage.
            boundary (Boundary): the admission to complete.
            mark (VfsCall): the op's declaration.
        """
        name, kwargs = call.name, call.kwargs
        if call.seat is not None:
            # A held write joins no batch: the unit lands it with the rest.
            call.seat.leave()
        path = call.path
        data = kwargs.get("data", b"")
        if name == "copy":
            source = stage.held(path.virtual)
            copied = (
                await self._stored_bytes(mount, path)
                if source is None
                else await self._held_bytes(source, mount)
            )
            if copied is None:
                raise enoent(path)
            dst = call.dst if call.dst is not None else kwargs["dst"]
            name, path, data = "write", dst, copied
        if not isinstance(data, bytes):
            data = await _collected(data, stage.limit, path)
        async with stage.writing(path.virtual):
            await self._hold_one(call, mount, stage, name, path, data)
        receipt = call.caller.held_as
        if receipt is not None:
            receipt.append(path.virtual)
        if not stage.open:
            # The unit ended while the stream was read: a write it makes
            # late lands at once.
            await self._land_touched(stage, call.caller, [path])
        _memory_answered(call.report)
        return await boundary.complete(mark, call.path, call.write, None)

    async def _hold_one(
        self,
        call: _Call,
        mount: MountEntry,
        stage: Stage,
        name: str,
        path: PathSpec,
        data: bytes,
    ) -> None:
        """Hold one write of ``path`` in the unit's stage, its file held
        for the write (``Stage.writing``).

        Args:
            call (_Call): the admitted write.
            mount (MountEntry): the staged mount serving it.
            stage (Stage): the unit's stage.
            name (str): the write: ``write``, ``append``, ``pwrite``,
                ``truncate`` or ``create``.
            path (PathSpec): the file it writes.
            data (bytes): the bytes it writes, read whole.
        """
        held = stage.held(path.virtual)
        row = None if held is not None else await self._holdable(call, path)
        if name == "create" and (held is not None or row is not None):
            return
        kwargs = call.kwargs
        at = 0
        if name in ("pwrite", "truncate"):
            at = expect_offset(
                int(kwargs.get("offset" if name == "pwrite" else "length", 0)),
                path,
            )
        if name == "append" and (held is None or held.appended):
            stage.hold(
                path,
                mount.prefix,
                (b"" if held is None else held.data) + data,
                None,
                call.vis,
                appended=True,
                mount_id=mount.mount_id,
            )
            return
        if name != "write":
            if (
                name == "truncate"
                and held is None
                and row is None
                and kwargs.get("no_create")
            ):
                raise enoent(path)
            if held is not None and held.appended:
                row = await self._stored_stat(mount, path)
            known = (0 if held is None else len(held.data)) + (
                0 if row is None else row.size or 0
            )
            stage.ensure_room(path, rewritten_size(name, known, len(data), at))
            current = await self._rewrite_base(
                held, row, mount, path, name, at, stage.limit
            )
            stage.ensure_room(
                path, rewritten_size(name, len(current), len(data), at)
            )
            data = rewritten(name, current, data, at)
        stage.hold(
            path,
            mount.prefix,
            data,
            await self._read_base(mount, path),
            call.vis,
            mount_id=mount.mount_id,
        )

    async def _rewrite_base(
        self,
        held: StagedFile | None,
        row: FileStat | None,
        mount: MountEntry,
        path: PathSpec,
        name: str,
        at: int,
        limit: int,
    ) -> bytes:
        """What a held pwrite or truncate of ``path`` rewrites, asked of
        the store no further than it can use: a truncate's first ``at``
        bytes, and for a pwrite one byte past the room, EDQUOT when the
        file runs past it. A store that reads a window natively fetches
        no more, so a file it answers no size for is never read whole.

        Args:
            held (StagedFile | None): what the unit holds of it.
            row (FileStat | None): the store's row, None for no file.
            mount (MountEntry): the staged mount.
            path (PathSpec): the file.
            name (str): ``pwrite`` or ``truncate``.
            at (int): the pwrite's offset or the truncate's length.
            limit (int): the workspace's ``staged_limit``.
        """
        if held is not None and not held.appended:
            return held.data
        if held is None and row is None:
            return b""
        cap = at if name == "truncate" else limit
        try:
            data = await mount.call(
                "read", path.virtual, filetype=None, offset=0, size=cap + 1
            )
        except FileNotFoundError:
            data = b""
        stored = await materialize(data)
        if len(stored) > cap and name != "truncate":
            raise edquot(path)
        return stored[:cap] + (b"" if held is None else held.data)

    async def _holdable(self, call: _Call, path: PathSpec) -> FileStat | None:
        """What the store holds at a path a unit is about to hold a file
        at, None for nothing: refused as its write would be, EISDIR for a
        folder there and ENOENT or ENOTDIR for no folder to make it in.

        Args:
            call (_Call): the write, whose caller stats.
            path (PathSpec): the file it writes.
        """
        try:
            row = await self._walk_stat(call.caller, path)
        except FileNotFoundError:
            row = None
        if row is not None:
            if row.type is FileType.DIRECTORY:
                raise eisdir(path)
            return row
        folder = posixpath.dirname(path.virtual.rstrip("/")) or "/"
        try:
            above = await self._walk_stat(
                call.caller, PathSpec.from_str_path(folder)
            )
        except FileNotFoundError:
            raise enoent(path) from None
        if above.type is not FileType.DIRECTORY:
            raise enotdir(path)
        return None

    async def _read_base(
        self, mount: MountEntry, path: PathSpec
    ) -> Measured | None:
        """The version the session has seen of a file a unit holds, which
        its landing is checked against.

        Args:
            mount (MountEntry): the staged mount.
            path (PathSpec): the file.
        """
        manager = mount.cache_manager
        return None if manager is None else await manager.read_version(path)

    async def _stored_stat(
        self, mount: MountEntry, path: PathSpec
    ) -> FileStat | None:
        """The store's own row for a file a unit holds, past the stage,
        None for no file there.

        Args:
            mount (MountEntry): the staged mount.
            path (PathSpec): the file.
        """
        try:
            row = await mount.call("stat", path.virtual)
        except FileNotFoundError:
            return None
        return row if isinstance(row, FileStat) else None

    async def _stored_bytes(
        self, mount: MountEntry, path: PathSpec
    ) -> bytes | None:
        """What the store holds at ``path`` now, None for no file: the
        bytes a held write changes.

        Args:
            mount (MountEntry): the staged mount.
            path (PathSpec): the file.
        """
        try:
            data = await mount.call("read", path.virtual, filetype=None)
        except FileNotFoundError:
            return None
        return await materialize(data)

    async def _held_bytes(self, held: StagedFile, mount: MountEntry) -> bytes:
        """The whole content of a file a unit holds, as the unit reads it:
        what the store has, then what the unit appended, for a file it
        only appended to.

        Args:
            held (StagedFile): the held file.
            mount (MountEntry): the staged mount.
        """
        if not held.appended:
            return held.data
        stored = await self._stored_bytes(mount, held.path)
        return (stored or b"") + held.data

    async def write_out(
        self,
        stage: Stage,
        caller: Caller,
        files: list[StagedFile] | None = None,
    ) -> None:
        """Land what a unit holds: every file of its stage, or ``files``.

        Each file's name is held for the whole landing. The files are
        checked first against the versions their writes were based on,
        and a file that moved since refuses them all with STALE_WRITE,
        before any lands. A file lands once: under its name, only a file
        the stage still holds is written, and it is given up before the
        name is. Then each mount takes its files at once: the
        whole ones together, in one request where its store writes a
        batch, and the appended ones as appends. A landing that takes more
        than one request is recorded while it runs (``_commit``), so a
        restart after a crash can finish it. The stage gives the files up
        whatever happens, so a unit that cannot land leaves nothing held.

        Args:
            stage (Stage): the unit's stage.
            caller (Caller): the unit's caller, whose session and records
                the landing runs under.
            files (list[StagedFile] | None): the files to land, None for
                all of them.

        Raises:
            StaleWriteError: a file changed since the session read it.
        """
        landing = stage.files() if files is None else files
        if not landing:
            return
        caller = caller.changed({"stage": None})
        token = bind_caller(caller)
        try:
            mounts: dict[str, MountEntry] = {}
            for held in landing:
                mount = self._namespace.try_mount_for(held.path.virtual)
                if (
                    mount is None
                    or mount.prefix != held.prefix
                    or (held.mount_id and held.mount_id != mount.mount_id)
                ):
                    raise enoent(held.path)
                mounts[held.prefix] = mount
            async with AsyncExitStack() as names:
                await self._hold_names(
                    names,
                    [(h.path.virtual, mounts[h.prefix]) for h in landing],
                )
                chosen = [
                    h for h in landing if stage.held(h.path.virtual) is h
                ]
                try:
                    if chosen:
                        await self._land_chosen(stage, caller, chosen, mounts)
                finally:
                    stage.release(chosen)
        finally:
            reset_caller(token)
            stage.release(landing)

    async def _land_chosen(
        self,
        stage: Stage,
        caller: Caller,
        chosen: list[StagedFile],
        mounts: dict[str, MountEntry],
    ) -> None:
        """Check, record and write the files a landing still holds, under
        their names.

        Args:
            stage (Stage): the unit's stage.
            caller (Caller): the unit's caller, its stage unbound.
            chosen (list[StagedFile]): the files to land.
            mounts (dict[str, MountEntry]): their mounts, by prefix.
        """
        await self._unchanged(chosen, mounts)
        recorded = await self._commit(chosen, mounts)
        try:
            await _await_all(
                self._land(
                    mount,
                    [h for h in chosen if h.prefix == prefix],
                    caller,
                    stage,
                )
                for prefix, mount in mounts.items()
                if any(h.prefix == prefix for h in chosen)
            )
        finally:
            if recorded is not None:
                await self._uncommit(recorded)

    async def _hold_names(
        self, names: AsyncExitStack, paths: list[tuple[str, MountEntry]]
    ) -> None:
        """Take the name of every file a landing writes, in one order, so
        two landings never each wait on a name the other holds.

        Args:
            names (AsyncExitStack): holds the names until it closes.
            paths (list[tuple[str, MountEntry]]): each virtual path with
                its mount.
        """
        keys = sorted(
            {
                f"{id(mount.vfs)}:{mount_key(path, mount.prefix.rstrip('/'))}"
                for path, mount in paths
            }
        )
        for key in keys:
            await names.enter_async_context(self._writers.with_lock(key))

    async def _commit(
        self, files: list[StagedFile], mounts: dict[str, MountEntry]
    ) -> StagedLanding | None:
        """Record a landing that passed its check, when a crash could cut
        it off with some files written: it takes more than one request,
        and the workspace's record outlives the process. Each file is
        recorded with the version the store holds of it now, and where
        the cache outlives the process too, its bytes are kept there, so
        a restart writes the files the store still holds as they were. A
        record that cannot be written, or a version only the record needs
        that cannot be read, leaves the landing to go on without one, as
        it would on a store that keeps no record.

        Args:
            files (list[StagedFile]): the files about to land.
            mounts (dict[str, MountEntry]): their mounts, by prefix.

        Returns:
            StagedLanding | None: the landing recorded; None when none
            is.
        """
        memory = self._landings
        if memory is None or not memory.keeps_landings:
            return None
        if not _cut_short(files, mounts):
            return None
        unit = uuid.uuid4().hex
        recorded = StagedLanding(unit, ())
        try:
            befores = [held.base for held in files]
            unread = [at for at, base in enumerate(befores) if base is None]
            nows = await asyncio.gather(
                *(
                    self._version_now(mounts[files[at].prefix], files[at].path)
                    for at in unread
                )
            )
            for at, now in zip(unread, nows, strict=True):
                befores[at] = now
            keeps = self._cache.outlives_process
            landed = tuple(
                LandedFile(
                    held.path.virtual,
                    held.prefix,
                    before,
                    held.appended,
                    _landing_location(mounts[held.prefix]),
                    kept_key(unit, at)
                    if keeps and before is not None
                    else None,
                )
                for at, (held, before) in enumerate(
                    zip(files, befores, strict=True)
                )
            )
            recorded = StagedLanding(unit, landed)
            await asyncio.gather(
                *(
                    self._cache.set(file.kept, held.data, ttl=KEPT_TTL)
                    for file, held in zip(landed, files, strict=True)
                    if file.kept is not None
                )
            )
            await memory.begin_landing(recorded)
        except Exception as exc:
            logger.warning(
                "staged files land without a record a restart could "
                "finish: %s",
                exc,
            )
            await self._drop_kept(recorded)
            return None
        return recorded

    async def _uncommit(self, landing: StagedLanding) -> None:
        """Forget a landing once its writes are done or failed, with the
        bytes it kept. A record its store fails to forget stays harmless:
        a restart writes only the files the store still holds as they
        were before the landing.

        Args:
            landing (StagedLanding): the landing recorded.
        """
        if self._landings is not None:
            try:
                await self._landings.end_landing(landing.unit)
            except Exception as exc:
                logger.debug(
                    "landing %s stays recorded: %s", landing.unit, exc
                )
        await self._drop_kept(landing)

    async def _drop_kept(self, landing: StagedLanding) -> None:
        """Drop the bytes a landing kept in the cache; ones the cache fails
        to drop expire on their own.

        Args:
            landing (StagedLanding): the landing.
        """
        try:
            await asyncio.gather(
                *(
                    self._cache.remove(file.kept)
                    for file in landing.files
                    if file.kept is not None
                )
            )
        except Exception as exc:
            logger.debug(
                "landing %s keeps its bytes until they expire: %s",
                landing.unit,
                exc,
            )

    async def finish_landing(
        self, landing: StagedLanding, caller: Caller
    ) -> list[str]:
        """Finish a landing a crash cut off. A file the store still holds
        as it was when the landing began is written from the bytes the
        cache kept, on that version, so a write that comes between is
        refused by the store; one that moved since was written by the
        landing, or by someone after it, and stays as it is.

        Args:
            landing (StagedLanding): the landing the record kept.
            caller (Caller): the caller the writes run under.

        Returns:
            list[str]: the files it could neither write nor find written:
            their bytes were not kept, their version cannot be read, or
            their prefix no longer mounts the store they were bound for.
        """
        caller = caller.changed({"stage": None})
        token = bind_caller(caller)
        unfinished: list[str] = []
        try:
            placed: list[tuple[LandedFile, MountEntry]] = []
            for file in landing.files:
                mount = self._namespace.try_mount_for(file.path)
                if (
                    mount is None
                    or mount.prefix != file.prefix
                    or not file.location
                    or _landing_location(mount) != file.location
                ):
                    unfinished.append(file.path)
                else:
                    placed.append((file, mount))
            async with AsyncExitStack() as names:
                await self._hold_names(
                    names, [(file.path, mount) for file, mount in placed]
                )
                nows = await asyncio.gather(
                    *(
                        self._version_now(
                            mount, PathSpec.from_str_path(file.path)
                        )
                        for file, mount in placed
                    )
                )
                redo: dict[str, list[StagedFile]] = {}
                for (file, mount), now in zip(placed, nows, strict=True):
                    if file.before is not None and now is None:
                        unfinished.append(file.path)
                        continue
                    if file.before is not None and now != file.before:
                        continue
                    data = (
                        await self._cache.get(file.kept)
                        if file.kept is not None and file.before is not None
                        else None
                    )
                    if data is None:
                        unfinished.append(file.path)
                        continue
                    redo.setdefault(file.prefix, []).append(
                        StagedFile(
                            PathSpec.from_str_path(file.path),
                            file.prefix,
                            data,
                            file.before,
                            appended=file.appended,
                            mount_id=mount.mount_id,
                        )
                    )
                mounts = {mount.prefix: mount for _, mount in placed}
                await _await_all(
                    self._land(mounts[prefix], held, caller)
                    for prefix, held in redo.items()
                )
        finally:
            reset_caller(token)
        await self._drop_kept(landing)
        return unfinished

    async def _unchanged(
        self, files: list[StagedFile], mounts: dict[str, MountEntry]
    ) -> None:
        """Refuse a unit's landing when a file it holds changed since the
        session read it, as a conditional write is refused: where it saw
        no file, one must still not be there, and where it saw a version,
        the store must still have that one. A file never read, or only
        appended to, is checked against nothing. Each file that moved
        loses its cached copy and keeps the version the unit's writes were
        based on, so a retry without a read is refused again and a read
        takes the store's newer one.

        Args:
            files (list[StagedFile]): the files about to land.
            mounts (dict[str, MountEntry]): their mounts, by prefix.

        Raises:
            StaleWriteError: naming the first file that moved.
        """
        checked = [held for held in files if held.base is not None]
        nows = await asyncio.gather(
            *(
                self._version_now(mounts[held.prefix], held.path)
                for held in checked
            )
        )
        moved = [
            held
            for held, now in zip(checked, nows, strict=True)
            if now != held.base
        ]
        for held in moved:
            await self._drop_moved(mounts[held.prefix], held)
        if moved:
            raise stale_write(moved[0].path)

    async def _drop_moved(self, mount: MountEntry, held: StagedFile) -> None:
        """Drop the cached copy of a file a landing found moved, keeping
        the version the unit's writes were based on, as a refused
        conditional write keeps the one it lost on.

        Args:
            mount (MountEntry): the file's mount.
            held (StagedFile): the file that moved.
        """
        base = held.base
        mark_lost(held.path, base if isinstance(base, str) else None)
        manager = mount.cache_manager
        if manager is None or base is None:
            return
        await manager.invalidate(held.path, FileChangeKind.UPDATE)
        await manager.keep_version(held.path, base)

    async def _version_now(
        self, mount: MountEntry, path: PathSpec
    ) -> Measured | None:
        """The version the store has of a file now, past the mount's
        index: ABSENT for no file, None for one whose store keeps none.

        Args:
            mount (MountEntry): the file's mount.
            path (PathSpec): the file.
        """
        try:
            row = await mount.call(
                "stat",
                path.virtual,
                index=ListingCheckStore(hints=mount.index),
            )
        except FileNotFoundError:
            return OwnRead.ABSENT
        return row.fingerprint or None if isinstance(row, FileStat) else None

    async def _land(
        self,
        mount: MountEntry,
        files: list[StagedFile],
        caller: Caller,
        stage: Stage | None = None,
    ) -> None:
        """Write a unit's files to their mount, as one batch where the
        store writes one, each as the dispatcher's own write would land
        it: its caches, node and records settled under the name the
        landing holds.

        Args:
            mount (MountEntry): the mount the files land on.
            files (list[StagedFile]): its files.
            caller (Caller): the unit's caller.
            stage (Stage | None): the unit's stage, which notes each file
                written; None for a restart's replay.
        """
        whole = [held for held in files if not held.appended]
        batch = WriteBatch(len(whole)) if len(whole) > 1 else None
        caller = caller.changed(
            {
                "landing_versions": {
                    held.path.virtual: held.base for held in whole
                }
            }
        )

        async def one(held: StagedFile) -> None:
            call = _Call(
                name="append" if held.appended else "write",
                path=held.path,
                typed=held.path,
                dst=None,
                kwargs={"data": held.data},
                vis=held.vis,
                caller=caller,
                rule_gate=None,
                report=None,
                no_follow=False,
                write=True,
                seat=(
                    None if batch is None or held.appended else batch.seat()
                ),
                names_held=True,
            )
            try:
                await self._serial_write(call, mount)
                self._namespace.registry.changes.note(held.path.virtual)
                if stage is not None:
                    stage.note_landed(held)
            finally:
                if call.seat is not None:
                    call.seat.leave()

        token = bind_caller(caller)
        try:
            await _await_all(one(held) for held in files)
        finally:
            reset_caller(token)

    async def _invalidate_stream(
        self, mount: MountEntry, path: PathSpec
    ) -> None:
        """Drop content without losing the conditional-write baseline.

        Args:
            mount (MountEntry): destination mount.
            path (PathSpec): destination.
        """
        manager = mount.cache_manager
        if manager is None:
            return
        version = await manager.read_version(path)
        await manager.invalidate(path, FileChangeKind.UPDATE)
        if version is not None:
            await manager.keep_version(path, version)

    async def _cached_before(
        self, call: _Call, mount: MountEntry
    ) -> tuple[bytes, str | None] | None:
        """The cached copy an append may extend, read under its name's
        hold before the append runs: its bytes and their token.

        Args:
            call (_Call): the write about to run.
            mount (MountEntry): the mount it runs on.
        """
        if call.name != "append" or not _facts_of(mount).cacheable:
            return None
        kept = await self._cache.get(call.path.virtual)
        if kept is None:
            return None
        return kept, (await self._cache.fingerprints([call.path.virtual]))[0]

    async def _keep_written(
        self,
        call: _Call,
        mount: MountEntry,
        records: list[OpRecord],
        before: tuple[bytes, str | None] | None,
        data: bytes | None,
    ) -> None:
        """Keep a write's bytes for the next read, under its name's hold.

        The write's own record labels them with the token the backend
        answered, so a ``fresh`` mount does not refetch what it just wrote;
        a record moving another length than was sent keeps nothing, and so
        does a name another mount took while the write ran, read under the
        cache's lock. An append extends the cached copy only where the
        file is proven to have been that copy: the backend rewrote it
        whole, its read saw the copy's token, and its write moved the
        copy's length plus the appended bytes. A store with no tokens, or
        one that appends by itself, proves nothing, so the copy stays
        dropped. An append of nothing that wrote nothing (``cmd >> f``
        opening ``f``) leaves the copy as it was; one that made the file
        anew drops it, and so does a streamed one, whose name another
        writer could take while it waited.

        Args:
            call (_Call): the write that ran.
            mount (MountEntry): the mount it ran on.
            records (list[OpRecord]): the records the write emitted.
            before (tuple[bytes, str | None] | None): an append's cached
                copy and its token, from before it ran.
            data (bytes | None): the bytes it sent, None for a stream the
                cache's drain budget could not hold.
        """
        if (
            call.name not in ("write", "append")
            or not _facts_of(mount).cacheable
        ):
            return
        record = _record_of(records, WRITE_FINGERPRINT_OPS, call.path.virtual)
        fingerprint = (
            record.fingerprint or None if record is not None else None
        )
        if not isinstance(data, bytes):
            if fingerprint is not None and mount.cache_manager is not None:
                await mount.cache_manager.keep_version(call.path, fingerprint)
            return
        if call.name == "append":
            if before is None:
                return
            kept, token = before
            read = _record_of(records, {"read"}, call.path.virtual)
            if not data and record is None:
                data, fingerprint = kept, token
            elif (
                record is None
                or read is None
                or not read.fingerprint
                or read.fingerprint != token
                or record.bytes != len(kept) + len(data)
            ):
                return
            else:
                data = kept + data
        elif record is not None and record.bytes != len(data):
            await self._cache.remove(call.path.virtual)
            return
        if mount.cache_manager is not None:
            await mount.cache_manager.keep_written(
                call.path, data, fingerprint
            )

    def _filter(self, call: _Call, result: Any) -> Any:
        """Merge the namespace into a backend answer and drop hidden names.

        A listing gains the child mounts and links the namespace holds
        below it and loses every name the session hides; a subtree read
        gains its links and what the namespace sets on each row. A stat
        is the namespace's already (``_stat_row``).

        Args:
            call (_Call): the op that ran.
            result (Any): the backend's answer.
        """
        if call.name == "readdir" or (
            call.name == "read_tree"
            and call.kwargs.get("level")
            and isinstance(result, list)
        ):
            return _spelled_under(
                call,
                _visible_entries(
                    merge_readdir(
                        call.vis,
                        result,
                        [
                            m.prefix
                            for m in self._namespace.registry.visible_mounts()
                        ],
                        self._namespace,
                        call.path.virtual,
                    ),
                    call.path.virtual,
                    call.vis,
                ),
            )
        if call.name == "read_tree" and isinstance(result, dict):
            result = self._tree_rows(
                call, self._with_links(call.path, result, call.vis)
            )
        # A tree read keys its entries below the path. files_containing
        # names each hit by its own path, so check every hit.
        if (
            call.name in HIDE_FILTERED_OPS
            and call.name != "search_files"
            and result is not None
            and (
                call.name != "read_tree"
                or hidden_under(call.vis, call.path.virtual)
            )
        ):
            return _visible_answer(call.name, call.vis, call.path, result)
        return result

    def _custom_answer(
        self, call: _Call, mount: MountEntry, result: Any
    ) -> Any:
        """A custom function's answer as the session may see it.

        A list of paths, or of records with a ``path``, loses what the
        session hides, as a ``files_containing`` answer does. Any other
        answer cannot be told apart from what it names, so it is
        declined while the session hides anything under the call's path.
        No answer reveals nothing.

        Args:
            call (_Call): the function that ran.
            mount (MountEntry): the mount serving its path.
            result (Any): the function's answer.
        """
        if result is None:
            return result
        named = _answer_paths(result)
        if named is not None:
            return type(result)(
                item
                for item, virtual in zip(result, named)
                if sees(call.vis, self._namespace, virtual)
            )
        if hidden_under(call.vis, call.path.virtual):
            raise walk_declined(str(mount.vfs.name), call.name, call.path)
        return result

    def _on_device(self, name: str, virtual: str, result: Any) -> Any:
        """A stat the namespace answers itself (a link's own row, a
        directory no mount serves) on the device ``virtual`` is on
        (``Namespace.device``), as the stats of a backend are
        (``_stat_row``).

        Args:
            name (str): the op that answered.
            virtual (str): the path the answer is for.
            result (Any): the answer; anything but a stat passes
                unchanged.
        """
        if name != "stat" or not isinstance(result, FileStat):
            return result
        return replace(result, dev=self._namespace.device(virtual))

    def _with_links(
        self,
        path: PathSpec,
        tree: dict[str, FileStat],
        vis: Visibility | None,
    ) -> dict[str, FileStat]:
        """A subtree read with the links the namespace holds below
        ``path`` on the same mount, each as the link it is.

        No backend stores a link, so a walk that reads the subtree in one
        call meets them only here, as a listing meets them in ``readdir``;
        a link that leads where the session cannot see is left out, as a
        listing leaves it out. A link shadows what the backend holds at
        its name and below it, as a stat of the name answers the link.

        Args:
            path (PathSpec): the directory the read answered for.
            tree (dict[str, FileStat]): the backend's answer, keyed below
                ``path``.
            vis (Visibility | None): the session's view.
        """
        base = path.virtual.rstrip("/")
        owner = self._namespace.try_mount_for(path.virtual)
        links = self._namespace.symlink_targets()
        merged = dict(tree)
        candidates = [
            (virtual, row)
            for virtual, row in self._namespace.link_stats_below(path.virtual)
            if self._namespace.try_mount_for(virtual) is owner
        ]
        visible = visible_links(
            vis, [virtual for virtual, _ in candidates], links
        )
        for (virtual, row), shown in zip(candidates, visible, strict=True):
            if not shown:
                continue
            rel = virtual[len(base) + 1 :]
            if rel in merged:
                below = rel + "/"
                merged = {
                    key: st
                    for key, st in merged.items()
                    if not key.startswith(below)
                }
            merged[rel] = row
        return merged

    async def _stat_row(self, call: _Call, mount: MountEntry, row: Any) -> Any:
        """A stat its store answered (``row``, None for a miss) as the
        dispatcher answers it: the fields the namespace sets laid over the
        row (``Namespace.stat_answer``), or the directory it makes where
        the store holds nothing; None where the miss stands. A folder the
        namespace adds to a directory is asked of the store, as the answer
        asks for it.

        Args:
            call (_Call): the stat.
            mount (MountEntry): the mount whose store answered it.
            row (Any): its answer.
        """
        if row is not None and not isinstance(row, FileStat):
            return row
        held = (
            None
            if row is None
            else (
                row.type == FileType.DIRECTORY,
                row.name == "/",
                row.modified is not None,
                row.nlink,
            )
        )
        checked: list[int] = []
        while True:
            _, answer = self._namespace.stat_answer(
                call.path.virtual, call.vis_config, held, checked
            )
            if not isinstance(answer, list):
                break
            checked = [
                await _folder_held(mount, call.path.virtual, name)
                for name in answer
            ]
        if answer is None:
            return None
        if row is None:
            row = FileStat(
                name="", type=FileType.DIRECTORY, modified=self._made.iso()
            )
        return _patched(row, answer)

    def _tree_rows(
        self, call: _Call, tree: dict[str, FileStat]
    ) -> dict[str, FileStat]:
        """A subtree read with the fields the namespace sets on each row
        (``Namespace.tree_answer``): a link for each mount point a
        directory in it holds that the read does not, as a stat counts
        one, the overlay, and the device.

        Args:
            call (_Call): the read.
            tree (dict[str, FileStat]): its answer, keyed below its path.
        """
        fields = self._namespace.tree_answer(
            call.path.virtual,
            call.vis_config,
            [
                (rel, row.modified is not None, row.nlink)
                for rel, row in tree.items()
            ],
        )
        return {
            rel: _patched(row, held)
            for (rel, row), held in zip(tree.items(), fields, strict=True)
        }

    async def _settle_write(
        self,
        mount: MountEntry,
        name: str,
        path: PathSpec,
        kwargs: dict[str, Any],
        vis: Visibility | None,
        created: Any = None,
    ) -> None:
        """What a write changes beside the store: the caches above the
        path, and the node table's links and attributes at its names.

        A copy reads its path, so only its ``dst`` changes: the copy is
        a new file there, or a new tree. A create that answers its new
        entry's stat has it kept where its parent's listing names it, in
        place of dropping that listing for a re-list: the create is the
        one change to it, and the next level of a nested create finds
        its parent there.

        Args:
            mount (MountEntry): the mount the write ran on.
            name (str): the write op that ran.
            path (PathSpec): the path it wrote, after any follow.
            kwargs (dict[str, Any]): the op's kwargs; a rename's or a
                copy's ``dst`` is the moved or copied name.
            vis (Visibility | None): the writer's view.
            created (Any): what the op answered; a ``FileStat`` is the
                stat of the entry it created or replaced.
        """
        opened = _appends_nothing(name, kwargs)
        observed = (
            system_now() if name in STAMP_WRITE_OPS and not opened else None
        )
        row = created if isinstance(created, FileStat) else None
        dst = kwargs.get("dst") if name in DESTINATION_OPS else None
        if name in COPY_OPS and isinstance(dst, PathSpec):
            copied = system_now()
            await self._changed(
                mount, dst, FileChangeKind.CREATE, row, observed=copied
            )
            if name == "dir_copy":
                await self._settle_tree_copy(mount, path, dst, copied)
            return
        # rename(2) moves a file without touching its times, which the
        # node table carries to the new name below. rm_r takes everything
        # below with it: the cached bodies and listings, and the links and
        # overlays only the node table holds there.
        await self._changed(
            mount,
            path,
            FileChangeKind.UNKNOWN
            if name == "rm_r"
            else FileChangeKind.DELETE
            if name in ("unlink", "rmdir")
            else FileChangeKind.CREATE,
            None if name == "rename" else row,
            observed=observed,
            times=not opened and name != "rename",
        )
        for _, other in _operands(name, kwargs):
            await self._changed(mount, other, FileChangeKind.UPDATE)
        if name == "rm_r":
            await self._namespace.purge_under(path.virtual)
        if name in ("unlink", "rmdir", "rm_r"):
            # The name no longer holds that file, so what was set on
            # it (overlay mode and owner, extended attributes) goes
            # with it, as the shell's rm already drops it: a file
            # created there next starts bare on every surface.
            await self._namespace.drop_overlay(path.virtual)
            if name == "rmdir":
                # The link check ran before the backend was asked, so
                # a visible link below now was created since: it is
                # younger than this rmdir, lands after it in the
                # serial order (a link synthesizes its parents), and
                # the purge taking the directory's hidden nodes must
                # not take it too.
                arrived = frozenset(
                    link
                    for link, _ in self._namespace.link_stats_below(
                        path.virtual
                    )
                    if sees(vis, self._namespace, link)
                )
                await self._namespace.purge_under(path.virtual, keep=arrived)
        if name == "rename" and isinstance(kwargs.get("dst"), PathSpec):
            # A rename re-anchors the whole subtree under its source, so
            # what was cached one level down under either name is stale,
            # not just the two paths and their parents: left there, a
            # moved directory's old name answered ``stat`` and ``ls`` from
            # its cached children.
            for moved in (path, kwargs["dst"]):
                await self._changed(
                    mount, moved, FileChangeKind.UNKNOWN, times=False
                )
            if row is not None:
                await self._changed(
                    mount,
                    kwargs["dst"],
                    FileChangeKind.CREATE,
                    row,
                    times=False,
                )
            # rename(2) replaces the destination, so a node the
            # table holds at that name does not survive the move.
            # A link left there shadowed the file that had just
            # landed: the listing showed the new file, every read
            # followed the old link, and the moved content was
            # reachable under no name at all.
            await self._namespace.unlink(kwargs["dst"].virtual)
            # The subtree moves with it, and only the node table can
            # move the part of it no backend holds: a link or an
            # attr overlay below the source is addressed by absolute
            # path, so it would otherwise stay behind at a name the
            # rename has emptied. The destination's own subtree is
            # replaced first, as rename(2) replaces what it lands on.
            await self._namespace.purge_under(kwargs["dst"].virtual)
            # The node at the source itself is not part of the
            # subtree below it, so re-anchoring that subtree leaves
            # it behind: the mode or ownership a chmod recorded
            # stayed at the emptied name, never reached the
            # landing, and was inherited by whatever was created at
            # the old name next. Shell mv compensates for this in
            # its own prepare step; a verb reaching the dispatcher
            # directly, as git mv does, had nothing to.
            await self._namespace.rename(path.virtual, kwargs["dst"].virtual)
            await self._namespace.rename_under(
                path.virtual, kwargs["dst"].virtual
            )

    async def _evict_failed_write(
        self,
        mount: MountEntry,
        name: str,
        path: PathSpec,
        kwargs: dict[str, Any],
    ) -> None:
        """Drop what a write that raised may have made stale.

        A write that fails partway may already have changed the store (a
        paginated delete, a copy that merged some children), so the
        caches at and below every name it reaches go either way; the
        node table moves only with a write that landed. The version the
        line held for each name is kept, so the next write there stays
        conditioned on what the agent read, and so is each version the
        line marked lost under them, which a refused conditional write
        kept: a retry without a read is refused again. Over-dropping costs
        a refetch. An eviction error is logged, not raised, so the caller
        still learns why the write failed.

        Args:
            mount (MountEntry): the mount the write ran on.
            name (str): the write op that raised.
            path (PathSpec): the path it wrote.
            kwargs (dict[str, Any]): the op's kwargs; a rename's or a
                copy's ``dst`` is the other name it reaches.
        """
        dst = kwargs.get("dst") if name in DESTINATION_OPS else None
        names = [] if name in COPY_OPS else [path]
        if isinstance(dst, PathSpec):
            names.append(dst)
        names.extend(other for _, other in _operands(name, kwargs))
        manager = mount.cache_manager
        for target in names:
            try:
                version = (
                    await manager.read_version(target)
                    if manager is not None
                    else None
                )
                await self._changed(
                    mount, target, FileChangeKind.UNKNOWN, times=False
                )
                if manager is not None and version:
                    await manager.keep_version(target, version)
            except Exception as exc:
                logger.debug("evicting after a failed %s: %s", name, exc)
        lost = active_lost()
        if lost is None or manager is None:
            return
        for key in list(lost.marks):
            version = lost.version(key)
            if not version or not any(
                under_path(key, target.virtual) for target in names
            ):
                continue
            try:
                await manager.keep_version(
                    PathSpec.from_str_path(key), version
                )
            except Exception as exc:
                logger.debug("keeping %s after a refusal: %s", key, exc)

    async def _settle_tree_copy(
        self, mount: MountEntry, src: PathSpec, dst: PathSpec, observed: float
    ) -> None:
        """What a tree copy changed under ``dst``: each entry it wrote.

        The copy merges into what ``dst`` already held, so a file it left
        keeps its cached copy and the version a conditional write needs;
        the files and directories it wrote are the source's, listed after
        the copy, so an empty directory it made drops its folder's
        listing too.

        Args:
            mount (MountEntry): the mount the copy ran on.
            src (PathSpec): the copied tree.
            dst (PathSpec): where it landed.
            observed (float): epoch seconds the copy wrote them.
        """
        base = src.virtual.rstrip("/")
        landing = dst.virtual.rstrip("/")
        for virtual in await self._entries_below(mount, src.virtual):
            await self._changed(
                mount,
                PathSpec.from_str_path(landing + virtual[len(base) :]),
                FileChangeKind.CREATE,
                observed=observed,
            )

    async def _entries_below(self, mount: MountEntry, root: str) -> list[str]:
        """Every file and directory at any depth under ``root``, through
        the mount's own listing.

        Args:
            mount (MountEntry): the mount serving ``root``.
            root (str): absolute virtual directory path.
        """
        entries: list[str] = []
        pending = [root]
        while pending:
            directory = pending.pop()
            for entry in await mount.call("readdir", directory):
                child = entry.rstrip("/")
                entries.append(child)
                row = await mount.call("stat", child)
                if row.type is FileType.DIRECTORY:
                    pending.append(child)
        return entries

    async def _moved_source_is_dir(self, path: PathSpec) -> bool:
        """Whether a rename's source stats as a directory.

        Only a directory can carry hidden content into view, so the
        reveal refusal probes the source before it fires and lets a
        file rename pass. An absent source moves nothing (the rename
        itself reports it); a source the mount cannot classify fails
        toward refusal, the same stance the pattern arm takes.

        Args:
            path (PathSpec): the rename's source.
        """
        mount = self._namespace.try_mount_for(path.virtual)
        if mount is None:
            return True
        try:
            row = await mount.call("stat", path.virtual)
        except (FileNotFoundError, NotADirectoryError):
            return False
        except OSError:
            return True
        return not isinstance(row, FileStat) or row.type is FileType.DIRECTORY

    async def _rmdir_remnants(
        self,
        mount: MountEntry,
        path: PathSpec,
        refusal: OSError,
        rule_gate: EntryGate | None,
        caller: Caller,
    ) -> None:
        """Take a visibly-empty directory's hidden remnants with it.

        The backend refused the rmdir because entries remain, but when
        the session's view of the directory is empty the refusal would
        leak that something invisible exists. A session's mutation may
        destroy what it cannot see, never learn of it, so the remnants
        go with the directory through the shared ``remove_remnants``
        walk; a visible child (in the backend listing or owed by the
        namespace), or any cascade failure (a mode-protected entry, a
        policy-refused deletion, a visible entry appearing mid-walk),
        re-raises the backend's refusal. The folds catch ``Exception``,
        not just ``OSError``, because an API backend's failure is not
        always an errno (box raises its own error type), and a raw
        backend exception here would reveal exactly what the refusal
        exists to hide; cancellation and system exits still propagate.

        Args:
            mount (MountEntry): the mount owning the directory.
            path (PathSpec): the directory being removed.
            refusal (OSError): the backend's not-empty error.
            rule_gate (EntryGate | None): the running command's gate,
                judged on each deletion.
            caller (Caller): who removes the directory.
        """
        vis = caller.visibility
        if not hidden_under(vis, path.virtual):
            raise refusal
        try:
            entries = await mount.call("readdir", path.virtual)
        except Exception as exc:
            # A backend that cannot list (or later, remove) the
            # remnants keeps the original refusal: the dispatcher has no way
            # to take them.
            raise refusal from exc
        # Emptiness is the dispatcher's own readdir pipeline: backend entries
        # merged with the namespace's children (nested mounts, links)
        # and judged by visibility, so a visible child no backend can
        # see keeps the refusal instead of reporting a successful rmdir
        # while the mounted child remains.
        merged = merge_readdir(
            vis,
            entries,
            [m.prefix for m in self._namespace.registry.visible_mounts()],
            self._namespace,
            path.virtual,
        )
        visible = functools.partial(path_visible, vis)
        if not entries or visible_below(path.virtual, merged, visible):
            raise refusal
        channel = _MountChannel(
            mount,
            self._boundary(mount, caller),
            lambda spec: self._changed(mount, spec, FileChangeKind.DELETE),
            rule_gate,
        )
        try:
            await remove_remnants(channel, visible, path)
        except Exception as exc:
            raise refusal from exc
        # The namespace's own nodes under the subtree go with it: a
        # hidden link is invisible to every backend, so the walk above
        # cannot take it, and left in the table it would resurface the
        # removed tree the moment the hide lifts (a link synthesizes
        # its ancestors). Classification proved every link below is
        # hidden -- a visible one contributes its child segment to the
        # merged listing above -- so this is the walk's own
        # revalidate-then-destroy applied to the name plane: a link
        # that became visible mid-cascade keeps the refusal like any
        # visible remnant, and the purge also drops the attr overlays
        # of paths the cascade just destroyed, as ``rm`` does.
        base = path.virtual.rstrip("/") + "/"
        links_below = [
            p for p in self._namespace.symlink_targets() if p.startswith(base)
        ]
        if any(sees(vis, self._namespace, p) for p in links_below):
            raise refusal
        await self._namespace.purge_under(path.virtual)

    async def _walk_stat(
        self, caller: Caller, path: PathSpec, fresh: bool = False
    ) -> FileStat:
        """The dispatcher's own stat in the shape a chain walk reads.

        Raises when nothing is there, so a dot walk judges a name
        through every plane the dispatcher does: the node table, a mount root,
        another mount, a link it follows.

        Args:
            caller (Caller): who walks.
            path (PathSpec): the path to stat.
            fresh (bool): ask the backend past the mount's index.
        """
        row, _ = await self.dispatch("stat", path, caller=caller, fresh=fresh)
        if row is None:
            raise enoent(path)
        return cast(FileStat, row)

    def _table_answers(
        self, name: str, virtual: str, kwargs: dict[str, Any]
    ) -> bool:
        """Whether the node table answers this op instead of a backend.

        ``symlink`` and ``readlink`` always, because a link exists
        nowhere else. The rest only when the path itself is a link, and
        then for the same reason the create and the read are the dispatcher's:
        forwarding reaches a backend that has never heard of the name.
        A no-follow stat is the read half of that fact (lstat asks for
        the link's own row, which only the table holds); a following
        stat never arrives here, since the follow above rewrote it to
        the target.

        Args:
            name (str): the dispatched op name.
            virtual (str): the op's virtual path.
            kwargs (dict[str, Any]): the op's arguments, read for the
                caller's ``nofollow``.
        """
        if name in NAMESPACE_TABLE_OPS:
            return True
        if name not in LINK_ENTRY_OPS:
            return False
        if name == "stat" and not kwargs.get("nofollow"):
            return False
        return self._namespace.is_link(virtual)

    async def _table_call(
        self,
        name: str,
        path: PathSpec,
        kwargs: dict[str, Any],
        report: OpReport | None,
        caller: Caller,
    ) -> Any:
        """Answer a node-table op in the dispatcher, gated like a backend.

        A symlink is namespace state with no backend behind it, so the
        dispatcher owns every verb that names one. Admission still fires
        exactly as for a backend write: the link's turf is the longest
        mount prefix above it (the same ownership rule the link read
        filter uses), session grants and both gates run, and the write
        leaves an OpRecord — a scoped kernel mount refuses exactly like
        a scoped shell. The turf's mode gates the write too
        (``MountModePolicy`` at the ``Boundary``), so a read-only
        mount or grant answers EROFS for a link exactly as for a file;
        a link above every mount is bare namespace structure, gated
        with an empty prefix and governed by ``/``. A rename's
        destination is judged on its own turf, since the endpoints need
        not share one.

        Args:
            name (str): ``symlink`` or ``readlink``, or the ``unlink``,
                ``rename`` or no-follow ``stat`` of a path the node
                table holds a link for.
            path (PathSpec): the link's own path, never followed.
            kwargs (dict[str, Any]): op arguments (``target`` for
                symlink, ``dst`` for rename).
            report (OpReport | None): the caller's report, stamped when
                the answer is in hand.
            caller (Caller): who makes the op.
        """
        timer = start_op()
        mount = self._namespace.try_mount_for(path.virtual)
        boundary = self._boundary(mount, caller)
        write = name in POLICY_WRITE_OPS
        mark = CALLS[name]
        await boundary.admit(mark, path, write, final=name != "rename")
        result: str | FileStat | None = None
        if name == "unlink":
            target = self._namespace.readlink(path.virtual) or ""
            await self._namespace.unlink(path.virtual)
            await self._touch_folder(path.virtual)
        elif name == "rename":
            target = self._namespace.readlink(path.virtual) or ""
            dst = kwargs["dst"]
            # The destination is a create there, gated like the source
            # and on its own turf, the way the backend path gates both
            # ends of a rename. It is then replaced as rename(2)
            # replaces it: any node the table holds at that name (a
            # link, an attr overlay) goes.
            dst_mount = self._namespace.try_mount_for(dst.virtual)
            await self._boundary(dst_mount, caller).admit(
                mark._replace(creates=True), dst, True
            )
            # The name the link moves to must have a directory above it,
            # as for a new link: the table alone would file it under an
            # absent parent and synthesize the directories above it.
            refusal = await self._parent_refusal(dst, caller)
            if refusal is not None:
                raise refusal
            if not self._namespace.is_link(dst.virtual):
                kind = await self._entry_type(dst.virtual, caller)
                if kind == FileType.DIRECTORY:
                    raise eisdir(dst.virtual)
                if kind is not None:
                    await self.dispatch("unlink", dst, caller=caller)
            await self._namespace.unlink(dst.virtual)
            await self._namespace.rename(path.virtual, dst.virtual)
            await self._touch_folder(path.virtual)
            await self._touch_folder(dst.virtual)
        elif name == "symlink":
            target = str(kwargs["target"])
            # symlink(2) refuses an occupied name and a name its parent
            # cannot hold, and the dispatcher is the only place that can tell:
            # the node table sees a link, and a probe sees what a backend
            # holds. Left unchecked, the new node shadowed live data (the
            # bytes stayed, the name read as a link), could bury a mount
            # root, which is the one name a deployment configured, and
            # under an absent parent was an orphan that invented the
            # directories above it.
            refusal = await self._symlink_refusal(path, caller)
            if refusal is not None:
                raise refusal
            await self._namespace.symlink(path.virtual, target, system_now())
            await self._touch_folder(path.virtual)
        elif name == "stat":
            row = self._namespace.link_stat_at(path.virtual)
            if row is None:
                raise enoent(path.virtual)
            target = self._namespace.readlink(path.virtual) or ""
            result = row
        else:
            found = self._namespace.readlink(path.virtual)
            if found is None:
                found = await self._store_readlink(path, caller)
            target = found
            result = found
        record(
            name,
            path.virtual,
            VFSName.RAM.value,
            len(encode_text(target)),
            timer,
        )
        _memory_answered(report)
        return await boundary.complete(mark, path, write, result)

    async def _touch_folder(self, link: str) -> None:
        """Move the time of the folder a link is made in, removed from or
        renamed through, as a directory's moves when a name in it
        changes. Only a store on this host dates the folder: the link is
        the namespace's alone, so it sends a machine or a service no
        command, and a folder whose store keeps no time of its own keeps
        the time it has.

        Args:
            link (str): the link's virtual path.
        """
        parent = posixpath.dirname(link.rstrip("/")) or "/"
        mount = self._namespace.try_mount_for(parent)
        if (
            mount is None
            or not mount.vfs.local
            or not mount.answers_at("setattr", parent)
        ):
            return
        try:
            await mount.call("setattr", parent, mtime=now_iso())
        except FS_ERRORS as exc:
            logger.debug("%s keeps its time: %s", parent, exc)
            return
        await self._changed(
            mount,
            PathSpec.from_str_path(parent),
            FileChangeKind.UPDATE,
            times=False,
        )

    async def _store_readlink(self, path: PathSpec, caller: Caller) -> str:
        """What readlink answers where the node table holds no link: the
        target of a link the path's store reports itself (a host link on
        a disk mount), else the miss.

        readlink(2) splits the two misses and callers read them
        differently: a path that is there but is not a link is EINVAL,
        and one that is not there at all is ENOENT, which is the code a
        guest's ``except FileNotFoundError`` catches. One probe answers
        all three, on the path a namespace link never takes.

        Args:
            path (PathSpec): the path the readlink named.
            caller (Caller): who asked.

        Raises:
            OSError: EINVAL when something other than a link is there,
                ENOENT when nothing is.
        """
        present, _, row = await self._occupancy(path, caller)
        if row is not None and row.type is FileType.SYMLINK:
            target = row.extra.get(LINK_TARGET_KEY)
            if isinstance(target, str):
                return target
        if present:
            raise einval(path.virtual)
        raise enoent(path.virtual)

    async def _occupancy(
        self, path: PathSpec, caller: Caller
    ) -> tuple[bool, list[str] | None, FileStat | None]:
        """Whether anything at all is at `path`, the parent's listing, and
        the backend's row when that is what settled it.

        Four channels, asked in the order of what they prove. The
        namespace goes first: a link, and a directory that exists only
        because a mount or a link sits below it, are structure no
        backend can see, and a mount root is the deployment's own
        configuration. The backend's stat can prove a file exists. An
        API can synthesize a directory for any matching path, so check
        for the name in its parent's listing. A prefix store can also
        prove a directory this way even if it holds only keys below it.
        Calling ``resolve_path_stat`` here would reenter the dispatcher.

        The parent's listing comes back beside the answer, None when no
        probe reached it or it gave none, because a listing with entries
        in it also proves the parent a directory: a create in a directory
        that holds anything costs no round trip beyond this one.

        Args:
            path (PathSpec): the path to probe.
            caller (Caller): who asked.
        """
        if self._namespace.is_link(path.virtual):
            return True, None, None
        if (
            self._namespace.namespace_stat(path.virtual, caller.visibility)
            is not None
        ):
            return True, None, None
        mount = self._namespace.try_mount_for(path.virtual)
        if mount is None:
            return False, None, None
        if norm_dir(mount.prefix) == norm_dir(path.virtual):
            return True, None, None
        try:
            row = await self._probe_read("stat", mount, path, caller)
            if row is not None and row.type is not FileType.DIRECTORY:
                return True, None, row
            listing = await self._parent_listing(path, caller)
        except (PolicyError, PolicyDenied):
            # A channel that refuses to answer is not evidence of
            # absence. Reporting "present" keeps the answer at the EINVAL
            # every miss gave before the split, which asserts nothing the
            # policy is withholding; reporting absence would assert a
            # fact the dispatcher was not allowed to check.
            return True, None, None
        return (
            listing is not None and _lists(listing, path.virtual),
            listing,
            None,
        )

    async def _symlink_refusal(
        self, path: PathSpec, caller: Caller
    ) -> OSError | None:
        """What symlink(2) answers instead of making a link at `path`.

        None when the link can be made. The name must be free (EEXIST)
        and its parent a directory (``_parent_refusal``), both read off
        the probes ``_occupancy`` makes: a parent whose listing answered
        with entries is a directory, so only an empty or silent parent is
        walked, which is the failure path nearly always.

        Args:
            path (PathSpec): the link's own path, the links above it
                already walked.
            caller (Caller): who makes the link.
        """
        present, listing, _ = await self._occupancy(path, caller)
        if present:
            return eexist(path.virtual)
        if listing:
            return None
        return await self._parent_refusal(path, caller)

    async def _refuse_unspelled(
        self, call: _Call, mount: MountEntry, path: PathSpec
    ) -> None:
        """Refuse a path with a name ``mount`` cannot hold
        (``MountEntry.unspelled``), as a walk down it meets that name.

        The folders above the name answer first, whatever the call: a missing
        one is ENOENT and a plain file among them ENOTDIR. ``mkdir -p`` makes
        those folders, and then names the one it cannot make.

        Args:
            call (_Call): the admitted call.
            mount (MountEntry): the mount that serves it.
            path (PathSpec): the refused path, the call's own or its ``dst``.
        """
        name = PathSpec.from_str_path(
            mount.unspelled(path.virtual) or path.virtual
        )
        if call.name != "mkdir" or not call.kwargs.get("parents"):
            refusal = await self._parent_refusal(name, call.caller)
            if isinstance(refusal, NotADirectoryError):
                raise enotdir(path)
            if refusal is not None:
                raise enoent(path)
        elif name.parent.virtual != mount.prefix.rstrip("/"):
            try:
                await self.dispatch(
                    "mkdir", name.parent, caller=call.caller, parents=True
                )
            except FileExistsError as exc:
                raise enotdir(name.parent) from exc
        mount.require_spelled(call.name, call.path, call.kwargs)

    async def _parent_refusal(
        self, path: PathSpec, caller: Caller
    ) -> OSError | None:
        """The errno the parent chain of a name being created answers.

        symlink(2) and rename(2) resolve the directory a name goes in
        before they look at the name: ENOENT when it is absent and
        ENOTDIR when a non-directory stands anywhere in the chain. The
        chain is walked upward until something is there, as ``dest_kind``
        walks a copy's destination, because a store answers a path under
        a plain file with the same miss as an absent one: the parent
        itself being a directory is the one clean answer, a directory
        higher up means the components below it are absent, and anything
        else is ENOTDIR. None when the parent is a directory, and when a
        policy closes a channel, which proves nothing either way.

        Args:
            path (PathSpec): the name being created, the links above it
                already walked.
            caller (Caller): who creates it.
        """
        immediate = parent(norm(path.virtual))
        node = immediate
        try:
            kind = await self._entry_type(node, caller)
            while kind is None:
                node = parent(node)
                kind = await self._entry_type(node, caller)
        except NotADirectoryError:
            # A store that sees the file in the chain answers the probe
            # itself with ENOTDIR, which is the verdict.
            kind = FileType.FILE
        except (PolicyError, PolicyDenied):
            return None
        if kind is not FileType.DIRECTORY:
            return enotdir(path.virtual)
        if node != immediate:
            return enoent(path.virtual)
        return None

    async def _entry_type(
        self, virtual: str, caller: Caller
    ) -> FileType | None:
        """The type of what stands at `virtual`, None when nothing does.

        The channels ``_occupancy`` asks, for a path the walk above a new
        name reaches: namespace structure and a mount root are
        directories, then the backend's row, then the path's own entry in
        its parent's listing, which is how a prefix store holds a
        directory that is nothing but a set of keys.

        Args:
            virtual (str): a normalized absolute virtual path.
            caller (Caller): who asked.
        """
        if virtual == "/":
            return FileType.DIRECTORY
        if (
            self._namespace.namespace_stat(virtual, caller.visibility)
            is not None
        ):
            return FileType.DIRECTORY
        mount = self._namespace.try_mount_for(virtual)
        if mount is None:
            return None
        if norm_dir(mount.prefix) == norm_dir(virtual):
            return FileType.DIRECTORY
        spec = PathSpec.from_str_path(virtual)
        row = await self._probe_read("stat", mount, spec, caller)
        if row is not None:
            return row.type
        listing = await self._parent_listing(spec, caller)
        if listing is not None and _lists(listing, virtual):
            return FileType.DIRECTORY
        return None

    async def _parent_listing(
        self, path: PathSpec, caller: Caller
    ) -> list[str] | None:
        """The backend listing of the directory `path` sits in.

        None when no mount serves that directory, its backend lists
        nothing there, or the path has no name to sit in one.

        Args:
            path (PathSpec): the path whose parent to list.
            caller (Caller): who asked.
        """
        above, _, name = path.virtual.rstrip("/").rpartition("/")
        mount = self._namespace.try_mount_for(above or "/")
        if not name or mount is None:
            return None
        return await self._probe_read(
            "readdir", mount, PathSpec.from_str_path(above or "/"), caller
        )

    @overload
    async def _probe_read(
        self,
        name: Literal["stat"],
        mount: MountEntry,
        path: PathSpec,
        caller: Caller,
    ) -> FileStat | None: ...

    @overload
    async def _probe_read(
        self,
        name: Literal["readdir"],
        mount: MountEntry,
        path: PathSpec,
        caller: Caller,
    ) -> list[str] | None: ...

    async def _probe_read(
        self, name: str, mount: MountEntry, path: PathSpec, caller: Caller
    ) -> FileStat | list[str] | None:
        """Run one read op for a probe, or None when it found nothing.

        The probe reads on the caller's behalf but not at its request, so
        it meets what the op would at the dispatcher: a path the caller
        cannot see answers as the walk answers it (``sees``), and a
        policy that denies ``stat`` must not be reachable through a
        readlink. That refusal is raised, not swallowed, because only the
        caller knows what to answer when a channel goes dark.

        Args:
            name (str): ``stat`` or ``readdir``.
            mount (MountEntry): the mount owning the path.
            path (PathSpec): the path to probe.
            caller (Caller): who asked.
        """
        if not mount.answers_at(name, path.virtual):
            return None
        if not sees(caller.visibility, self._namespace, path.virtual):
            raise hidden_refusal(
                caller.visibility,
                path.virtual,
                False,
                self._namespace.symlink_targets(),
            )
        boundary = self._boundary(mount, caller)
        await boundary.admit(CALLS[name], path, False)
        try:
            result: FileStat | list[str] = await mount.call(name, path.virtual)
            return await boundary.complete(CALLS[name], path, False, result)
        except NotADirectoryError:
            # Final on every channel: a plain file above the path means
            # nothing can be at it or under it, and symlink(2) and
            # readlink(2) answer with this errno.
            raise
        except MISS_ERRORS:
            # The "nothing here" set exactly: a miss on one channel is
            # not absence on its own, so the caller tries the other.
            return None

    async def _answer_xattr(
        self,
        name: str,
        path: PathSpec,
        kwargs: dict[str, Any],
        report: OpReport | None,
        caller: Caller,
    ) -> bytes | list[str] | None:
        """Answer an extended-attribute op from the node table.

        The attributes a caller sets live on the path's node, so they
        survive on a backend that has no such slot and move with a
        rename. The listing is sorted, so both hosts and every backend
        agree on its order.
        Gated like a setattr: both admission gates fire on the path's
        turf, and a write needs a writable turf.

        Args:
            name (str): ``getxattr``, ``listxattr``, ``setxattr`` or
                ``removexattr``.
            path (PathSpec): the path, already followed unless the
                caller asked for its link node itself.
            kwargs (dict[str, Any]): ``name`` for all but listxattr,
                ``value`` and the ``create``/``replace`` flags for
                setxattr.
            report (OpReport | None): the caller's report.
            caller (Caller): who makes the op.
        """
        timer = start_op()
        mount = self._namespace.try_mount_for(path.virtual)
        boundary = self._boundary(mount, caller)
        write = name in POLICY_WRITE_OPS
        await boundary.admit(CALLS[name], path, write)
        stat = await self._xattr_target(mount, path, caller.visibility)
        stored = self._namespace.xattrs(path.virtual)
        attr = str(kwargs.get("name", ""))
        if mount is not None and attr in mount.vfs.stat_xattrs:
            if write:
                raise eacces(path.virtual)
            field = mount.vfs.stat_xattrs[attr]
            value = stat.extra.get(field) if stat is not None else None
            if not isinstance(value, str) or not value:
                raise no_xattr(path)
            stored[attr] = value.encode()
        result: bytes | list[str] | None = None
        if name == "listxattr":
            result = sorted(stored)
        elif name == "getxattr":
            found = stored.get(attr)
            if found is None:
                raise no_xattr(path)
            result = found
        elif name == "setxattr":
            if kwargs.get("create") and attr in stored:
                raise eexist(path.virtual)
            if kwargs.get("replace") and attr not in stored:
                raise no_xattr(path)
            await self._namespace.set_xattr(
                path.virtual, attr, bytes(kwargs.get("value") or b"")
            )
        else:
            if attr not in stored:
                raise no_xattr(path)
            await self._namespace.remove_xattr(path.virtual, attr)
        record(
            name,
            path.virtual,
            VFSName.RAM.value,
            len(result) if isinstance(result, bytes) else 0,
            timer,
        )
        if report is not None:
            report.served(None, None)
        return await boundary.complete(CALLS[name], path, write, result)

    async def _statfs(
        self, path: PathSpec, caller: Caller
    ) -> tuple[str, CapacityResult]:
        """Answer statfs(2) for a path: the type name and the capacity of
        the mount that holds it, which is what df reports for that mount.

        The path must exist, as statfs's own walk requires. The namespace
        above every mount has no file system behind it, so its type is
        ``-`` and its capacity unknown.

        Args:
            path (PathSpec): the path, already followed.
            caller (Caller): who asked.
        """
        mount = self._namespace.try_mount_for(path.virtual)
        boundary = self._boundary(mount, caller)
        statfs = VfsCall("statfs", Effect.METADATA, Target.ANY, False)
        await boundary.admit(statfs, path, False)
        await self._xattr_target(mount, path, caller.visibility)
        answer: tuple[str, CapacityResult]
        if mount is None:
            answer = "-", CapacityResult(state=CapacityState.UNKNOWN)
        else:
            async with mount.use():
                answer = mount.vfs.name, await mount.vfs.capacity()
        # A policy may deny the reply as it may any op's; a capacity is
        # no bytes, so a bound has nothing to cap.
        await boundary.complete(statfs, path, False, answer)
        return answer

    async def _xattr_target(
        self, mount: MountEntry | None, path: PathSpec, vis: Visibility | None
    ) -> FileStat | None:
        """Check that an attribute target exists and return its backend stat.

        A link node's own attributes and a directory that exists only in
        the namespace have no backend behind them; anything else the
        backend's stat must find, or the op is ENOENT.

        Args:
            mount (MountEntry | None): the mount owning the path.
            path (PathSpec): the path the op names.
            vis (Visibility | None): the session's view.
        """
        if self._namespace.is_link(path.virtual):
            return None
        stat: FileStat | None = None
        missing: OSError | None = None
        if mount is not None:
            await mount.ensure_ready()
            try:
                stat = await mount.call("stat", path.virtual)
            except (FileNotFoundError, NotADirectoryError) as exc:
                missing = exc
                await self._reconciler.on_enoent(mount, "stat", path.virtual)
        if stat is not None or isinstance(
            self._namespace_result("stat", path.virtual, vis), FileStat
        ):
            return stat
        if mount is None:
            raise no_mount(path.virtual)
        if isinstance(missing, NotADirectoryError):
            raise missing
        raise enoent(path)

    async def _apply_setattr(
        self,
        mount: MountEntry,
        path: PathSpec,
        kwargs: dict[str, Any],
        vis: Visibility | None,
    ) -> dict[str, Any]:
        """Apply attributes natively where the backend can, overlay the rest.

        A mount with a native setattr op applies what it can and returns
        the residual; residual fields go to the overlay and natively
        applied ones are dropped from it, so a stale overlay never
        shadows a fresh backend value, and the cached stat and listing
        that still carry the old value go too. A backend that applied
        nothing may not have looked for the path, so it is settled
        before the overlay takes the fields. A mount without the op, and
        a link path (which has no backend inode), overlay everything. The
        overlay half is the dispatcher's own write, so it runs inside the
        same gates as the native half.

        Args:
            mount (MountEntry): the mount owning the path.
            path (PathSpec): target path.
            kwargs (dict[str, Any]): the requested attribute fields.
            vis (Visibility | None): the session's view.
        """
        requested = {key: kwargs.get(key) for key in SETATTR_KEYS}
        if self._namespace.is_link(path.virtual) or not mount.answers_at(
            "setattr", path.virtual
        ):
            # No backend inode answers for the path here, so nothing
            # would refuse a missing one: the overlay would stamp it.
            await self._xattr_target(mount, path, vis)
            return await self._overlay_setattr(path, kwargs)
        residual = await mount.call("setattr", path.virtual, **kwargs)
        applied = [
            key
            for key, value in requested.items()
            if value is not None and key not in residual
        ]
        if applied:
            await self._namespace.drop_attrs(path.virtual, applied)
            await self._changed(
                mount, path, FileChangeKind.UPDATE, times=False
            )
        else:
            await self._xattr_target(mount, path, vis)
        if residual:
            await self._write_overlay(path.virtual, residual)
        return dict(residual)

    async def _overlay_setattr(
        self, path: PathSpec, kwargs: dict[str, Any]
    ) -> dict[str, Any]:
        """Store every requested field in the namespace overlay.

        Args:
            path (PathSpec): target path.
            kwargs (dict[str, Any]): the requested attribute fields.
        """
        timer = start_op()
        overlay = {
            key: value
            for key in SETATTR_KEYS
            if (value := kwargs.get(key)) is not None
        }
        await self._write_overlay(path.virtual, overlay)
        record("setattr", path.virtual, VFSName.RAM.value, 0, timer)
        return overlay

    async def _write_overlay(
        self, virtual: str, fields: dict[str, Any]
    ) -> None:
        """Write one overlay entry, converting an ISO mtime to epoch.

        Args:
            virtual (str): absolute virtual path.
            fields (dict[str, Any]): attribute fields to store.
        """
        mtime = fields.get("mtime")
        if isinstance(mtime, str):
            mtime = datetime.fromisoformat(mtime).timestamp()
        await self._namespace.set_attrs(
            virtual,
            mode=fields.get("mode"),
            uid=fields.get("uid"),
            gid=fields.get("gid"),
            atime=fields.get("atime"),
            mtime=mtime,
        )

    async def keep_versions(
        self,
        records: list[OpRecord],
        cache_facts: Callable[[str], CacheFacts],
        nested: bool = False,
    ) -> None:
        """Keep the version each path last had on a line that ended.

        Args:
            records (list[OpRecord]): the line's records.
            cache_facts (Callable[[str], CacheFacts]): the facts of the
                mounts the line started with.
            nested (bool): a nested line's, which keeps only the
                versions of paths still lost.
        """
        await cache_io.keep_versions(
            self._cache, records, cache_facts, active_lost(), nested
        )

    def capture_cache_facts(self) -> Callable[[str], CacheFacts]:
        """Bind the end of a line to the mounts it started with.

        The mount table is pinned at the line's start, so a version kept
        when it ends is judged by the mount that produced it rather than
        whatever holds the prefix by then.
        """
        mounts = {
            m.prefix: m for m in self._namespace.registry.visible_mounts()
        }

        def facts(path: str) -> CacheFacts:
            prefix = owner_prefix(mounts, path)
            original = mounts.get(prefix) if prefix is not None else None
            mount = self._namespace.try_mount_for(path)
            return _facts_of(mount if original is mount else None)

        return facts

    async def _date_made(
        self,
        caller: Caller,
        mount: MountEntry,
        made: list[PathSpec],
        failed: bool,
    ) -> None:
        """Time the directories a ``mkdir -p`` made above its path, as
        the path itself is timed.

        After a failure only those that now exist are: a chain is made
        outermost first, so the first one missing ends it.

        Args:
            caller (Caller): who made them.
            mount (MountEntry): the mount they are on.
            made (list[PathSpec]): what :func:`_made_above` found
                missing, outermost first.
            failed (bool): whether the create raised.
        """
        for spec in made:
            if failed:
                try:
                    await self._walk_stat(caller, spec, fresh=True)
                except OSError as exc:
                    logger.debug(
                        "mkdir -p stopped at %s: %s", spec.virtual, exc
                    )
                    return
            await self._changed(
                mount, spec, FileChangeKind.CREATE, observed=system_now()
            )

    async def _changed(
        self,
        mount: MountEntry,
        path: PathSpec,
        kind: FileChangeKind,
        row: FileStat | None = None,
        *,
        observed: float | None = None,
        times: bool = True,
    ) -> None:
        """Drop what a change to ``path`` made stale above the store.

        The mount's caches take it (``CacheManager.invalidate``); a
        removal through the dispatcher knows nothing was below the name,
        so its index is not asked. The overlay times a content write
        moves go too.

        Args:
            mount (MountEntry): the mount the change ran on.
            path (PathSpec): the path it changed.
            kind (FileChangeKind): what happened, which decides the reach.
            row (FileStat | None): a CREATE's new entry, kept in its
                parent's listing; None drops that entry.
            observed (float | None): epoch seconds of a content write to
                record, None for a removal.
            times (bool): drop the overlay times a content write moves;
                False for a change that moved no times.
        """
        if times:
            await self._namespace.clear_times(path.virtual, observed=observed)
        if mount.cache_manager is not None:
            await mount.cache_manager.invalidate(
                path, kind, row, leaf=kind is FileChangeKind.DELETE
            )
