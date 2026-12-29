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
import functools
import inspect
import logging
from collections.abc import (
    AsyncIterator,
    Awaitable,
    Callable,
    Iterable,
    Iterator,
    Mapping,
    Sequence,
)
from contextlib import (
    AbstractAsyncContextManager,
    aclosing,
    asynccontextmanager,
    contextmanager,
    nullcontext,
)
from typing import (
    Any,
    Literal,
    TypeVar,
    cast,
    overload,
)

from mirage.cache.context import (
    publish_read,
    read_versioned,
    require_supported,
)
from mirage.cache.file.io import latest_fingerprint
from mirage.cache.index import NULL_INDEX
from mirage.cache.index.config import IndexConfig, LookupStatus
from mirage.cache.index.factory import build_index
from mirage.cache.index.lock import index_lock
from mirage.cache.index.ram import ListingCheckStore
from mirage.cache.index.store import IndexCacheStore
from mirage.cache.manager import CacheManager
from mirage.cache.types import (
    AnyWrite,
    Measured,
    ReplaceRequest,
    WriteContext,
)
from mirage.commands.builtin.generic.grep import (
    parse_flags as parse_grep_flags,
)
from mirage.commands.builtin.generic.grep import search_target_admitted
from mirage.commands.builtin.grep_select import file_admitted
from mirage.commands.builtin.utils.constants import STDIN_OPERAND
from mirage.commands.builtin.utils.links import dispatch_of, link_view
from mirage.commands.builtin.utils.paths import (
    dispatch_stat,
    link_follow,
    vfs_stat_path,
    virtual_flags,
    virtual_key,
)
from mirage.commands.cli.types import CLI, CLIHandler
from mirage.commands.config import (
    Command,
    CommandFn,
    CommandFnResult,
    Context,
)
from mirage.commands.errors import IncompatibleSearchGrammar
from mirage.commands.spec import SPECS, CommandSpec
from mirage.commands.spec.builtins import is_builtin_grammar
from mirage.commands.spec.constants import (
    STDIN_DASH_COMMANDS,
    STDIN_DASH_LEADING,
)
from mirage.commands.spec.flag_view import FlagBag, FlagView
from mirage.commands.spec.standard import (
    has_injected_help,
    has_injected_version,
)
from mirage.commands.spec.types import FlagValue
from mirage.commands.spec.usage import failure_exit_code
from mirage.concurrency.limiter import bounded_map
from mirage.context import (
    Caller,
    bind_caller,
    current_caller,
    effective_mount_mode,
    require_paths_writable,
    reset_caller,
    session_visibility,
    strongest_mode_under,
)
from mirage.context.session_context import awaits_as, with_caller
from mirage.core.api.base import BackendClient, ConfigClient
from mirage.core.dev.device import active_pipe, pipe_below
from mirage.core.dev.pipe import DevicePipe
from mirage.core.generic.rewrite import (
    append_by_spooled_rewrite,
    expect_offset,
    pwrite_by_streamed_rewrite,
    refuse_taken,
    truncate_by_rewrite,
)
from mirage.core.ram.client import RAMState
from mirage.errors.fs import (
    MissingPathError,
    ebusy,
    enoent,
    enotdir,
    enotsup,
    invalid_name,
)
from mirage.errors.types import WalkDeclinedError
from mirage.io.gateway import with_egress
from mirage.io.memory import check_memory, memory_room
from mirage.io.spool import MEMORY_LIMIT, ByteSpool
from mirage.io.stream import OutputStream, close_quietly, rechunk, slice_stream
from mirage.io.types import ByteSource, IOResult, materialize
from mirage.machine.sync.types import MountSyncConfig
from mirage.machine.sync.upper import MachineChanges
from mirage.observe.context import (
    RecordingScope,
    command_records,
    record,
    recording_active,
    start_op,
    with_mount_context,
)
from mirage.observe.record import OpRecord
from mirage.runtime.python.host.host_io import host_io, with_host_io
from mirage.shell.bytes import encode_text, is_utf8
from mirage.shell.constants import NOT_FOUND_STATUS
from mirage.shell.voice import shell_voice
from mirage.types import (
    DEFAULT_READ_SPEC,
    DirListing,
    Effect,
    FileChangeKind,
    FileEntry,
    FileRead,
    FileStat,
    FileType,
    Limit,
    ListingVersion,
    MetadataFields,
    MountMode,
    PathSpec,
    Producer,
    ReadPolicy,
    ReadSpec,
    WalkProbe,
    WritePolicy,
    _file_search_query_arg,
)
from mirage.utils.activity import Activity
from mirage.utils.clock import Clock
from mirage.utils.filetype import get_extension
from mirage.utils.hidden import path_visible
from mirage.utils.ids import IdSource, SystemIdSource
from mirage.utils.key_prefix import mount_key
from mirage.utils.path import norm, owner_prefix
from mirage.utils.path import parent as folder_of
from mirage.utils.ranges import (
    ByteWindow,
    is_unsatisfiable_range,
    slice_window,
    window_for,
)
from mirage.vfs.base import VFS
from mirage.vfs.call import declared, declared_calls
from mirage.vfs.constants import WRITE_EFFECTS
from mirage.vfs.ram import RAMVFS
from mirage.vfs.types import (
    FileSearchControls,
    MountCommand,
    ReadDirOptions,
    WriteResult,
)
from mirage.view.constants import WALK_METADATA_FIELDS
from mirage.view.types import SessionAccess, StatPath
from mirage.workspace.dispatcher.constants import CALLS
from mirage.workspace.dispatcher.search_batch import (
    BatchCollector,
    index_failure,
)
from mirage.workspace.executor.command.handler import (
    HandlerVoice,
    answered,
    call_leaf,
    cli_voice,
    closed_stdin,
    mount_voice,
    run_handler,
)
from mirage.workspace.files import reader_of
from mirage.workspace.lookup.constants import INTERPRETER_NAMES
from mirage.workspace.mount.constants import (
    HANDED,
    STAGED_COPIES,
    STORED_OPS,
)
from mirage.workspace.mount.listing import (
    beyond_window,
    entry_at,
    index_key,
    keep_listing,
    keep_tree,
    kept_walk,
    publish_listing,
    stored_prefix,
    stored_walk,
    unproven_miss,
)
from mirage.workspace.mount.read_policy import coerce_read_policy
from mirage.workspace.mount.write_policy import (
    coerce_write_policy,
    create_conditions,
    write_conditions,
)
from mirage.workspace.planner.constants import WALK_ROWS

logger = logging.getLogger(__name__)

T = TypeVar("T")
CmdKey = tuple[str, str | None]
OpCall = Callable[..., Any]
ReadFn = Callable[..., Awaitable[ByteSource] | AsyncIterator[bytes]]


def _wrap_mount_streams(
    result: tuple[ByteSource | None, IOResult],
    activity: Activity,
) -> tuple[ByteSource | None, IOResult]:
    """Keep the command's caller on the stream in ``result``, so the
    lazy backend body pulled after this frame exits records under the
    mount and reads the revisions its command bound.

    Args:
        result: ``(stream, io)`` as returned by a command handler, inside
            the mount's command scope.
        activity (Activity): the mount's activity, held until the stream
            ends.
    """
    stream, io = result
    if stream is None or isinstance(stream, (bytes, bytearray)):
        return stream, io
    return activity.hold(
        with_caller(with_host_io(stream), current_caller())
    ), io


def _wrap_stream(result: Any, mount_id: str, activity: Activity) -> Any:
    """Hold the host-I/O bypass, and the op's caller and egress, around an
    op result that streams.

    An op that returns an async iterator has not run its body yet: the
    backend opens the file on the first ``__anext__``, after the frame
    that called it (and its ``host_io`` scope) is gone. Same reason
    ``_wrap_mount_streams`` re-establishes the recorder state. A result
    may hold something open already (a follow that started its command
    to learn it can), and the wrappers are generators that close nothing
    until they are pulled, so closing the stream closes the result too,
    pulled or not.

    Args:
        result (Any): whatever the op returned.
        mount_id (str): identity of the serving mount.
    """
    if hasattr(result, "__aiter__"):
        caller = current_caller()
        # The close, a cleanup request it may send among it, runs as the
        # stream's own caller, whoever closes it and however late.
        return activity.hold(
            with_egress(
                OutputStream(
                    with_host_io(
                        with_caller(
                            with_mount_context(result, mount_id), caller
                        )
                    ),
                    functools.partial(
                        awaits_as(caller, close_quietly), result
                    ),
                )
            )
        )
    return result


@functools.cache
def _parameters(fn: OpCall) -> tuple[frozenset[str], bool]:
    """The keywords ``fn`` declares and whether it takes arbitrary ones.

    Args:
        fn (OpCall): an unbound function.
    """
    params = inspect.signature(fn).parameters.values()
    names = frozenset(
        p.name
        for p in params
        if p.kind
        in (
            inspect.Parameter.POSITIONAL_OR_KEYWORD,
            inspect.Parameter.KEYWORD_ONLY,
        )
    )
    return names, any(p.kind is inspect.Parameter.VAR_KEYWORD for p in params)


def _taken(name: str, fn: OpCall, kwargs: dict[str, Any]) -> dict[str, Any]:
    """The keywords of ``kwargs`` that ``fn`` takes.

    The mount hands every function its ``index``. A readdir must name
    ``options``, and a subtree read must name ``limit``, to receive them.
    Search overrides also have to name ``index``. Other keywords belong to
    the caller. An unexpected one raises the same TypeError as a direct call.

    Args:
        name (str): the function the caller named, which the error names.
        fn (OpCall): the function about to run.
        kwargs (dict[str, Any]): the call's keywords.
    """
    bound = fn.func if isinstance(fn, functools.partial) else fn
    target = getattr(bound, "__func__", bound)
    names, variadic = _parameters(target)
    hint = {
        "readdir": "options",
        "read_tree": "limit",
        "walk_tree": "limit",
    }.get(name, "")
    if variadic:
        handed = {
            k: v for k, v in kwargs.items() if k != hint or hint in names
        }
        if name == "search_files" and "index" not in names:
            return {k: v for k, v in handed.items() if k != "index"}
        return handed
    exempt = {"index", hint} if hint else {"index"}
    unknown = sorted(set(kwargs) - names - exempt)
    if unknown:
        raise TypeError(
            f"{name}() got an unexpected keyword argument {unknown[0]!r}"
        )
    return {k: v for k, v in kwargs.items() if k in names}


def _wants(fn: OpCall) -> frozenset[str]:
    """The stats ``fn`` declares it is handed (``HANDED``).

    Args:
        fn (OpCall): a backend function.
    """
    target = fn.func if isinstance(fn, functools.partial) else fn
    names, variadic = _parameters(getattr(target, "__func__", target))
    return frozenset() if variadic else names & HANDED


def _takes_index(fn: OpCall) -> bool:
    """Whether a backend function takes the mount's index, to answer a
    fresh check itself.

    Args:
        fn (OpCall): the backend function.
    """
    target = fn.func if isinstance(fn, functools.partial) else fn
    names, variadic = _parameters(getattr(target, "__func__", target))
    return variadic or "index" in names


def _handed_of(
    fn: OpCall,
    index: IndexCacheStore,
    consume_all: bool = False,
    check_remaining: Callable[[int], None] | None = None,
    /,
    **stats: FileStat | str | None,
) -> dict[str, Any]:
    """The keywords a mount wrapper passes on to the backend function it
    wraps: its index where it takes one, and each stat it declares that
    was found, as it does a ranged read's ``version``.

    Args:
        fn (OpCall): the backend function.
        index (IndexCacheStore): the mount's index.
        consume_all (bool): a streamed reader intends to consume every byte.
        check_remaining (Callable | None): check the bytes left in a copy.
        **stats (FileStat | str | None): the stats the mount resolved,
            and the version a window is pinned to.
    """
    target = fn.func if isinstance(fn, functools.partial) else fn
    names, variadic = _parameters(getattr(target, "__func__", target))
    handed: dict[str, Any] = {
        name: stat
        for name, stat in stats.items()
        if stat is not None and (variadic or name in names)
    }
    if variadic or "index" in names:
        handed["index"] = index
    if consume_all and "consume_all" in names:
        handed["consume_all"] = True
    if check_remaining is not None and "check_remaining" in names:
        handed["check_remaining"] = check_remaining
    return handed


async def _landed_version(
    landing: Mapping[str, Measured | None], path: PathSpec
) -> Measured | None:
    """The version a staged landing's file was based on, which its write
    sends; None for a file it holds no version for.

    Args:
        landing (Mapping[str, Measured | None]): the landing's versions,
            by virtual path.
        path (PathSpec): the file written.
    """
    return landing.get(path.virtual)


async def _landed_versions(
    landing: Mapping[str, Measured | None], paths: list[PathSpec]
) -> list[Measured | None]:
    """``_landed_version`` for several files at once.

    Args:
        landing (Mapping[str, Measured | None]): the landing's versions,
            by virtual path.
        paths (list[PathSpec]): the files written.
    """
    return [landing.get(path.virtual) for path in paths]


async def _tree_root(
    client: BackendClient,
    paths: list[PathSpec],
    texts: list[str],
    ctx: Context,
) -> CommandFnResult:
    """A command tree's root, which never runs: the executor walks the
    tree and runs the leaf the line names (``MountEntry.run_leaf``).

    Args:
        client (BackendClient): the mount's client.
        paths (list[PathSpec]): path operands.
        texts (list[str]): text operands.
        ctx (Context): the command's context.
    """
    name = ctx.spec.name if ctx.spec is not None else "?"
    raise RuntimeError(f"{name}: a command tree runs the leaf its walk names")


def _tree_command(cli: CLI) -> Command:
    """The command a mount registers for a command tree: its root, under
    the tree's name.

    The tree runs on the mount's client, so it declares none of an
    installation's own: no config, no client, no script, no runtime.

    Args:
        cli (CLI): the tree.

    Raises:
        ValueError: The tree declares an installation's own setting.
    """
    name = cli.spec.name
    for setting, own in (
        ("config_model", cli.config_model is not None),
        ("client", cli.client is not ConfigClient),
        ("script", cli.script is not None),
        ("program", cli.program is not None),
    ):
        if own:
            raise ValueError(
                f"cli {name!r}: a command tree on a mount runs on the "
                f"mount's client; it cannot declare {setting}"
            )
    return Command(
        name=name,
        spec=cli.spec,
        vfs=None,
        filetype=None,
        fn=_tree_root,
        write=any(
            handler.write or handler.write_when or handler.write_if is not None
            for handler in cli.handlers.values()
        ),
    )


def _answers_itself(cmd: Command, flags: Mapping[str, FlagValue]) -> bool:
    """Whether a line asks for the help or version mirage gives a command
    that declares none, so its handler never runs.

    Args:
        cmd (Command): the command.
        flags (Mapping[str, FlagValue]): the line's options.
    """
    return (flags.get("help") is True and has_injected_help(cmd.spec)) or (
        flags.get("version") is True and has_injected_version(cmd.spec)
    )


def _stdin_slots(cmd_name: str, count: int) -> int:
    """How many leading operands of a line name standard input by ``-``.

    Args:
        cmd_name (str): the command.
        count (int): how many operands the line has.
    """
    if cmd_name not in STDIN_DASH_COMMANDS:
        return 0
    return STDIN_DASH_LEADING.get(cmd_name, count)


def _named_by(flags: Mapping[str, FlagValue]) -> list[PathSpec]:
    """The files a line's options name, without one the parser read as
    standard input.

    Args:
        flags (Mapping[str, FlagValue]): the line's options.
    """
    return [
        item
        for value in flags.values()
        for item in (value if isinstance(value, list) else [value])
        if isinstance(item, PathSpec) and item.virtual != STDIN_OPERAND.virtual
    ]


def _missing(
    voice: HandlerVoice, path: PathSpec
) -> tuple[ByteSource | None, IOResult]:
    """What a command says that met a file that is not there.

    Args:
        voice (HandlerVoice): how the command words a failure.
        path (PathSpec): the file, as the line named it.
    """
    printed, stderr, code = voice.fail(enoent(path))
    return printed, IOResult(exit_code=code, stderr=stderr)


def _named_spec(cmd: Command, cmd_name: str) -> CommandSpec:
    """The grammar a handler sees at ``ctx.spec``, named for the command
    it runs as (python3 or python, js or node).

    Args:
        cmd (Command): the handler about to run.
        cmd_name (str): the command name the mount runs.
    """
    if cmd.spec.name == cmd_name:
        return cmd.spec
    return dataclasses.replace(cmd.spec, name=cmd_name)


async def _as_stream(
    answer: Awaitable[ByteSource] | AsyncIterator[bytes],
) -> AsyncIterator[bytes]:
    """A backend read's answer as a stream: a coroutine awaited on the
    first pull, a stream passed through, bytes as one chunk.

    Args:
        answer (Awaitable[ByteSource] | AsyncIterator[bytes]): what
            calling ``read`` returned.
    """
    found = await answer if inspect.isawaitable(answer) else answer
    if isinstance(found, bytes):
        if found:
            yield found
        return
    try:
        async for chunk in found:
            yield chunk
    finally:
        await close_quietly(found)


def _in_room(
    scopes: list[PathSpec],
    read: dict[str, bytes],
    held_bytes: int,
    total: int | None = None,
) -> dict[str, bytes]:
    """The files of a batch read that fit together, in ``scopes``' order,
    in what the workspace's ``max_memory`` has left beside ``held_bytes``
    now, and in ``total`` where given; one that does not fit is left out
    for its own read to meet, and a smaller one after it may still fit.

    Args:
        scopes (list[PathSpec]): the files the batch asked for, in order.
        read (dict[str, bytes]): what the batch read, by virtual path.
        held_bytes (int): the bytes the batch already holds.
        total (int | None): the most bytes the files kept may come to
            together, None for no bound but ``max_memory``.
    """
    room = memory_room()
    left = None if room is None else room - held_bytes
    if total is not None:
        left = total if left is None else min(left, total)
    if left is None:
        return read
    kept: dict[str, bytes] = {}
    for spec in scopes:
        data = read.get(spec.virtual)
        if data is None or spec.virtual in kept or len(data) > left:
            continue
        kept[spec.virtual] = data
        left -= len(data)
    return kept


async def _collected(
    answer: Awaitable[ByteSource] | AsyncIterator[bytes],
    path: PathSpec,
    window: ByteWindow | None,
    clock: Clock,
    counted: bool = False,
    ranged: bool = False,
) -> bytes:
    """A backend read's answer as bytes, a stream collected, which must
    fit in what the workspace's ``max_memory`` has left unless a store
    already counts it.

    A whole read's stream publishes the version it recorded for the bytes
    collected from it, as a whole read answering bytes publishes its own,
    so a read-modify-write still sends the version it read. Its records
    are its own, so a read running beside it never lends it a version,
    and reach the block around it too, so the write a rewrite makes still
    sees the read that proves the copy it extends.

    Args:
        answer (Awaitable[ByteSource] | AsyncIterator[bytes]): what
            calling ``read`` returned.
        path (PathSpec): the file read.
        window (ByteWindow | None): bytes requested, None for a whole read.
        clock (Clock): the workspace clock a read outside a line records
            on.
        counted (bool): whether bytes answered whole are what a RAM store
            holds, already counted against the workspace's ``max_memory``.
        ranged (bool): whether the backend already applied the window.
    """
    found = await answer if inspect.isawaitable(answer) else answer
    if isinstance(found, bytes):
        if not counted:
            check_memory(len(found))
        if window is not None and not ranged:
            return slice_window(found, window.offset, window.size)
        return found
    if window is not None:
        if not ranged:
            found = slice_stream(found, window.offset, window.size)
        return await materialize(found)
    data, records = await _recorded(materialize(found), clock)
    publish_read(path.virtual, data, latest_fingerprint(records, path.virtual))
    return data


async def _recorded(
    pull: Awaitable[T], clock: Clock
) -> tuple[T, list[OpRecord]]:
    """Run a whole read's pull with the records it makes its own, which
    reach the block around it too.

    Args:
        pull (Awaitable[T]): the pull of the read's stream.
        clock (Clock): the workspace clock a read outside a line records
            on.
    """
    held = current_caller().command_sink
    outer = held[1] if held is not None and held[1] is not held[0] else None
    scope = RecordingScope(active=not recording_active(), clock=clock)
    try:
        with command_records() as records:
            try:
                return await pull, records
            finally:
                if outer is not None:
                    outer.extend(records)
    finally:
        scope.close()


async def _read_window(
    read: ReadFn,
    ranges: bool,
    counted: bool,
    path: PathSpec,
    index: IndexCacheStore = NULL_INDEX,
    offset: int = 0,
    size: int | None = None,
    entry: FileStat | None = None,
    parent: FileStat | None = None,
    version: str | None = None,
) -> bytes:
    """A read, honoring a byte window when one is asked for.

    A VFS that reads ranges natively fetches only the window, which is
    the whole point on an object store: one ranged GET instead of the
    whole file. Otherwise we slice the answer locally, stopping a stream
    as soon as the requested window is complete.
    A zero-length read is answered here without contacting the backend.
    A window starting at or past EOF answers empty, the POSIX answer,
    even where an HTTP store refuses with 416.

    Args:
        read (ReadFn):
            the VFS's read, or the renderer for the path's filetype.
        ranges (bool): whether the reader accepts a byte window.
        counted (bool): whether the RAM store already accounts for the bytes.
        path (PathSpec): the file.
        index (IndexCacheStore): the mount's index.
        offset (int): the window's first byte.
        size (int | None): the window's length, None through the end.
        entry (FileStat | None): what is at ``path``, for a ``read`` that
            declares it; None hands nothing.
        parent (FileStat | None): what is at the folder holding
            ``path``, for a ``read`` that declares it; None hands nothing.
        version (str | None): the token of the stat the reader sized the
            file by, for a ranged ``read`` that declares it; None pins
            nothing.
    """
    if size == 0:
        return b""
    window = window_for(offset, size)
    if ranges and window is not None:
        pinned = _handed_of(
            read, index, entry=entry, parent=parent, version=version
        )
        try:
            return await _collected(
                read(path, offset=offset, size=size, **pinned),
                path,
                window,
                index.clock,
                counted,
                ranged=True,
            )
        except Exception as exc:
            if not is_unsatisfiable_range(exc):
                raise
            return b""
    handed = _handed_of(read, index, entry=entry, parent=parent)
    return await _collected(
        read(path, **handed), path, window, index.clock, counted
    )


class MountEntry:
    """A mounted VFS with command and op dispatch.

    Each mount has its own lookup tables for commands and ops.
    Different mounts of the same VFS type can have
    different registered commands/ops.

    Resolution hierarchy (same for commands and ops):
    1. (name, extension) -- filetype-specific
    2. (name, None) -- VFS-specific
    3. general[name] -- general fallback
    """

    def __init__(
        self,
        prefix: str,
        vfs: VFS,
        mode: MountMode = MountMode.READ,
        read: ReadSpec | None = None,
        index: IndexCacheStore | None = None,
        vfs_ref: str | None = None,
        index_config: IndexConfig | None = None,
        write: WritePolicy | str | None = None,
        ids: IdSource | None = None,
        sync: MountSyncConfig | None = None,
    ) -> None:
        if not prefix.startswith("/"):
            raise ValueError(f"prefix must start with /: {prefix!r}")
        if not prefix.endswith("/"):
            raise ValueError(f"prefix must end with /: {prefix!r}")
        if "//" in prefix:
            raise ValueError(f"prefix must not contain //: {prefix!r}")
        for filetype, renderer in vfs.renderers.items():
            if not callable(getattr(vfs, renderer, None)):
                raise TypeError(
                    f"{type(vfs).__name__}.renderers maps {filetype!r} to "
                    f"{renderer!r}, which is not a method"
                )
        self.visible: Callable[[str | None], bool] | None = None
        self.mount_id = (ids if ids is not None else SystemIdSource()).uuid7()
        self.prefix = prefix
        self.vfs = vfs
        # The backend's own walk_limit, kept from before the mount
        # settles the VFS's.
        self.backend_walk_limit = vfs.walk_limit
        self.mode = mode
        # How this mount's cached bytes are revalidated. Read by the
        # gate (Reconciler.may_serve_cached) and by the cache write path
        # for its bound.
        #
        # Normalized here, where a spec becomes live mount state, because
        # `ReadPolicy` is a (str, Enum) and `ReadSpec` coerces nothing:
        # an embedder writing `ReadSpec(policy="fresh")` against the
        # public API would otherwise store the bare string, and every
        # reader compares with `is` -- the verdict, the gate, the routing
        # reconcile -- so the mount would pass its capability check and
        # then behave as `bounded` everywhere. That is the silent
        # downgrade the policy exists to remove, so it is refused rather
        # than kept. The TypeScript twin freezes its copy at the same
        # point for the mirror-image reason.
        spec = read if read is not None else DEFAULT_READ_SPEC
        self.read = dataclasses.replace(
            spec, policy=coerce_read_policy(spec.policy)
        )
        # What the client keeps of its own (a store's search results) is
        # served under the same policy.
        vfs.client.govern(self.read)
        # Coerced so an embedder's bare string still matches `is`.
        self.write = coerce_write_policy(write)
        self.calls = self.answered_calls()
        # The store this mount runs its driver under, built by the
        # registry when the driver is placed; a bare entry gets a RAM
        # store at the driver's TTL. ``index`` is the same store scoped by
        # the cache manager, which is what ops and commands receive.
        self.index_store: IndexCacheStore = (
            index if index is not None else build_index(None, vfs.index_ttl)
        )
        # The ``vfs:`` value the driver was built from, recorded for
        # snapshots; None for one constructed in code.
        self.vfs_ref = vfs_ref
        self.sync = sync
        # The paths machines changed under a ``sync: never`` mount, which
        # host calls must not read past or write over.
        self.machine_changes = (
            MachineChanges(prefix, lambda: self.mode)
            if sync is not None and sync.mode == "never"
            else None
        )
        self.index_config = (
            index_config.model_copy(deep=True)
            if index_config is not None
            else None
        )
        self.activity = Activity()
        self.retiring = False
        self.before_use: Callable[[], Awaitable[None]] | None = None
        self._ready_lock = asyncio.Lock()
        self.cache_manager: CacheManager | None = None
        # Per-path revision pins installed at Workspace.load time. Read
        # functions consult these via the ``revision_for`` contextvar
        # lookup; on a hit, the backend GET pins to the recorded
        # revision so replay serves the exact bytes the agent saw.
        # Empty during normal runs; populated only by the snapshot
        # loader.
        self.revisions: dict[str, str] = {}
        self._cmds: dict[CmdKey, Command] = {}
        # The (name, filetype) keys a user command holds: one registered
        # through ``register`` or ``register_commands`` rather than one of
        # mirage's own, which the registry registers privately.
        self._user_keys: set[CmdKey] = set()
        self._general_cmds: dict[str, Command] = {}
        # name -> (the root command registered, the tree it walks)
        self._trees: dict[str, tuple[Command, CLI]] = {}
        self.trees_changed: Callable[[], None] | None = None
        self._cmd_specs: dict[str, CommandSpec] = {}
        # first token -> descending token counts of multi-word command
        # names (e.g. "gws docs documents get"); backs longest-prefix
        # command resolution. None until first built; invalidated on
        # register.
        self._prefix_index: dict[str, list[int]] | None = None
        self.command_limits: dict[str, Limit] = {}
        # key: (cmd_name, target_resource_type)

    def answered_calls(self) -> frozenset[str]:
        """The functions the VFS answers itself, read when it is mounted
        and again when its ``walk_limit`` is settled (a backend answers
        ``files_containing`` only under a cap): each dispatcher call it
        defines, its own ``@vfs_call`` functions among them, and
        ``read_range`` when the backend takes byte windows.
        ``individual_stat_requests`` marks a separate request per stat. A
        staged mount answers no copy of its store's own: a copy is its
        destination's bytes, which the mount holds, so ``cp`` reads and
        writes. A command asks its mount's row (``MountView.answers``)."""
        vfs = self.vfs
        held = (
            STAGED_COPIES if self.write is WritePolicy.STAGED else frozenset()
        )
        calls = {
            name
            for name in {*CALLS, *declared_calls(type(vfs)), "read_many"}
            if vfs.supports(name) and name not in held
        }
        if vfs.reads_ranges:
            calls.add("read_range")
            if vfs._pins_ranges:
                calls.add("read_versioned_range")
        if vfs.search_covers_tree and vfs.search_in_walk_order:
            calls.add("search_in_walk_order")
        if vfs.supports_metadata_projection:
            calls.add("metadata_projection")
        if vfs.individual_stat_requests:
            calls.add("individual_stat_requests")
        whole = "read_many" in calls and not vfs._windowed_batches_only
        batch = vfs.supports("batch_read")
        if vfs.bounded_read_ahead:
            if whole:
                calls.add("bounded_read_many")
            # Read-ahead prefers batch_read, whose per-file limit alone
            # does not bound the sum of unknown-size files.
            if not batch:
                calls.add("bounded_read_ahead")
        if whole or batch:
            calls.add("batches_whole_files")
        return frozenset(calls)

    @property
    def default_limit(self) -> Limit:
        """The bottom layer of a command's limit on this mount: its
        backend's ``walk_limit``."""
        return Limit(walk_limit=self.vfs.walk_limit)

    @asynccontextmanager
    async def use(self) -> AsyncIterator[None]:
        await self.ensure_ready()
        if self.retiring:
            raise ebusy(self.prefix)
        release = self.activity.acquire()
        try:
            yield
        finally:
            release()

    def answers(self, name: str) -> bool:
        """Whether this mount answers the op ``name``.

        Args:
            name (str): the op name.
        """
        return bool(self._callers(name, None))

    @property
    def caches_reads(self) -> bool:
        """Whether the workspace's file cache keeps this mount's reads:
        its backend caches them and the workspace has a cache that keeps
        anything, which it has only where its config asks for one."""
        return (
            self.cache_manager is not None and self.cache_manager.caches_reads
        )

    @property
    def index(self) -> IndexCacheStore:
        return (
            self.cache_manager.scope_index()
            if self.cache_manager
            else self.index_store
        )

    async def ensure_ready(self) -> None:
        """Finish mount preparation before any backend or cache read."""
        if self.retiring:
            raise ebusy(self.prefix)
        if self.before_use is None:
            return
        async with self._ready_lock:
            if self.before_use is not None:
                await self.before_use()
                self.before_use = None
        if self.retiring:
            raise ebusy(self.prefix)

    def effective_mode(self, access: SessionAccess | None = None) -> MountMode:
        """This mount's mode narrowed by the current session's cap.

        The configured mode is the ceiling; a session's mode can only
        weaken it.
        """
        return effective_mount_mode(self.prefix, self.mode, access)

    # ── command registration ──────────────────────────

    def register(self, cmd: Command) -> None:
        """Register a user command for this mount's VFS.

        Args:
            cmd (Command): the command.
        """
        self._user_keys.add(self._put(cmd))

    def _put(self, cmd: Command) -> CmdKey:
        """Hold ``cmd`` under its name and filetype.

        Args:
            cmd (Command): the command.
        """
        key = (cmd.name, cmd.filetype)
        self._cmds[key] = cmd
        if cmd.spec is not None:
            self._cmd_specs[cmd.name] = cmd.spec
        self._prefix_index = None
        return key

    def _register_builtins(
        self, fns: Iterable[MountCommand | CommandFn]
    ) -> None:
        """Register mirage's own commands for this mount's VFS (a builtin
        backend's command module), which run as builtins: the dispatcher
        gates each write they make, in their own GNU voice.

        Args:
            fns (iterable): Decorated functions or Command values.

        Raises:
            ValueError: If a command's VFS doesn't match this mount's VFS.
        """
        commands, _trees = self._accepted(fns)
        for rc in commands:
            self._user_keys.discard(self._put(rc))

    def overrides(self, cmd_name: str) -> bool:
        """Whether a user command (``_is_user_command``) answers to this name
        here, for one file type alone or for every file.

        Args:
            cmd_name (str): the command's name.
        """
        return any(name == cmd_name for name, _ in self._user_keys)

    def _is_user_command(self, cmd: Command) -> bool:
        """Whether ``cmd`` is a user command: one a VFS was handed
        (``vfs.commands()``) or one registered later
        (``ws.mount(p).register_commands``), rather than mirage's own.

        Args:
            cmd (Command): the handler about to run.
        """
        key = (cmd.name, cmd.filetype)
        return key in self._user_keys and self._cmds.get(key) is cmd

    def register_general(
        self,
        cmd: Command,
    ) -> None:
        """Register a command every mount shares (vfs=None).

        The generic coreutils and the general commands (e.g. echo, pwd)
        work on any VFS. They are the last fallback in resolve_command().
        """
        self._general_cmds[cmd.name] = cmd
        if cmd.spec is not None:
            self._cmd_specs[cmd.name] = cmd.spec
        self._prefix_index = None

    def general_command(self, cmd_name: str) -> Command | None:
        """The command every mount shares by this name, which
        resolve_command() falls back to; None for a name it has none of.

        Args:
            cmd_name (str): command name.
        """
        return self._general_cmds.get(cmd_name)

    def requires_file_scopes(self, cmd_name: str) -> bool:
        """Whether a builtin directory search can select handlers by suffix."""
        if not any(
            name == cmd_name and bool(extension)
            for name, extension in self._cmds
        ):
            return False
        directory = self._resolve_cascade(cmd_name, None)
        return bool(directory) and all(
            is_builtin_grammar(cmd_name, cmd.spec) for cmd in directory
        )

    def resolve_command(
        self,
        cmd_name: str,
        extension: str | None = None,
    ) -> Command | None:
        """Resolve command with fallback hierarchy.

        Lookup order:
        1. (cmd_name, extension) -- filetype-specific
        2. (cmd_name, None) -- VFS-specific
        3. general_cmds[cmd_name] -- the generic and general commands
           every mount shares
        4. any filetype variant, so a caller without an extension still
           finds a command registered only for some filetypes;
           run_command picks the handler from the operand
        """
        if extension:
            cmd = self._cmds.get((cmd_name, extension))
            if cmd is not None:
                return cmd
        cmd = self._cmds.get((cmd_name, None))
        if cmd is not None:
            return cmd
        cmd = self._general_cmds.get(cmd_name)
        if cmd is not None:
            return cmd
        for (name, _filetype), rc in self._cmds.items():
            if name == cmd_name:
                return rc
        return None

    def may_write(
        self,
        cmd_name: str,
        extension: str | None = None,
        builtins: bool = True,
    ) -> bool:
        """Whether a run of ``cmd_name`` on an operand with ``extension``
        can reach a handler that declares it may write.

        Every handler the run's cascade tries counts, the filetype one
        first, since one that declines hands the run to the next. The
        directory probe a run makes (``_pick_handlers``) is not made, so
        a directory named like a file counts its filetype handler too.

        Args:
            cmd_name (str): command name.
            extension (str | None): the operand's extension; None for
                none.
            builtins (bool): whether mirage's own handlers count; False
                when the line's options leave them nothing to write
                (``LineFacts.writes``). A user command counts either way.
        """
        return any(
            cmd.write and (builtins or self._is_user_command(cmd))
            for cmd in self._resolve_cascade(cmd_name, extension)
        )

    def longest_command_match(self, words: list[str]) -> int:
        """How many leading words form a registered command name here.

        Command names may span several words (``gws docs documents
        get``), git-style. Returns the length of the longest registered
        name that is a prefix of ``words``, or 1 (the bare first token) if
        no multi-word name matches. 0 for no words.

        Args:
            words (list[str]): expanded leading words of a command line.
        """
        if not words:
            return 0
        if self._prefix_index is None:
            index: dict[str, set[int]] = {}
            names = (
                set(self._cmd_specs)
                | {n for n, _ in self._cmds}
                | set(self._general_cmds)
            )
            for name in names:
                tokens = name.split(" ")
                if len(tokens) > 1:
                    index.setdefault(tokens[0], set()).add(len(tokens))
            self._prefix_index = {
                k: sorted(v, reverse=True) for k, v in index.items()
            }
        for length in self._prefix_index.get(words[0], ()):
            if (
                length <= len(words)
                and self.resolve_command(" ".join(words[:length])) is not None
            ):
                return length
        return 1

    def spec_for(
        self,
        cmd_name: str,
    ) -> CommandSpec | None:
        """Get the spec for a command name."""
        return self._cmd_specs.get(cmd_name)

    def own_grammar(self, cmd_name: str) -> CommandSpec | None:
        """The grammar this mount reads a builtin's name by in place of the
        builtin's, None where it has none and for a name no builtin has.

        None as well where its commands by that name differ, as one it
        registers for a file type alone can: no one of them then reads a line
        for the others.

        Args:
            cmd_name (str): the builtin's name.
        """
        spec = self.spec_for(cmd_name)
        if (
            spec is None
            or cmd_name not in SPECS
            or is_builtin_grammar(cmd_name, spec)
        ):
            return None
        commands = [
            cmd for (name, _), cmd in self._cmds.items() if name == cmd_name
        ]
        plain = self.resolve_command(cmd_name)
        if plain is not None:
            commands.append(plain)
        return spec if all(cmd.spec == spec for cmd in commands) else None

    def all_commands(self) -> list[Command]:
        """All registered commands (per-mount + general), deduped by name."""
        seen: set[str] = set()
        out: list[Command] = []
        for rc in self._cmds.values():
            if rc.name in seen:
                continue
            seen.add(rc.name)
            out.append(rc)
        for rc in self._general_cmds.values():
            if rc.name in seen:
                continue
            seen.add(rc.name)
            out.append(rc)
        return out

    def register_commands(
        self, fns: Iterable[MountCommand | CommandFn]
    ) -> None:
        """Register decorated functions, command definitions or command
        trees as user commands.

        A user command reaches its backend through its own handle, past
        the dispatcher, so it does not run while the session restricts
        this mount, and a write command is refused before it runs on a
        read-only one. A ``CLI`` serves its verbs as a command tree on
        this mount, under its root's name: a line naming it walks the
        tree as an installed CLI's does and runs the leaf on this mount's
        client (``run_leaf``).

        A tree the workspace's command rules name is checked against its
        grammar as it arrives (``trees_changed``); one a rule no longer
        fits is refused and not served.

        Args:
            fns (iterable): Decorated functions, Command values or CLI
                trees.

        Raises:
            ValueError: If a command's VFS doesn't match this mount's VFS,
                or a tree declares an installation's own setting.
            PolicyError: If a command rule names something a tree's
                grammar lacks.
        """
        if isinstance(fns, Sequence) and not fns:
            return
        commands, trees = self._accepted(fns)
        held = None
        if trees and self.trees_changed is not None:
            held = (
                dict(self._cmds),
                dict(self._cmd_specs),
                set(self._user_keys),
                dict(self._trees),
            )
        for rc in commands:
            self.register(rc)
        for root, cli in trees:
            self._trees[root.name] = (root, cli)
        if held is not None and self.trees_changed is not None:
            try:
                self.trees_changed()
            except Exception:
                self._cmds, self._cmd_specs, self._user_keys, self._trees = (
                    held
                )
                self._prefix_index = None
                raise

    def _accepted(
        self, fns: Iterable[MountCommand | CommandFn]
    ) -> tuple[list[Command], list[tuple[Command, CLI]]]:
        """The registrations among ``fns`` that belong to this mount's VFS.

        Grouped by name, because a family table fans out over sibling VFS
        names, so most entries a mount is handed may belong to a sibling
        and are simply skipped. A name whose entries name only other VFS
        is the real mistake (a table built for the wrong backend), and
        that still raises.

        Args:
            fns (iterable): Decorated functions or Command values.

        Raises:
            ValueError: If a command's VFS doesn't match this mount's VFS.
        """
        pname = self.vfs.name
        cmd_groups: dict[str, tuple[list[Command], set[str]]] = {}
        trees: list[tuple[Command, CLI]] = []
        for fn in fns:
            rcs: list[Command]
            if isinstance(fn, CLI):
                root = _tree_command(fn)
                trees.append((root, fn))
                rcs = [root]
            elif isinstance(fn, Command):
                rcs = [fn]
            else:
                rcs = getattr(fn, "_registered_commands", [])
            for rc in rcs:
                keep, attempted = cmd_groups.setdefault(rc.name, ([], set()))
                if rc.vfs is None or rc.vfs == pname:
                    keep.append(rc)
                else:
                    attempted.add(rc.vfs)
        for name, (keep, attempted) in cmd_groups.items():
            if not keep:
                raise ValueError(
                    f"command {name!r} is for VFS(s) "
                    f"{sorted(attempted)!r}, not {pname!r}"
                )
        commands = [
            rc for keep, _attempted in cmd_groups.values() for rc in keep
        ]
        return commands, trees

    def served_trees(self) -> dict[str, CLI]:
        """Each command tree this mount serves, keyed by its name
        (``cli_for``)."""
        return {
            name: tree
            for name in self._trees
            if (tree := self.cli_for(name)) is not None
        }

    def cli_for(self, cmd_name: str) -> CLI | None:
        """The command tree this mount serves under ``cmd_name``, None
        when the name resolves to any other command here.

        Args:
            cmd_name (str): command name.
        """
        tree = self._trees.get(cmd_name)
        if tree is None or self.resolve_command(cmd_name) is not tree[0]:
            return None
        return tree[1]

    def commands(self) -> dict[str, list[str | None]]:
        """List registered commands grouped by filetype variants.

        Returns:
            dict[str, list[str | None]]: Command name to filetype list.
        """
        result: dict[str, list[str | None]] = {}
        for name, filetype in self._cmds:
            result.setdefault(name, []).append(filetype)
        for name in self._general_cmds:
            result.setdefault(name, [])
        for name in result:
            result[name] = sorted(
                result[name], key=lambda x: (x is not None, x or "")
            )
        return dict(sorted(result.items()))

    def require_writable(
        self, name: str, path: PathSpec, values: Iterable[Any]
    ) -> None:
        """Refuse a write the mount's mode no longer grants at any path.

        Admission judged the mode before the call waited for the mount
        and for its write lock; ``set_mount_mode`` can make the mount
        read-only in between, so the mode is read again here, as the
        backend call starts. A call that reaches a subtree (a rename, a
        tree removal or copy) is refused by a read-only region anywhere
        below its paths, and a copy only reads its source.

        Args:
            name (str): the function name.
            path (PathSpec): the path the call names.
            values (Iterable[Any]): the call's other arguments; each
                PathSpec among them is a path it reaches.
        """
        mark = declared(type(self.vfs), name)
        if mark is None or mark.effect not in WRITE_EFFECTS:
            return
        others = [v for v in values if isinstance(v, PathSpec)]
        require_paths_writable(
            others if mark.effect is Effect.COPY else [path, *others],
            self.prefix,
            self.mode,
            subtree=mark.subtree,
        )

    def unspelled(self, virtual: str) -> str | None:
        """The first name down ``virtual`` that this VFS cannot hold
        (``byte_names``), as the path that ends there; None when it can
        hold them all.

        Args:
            virtual (str): a virtual path on this mount.
        """
        if self.vfs.byte_names or is_utf8(virtual):
            return None
        base = self.prefix.rstrip("/")
        names = virtual[len(base) :].strip("/").split("/")
        for at, name in enumerate(names, 1):
            if not is_utf8(name):
                return "/".join([base, *names[:at]])
        return None

    def spells(self, virtual: str) -> bool:
        """Whether this VFS can hold every name down ``virtual``.

        Args:
            virtual (str): a virtual path on this mount.
        """
        return self.unspelled(virtual) is None

    def require_spelled(
        self, name: str, path: PathSpec, kwargs: Mapping[str, Any]
    ) -> None:
        """Refuse a name this VFS cannot hold: nothing is there (ENOENT),
        and the name itself cannot be made (EINVAL).

        Args:
            name (str): the function name.
            path (PathSpec): the path the call names.
            kwargs (Mapping[str, Any]): its keywords, a rename's or a
                copy's ``dst`` among them.
        """
        first = self.unspelled(path.virtual)
        if first is not None:
            mark = declared(type(self.vfs), name)
            makes = (
                mark is not None
                and (mark.creates or mark.effect is Effect.CREATE)
                and not kwargs.get("no_create")
            )
            if makes and first == path.virtual.rstrip("/"):
                raise invalid_name(path)
            raise (
                invalid_name(first)
                if makes and kwargs.get("parents")
                else enoent(path)
            )
        dst = kwargs.get("dst")
        if not isinstance(dst, PathSpec):
            return
        first = self.unspelled(dst.virtual)
        if first is not None:
            raise (
                invalid_name(dst)
                if first == dst.virtual.rstrip("/")
                else enoent(dst)
            )

    def refuse_keywords(self, name: str, kwargs: dict[str, Any]) -> None:
        """Refuse a keyword ``name`` does not take, as a cold call would.

        Args:
            name (str): the function name.
            kwargs (dict[str, Any]): the call's keywords; ``filetype`` is
                the mount's own and passes.
        """
        taken = {k: v for k, v in kwargs.items() if k != "filetype"}
        for fn in self._callers(name, None):
            _taken(name, fn, taken)

    def renders(self, filetype: str | None) -> bool:
        """Whether the VFS renders a read of ``filetype``.

        A rendered read is never served from or kept in the file cache.

        Args:
            filetype (str | None): the extension.
        """
        return filetype is not None and filetype in self.vfs.renderers

    def _resolve_cascade(
        self,
        name: str,
        extension: str | None,
    ) -> list[Command]:
        """Resolve with cascade: try filetype, VFS, general.

        Returns list of matching entries to try in order.
        First non-None result wins.
        """
        levels = []
        if extension:
            entry = self._cmds.get((name, extension))
            if entry is not None:
                levels.append(entry)
        entry = self._cmds.get((name, None))
        if entry is not None:
            levels.append(entry)
        entry = self._general_cmds.get(name)
        if entry is not None:
            levels.append(entry)
        return levels

    def reads_ranges(self, path: str) -> bool:
        """Whether the backend handles byte windows for this path.

        A filetype renderer can change the byte offsets. A backend may
        fetch more than the requested bytes to assemble a window.

        Args:
            path (str): virtual path.
        """
        return self.vfs.reads_ranges and not self.renders(get_extension(path))

    # ── execution ─────────────────────────────────────

    async def run_command(
        self,
        cmd_name: str,
        paths: list[PathSpec],
        texts: list[str],
        flag_kwargs: dict[str, FlagValue],
        ctx: Context = Context(),
        *,
        builtin_search: bool = False,
        resolve_hint: PathSpec | None = None,
        charge_walk_file: Callable[[Limit | None], bool] | None = None,
    ) -> tuple[ByteSource | None, IOResult]:
        """Execute a command on this mount's VFS.

        Pure dispatch — flag parsing is done upstream in
        executor/command.py. This method picks the handler, builds its
        options, runs it in this mount's scope and wraps what it returns.

        Args:
            cmd_name (str): command name.
            paths (list[PathSpec]): positional path args.
            texts (list[str]): positional text args.
            flag_kwargs (dict): parsed flags from upstream.
            ctx (Context): what the workspace supplies beyond the
                parsed line (the fifth argument TypeScript's
                ``runCommand`` has always taken); the handler gets it
                with the facts only this mount can supply added. A
                handler reads the fields it wants, so no list of command
                names is kept here.
            builtin_search (bool): the compositor prepared the builtin grammar.
            resolve_hint (PathSpec | None): effective search target for the
                handler cascade and backend key when the operand is a link.
            charge_walk_file (Callable | None): charge a walked file against
                the admitted handler's declared limit before dispatch.
        """
        async with self.use():
            stat = vfs_stat_path(ctx.vfs, preserve_loop=builtin_search)
            handlers = (
                await self._search_handlers(
                    cmd_name, paths, flag_kwargs, stat, resolve_hint
                )
                if builtin_search
                else await self._pick_handlers(cmd_name, paths, stat)
            )
            if handlers is None:
                return None, IOResult(exit_code=1)
            if not handlers:
                return None, IOResult(
                    exit_code=NOT_FOUND_STATUS,
                    stderr=encode_text(
                        f"{shell_voice()}{cmd_name}: command not found"
                    ),
                )
            with self._command_scope(ctx):
                for cmd in handlers:
                    user = self._is_user_command(cmd)
                    refusal = self._command_refusal(cmd_name, cmd, flag_kwargs)
                    if refusal is not None:
                        return None, refusal
                    if user and not _answers_itself(cmd, flag_kwargs):
                        slots = _stdin_slots(cmd_name, len(paths))
                        named = [
                            path
                            for index, path in enumerate(paths)
                            if path.raw_path != "-" or index >= slots
                        ] + _named_by(flag_kwargs)
                        unseen = self._unseen(named, ctx)
                        general = self.general_command(cmd_name)
                        if unseen and (
                            len(unseen) < len(named)
                            or general is None
                            or not is_builtin_grammar(cmd_name, cmd.spec)
                        ):
                            return _missing(
                                mount_voice(cmd_name, paths), unseen[0]
                            )
                        if unseen and general is not None:
                            # Mirage's own reads the same options, and says
                            # what each makes of a file that is not there.
                            cmd, user = general, False
                    operands = (
                        self._keyed_paths(cmd_name, paths, resolve_hint)
                        if user
                        else [virtual_key(p) for p in paths]
                    )
                    flags = (
                        self._keyed_flags(flag_kwargs)
                        if user
                        else virtual_flags(flag_kwargs)
                    )
                    if charge_walk_file is not None and not charge_walk_file(
                        cmd.limit
                    ):
                        return None, IOResult(exit_code=2)
                    result = await self._run_one(
                        cmd_name,
                        cmd,
                        operands,
                        texts,
                        self._command_ctx(
                            flags, ctx, self.prefix if user else ""
                        ),
                        paths,
                    )
                    if result is not None:
                        return result
                return None, IOResult()

    async def validate_search_grammar(
        self,
        name: str,
        target: PathSpec,
        flags: dict[str, FlagValue],
        stat_path: StatPath,
    ) -> None:
        """Check the native cascade for one explicit search target.

        Args:
            name (str): builtin command name.
            target (PathSpec): operand in the session's visible namespace.
            flags (dict[str, FlagValue]): flags parsed under the builtin spec.
            stat_path (StatPath): the dispatcher's stat.
        """
        await self._search_handlers(name, [target], flags, stat_path)

    async def _search_handlers(
        self,
        name: str,
        paths: list[PathSpec],
        flags: dict[str, FlagValue],
        stat_path: StatPath | None,
        resolve_hint: PathSpec | None = None,
    ) -> list[Command] | None:
        """Validate the native cascade, returning None for an excluded target.

        Args:
            name (str): builtin command name.
            paths (list[PathSpec]): the target passed to native execution.
            flags (dict[str, FlagValue]): flags under the builtin spec.
            stat_path (StatPath | None): the dispatcher's stat.
            resolve_hint (PathSpec | None): effective target for suffix selection.
        """
        grep = (
            parse_grep_flags(
                FlagView(flags, spec=SPECS[name]), never_match=False
            )
            if name == "grep"
            else None
        )
        # An operand's stat decides whether grep searches it only when grep
        # skips a kind of entry or its name filters refuse the name;
        # otherwise every kind is searched and the stat would change nothing.
        decides = (
            grep is not None
            and bool(paths)
            and (
                grep.skip_directories
                or grep.skip_devices
                or not file_admitted(
                    paths[0].raw_path or paths[0].virtual, grep.filters
                )
            )
        )
        handlers = await self._pick_handlers(
            name,
            paths,
            stat_path,
            probe=decides,
            admit=(
                functools.partial(search_target_admitted, grep)
                if decides and grep is not None
                else None
            ),
            resolve_hint=resolve_hint,
        )
        if handlers is None or not paths:
            return handlers
        for handler in handlers:
            if self._command_refusal(name, handler, flags) is not None:
                break
            if not is_builtin_grammar(name, handler.spec):
                raise IncompatibleSearchGrammar(
                    name, paths[0].raw_path or paths[0].virtual
                )
        return handlers

    def write_context(
        self, landing: Mapping[str, Measured | None] | None = None
    ) -> WriteContext | None:
        """What a write through this mount must carry, None when its writes
        are unconditional.

        A staged mount's writes carry one only while a unit's landing runs
        on a backend that can condition a put: each file goes out on the
        version the unit's writes were based on, so a change made after
        the landing's check is refused by the store itself.

        Pushed by both entry points whatever the policy, so an unconditional
        mount clears a context an outer command's mount set.

        Args:
            landing (Mapping[str, Measured | None] | None): the versions
                the files of the staged landing running were based on, by
                virtual path; None outside one.
        """
        manager = self.cache_manager
        if manager is None:
            return None
        read_version = manager.read_version
        read_versions = manager.read_versions
        if self.write is WritePolicy.STAGED:
            if landing is None or not self.lands_conditioned():
                return None
            read_version = functools.partial(_landed_version, landing)
            read_versions = functools.partial(_landed_versions, landing)
        elif self.write is not WritePolicy.CONDITIONAL:
            return None
        return WriteContext(
            vfs=self.vfs.name,
            conditions=write_conditions(self.vfs),
            creates=create_conditions(self.vfs),
            read_version=read_version,
            read_versions=read_versions,
            drop=lambda path: manager.invalidate(path, FileChangeKind.UPDATE),
            keep=manager.keep_version,
            observe=manager.observe,
            lose=manager.lose,
        )

    def lands_conditioned(self) -> bool:
        """Whether a unit's landing on this staged mount sends each file's
        version with its write: the backend can condition a put."""
        return self.write is WritePolicy.STAGED and "put" in write_conditions(
            self.vfs
        )

    async def _pick_handlers(
        self,
        cmd_name: str,
        paths: list[PathSpec],
        stat_path: StatPath | None,
        *,
        probe: bool = False,
        admit: Callable[[PathSpec, FileStat], bool] | None = None,
        resolve_hint: PathSpec | None = None,
    ) -> list[Command] | None:
        """The handlers to try in order.

        A filetype handler is selected from the operand's NAME, and a
        directory can carry any extension, so the cascade would hand a
        renderer a directory to read. One stat settles it, and only when
        a handler for this exact extension exists, so a mount with no
        filetype registrations never reaches the probe. The built-in is
        what a directory should get: it owns GNU's `Is a directory`
        wording, and the renderer owns nothing but its own format. The
        DISPATCHER's stat, not the backend's, so a mount root and a
        namespace-only directory answer too; None means neither plane
        saw anything, in which case the renderer reports its own miss.

        Args:
            cmd_name (str): command name.
            paths (list[PathSpec]): positional path args.
            stat_path (StatPath | None): the dispatcher's stat.
            probe (bool): confirm target metadata under dispatcher policy.
            admit (Callable | None): command filter for a known target.
            resolve_hint (PathSpec | None): effective target for suffix selection.
        """
        extension = (
            get_extension((resolve_hint or paths[0]).virtual)
            if paths
            else None
        )
        if (
            paths
            and stat_path is not None
            and (
                probe
                or (
                    extension is not None
                    and (cmd_name, extension) in self._cmds
                )
            )
        ):
            entry = await stat_path(paths[0] if probe else paths[0].virtual)
            if entry is not None:
                if admit is not None and not admit(paths[0], entry):
                    return None
                if entry.type == FileType.DIRECTORY:
                    extension = None
        return self._resolve_cascade(cmd_name, extension)

    def _keyed_paths(
        self,
        cmd_name: str,
        paths: list[PathSpec],
        resolve_hint: PathSpec | None = None,
    ) -> list[PathSpec]:
        """Stamp this mount's backend key onto each path operand, for a
        handler that addresses its backend through the mount's client
        (a user command, a command tree's leaf); mirage's own commands
        get every path keyed by its whole virtual path (``virtual_key``)
        and reach it through their files.

        A stdin `-` routed nowhere, so it rides on whichever mount runs
        the line, beside the operands that chose it.

        Args:
            cmd_name (str): command name.
            paths (list[PathSpec]): positional path args.
            resolve_hint (PathSpec | None): effective location of a search's
                first operand, whose virtual name remains the original name.
        """
        mount_prefix = self.prefix.rstrip("/")
        stdin_slots = _stdin_slots(cmd_name, len(paths))
        return [
            dataclasses.replace(p, virtual=f"{mount_prefix}/-", vfs_path="-")
            if isinstance(p, PathSpec)
            and index < stdin_slots
            and p.raw_path == "-"
            else dataclasses.replace(
                p,
                vfs_path=mount_key(
                    resolve_hint.virtual
                    if index == 0 and resolve_hint
                    else p.virtual,
                    mount_prefix,
                ),
            )
            if isinstance(p, PathSpec)
            else p
            for index, p in enumerate(paths)
        ]

    def _keyed_flags(
        self, flag_kwargs: dict[str, FlagValue]
    ) -> dict[str, FlagValue]:
        """Stamp this mount's backend key onto path-shaped flag values.

        Backend reads can then address them: a single PathSpec (e.g. awk
        -f, single grep -f) or a list of PathSpec (multiple grep -f).
        Everything else (bools, strings, list[str] like repeated -e) is
        not a path and passes through unchanged.

        Args:
            flag_kwargs (dict[str, FlagValue]): parsed flags from upstream.
        """
        mount_prefix = self.prefix.rstrip("/")
        flags: dict[str, FlagValue] = FlagBag(flag_kwargs)
        for k, v in flag_kwargs.items():
            if isinstance(v, PathSpec):
                flags[k] = dataclasses.replace(
                    v, vfs_path=mount_key(v.virtual, mount_prefix)
                )
            elif (
                isinstance(v, list)
                and v
                and all(isinstance(item, PathSpec) for item in v)
            ):
                specs = [item for item in v if isinstance(item, PathSpec)]
                flags[k] = [
                    dataclasses.replace(
                        item, vfs_path=mount_key(item.virtual, mount_prefix)
                    )
                    for item in specs
                ]
            else:
                flags[k] = v
        return flags

    def _command_ctx(
        self, flags: dict[str, FlagValue], ctx: Context, prefix: str
    ) -> Context:
        """The context a handler reads: the workspace's, its flags and its
        working directory keyed below ``prefix`` (mirrors
        Mount.runCommand).

        Args:
            flags (dict[str, FlagValue]): the handler's flags.
            ctx (Context): the workspace's context for the command.
            prefix (str): this mount's prefix for a handler
                ``_keyed_paths`` keys the operands of; empty for mirage's
                own commands, whose paths keep their whole virtual path.
        """
        cwd = ctx.cwd.virtual
        return dataclasses.replace(
            ctx,
            flags=flags,
            cwd=PathSpec(
                virtual=cwd,
                directory=cwd,
                resolved=False,
                vfs_path=mount_key(cwd, prefix.rstrip("/")),
            ),
        )

    @contextmanager
    def _command_scope(self, ctx: Context) -> Iterator[None]:
        """Bind what a handler's calls read from the context.

        The recorder's mount, the snapshot revision pins, the mount's
        cache manager and write context; the mount the command runs on
        (``mount``), which tells its files' calls a run on one mount from
        one across mounts and names the mount whose facts they ask; and
        the dispatcher's stat and link follow, which a builder proves an
        operand's `.` and `..` with before it makes what the walk names
        (``mkdir -p``).

        Args:
            ctx (Context): the handler's context.
        """
        outer = current_caller()
        links = link_view(ctx.vfs)
        dispatch = dispatch_of(ctx)
        token = bind_caller(
            dataclasses.replace(
                self._on_mount(outer),
                cache_manager=self.cache_manager,
                mount=(self.prefix, self.mode),
                walk_probe=(
                    (
                        self.prefix,
                        WalkProbe(
                            stat=functools.partial(dispatch_stat, dispatch),
                            follow=link_follow(links),
                        ),
                    )
                    if dispatch is not None
                    else outer.walk_probe
                ),
            )
        )
        try:
            yield
        finally:
            reset_caller(token)

    def _command_refusal(
        self,
        cmd_name: str,
        cmd: Command,
        flags: dict[str, FlagValue],
        served: Command | None = None,
    ) -> IOResult | None:
        """Refuse user handlers on hidden mounts or read-only writes.

        Mirage's own commands are refused where they write, by the
        dispatcher, because only the write knows whether a line writes:
        `gzip -c`, `tar -t` and `split -n 1/2` read a read-only mount like
        any reader, and `gzip f` is refused at the write of `f.gz`, in
        gzip's own GNU voice. A user write command reaches its service
        through its own handle (``_is_user_command``), so it is refused
        here, before it runs, because no gate would see its write.
        strongest_mode_under, not effective_mode: a mount whose only
        writable region is a show entry still runs it. Only wrapper-owned
        responses (an injected help or version) bypass it: a handler
        that declares ``--help`` itself is handed the flag and runs. The
        trailing newline is load-bearing: stderr accumulates across a
        line.

        Args:
            cmd_name (str): command name.
            cmd (Command): the handler about to run.
            flags (dict[str, FlagValue]): the keyed flags.
            served (Command | None): the command this mount serves it
                under, which says whether it is a user command: a tree's
                root for one of its leaves; None for ``cmd`` itself.
        """
        user = self._is_user_command(served or cmd)
        if user and not path_visible(session_visibility(), self.prefix):
            return IOResult(
                exit_code=NOT_FOUND_STATUS,
                stderr=encode_text(
                    f"{shell_voice()}{cmd_name}: command not found\n"
                ),
            )
        if (
            cmd.write
            and user
            and not _answers_itself(cmd, flags)
            and strongest_mode_under(self.prefix, self.mode) == MountMode.READ
        ):
            return IOResult(
                exit_code=failure_exit_code(cmd_name),
                stderr=encode_text(
                    f"{cmd_name}: read-only mount at {self.prefix}\n"
                ),
            )
        return None

    def _unseen(self, paths: list[PathSpec], ctx: Context) -> list[PathSpec]:
        """The paths of this mount among these that the session does not see.

        A user command can reach this mount's backend through its own
        handle, where no gate stands between it and the path, so it is never
        handed one. The line answers as if the command had met a file that
        is not there. A path of another mount is its files' to answer.

        Args:
            paths (list[PathSpec]): the files a line names.
            ctx (Context): the command's context.
        """
        visibility = session_visibility()
        return [
            path
            for path in paths
            if owner_prefix((self.prefix,), path.virtual) is not None
            and not (
                reader_of(ctx.vfs).visible(path)
                if ctx.vfs is not None
                else path_visible(visibility, path.virtual)
            )
        ]

    async def _run_one(
        self,
        cmd_name: str,
        cmd: Command,
        paths: list[PathSpec],
        texts: list[str],
        ctx: Context,
        typed: list[PathSpec],
    ) -> CommandFnResult:
        """Run one handler through the runner a CLI leaf shares, in this
        mount's voice.

        A user command that declares a write reaches its backend through its
        own handle, past the dispatcher's per-path invalidation, so this
        mount drops its caches once it has run; mirage's own commands
        write through the dispatcher and drop nothing.

        Args:
            cmd_name (str): command name.
            cmd (Command): the handler to run.
            paths (list[PathSpec]): the keyed path operands.
            texts (list[str]): positional text args.
            ctx (Context): the handler's context.
            typed (list[PathSpec]): the operands as the line typed them,
                which a file error names.
        """
        stdin, closing = closed_stdin(ctx.stdin, cmd_name)
        ctx = dataclasses.replace(
            ctx, spec=_named_spec(cmd, cmd_name), stdin=stdin
        )
        # The command's walks resolve their walk_limit with its own.
        token = bind_caller(current_caller().changed({"declared": cmd.limit}))
        try:
            with host_io():
                return await run_handler(
                    cmd.fn(self.vfs.client, paths, texts, ctx),
                    cmd_name,
                    Producer(
                        command=cmd_name,
                        prefixes=(self.prefix,),
                        declared=cmd.limit,
                    ),
                    mount_voice(cmd_name, typed),
                    drop=(
                        self.drop_caches
                        if cmd.write and self._is_user_command(cmd)
                        else None
                    ),
                    scope=lambda result: _wrap_mount_streams(
                        result, self.activity
                    ),
                    vfs=ctx.vfs,
                    eager=not paths
                    and ctx.stdin is None
                    and cmd_name not in INTERPRETER_NAMES,
                    closing=closing,
                )
        finally:
            reset_caller(token)

    async def run_leaf(
        self,
        prog: str,
        cli: CLI,
        handler: CLIHandler,
        paths: list[PathSpec],
        texts: list[str],
        ctx: Context,
        writes: bool,
    ) -> CommandFnResult:
        """Run one leaf of a command tree this mount serves.

        The executor walked the line and parsed the leaf's words, as it
        does an installed CLI's; the leaf runs here as a command does: on
        this mount's client, in its scope, under the read-only refusal
        for its own ``write`` and, being a user command that holds the
        raw handle, the refusal a restricting session gets. Its failures
        speak in a CLI's voice.

        Args:
            prog (str): the head and the verb path.
            cli (CLI): the tree.
            handler (CLIHandler): the leaf's execution and policy.
            paths (list[PathSpec]): the leaf's path operands.
            texts (list[str]): the leaf's text operands.
            ctx (Context): the leaf's context.
            writes (bool): whether this invocation may change state
                (``CLIHandler.writes`` over the options the line carries).
        """
        root = self.resolve_command(cli.spec.name)
        fn = handler.fn
        if fn is None or root is None:
            raise RuntimeError(f"{prog}: no command tree serves it here")
        leaf = Command(
            name=prog,
            spec=ctx.spec if ctx.spec is not None else cli.spec,
            vfs=None,
            filetype=None,
            fn=fn,
            write=writes,
            limit=handler.limit,
        )
        async with self.use():
            keyed = self._keyed_paths(prog, paths)
            flags = self._keyed_flags(FlagBag(ctx.flags))
            run_ctx = self._command_ctx(flags, ctx, self.prefix)
            with self._command_scope(run_ctx):
                # No flag here is answered for the leaf: walk_leaf answered
                # the tree's own help, and the leaf is handed the rest.
                refusal = self._command_refusal(prog, leaf, {}, root)
                if refusal is not None:
                    return None, refusal
                if self._is_user_command(root):
                    unseen = self._unseen([*paths, *_named_by(flags)], ctx)
                    if unseen:
                        return _missing(cli_voice(prog), unseen[0])
                token = bind_caller(
                    current_caller().changed({"declared": handler.limit})
                )
                try:
                    with host_io():
                        return await run_handler(
                            answered(
                                call_leaf(
                                    fn,
                                    self.vfs.client,
                                    keyed,
                                    texts,
                                    run_ctx,
                                )
                            ),
                            prog,
                            Producer(
                                command=prog,
                                prefixes=(self.prefix,),
                                declared=handler.limit,
                            ),
                            cli_voice(prog),
                            drop=(
                                self.drop_caches
                                if writes and self._is_user_command(root)
                                else None
                            ),
                            scope=lambda result: _wrap_mount_streams(
                                result, self.activity
                            ),
                            vfs=run_ctx.vfs,
                        )
                finally:
                    reset_caller(token)

    async def drop_caches(self, bodies: bool = True) -> None:
        """Drop what this mount keeps after a write that went past the
        dispatcher: its listings and bodies (``CacheManager.drop``), and
        the answers its client keeps of its own (``BackendClient.forget``).

        Args:
            bodies (bool): drop the bodies too; False when the registry
                clears the whole file cache itself.
        """
        if self.cache_manager is not None:
            await self.cache_manager.drop(bodies)
        else:
            await self.index_store.invalidate()
        self.client.forget()

    @property
    def client(self) -> BackendClient:
        """The client this mount's VFS reaches its backend with."""
        return self.vfs.client

    def answers_at(self, name: str, path: str) -> bool:
        """Report whether an op would resolve for a path on this mount.

        Args:
            name (str): operation name (e.g. "setattr").
            path (str): virtual path (drives filetype-specific lookup).
        """
        return bool(self._callers(name, get_extension(path)))

    def _callers(self, name: str, filetype: str | None) -> list[OpCall]:
        """What answers ``op_name`` on this mount, in the order to try.

        A rendered filetype's renderer answers a read before ``read``
        does, window and all, and the first answer that is not None wins.
        The rest is the dispatcher's own shape around the VFS's functions: a
        read takes a window, ``append`` and ``pwrite`` are a rewrite where
        the VFS only writes whole files, and ``mkdir`` refuses a taken
        name first. Only a function marked ``@vfs_call`` is reachable by
        name.

        Args:
            name (str): the op name.
            filetype (str | None): the extension the read resolves by.
        """
        vfs = self.vfs
        if name == "read":
            levels: list[OpCall] = []
            renderer = (
                vfs.renderers.get(filetype) if filetype is not None else None
            )
            if renderer is not None:
                levels.append(
                    functools.partial(
                        _read_window, getattr(vfs, renderer), True, False
                    )
                )
            if vfs.supports("read"):
                levels.append(
                    functools.partial(
                        _read_window,
                        vfs.read,
                        vfs.reads_ranges,
                        isinstance(vfs, RAMVFS),
                    )
                )
            return levels
        if name == "write" and vfs.supports("write"):
            return [self._write_op]
        if name == "append" and (
            vfs.supports("append") or vfs.supports("write")
        ):
            return [self._append_op]
        if name in ("pwrite", "truncate") and not vfs.supports(name):
            return (
                [getattr(self, f"_{name}_by_rewrite")]
                if vfs.supports("write")
                else []
            )
        if name == "pwrite":
            return [self._pwrite]
        if name == "mkdir" and vfs.supports("mkdir"):
            return [self._mkdir]
        if declared(type(vfs), name) is None or not vfs.supports(name):
            return []
        return [getattr(vfs, name)]

    async def _write_op(
        self,
        path: PathSpec,
        data: ByteSource,
        atomic: bool = False,
        index: IndexCacheStore = NULL_INDEX,
        entry: FileStat | None = None,
        parent: FileStat | None = None,
    ) -> WriteResult:
        """A write of bytes or a stream, handed to the VFS's ``write`` as
        it came. An atomic write to a ``write`` that takes no ``atomic``
        is collected first, so it lands whole.

        Args:
            path (PathSpec): the file, keyed below the mount.
            data (ByteSource): its whole content, consumed once.
            atomic (bool): stage a streamed replacement until it ends.
            index (IndexCacheStore): the mount's index.
            entry (FileStat | None): what is at the path, if handed.
            parent (FileStat | None): its directory, if handed.
        """
        try:
            write: Callable[..., Awaitable[WriteResult]] = self.vfs.write
            staged: dict[str, bool] = {}
            if atomic:
                names, variadic = _parameters(
                    getattr(write, "__func__", write)
                )
                if variadic or "atomic" in names:
                    staged["atomic"] = True
                else:
                    data = await materialize(data)
            return await write(
                path,
                data,
                **staged,
                **_handed_of(write, index, entry=entry, parent=parent),
            )
        finally:
            await close_quietly(data)

    async def _append_op(
        self,
        path: PathSpec,
        data: ByteSource,
        index: IndexCacheStore = NULL_INDEX,
        entry: FileStat | None = None,
        parent: FileStat | None = None,
    ) -> WriteResult:
        """An append of bytes or a stream, handed to the VFS's ``append``
        as it came, or by rewrite where the VFS has no append.

        Args:
            path (PathSpec): the file, keyed below the mount.
            data (ByteSource): the bytes to add, consumed once.
            index (IndexCacheStore): the mount's index.
            entry (FileStat | None): what is at the path, if handed.
            parent (FileStat | None): its directory, if handed.
        """
        try:
            if not self.vfs.supports("append"):
                return await self._append_by_rewrite(path, data, index)
            append: Callable[..., Awaitable[WriteResult]] = self.vfs.append
            return await append(
                path,
                data,
                **_handed_of(append, index, entry=entry, parent=parent),
            )
        finally:
            await close_quietly(data)

    async def _replace(
        self, index: IndexCacheStore, request: ReplaceRequest
    ) -> WriteResult:
        try:
            require_supported(
                self.vfs.condition_support,
                self.vfs.name,
                request.path,
                "put",
                request.condition,
            )
            if isinstance(
                request.condition, AnyWrite
            ) and not self.vfs.supports("_replace"):
                result = await self._write(index, request.path, request.body)
                return result if isinstance(result, FileStat) else None
            replace: Callable[..., Awaitable[WriteResult]] = self.vfs._replace
            handed = await self._handed(replace, request.path, {}, index)
            return await replace(
                request, **_handed_of(replace, NULL_INDEX, **handed)
            )
        finally:
            await close_quietly(request.body)

    async def _append_by_rewrite(
        self,
        path: PathSpec,
        data: ByteSource,
        index: IndexCacheStore = NULL_INDEX,
    ) -> WriteResult:
        return await append_by_spooled_rewrite(
            functools.partial(self._read_into, index),
            functools.partial(self._replace, index),
            functools.partial(self._stat, index),
            path,
            data,
        )

    async def _pwrite_by_rewrite(
        self,
        path: PathSpec,
        data: ByteSource,
        offset: int,
        index: IndexCacheStore = NULL_INDEX,
    ) -> None:
        await pwrite_by_streamed_rewrite(
            functools.partial(self._read_into, index),
            functools.partial(self._replace, index),
            functools.partial(self._stat, index),
            path,
            data,
            expect_offset(offset, path),
        )

    async def _truncate_by_rewrite(
        self,
        path: PathSpec,
        length: int,
        no_create: bool = False,
        index: IndexCacheStore = NULL_INDEX,
    ) -> None:
        await truncate_by_rewrite(
            functools.partial(self._read, index),
            functools.partial(self._replace, index),
            path,
            length,
            no_create,
        )

    async def _read(self, index: IndexCacheStore, path: PathSpec) -> bytes:
        """The VFS's read of a whole file, handed what is at its path.

        Args:
            index (IndexCacheStore): the mount's index.
            path (PathSpec): the file, keyed below the mount.
        """
        return await _collected(
            await self._answer(index, path),
            path,
            None,
            index.clock,
            isinstance(self.vfs, RAMVFS),
        )

    async def _read_into(
        self, index: IndexCacheStore, path: PathSpec, spool: ByteSpool
    ) -> str | None:
        """Fill ``spool`` with the VFS's read of a whole file, answering
        the version the read carried, as ``_read`` publishes it.

        Args:
            index (IndexCacheStore): the mount's index.
            path (PathSpec): the file, keyed below the mount.
            spool (ByteSpool): where its bytes go.
        """

        async def fetch() -> ByteSource:
            answer = await self._answer(index, path)
            return await answer if inspect.isawaitable(answer) else answer

        found, version = await read_versioned(path, fetch)
        if isinstance(found, bytes):
            await spool.fill(found)
            return version
        _, records = await _recorded(spool.fill(found), index.clock)
        return latest_fingerprint(records, path.virtual)

    async def _answer(
        self,
        index: IndexCacheStore,
        path: PathSpec,
        *,
        consume_all: bool = False,
        check_remaining: Callable[[int], None] | None = None,
    ) -> Awaitable[ByteSource] | AsyncIterator[bytes]:
        """What the VFS's read of a whole file returns, called with the
        stats it declares.

        Args:
            index (IndexCacheStore): the mount's index.
            path (PathSpec): the file, keyed below the mount.
            consume_all (bool): the reader intends to drain this stream.
            check_remaining (Callable | None): check the bytes left in a copy.
        """
        read = self.vfs.read
        handed = await self._handed(read, path, {}, index)
        return read(
            path,
            **_handed_of(read, index, consume_all, check_remaining, **handed),
        )

    async def _write(
        self, index: IndexCacheStore, path: PathSpec, data: ByteSource
    ) -> WriteResult:
        """The VFS's write of a whole file, handed what is at its path
        and the directory it goes in.

        Args:
            index (IndexCacheStore): the mount's index.
            path (PathSpec): the file, keyed below the mount.
            data (ByteSource): its whole content, consumed once.
        """
        write: Callable[..., Awaitable[WriteResult]] = self.vfs.write
        handed = await self._handed(write, path, {}, index)
        return await write(
            path, data, **_handed_of(write, NULL_INDEX, **handed)
        )

    async def _pwrite(
        self,
        path: PathSpec,
        data: ByteSource,
        offset: int,
        index: IndexCacheStore = NULL_INDEX,
        entry: FileStat | None = None,
    ) -> WriteResult:
        """A pwrite handed to the VFS's ``pwrite``: bytes as they came, a
        stream a window at a time at increasing offsets, so memory holds
        one window whatever its length.

        Args:
            path (PathSpec): the file, keyed below the mount.
            data (ByteSource): the bytes to write, consumed once.
            offset (int): where they start.
            index (IndexCacheStore): the mount's index.
            entry (FileStat | None): what is at the path, if handed.
        """
        at = expect_offset(offset, path)
        pwrite: Callable[..., Awaitable[WriteResult]] = self.vfs.pwrite
        handed = _handed_of(pwrite, index, entry=entry)
        if isinstance(data, bytes):
            return await pwrite(path, data, at, **handed)
        result = None
        async with aclosing(rechunk(data, MEMORY_LIMIT)) as windows:
            async for window in windows:
                result = await pwrite(path, window, at, **handed)
                at += len(window)
        if at == offset:
            result = await pwrite(path, b"", at, **handed)
        return result

    async def _mkdir(
        self,
        path: PathSpec,
        parents: bool = False,
        index: IndexCacheStore = NULL_INDEX,
        parent: FileStat | None = None,
    ) -> WriteResult:
        if not self.vfs.refuses_taken:
            await refuse_taken(
                functools.partial(self._stat, index), path, parents
            )
        mkdir: Callable[..., Awaitable[WriteResult]] = self.vfs.mkdir
        if parents and "parent" in _wants(mkdir):
            return await self._mkdir_levels(path, index)
        made = await mkdir(
            path,
            parents=parents,
            **({} if parent is None else {"parent": parent}),
        )
        if not parents and isinstance(made, FileStat):
            # A directory made new holds nothing yet.
            await index.set_dir(index_key(self.prefix, path), [])
        return made

    async def _mkdir_levels(
        self, path: PathSpec, index: IndexCacheStore
    ) -> WriteResult:
        """``mkdir -p`` on a backend that makes a directory inside its
        parent's entry: one level at a time, from the mount root down.

        The level above does not exist yet when the one below needs it
        as its parent, so each level's create answers its new stat and
        the index keeps it where the next level looks for its parent,
        with its own listing, which is empty.
        A level that is there already is passed, a directory or not:
        a file there is ENOTDIR for the level below, as mkdir(2) finds.

        Args:
            path (PathSpec): the deepest directory to make.
            index (IndexCacheStore): the mount's index.
        """
        names = [n for n in path.vfs_path.strip("/").split("/") if n]
        root = self.prefix.rstrip("/")
        mkdir: Callable[..., Awaitable[WriteResult]] = self.vfs.mkdir
        made: WriteResult = None
        for depth in range(1, len(names) + 1):
            level = self._scope(f"{root}/{'/'.join(names[:depth])}")
            key = index_key(self.prefix, level)
            found = await self._entry(level, index)
            if found is not None:
                if found.type is not FileType.DIRECTORY:
                    raise enotdir(level)
                continue
            parent = await self._entry(self._folder(level), index)
            made = await mkdir(
                level, **({} if parent is None else {"parent": parent})
            )
            if isinstance(made, FileStat):
                await index.add_entry(key, made)
                await index.set_dir(key, [])
        return made

    @property
    def _root_key(self) -> str:
        """The index key of this mount's root, which no listing names."""
        return self.prefix.rstrip("/") or "/"

    def _folder(self, scope: PathSpec) -> PathSpec:
        """The directory holding ``scope``, keyed below this mount; a glob
        word stands for the directory it lists, and the root holds itself.

        Args:
            scope (PathSpec): a path below the mount root.
        """
        target = scope.dir if scope.pattern else scope
        if index_key(self.prefix, target) == self._root_key:
            return target
        return self._scope(target.virtual.rstrip("/").rsplit("/", 1)[0] or "/")

    @property
    def _lists(self) -> bool:
        """Whether the VFS lists, so the mount keeps its listings as
        stats."""
        return self.vfs.supports("readdir")

    async def _stored_row(
        self, index: IndexCacheStore, key: str
    ) -> FileStat | None:
        """The row the stored listings answer a stat of ``key`` with, None
        for one the backend must answer, a miss they do not prove
        (``_unproven``) included.

        Args:
            index (IndexCacheStore): the mount's index.
            key (str): the path's key, below the mount root.
        """
        row = await index.stored_stat(
            key, functools.partial(self._proves, index)
        )
        return None if row is None else self.vfs.listed_stat(row)

    def _proves(self, index: IndexCacheStore, folder: str) -> bool:
        """Whether a complete listing of ``folder`` proves a name it
        leaves out absent: always, but on a VFS that checks such a name
        again (``_unproven``), only a listing the running command fetched.

        Args:
            index (IndexCacheStore): the mount's index.
            folder (str): the folder's key.
        """
        checks = self._asks_by_path or self.vfs.supports("write")
        return not checks or index.listed_this_command(folder)

    @property
    def _asks_by_path(self) -> bool:
        """Whether the VFS's stat asks by path, handed no stored row."""
        return self._lists and not _wants(self.vfs.stat)

    async def _unproven(self, index: IndexCacheStore, key: str) -> bool:
        """Whether the stored listings leave ``key`` out without proving
        it absent (``unproven_miss``), on a VFS that checks such a name
        again: one whose stat asks by path (one stat) or one that writes
        (its folder is listed again), where a stale miss would let a
        write land over a file another client made.

        Args:
            index (IndexCacheStore): the mount's index.
            key (str): the path's key, below the mount root.
        """
        return (
            self._asks_by_path or self.vfs.supports("write")
        ) and await unproven_miss(index, key)

    def _backend_fn(self, fn: OpCall) -> OpCall:
        """The VFS function a mount wrapper calls, whose parameters say
        which stats it is handed.

        Args:
            fn (OpCall): what ``_callers`` answered.
        """
        if isinstance(fn, functools.partial) and fn.func is _read_window:
            return cast(OpCall, fn.args[0])
        if fn == self._mkdir:
            return self.vfs.mkdir
        if fn == self._pwrite:
            return self.vfs.pwrite
        if fn == self._write_op:
            return self.vfs.write
        if fn == self._append_op:
            return (
                self.vfs.append
                if self.vfs.supports("append")
                else self._append_by_rewrite
            )
        return fn

    async def _entry(
        self, scope: PathSpec, index: IndexCacheStore
    ) -> FileStat | None:
        """What is at ``scope``, as its parent's listing names it, listing
        the parent when no stored listing does. Under ``fresh`` the running
        command's check of ``scope`` already asked the backend, so its
        answer stands in for the walk; a check itself always walks. A miss
        right after a listing of the parent landed, with no listing left
        now, says only that a check cleared the index mid-lookup, so it is
        looked up once more.

        Args:
            scope (PathSpec): a path keyed below the mount.
            index (IndexCacheStore): the mount's index.
        """
        key = index_key(self.prefix, scope)
        if key == self._root_key or not self._lists:
            return None
        manager = self.cache_manager
        if manager is not None and not isinstance(index, ListingCheckStore):
            probed = manager.probed_stat(scope)
            if probed is not None:
                return probed
        asked: list[str] = []
        listed: list[str] = []
        fetched: dict[str, FileStat | None] = {key: None}

        async def warm() -> list[str]:
            asked.append(key)
            names = await self._listed(self._folder(scope), index, fetched)
            listed.append(key)
            return names

        row = await entry_at(index, key, warm) or fetched.get(key)
        if (
            row is None
            and listed
            and key in fetched
            and index is not NULL_INDEX
            and (await index.list_dir(folder_of(key), key)).status
            is LookupStatus.NOT_FOUND
        ):
            row = await entry_at(index, key, warm) or fetched.get(key)
        if row is not None:
            return row
        if key not in fetched:
            return None
        if await beyond_window(index, key):
            return await self._beyond(scope, index)
        if not await self._unproven(index, key):
            # A stored listing this lookup missed in may since have been
            # replaced by one running beside it; a listing it asked for
            # itself stands.
            if asked:
                return None
            return await entry_at(index, key, warm) or fetched.get(key)
        if self._asks_by_path:
            return await self._beyond(scope, index)
        await index.invalidate_dir(folder_of(key))
        return await entry_at(index, key, warm) or fetched.get(key)

    async def observe_batch_hit(self, path: PathSpec) -> None:
        """Expire listings contradicted by an admitted search answer.

        Args:
            path (PathSpec): file whose metadata or content was accepted.
        """
        await self._observe(self.index, [self._scope(path)])

    async def _observe(
        self, index: IndexCacheStore, scopes: Sequence[PathSpec]
    ) -> None:
        """Invalidate cached absences disproved by current backend answers.

        Args:
            index (IndexCacheStore): lifetime-fenced metadata view.
            scopes (Sequence[PathSpec]): resolved paths actually observed.
        """
        if not self._lists or isinstance(index, ListingCheckStore):
            return
        paths: set[str] = set()
        for scope in scopes:
            if (
                scope.virtual in self.revisions
                or self.live_pipe(scope.virtual) is not None
            ):
                continue
            key = index_key(self.prefix, scope)
            while key != self._root_key and key != "/":
                paths.add(key)
                key = folder_of(key)
        if paths:
            try:
                await index.invalidate_missing(sorted(paths))
            except Exception:
                logger.warning(
                    "listing observation not kept for %s",
                    self.prefix,
                    exc_info=True,
                )

    async def _observe_stream(
        self,
        scope: PathSpec,
        index: IndexCacheStore,
        source: AsyncIterator[bytes],
    ) -> AsyncIterator[bytes]:
        """Observe existence without pulling beyond the consumer's demand.

        Args:
            scope (PathSpec): current backing file.
            index (IndexCacheStore): lifetime-fenced metadata view.
            source (AsyncIterator[bytes]): backend stream.
        """
        observed = False
        try:
            async for chunk in source:
                if chunk and not observed:
                    await self._observe(index, [scope])
                    observed = True
                yield chunk
            if not observed:
                await self._observe(index, [scope])
        finally:
            await close_quietly(source)

    async def _beyond(
        self, scope: PathSpec, index: IndexCacheStore
    ) -> FileStat | None:
        """What is at a path its folder's stored listing leaves out
        without proving it absent (a window, or a listing another
        command fetched): the backend's stat of it, handed what is at
        its parent; None when nothing is.

        Args:
            scope (PathSpec): a path keyed below the mount.
            index (IndexCacheStore): the mount's index.
        """
        stat: Callable[..., Awaitable[FileStat]] = self.vfs.stat
        handed: dict[str, FileStat | None] = {}
        if "parent" in _wants(stat):
            handed["parent"] = await self._entry(self._folder(scope), index)
        generation = (
            None
            if self.cache_manager is None
            else self.cache_manager.generation
        )
        try:
            row = await stat(scope, **_handed_of(stat, index, **handed))
            if not _wants(stat):
                await self._observe(index, [scope])
            self._note_live(scope, index, stat, row, generation)
            return row
        except FileNotFoundError as exc:
            logger.debug("nothing unlisted at %s: %s", scope, exc)
            return None

    async def _listed(
        self,
        path: PathSpec,
        index: IndexCacheStore,
        fetched: dict[str, FileStat | None] | None = None,
    ) -> list[str]:
        """A directory's children, from its stored listing or listed
        through the backend and kept. Finding the rows a listing is
        handed lists its parent, whose fetch may have proved this listing
        too (a seed).

        Args:
            path (PathSpec): the directory, keyed below the mount.
            index (IndexCacheStore): the mount's index.
            fetched (dict[str, FileStat | None] | None): requested rows
                returned to the lookup even if cache publication is
                rejected; a rejected complete listing drops a key it
                leaves out.
        """
        key = index_key(self.prefix, path)
        glob = path.pattern is not None
        stored = await index.stored_listing(key, glob=glob)
        if stored is not None:
            return stored
        readdir: Callable[..., Awaitable[Any]] = self.vfs.readdir
        handed = await self._handed(readdir, path, {}, index)
        stored = await index.stored_listing(key, glob=glob)
        if stored is not None:
            return stored
        refill = await index.refill_token()
        manager = self.cache_manager
        generation = None if manager is None else manager.generation
        listed = await self._invoke(
            "readdir", readdir, path, (), _handed_of(readdir, index, **handed)
        )
        return await keep_listing(
            index,
            key,
            listed,
            refill,
            fetched,
            seeds_current=lambda: (
                manager is None or manager.generation == generation
            ),
        )

    async def _listed_level(
        self,
        scope: PathSpec,
        index: IndexCacheStore,
        listed: list[FileStat] | DirListing,
        refill: str | None,
        generation: int | None,
    ) -> dict[str, FileStat] | list[str] | None:
        """Answer one zero-TTL walk from the rows its own readdir returned.

        Publish through the usual invalidation fence. The index expires
        these rows immediately, so only this walk can use them.

        Args:
            scope (PathSpec): directory keyed below the mount.
            index (IndexCacheStore): the mount's index.
            listed (list[FileStat] | DirListing): the backend's answer.
            refill (str | None): token taken before fetching the listing.
            generation (int | None): the mount generation before fetching.
        """
        listing = (
            listed if isinstance(listed, DirListing) else DirListing(listed)
        )
        found: dict[str, FileStat] = {}
        for row in listing.entries:
            if (
                row.name in ("", ".", "..")
                or "/" in row.name
                or row.name in found
            ):
                return None
            found[row.name] = row
        reusable = (
            not listing.partial
            and not listing.window
            and all(
                self.vfs.listed_stat(row) is not None for row in found.values()
            )
        )
        manager = self.cache_manager
        accepted = await publish_listing(
            index,
            index_key(self.prefix, scope),
            listing,
            refill,
            seeds_current=lambda: (
                manager is None or manager.generation == generation
            ),
        )
        if not accepted:
            return None
        if not reusable:
            # Keep the single listing, but let the dispatcher stat each child.
            base = scope.virtual.rstrip("/")
            return [f"{base}/{name}" for name in found]
        return found

    async def _level(
        self,
        virtual: str,
        limit: int | None,
        read_depth: Callable[[], int] | None,
    ) -> dict[str, FileStat] | None:
        """Answer a walk from a live listing and its complete child stats.

        Args:
            virtual (str): the directory.
            limit (int | None): the listing's limit, as a walk hands it.
            read_depth (Callable | None): depth advice to admit on a miss.
        """
        index = self.index
        if limit is not None and not self._names_only:
            async with self.use():
                scope = self._scope(virtual)
                async with self._listing_lock("readdir", scope, index):
                    cached = await index.stored_tree(
                        index_key(self.prefix, scope), limit, level=True
                    )
            if cached is not None:
                if all(
                    self.vfs.listed_stat(row) is not None
                    for row in cached.values()
                ):
                    return cached
                return None
        names = await self.call(
            "readdir", virtual, limit=limit, _read_depth=read_depth
        )
        listing = await index.list_dir(
            index_key(self.prefix, self._scope(virtual))
        )
        held = (
            listing.entries
            if listing.entries is not None
            else listing.partial_entries
        )
        if held is None:
            return None
        live = set(held)
        rows = await index.get_many(names)
        found: dict[str, FileStat] = {}
        for child in names:
            row = rows.get(child) if child in live else None
            if row is None or (stat := self.vfs.listed_stat(row)) is None:
                return None
            found[child.rsplit("/", 1)[-1]] = stat
        return found

    async def _stat(self, index: IndexCacheStore, path: PathSpec) -> FileStat:
        """A stat of ``path`` on this mount, as ``call`` answers one.

        Args:
            index (IndexCacheStore): the mount's index.
            path (PathSpec): the path, keyed below the mount.
        """
        stat: Callable[..., Awaitable[FileStat]] = self.vfs.stat
        if not self._lists:
            return await stat(path, **_handed_of(stat, index))
        stored = await self._stored("stat", path, index)
        if stored is not None:
            return stored
        handed = await self._handed(stat, path, {}, index)
        return await stat(path, **_handed_of(stat, index, **handed))

    async def _handed(
        self,
        fn: OpCall,
        scope: PathSpec,
        kwargs: dict[str, Any],
        index: IndexCacheStore,
    ) -> dict[str, FileStat | None]:
        """The stats ``fn`` declares, each found in the stored listings.

        Args:
            fn (OpCall): the function about to run.
            scope (PathSpec): its path, keyed below the mount.
            kwargs (dict[str, Any]): its keywords; a rename's or a copy's
                ``dst`` is the destination.
            index (IndexCacheStore): the mount's index.
        """
        backend = self._backend_fn(fn)
        if isinstance(index, ListingCheckStore) and _takes_index(backend):
            # Under a fresh check a function that takes the check's store
            # answers from its hints: walking for its stats would cost the
            # requests it saves.
            return {}
        wants = _wants(backend)
        handed: dict[str, FileStat | None] = {}
        if "entry" in wants:
            handed["entry"] = await self._entry(scope, index)
        if "parent" in wants:
            handed["parent"] = await self._entry(self._folder(scope), index)
        dst = kwargs.get("dst")
        if isinstance(dst, PathSpec) and wants & {"dst_entry", "dst_parent"}:
            there = self._scope(dst.virtual)
            if "dst_entry" in wants:
                handed["dst_entry"] = await self._entry(there, index)
            if "dst_parent" in wants:
                handed["dst_parent"] = await self._entry(
                    self._folder(there), index
                )
        return handed

    @overload
    async def _stored(
        self, name: Literal["stat"], scope: PathSpec, index: IndexCacheStore
    ) -> FileStat | None: ...

    @overload
    async def _stored(
        self, name: str, scope: PathSpec, index: IndexCacheStore
    ) -> FileStat | list[str] | None: ...

    async def _stored(
        self, name: str, scope: PathSpec, index: IndexCacheStore
    ) -> FileStat | list[str] | None:
        """A listing or a stat the stored listings answer, None for one
        the backend must.

        Args:
            name (str): ``readdir`` or ``stat``.
            scope (PathSpec): the path, keyed below the mount.
            index (IndexCacheStore): the mount's index.
        """
        key = index_key(self.prefix, scope)
        if name == "readdir":
            return await index.stored_listing(
                key, glob=scope.pattern is not None
            )
        if key == self._root_key:
            return None
        row = await self._stored_row(index, key)
        if row is None or not self._names_only:
            return row
        manager = self.cache_manager
        trusted = manager is not None and manager.listing_trusted(
            folder_of(key)
        )
        return row if trusted else None

    def _note_live(
        self,
        scope: PathSpec,
        index: IndexCacheStore,
        fn: OpCall,
        result: Any,
        generation: int | None,
    ) -> None:
        """Keep a current stat the backend answered as the
        running command's probe answer: the cache gate would ask the
        backend the same question again. Only a stat that asked the
        backend counts: one that takes neither an index of its own nor a
        row the mount hands it, either of which a listing filled.

        Args:
            scope (PathSpec): the stat's path, keyed below the mount.
            index (IndexCacheStore): the index the stat ran under; a
                probe's own store records through the probe.
            fn (OpCall): the function that answered.
            result (Any): what the backend answered.
            generation (int | None): cache generation before the backend call.
        """
        manager = self.cache_manager
        if (
            manager is not None
            and manager.generation == generation
            and isinstance(result, FileStat)
            and not isinstance(index, ListingCheckStore)
            and self._lists
            and not _wants(self._backend_fn(fn))
        ):
            manager.note_probed(scope, result)

    @property
    def _names_only(self) -> bool:
        """Whether a kept listing vouches for its children's names only.

        A folder's version moves when its names change, not when a child
        is edited in place, so under ``fresh`` a mount whose listings are
        checked by folder answers a child's stat from its listing only
        when the running command listed it.
        """
        return (
            self.read.policy is ReadPolicy.FRESH
            and self.vfs.listing_version == ListingVersion.FOLDER
        )

    def _listing_lock(
        self, name: str, scope: PathSpec, index: IndexCacheStore
    ) -> AbstractAsyncContextManager[None]:
        """One listing of a folder at a time: a reader arriving while
        another lists it waits, then answers from what that one kept.

        Args:
            name (str): the op about to run.
            scope (PathSpec): its path, keyed below the mount.
            index (IndexCacheStore): the mount's index.
        """
        if name != "readdir" or not self._lists:
            return nullcontext()
        return index_lock(index, index_key(self.prefix, scope))

    async def _kept(
        self,
        name: str,
        scope: PathSpec,
        index: IndexCacheStore,
        result: Any,
        refill: str | None = None,
        generation: int | None = None,
    ) -> Any:
        """What a listing or a subtree read answered, kept as listings.

        A listing answers its children's paths once kept.

        Args:
            name (str): the op that answered.
            scope (PathSpec): its path, keyed below the mount.
            index (IndexCacheStore): the mount's index.
            result (Any): the answer.
            generation (int | None): the mount generation before fetching.
        """
        key = index_key(self.prefix, scope)
        if name == "readdir":
            manager = self.cache_manager
            return await keep_listing(
                index,
                key,
                result,
                refill,
                seeds_current=lambda: (
                    manager is None or manager.generation == generation
                ),
            )
        if name == "read_tree" and isinstance(result, dict):
            await keep_tree(index, key, result, refill)
            return {path: row for path, row in result.items() if path}
        if name == "walk_tree" and not self._names_only:
            return kept_walk(index, key, result, refill)
        return result

    async def _run(
        self,
        name: str,
        fn: OpCall,
        scope: PathSpec,
        args: tuple[Any, ...],
        kwargs: dict[str, Any],
        found: dict[str, FileStat | None] | None = None,
    ) -> Any:
        """Run one function with the stats it declares.

        A stat a stored listing handed in may be stale: the backend
        answering ENOENT for it drops the listings it came from, which
        lists them again, and the function runs once more. A function
        handed nothing is not run again, nor a stat the listings found
        nothing at: the backend agrees with them.

        Args:
            name (str): the op name.
            fn (OpCall): the function.
            scope (PathSpec): its path, keyed below the mount.
            args (tuple[Any, ...]): its positionals after the path.
            kwargs (dict[str, Any]): its keywords, ``index`` among them.
            found (dict[str, FileStat | None] | None): the stats already
                found for ``fn``, None to find them here.
        """
        index = kwargs["index"]
        handed = (
            found
            if found is not None
            else await self._handed(fn, scope, kwargs, index)
        )
        try:
            return await self._invoke(
                name, fn, scope, args, {**kwargs, **handed}
            )
        except FileNotFoundError as exc:
            if all(stat is None for stat in handed.values()) or (
                name == "stat" and handed.get("entry") is None
            ):
                raise
            logger.debug(
                "%s %s missed its handed rows, asking again: %s",
                name,
                scope.virtual,
                exc,
            )
        await self._forget(scope, kwargs, index)
        handed = await self._handed(fn, scope, kwargs, index)
        return await self._invoke(name, fn, scope, args, {**kwargs, **handed})

    async def _invoke(
        self,
        name: str,
        fn: OpCall,
        scope: PathSpec,
        args: tuple[Any, ...],
        kwargs: dict[str, Any],
    ) -> Any:
        """Call one function with the keywords it takes.

        Args:
            name (str): the op name.
            fn (OpCall): the function.
            scope (PathSpec): its path, keyed below the mount.
            args (tuple[Any, ...]): its positionals after the path.
            kwargs (dict[str, Any]): the keywords on offer.
        """
        if name == "search_files":
            kwargs = kwargs.copy()
            query = _file_search_query_arg(
                kwargs.pop("query", None) if not args else None
            )
            args = (query,)
            kwargs["controls"] = FileSearchControls(kwargs.pop("inline_bytes"))
        fields = MetadataFields.ALL
        if WALK_METADATA_FIELDS in kwargs:
            kwargs = kwargs.copy()
            fields = kwargs.pop(WALK_METADATA_FIELDS)
        read_depth = None
        if name == "readdir":
            kwargs = kwargs.copy()
            read_depth = kwargs.pop("_read_depth", None)
            limit = kwargs.pop("limit", None)
            kwargs["options"] = None
        passed = _taken(name, fn, kwargs)
        if name == "stat" and fields != MetadataFields.ALL:
            target = fn.func if isinstance(fn, functools.partial) else fn
            names, _ = _parameters(getattr(target, "__func__", target))
            if "metadata_fields" in names:
                passed["metadata_fields"] = fields
        if name == "readdir" and "options" in passed:
            depth = 1
            if read_depth is not None and kwargs["index"] is self.index:
                depth = read_depth()
            passed["options"] = ReadDirOptions(
                limit=limit, remaining_depth=depth, metadata_fields=fields
            )
        result = fn(scope, *args, **passed)
        if inspect.isawaitable(result):
            result = await result
        return result

    async def _forget(
        self, scope: PathSpec, kwargs: dict[str, Any], index: IndexCacheStore
    ) -> None:
        """Drop the listings a stale stat was handed from.

        Args:
            scope (PathSpec): the op's path, keyed below the mount.
            kwargs (dict[str, Any]): its keywords; a ``dst`` is forgotten
                too.
            index (IndexCacheStore): the mount's index.
        """
        paths = [scope]
        dst = kwargs.get("dst")
        if isinstance(dst, PathSpec):
            paths.append(self._scope(dst.virtual))
        for path in paths:
            key = index_key(self.prefix, path)
            await index.invalidate_dir(folder_of(key))
            await index.invalidate_dir(key)

    @overload
    async def call(
        self,
        name: Literal["stat"],
        path: str | PathSpec,
        /,
        *args: Any,
        **kwargs: Any,
    ) -> FileStat: ...

    @overload
    async def call(
        self,
        name: Literal["readdir"],
        path: str | PathSpec,
        /,
        *args: Any,
        **kwargs: Any,
    ) -> list[str]: ...

    @overload
    async def call(
        self,
        name: str,
        path: str | PathSpec,
        /,
        *args: Any,
        **kwargs: Any,
    ) -> Any: ...

    async def call(
        self,
        name: str,
        path: str | PathSpec,
        /,
        *args: Any,
        **kwargs: Any,
    ) -> Any:
        """Run an op on this mount's VFS.

        Tries a rendered filetype's renderer first for a read, then the
        VFS's own function; the first answer that is not None wins. Each
        function is handed the keywords it takes, ``index`` among them.

        A caller may override the filetype by passing one, and passing
        None asks for the stored bytes even where the VFS renders the
        filetype. That is what a read-modify-write needs: it hands
        whatever it read straight back to ``write``, which always stores,
        so reading a rendered form would store the rendering over the
        file. A VFS with no ``read`` of its own
        stores the rendering, so its stored bytes are the renderer's.
        TypeScript spells the same override ``read(path, {raw: true})``.
        A ``read_tree`` of one level (``level=True``) is the mount's own
        listing with each child's row (``_level``).

        Args:
            name (str): operation name (e.g. "read", "stat").
            path (str | PathSpec): virtual path; a listing of a glob word
                lists its directory for the pattern.
        """
        virtual = path if isinstance(path, str) else path.virtual
        level = name == "read_tree" and kwargs.pop("level", False)
        if level:
            if not self._lists or self.read.policy is ReadPolicy.FRESH:
                return None
            limit = kwargs.get("limit")
            read_depth = kwargs.get("_read_depth")
            if self.index.ttl > 0:
                return await self._level(virtual, limit, read_depth)
            # Only a sole writer can invalidate held rows for every change.
            # A separate writer can replace a child after readdir returns.
            if (
                self.revisions
                or not self.vfs.sole_writer
                or self.vfs.listing_stat_version is None
            ):
                return None
            # Use the normal listing path, including its lock and read
            # limits, but return the rows before the index expires them.
            name, path, args = "readdir", virtual, ()
            metadata = kwargs.get(WALK_METADATA_FIELDS)
            index = kwargs.get("index")
            kwargs = {"limit": limit, "_read_depth": read_depth}
            if metadata is not None and isinstance(index, ListingCheckStore):
                kwargs["index"] = index
                kwargs[WALK_METADATA_FIELDS] = metadata
        async with self.use():
            filetype = (
                kwargs.pop("filetype")
                if "filetype" in kwargs
                else get_extension(virtual)
            )
            if filetype is None and not self.vfs.supports("read"):
                filetype = get_extension(virtual)
            levels = self._callers(name, filetype)
            if not levels:
                # A copy only reads its source, so the path it is refused
                # at is the destination it would have made.
                mark = declared(type(self.vfs), name)
                dst = kwargs.get("dst")
                raise enotsup(
                    str(self.vfs.name),
                    name,
                    dst
                    if mark is not None
                    and mark.effect is Effect.COPY
                    and isinstance(dst, PathSpec)
                    else virtual,
                )
            self.require_writable(
                name, PathSpec.from_str_path(virtual), kwargs.values()
            )

            scope = self._scope(path)
            self.require_spelled(name, scope, kwargs)
            # What a command's search collects its rows in; a direct call
            # has none.
            collector = None
            if name == "search_files" and isinstance(
                kwargs.get("search_budget"), BatchCollector
            ):
                collector = kwargs.pop("search_budget")
            kwargs.setdefault("index", self.index)
            index = kwargs["index"]
            token = bind_caller(self._on_mount(current_caller()))
            try:
                # The backend's own paths are host paths, so the process
                # patch (runtime/python/host/fs.py and open.py) must not answer
                # them: a disk mount rooted at its own virtual prefix
                # spells the two the same, and routing the physical one
                # hands the op back to the backend serving it.
                with host_io():
                    async with self._listing_lock(name, scope, index):
                        handed: dict[str, FileStat | None] | None = None
                        if (
                            name in {"walk_tree", "read_tree"}
                            and self._lists
                            and not self._names_only
                        ):
                            key = index_key(self.prefix, scope)
                            limit = kwargs.get("limit")
                            try:
                                kept = await index.stored_tree(key, limit)
                            except WalkDeclinedError as exc:
                                logger.debug("no cached %s: %s", name, exc)
                                if (
                                    name == "walk_tree"
                                    and limit is not None
                                    and limit > WALK_ROWS
                                ):
                                    return stored_prefix(index, key, limit)
                                return None
                            if kept is not None:
                                return (
                                    stored_walk(kept)
                                    if name == "walk_tree"
                                    else kept
                                )
                        if name in STORED_OPS and self._lists:
                            stored = await self._stored(name, scope, index)
                            if stored is None and name == "readdir":
                                # Finding the rows a listing is handed lists
                                # its parent, whose fetch may have proved this
                                # listing too (a seed).
                                handed = await self._handed(
                                    levels[0], scope, kwargs, index
                                )
                                stored = await self._stored(name, scope, index)
                            if stored is not None:
                                return None if level else stored
                        for fn in levels:
                            refill = (
                                await index.refill_token()
                                if name
                                in {"readdir", "read_tree", "walk_tree"}
                                and self._lists
                                else None
                            )
                            generation = (
                                None
                                if self.cache_manager is None
                                else self.cache_manager.generation
                            )
                            if name == "search_files":
                                requested = kwargs.get("inline_bytes", 0)
                                room = memory_room()
                                kwargs["inline_bytes"] = max(
                                    0,
                                    requested
                                    if room is None
                                    else min(requested, room),
                                )
                            try:
                                result = await self._run(
                                    name,
                                    fn,
                                    scope,
                                    args,
                                    kwargs,
                                    handed,
                                )
                                if (
                                    name == "search_files"
                                    and result is not None
                                    and (
                                        collector is None
                                        or collector.page_files is None
                                    )
                                ):
                                    memory = collector or BatchCollector()
                                    return await memory.candidates(
                                        result, kwargs["inline_bytes"]
                                    )
                            except Exception as exc:
                                if collector is None:
                                    raise
                                raise index_failure(exc)
                            handed = None
                            if result is None:
                                continue
                            if collector is not None:
                                # The index runs on each pull, after this
                                # call is gone.
                                return _wrap_stream(
                                    collector.pages(
                                        result, kwargs["inline_bytes"]
                                    ),
                                    self.mount_id,
                                    self.activity,
                                )
                            if level:
                                return await self._listed_level(
                                    scope, index, result, refill, generation
                                )
                            if self._lists:
                                result = await self._kept(
                                    name,
                                    scope,
                                    index,
                                    result,
                                    refill,
                                    generation,
                                )
                            if name == "stat":
                                if isinstance(result, FileStat) and not _wants(
                                    self._backend_fn(fn)
                                ):
                                    await self._observe(index, [scope])
                                self._note_live(
                                    scope, index, fn, result, generation
                                )
                            elif (
                                name == "read"
                                and self._backend_fn(fn) == self.vfs.read
                                and kwargs.get("size") != 0
                            ):
                                await self._observe(index, [scope])
                            return _wrap_stream(
                                result, self.mount_id, self.activity
                            )
                return None
            finally:
                reset_caller(token)

    def _on_mount(self, caller: Caller) -> Caller:
        """``caller`` running on this mount: its records name this mount,
        its writes are checked against this mount's write context, and its
        reads keep this mount's revision pins.

        Args:
            caller (Caller): who makes the call.
        """
        return caller.changed(
            {
                "revisions": self.revisions or None,
                "recorder": None
                if caller.recorder is None
                else dataclasses.replace(
                    caller.recorder, mount_id=self.mount_id
                ),
                "write_context": self.write_context(caller.landing_versions),
            }
        )

    def _scope(self, path: str | PathSpec) -> PathSpec:
        """``path`` as this mount's VFS addresses it. A directory a glob
        walk lists for a pattern (``PathSpec.dir`` shaped) keeps the
        pattern, which a backend whose listing is a window moves the
        window by; a glob word left as typed names no directory.

        Args:
            path (str | PathSpec): virtual path.
        """
        prefix = self.prefix.rstrip("/")
        if (
            isinstance(path, PathSpec)
            and path.pattern is not None
            and path.virtual.rstrip("/") == path.directory.rstrip("/")
        ):
            folder = path.virtual.rstrip("/") or "/"
            return PathSpec(
                virtual=folder,
                directory=folder,
                vfs_path=mount_key(folder, prefix),
                pattern=path.pattern,
                resolved=False,
            )
        virtual = path if isinstance(path, str) else path.virtual
        return PathSpec(
            virtual=virtual,
            directory=virtual.rsplit("/", 1)[0] or "/",
            vfs_path=mount_key(virtual, prefix),
        )

    async def can_copy_from(self, source: "MountEntry", src: str) -> bool:
        """Whether this mount's store may copy ``src`` from ``source``'s,
        store to store.

        Not when this mount's VFS cannot copy from that one, nor when the
        store's object is not what a move's read and write would carry: a
        cached, pinned or rendered source reads other bytes, and a
        conditional mount on either end holds a version for the write or
        for ``mv``'s delete. Asked before the copy's deadline starts.

        Args:
            source (MountEntry): the mount ``src`` is on.
            src (str): the source's virtual path, on ``source``.
        """
        manager = source.cache_manager
        return not (
            not self.vfs.supports("copy_from")
            or any(
                policy is not WritePolicy.UNCONDITIONAL
                for policy in (self.write, source.write)
            )
            or src in source.revisions
            or source.renders(get_extension(src))
            or (
                manager is not None
                and await manager.is_cached(source._scope(src))
            )
        )

    async def copy_from(
        self, source: "MountEntry", src: str, dst: str
    ) -> None:
        """Copy a file from ``source``'s store into this mount's, store to
        store.

        For ``cp`` and ``mv`` between two mounts, once the dispatcher
        has judged ``src`` as a read and ``dst`` as a create and
        ``can_copy_from`` has said yes. The VFS raises EXDEV when it
        cannot make the copy after all, and the caller moves the bytes
        itself.

        Args:
            source (MountEntry): the mount ``src`` is on.
            src (str): the source's virtual path, on ``source``.
            dst (str): the destination's virtual path, on this mount.
        """
        async with self.use(), source.use():
            self.require_writable("write", PathSpec.from_str_path(dst), ())
            source.require_spelled("read", source._scope(src), {})
            self.require_spelled("write", self._scope(dst), {})
            await self._framed(
                lambda: self.vfs.copy_from(
                    source.vfs, source._scope(src), self._scope(dst)
                ),
            )

    async def read_many(
        self,
        paths: list[str],
        limit: int,
        first_lines: int | None,
        last_lines: int | None,
        explicit: bool = False,
        metadata_fields: MetadataFields = MetadataFields.ALL,
    ) -> list[FileEntry | MissingPathError] | None:
        """Collect only requested answers while the mount is held.

        A request for no lines asks for each file's stat alone, so it
        leaves out a path whose stat the stored listings answer, and is
        not sent when they answer every one. A whole read skips listed
        folders and files sized past the remaining budget. Explicit reads
        also skip names proved absent by a listing this command fetched.
        An older listing cannot rule out a file another client created.
        The VFS gets that budget as ``inline_bytes`` if its ``read_many``
        accepts it.
        An explicit request for bytes names a command's own operands,
        which it opens one by one: each one the VFS was asked for and left
        out is stat'ed (``_with_misses``). A request for stats alone
        leaves them to the command, which may list a folder rather than
        stat it.

        Args:
            paths (list[str]): admitted virtual files.
            limit (int): maximum bytes to hold for this command.
            first_lines (int | None): requested prefix.
            last_lines (int | None): requested suffix.
            explicit (bool): whether the paths are a command's operands.
            metadata_fields (MetadataFields): fields for metadata-only reads.
        """
        scopes = {path: self._scope(path) for path in paths}
        whole = first_lines is None and last_lines is None
        rows_only = first_lines == 0
        absent: dict[str, PathSpec] = {}
        room = memory_room()
        inline_bytes = limit if room is None else min(limit, room)

        async def collect() -> list[FileEntry | MissingPathError] | None:
            return await self._read_many(
                scopes,
                limit,
                first_lines,
                last_lines,
                inline_bytes,
                explicit=explicit and not rows_only,
                absent=absent,
                metadata_fields=metadata_fields,
            )

        async with self.use():
            if self._lists and (rows_only or whole):
                left = inline_bytes
                for path, scope in list(scopes.items()):
                    try:
                        row = await self._stored("stat", scope, self.index)
                    except FileNotFoundError:
                        if rows_only:
                            del scopes[path]
                        elif explicit and self.index.listed_this_command(
                            folder_of(index_key(self.prefix, scope))
                        ):
                            absent[path] = scope
                        continue
                    if row is None:
                        continue
                    size = row.size or 0
                    if (
                        rows_only
                        or row.type == FileType.DIRECTORY
                        or size > left
                    ):
                        del scopes[path]
                    else:
                        left -= size
            if not scopes:
                return None
            return await self._framed(collect)

    async def _read_many(
        self,
        scopes: dict[str, PathSpec],
        limit: int,
        first_lines: int | None,
        last_lines: int | None,
        inline_bytes: int,
        each: int | None = None,
        *,
        absent: Mapping[str, PathSpec],
        explicit: bool = False,
        metadata_fields: MetadataFields = MetadataFields.ALL,
    ) -> list[FileEntry | MissingPathError] | None:
        """The VFS's ``read_many`` answer for ``scopes``, only its
        unambiguous rows, or None when it declines.

        Args:
            scopes (dict[str, PathSpec]): the files by virtual path, keyed
                below the mount.
            limit (int): maximum bytes to hold.
            first_lines (int | None): requested prefix.
            last_lines (int | None): requested suffix.
            inline_bytes (int): the budget handed to a ``read_many`` that
                takes it.
            each (int | None): the most bytes one file may answer with,
                None for no bound; a longer one is left out before it
                counts toward ``limit``.
            metadata_fields (MetadataFields): fields for metadata-only reads.
            absent (Mapping[str, PathSpec]): names proven absent by the index.
            explicit (bool): whether to add a row for each of ``scopes``
                the VFS left out and a stat finds missing.
        """
        asked = [
            scope
            for path, scope in scopes.items()
            if path not in absent and self.spells(path)
        ]
        if not asked and not absent:
            return None
        hook = self.vfs.read_many
        names, variadic = _parameters(getattr(hook, "__func__", hook))
        hints: dict[str, Any] = {}
        if variadic or "inline_bytes" in names:
            hints["inline_bytes"] = inline_bytes
        if (
            metadata_fields != MetadataFields.ALL
            and "metadata_fields" in names
        ):
            hints["metadata_fields"] = metadata_fields
        answer = (
            hook(
                asked,
                first_lines=first_lines,
                last_lines=last_lines,
                **hints,
            )
            if asked
            else None
        )
        stream = await answer if inspect.isawaitable(answer) else answer
        if explicit and (stream is not None or absent):
            stream = self._with_misses(stream, scopes, absent)
        if stream is None:
            return None
        return await BatchCollector().reads(
            stream,
            scopes,
            limit,
            first_lines is None and last_lines is None,
            first_lines == 0,
            each=each,
            oversize_stats=explicit and self.vfs.bounded_read_ahead,
        )

    async def _with_misses(
        self,
        stream: AsyncIterator[FileRead | MissingPathError] | None,
        scopes: Mapping[str, PathSpec],
        absent: Mapping[str, PathSpec],
    ) -> AsyncIterator[FileRead | MissingPathError]:
        """``stream``'s rows, then a miss for each of ``scopes`` they left
        out that a stat finds nothing at. The stats are asked as many at
        once as the VFS reads, so the operands a batch did not answer
        (missing ones) cost one round between them, and the misses count
        toward the batch's memory like the VFS's own. A path a stat finds
        stays out, for its own read, which takes the stat from the
        running command's probe (``call``); so does a path whose stat
        fails.

        Args:
            stream (AsyncIterator[FileRead | MissingPathError] | None):
                the VFS's rows, or None for only the index's misses.
            absent (Mapping[str, PathSpec]): names proven absent by the index.
            scopes (Mapping[str, PathSpec]): the requested files by
                virtual path, keyed below the mount.
        """
        seen = set(absent)
        if stream is not None:
            try:
                async for row in stream:
                    seen.add(row.path.virtual)
                    yield row
            finally:
                await close_quietly(stream)
        for scope in absent.values():
            yield MissingPathError(scope)
        if stream is None:
            return
        left = [
            scope for virtual, scope in scopes.items() if virtual not in seen
        ]

        async def missing(scope: PathSpec) -> bool:
            try:
                await self.call("stat", scope.virtual)
            except FileNotFoundError:
                return True
            except Exception as exc:
                logger.debug("%s left to its own read: %s", scope.virtual, exc)
            return False

        found = await bounded_map(
            left, missing, max(1, self.vfs.concurrent_reads)
        )
        for scope, gone in zip(left, found, strict=True):
            if gone:
                yield MissingPathError(scope)

    async def batch_read(
        self,
        paths: list[str],
        limit: int,
        held_bytes: int = 0,
        total: int | None = None,
    ) -> dict[str, bytes]:
        """Read several whole files on this mount, in one request where
        its VFS reads a batch and one file after another otherwise.

        For the dispatcher's read-ahead, once it has walked and followed
        each path; keyed by virtual path, a file left out is read on its
        own later.

        Args:
            paths (list[str]): the files, as virtual paths.
            limit (int): the most bytes worth fetching for one file.
            held_bytes (int): the bytes the batch this read is for
                already holds, which what it builds must fit beside.
            total (int | None): the most bytes the files kept may come
                to together, None for no bound but ``max_memory``.
        """
        scopes = [self._scope(p) for p in paths if self.spells(p)]
        if not scopes:
            return {}
        async with self.use():
            return await self._framed(
                lambda: self._batch_read(scopes, limit, held_bytes, total),
            )

    def batches_write(self) -> bool:
        """Whether a write here may join a batch: the VFS writes one
        (``batch_write``) and the mount's writes carry no condition, as
        a conditional write's version, and a staged landing's, is checked
        file by file."""
        return (
            self.vfs.supports("batch_write")
            and self.write_context() is None
            and not self.lands_conditioned()
        )

    async def batch_write(self, files: list[tuple[str, bytes]]) -> None:
        """Replace several whole files on this mount in one request.

        For the dispatcher, once each write has passed every check of its
        own and joined its caller's batch; the mode is read again for
        each, as ``call`` reads it for one.

        Args:
            files (list[tuple[str, bytes]]): each file's virtual path and
                whole content.
        """
        async with self.use():
            for virtual, _ in files:
                self.require_writable(
                    "write", PathSpec.from_str_path(virtual), ()
                )
            await self._framed(
                lambda: self.vfs.batch_write(
                    [(self._scope(virtual), data) for virtual, data in files]
                ),
            )

    async def _framed(self, work: Callable[[], Awaitable[T]]) -> T:
        """Run one backend call as ``call`` frames its own: as the caller
        on this mount (``_on_mount``), past the host-I/O patch.

        Args:
            work (Callable[[], Awaitable[T]]): starts the call.
        """
        token = bind_caller(self._on_mount(current_caller()))
        try:
            with host_io():
                return await work()
        finally:
            reset_caller(token)

    async def _batch_read(
        self,
        scopes: list[PathSpec],
        limit: int,
        held_bytes: int,
        total: int | None = None,
    ) -> dict[str, bytes]:
        """The VFS's batch read, handed what is at each path and at its
        folder as the stored listings name them, and the bytes the files
        may come to together (``room``: what the workspace's
        ``max_memory`` has left beside ``held_bytes``, and at most
        ``total``), where it takes them; what it answers is kept only as
        far as it fits in what is left once it is done (``_in_room``),
        since the stores may have grown while it read. A VFS with no batch
        read has each file read as its own whole read reads it
        (``_read_each``), no further one started once those kept come to
        ``total`` and none fetched let go for that, and one longer than
        ``limit``, one that does not fit in what ``max_memory`` has left, or
        one that fails is left out. A VFS that
        reads named files together (``read_many``) but has no batch read
        answers them in one request instead. Either way the index is
        observed once.

        Args:
            scopes (list[PathSpec]): the files, keyed below the mount.
            limit (int): the most bytes worth fetching for one file.
            held_bytes (int): the bytes the batch this read is for
                already holds, which what it builds must fit beside.
            total (int | None): the most bytes the files kept may come
                to together, None for no bound but ``max_memory``.
        """
        if total is not None and total <= 0:
            return {}
        if not self.vfs.supports("batch_read"):
            read = await self._read_many_whole(
                scopes, limit, held_bytes, total
            )
            if read is None:
                # Each read stops being started once what was kept reaches
                # ``total``, and a file already fetched is kept rather than
                # read again by its own read; what is kept must still fit in
                # what ``max_memory`` has left once they are done.
                read = await self._read_each(scopes, limit, held_bytes, total)
                if total is not None:
                    read = _in_room(scopes, read, held_bytes)
            await self._observe(
                self.index, [s for s in scopes if s.virtual in read]
            )
            return read
        fn = self.vfs.batch_read
        names, variadic = _parameters(getattr(fn, "__func__", fn))
        kwargs: dict[str, list[FileStat | None] | int | None] = {}
        if variadic or "entries" in names:
            kwargs["entries"] = [
                await self._entry(s, self.index) for s in scopes
            ]
        if variadic or "parents" in names:
            kwargs["parents"] = [
                await self._entry(self._folder(s), self.index) for s in scopes
            ]
        if variadic or "room" in names:
            room = memory_room()
            left = None if room is None else room - held_bytes
            if total is not None:
                left = total if left is None else min(left, total)
            kwargs["room"] = left
        result = _in_room(
            scopes, await fn(scopes, limit, **kwargs), held_bytes, total
        )
        await self._observe(
            self.index, [s for s in scopes if s.virtual in result]
        )
        return result

    async def _read_many_whole(
        self,
        scopes: list[PathSpec],
        limit: int,
        held_bytes: int,
        total: int | None = None,
    ) -> dict[str, bytes] | None:
        """Each file's whole bytes from one ``read_many`` request, by
        virtual path, for a VFS that reads named files together; None
        when it has none or declines. A file it leaves out, reports
        missing, answers past ``limit``, or that does not fit beside the
        files before it (``_in_room``) is left to its own read. Each file
        kept is recorded as its own whole read records it, with the
        version and revision its row carries, so a read cache it warms
        keeps that version and a snapshot pins that revision. With no
        room left it asks the store for nothing.

        Args:
            scopes (list[PathSpec]): the files, keyed below the mount.
            limit (int): the most bytes worth holding for one file.
            held_bytes (int): the bytes the batch already holds.
            total (int | None): the most bytes the files kept may come
                to together, None for no bound but ``max_memory``.
        """
        if not self.vfs.supports("read_many"):
            return None
        room = memory_room()
        budget = (
            limit * len(scopes) if room is None else max(0, room - held_bytes)
        )
        if total is not None:
            budget = min(budget, total)
        if budget <= 0:
            return {}
        timer = start_op()
        rows = await self._read_many(
            {s.virtual: s for s in scopes},
            budget,
            None,
            None,
            budget,
            limit,
            absent={},
        )
        if rows is None:
            return None
        found: dict[str, bytes] = {}
        versions: dict[str, FileStat | None] = {}
        for row in rows:
            if (
                isinstance(row, FileEntry)
                and row.content is not None
                and len(row.content) <= limit
            ):
                found[row.path.virtual] = row.content
                versions[row.path.virtual] = row.stat
        read = _in_room(scopes, found, held_bytes, total)
        for virtual, data in read.items():
            stat = versions[virtual]
            record(
                "read",
                virtual,
                str(self.vfs.name),
                len(data),
                timer,
                fingerprint=stat.fingerprint or None if stat else None,
                revision=stat.revision or None if stat else None,
            )
        return read

    async def _read_each(
        self,
        scopes: list[PathSpec],
        limit: int,
        held_bytes: int,
        total: int | None = None,
    ) -> dict[str, bytes]:
        """Each file's whole bytes as its own whole read answers them, by
        virtual path. A store whose data is not local is asked for up to
        its ``concurrent_reads`` files at once, since each read waits a
        round trip; a local one reads one file after another. The bytes
        built for the batch, those still arriving among them, must fit
        together, and beside what it already holds, in what the
        workspace's ``max_memory`` has left, as one file's must for its own
        read (``_collected``), what a RAM store holds already counted; one
        longer than ``limit`` bytes, one that does not fit, or one whose
        read fails, is left out for its own read to meet: its chunks are
        dropped and the room they took goes back at once, while its source
        is still closing, so a refusal never holds up the other reads. Once
        the files kept come to ``total``, no further read is started; one
        already under way is kept when it lands.

        Args:
            scopes (list[PathSpec]): the files, keyed below the mount.
            limit (int): the most bytes worth holding for one file.
            held_bytes (int): the bytes the batch already holds.
            total (int | None): the bytes past which no further file is
                read, None for no bound but ``max_memory``.
        """
        counted = isinstance(self.vfs, RAMVFS)
        read: dict[str, bytes] = {}
        built = held_bytes
        kept = 0
        pending = iter(scopes)

        async def read_rest() -> None:
            nonlocal built, kept
            for scope in pending:
                if total is not None and kept >= total:
                    return
                parts: list[bytes] = []
                size = 0
                source: AsyncIterator[bytes] | None = None
                try:
                    answer = await self._answer(self.index, scope)
                    found = (
                        await answer if inspect.isawaitable(answer) else answer
                    )
                    if isinstance(found, bytes):
                        if len(found) <= limit:
                            if not counted:
                                check_memory(built + len(found))
                                built += len(found)
                            read[scope.virtual] = found
                            kept += len(found)
                        continue
                    source = _as_stream(found)
                    async for chunk in source:
                        if size + len(chunk) > limit:
                            break
                        check_memory(built + len(chunk))
                        built += len(chunk)
                        size += len(chunk)
                        parts.append(chunk)
                    else:
                        read[scope.virtual] = b"".join(parts)
                        kept += size
                except Exception as exc:
                    logger.debug(
                        "batch read leaves %s to its own read: %s",
                        scope.virtual,
                        exc,
                    )
                finally:
                    if scope.virtual not in read:
                        parts.clear()
                        built -= size
                    if source is not None:
                        await close_quietly(source)

        width = 1 if self.vfs.local else max(1, self.vfs.concurrent_reads)
        await asyncio.gather(
            *(read_rest() for _ in range(min(width, len(scopes))))
        )
        return read

    def live_pipe(self, path: str) -> DevicePipe | None:
        """The live pipe a read of ``path`` takes bytes from, which another
        task is still writing.

        Args:
            path (str): virtual path.
        """
        client = self.vfs.client
        if not isinstance(client, RAMState):
            return None
        key = norm("/" + mount_key(path, self.prefix.rstrip("/")))
        return active_pipe(client, key)

    def holds_live_pipe(self, path: str) -> bool:
        """Whether a live pipe sits at ``path`` or below it.

        Args:
            path (str): virtual path.
        """
        client = self.vfs.client
        if not isinstance(client, RAMState):
            return False
        key = norm("/" + mount_key(path, self.prefix.rstrip("/")))
        return pipe_below(client, key)

    async def _streamed(
        self,
        scope: PathSpec,
        index: IndexCacheStore,
        consume_all: bool,
        check_remaining: Callable[[int], None] | None,
    ) -> AsyncIterator[bytes]:
        """The VFS's read of ``scope`` as a stream, called on the first
        pull and handed the stats it declares.

        Args:
            scope (PathSpec): the file, keyed below the mount.
            index (IndexCacheStore): the mount's index.
            consume_all (bool): the reader intends to drain this stream.
            check_remaining (Callable | None): check the bytes left in a copy.
        """
        source = _as_stream(
            await self._answer(
                index,
                scope,
                consume_all=consume_all,
                check_remaining=check_remaining,
            )
        )
        try:
            async for chunk in source:
                yield chunk
        finally:
            await close_quietly(source)

    def read_stream(
        self,
        path: str,
        *,
        consume_all: bool = False,
        check_remaining: Callable[[int], None] | None = None,
    ) -> AsyncIterator[bytes]:
        """The VFS's streamed read of ``path``, framed for later pulls.

        The backend runs on each pull, after this frame is gone, so every
        pull gets what ``call`` sets up around one call: the caller's
        context (session, recorder), the mount's recording and write
        contexts, its revision pins and the host-I/O bypass. The mount is
        held until the stream ends or is closed. A read that is
        neither a coroutine nor handed stats is called as the stream opens,
        so what it binds (a pipe) is bound before the path can be released.

        Args:
            path (str): virtual path.
            consume_all (bool): the reader intends to drain this stream.
            check_remaining (Callable | None): check the bytes left in a copy.
        """
        if self.retiring:
            raise ebusy(self.prefix)
        scope = PathSpec(
            virtual=path,
            directory=path.rsplit("/", 1)[0] or "/",
            vfs_path=mount_key(path, self.prefix.rstrip("/")),
        )
        self.require_spelled("read", scope, {})
        read = self.vfs.read
        source = (
            self._streamed(scope, self.index, consume_all, check_remaining)
            if _wants(read) or inspect.iscoroutinefunction(read)
            else _as_stream(
                read(
                    scope,
                    **_handed_of(
                        read, self.index, consume_all, check_remaining
                    ),
                )
            )
        )
        caller = self._on_mount(current_caller())
        return cast(
            AsyncIterator[bytes],
            self.activity.hold(
                with_egress(
                    with_caller(
                        with_host_io(
                            self._observe_stream(scope, self.index, source)
                        ),
                        caller,
                    )
                )
            ),
        )
