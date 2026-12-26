import json
from collections.abc import Awaitable, Callable, Mapping, Sequence
from dataclasses import dataclass
from datetime import datetime, timezone
from functools import partial
from typing import cast

from mirage.commands.builtin.utils.formatting import (
    id_text,
    ls_mode_string,
    nanoseconds_of,
)
from mirage.commands.builtin.utils.identity import (
    UNKNOWN_ID_NAME,
    Identity,
    group_id,
    group_name,
    identity_of,
    owner_id,
    owner_name,
)
from mirage.commands.builtin.utils.links import (
    links_of,
    mounts_of,
    stdin_link,
)
from mirage.commands.builtin.utils.operands import (
    at_offsets,
    each_operand,
    operand_stat,
)
from mirage.commands.builtin.utils.paths import vfs_stat_path
from mirage.commands.builtin.utils.stream import is_stdin, stdin_fstat
from mirage.commands.config import Context
from mirage.commands.spec import SPECS
from mirage.commands.spec.flag_view import FlagView
from mirage.commands.spec.types import FlagValue
from mirage.commands.spec.usage import (
    missing_operand_error,
    word_refusal_error,
)
from mirage.commands.spec.word_choice import WordMatch, match_word
from mirage.errors.constants import FS_ERRORS
from mirage.errors.fs import enoent, fs_strerror
from mirage.errors.render import fs_error_line
from mirage.io.errors import MemoryExhausted
from mirage.io.memory import memory_room
from mirage.io.types import ByteSource, CommandOutput, IOResult
from mirage.rs.errors import StreamRefusal
from mirage.rs.stream import OpenStream, open_stream
from mirage.runtime.types import DispatchFn
from mirage.shell.bytes import byte_view, encode_text, from_byte_view
from mirage.types import (
    DEVICE_NUMBERS_KEY,
    LINK_TARGET_KEY,
    CapacityResult,
    CapacityState,
    FileStat,
    FileType,
    Follow,
    JsonValue,
    LineFacts,
    PathSpec,
    StatFn,
)
from mirage.utils.quote import shell_quote_always
from mirage.utils.stat_view import (
    block_count,
    content_size,
    is_char_device,
    link_count,
    posix_mode,
    size_unknown,
)
from mirage.view.types import LinkView, MountView, StatPath

# GNU's terse layouts (-t), in their directives.
_TERSE = "%n %s %b %f %u %g %D %i %h %t %T %X %Y %Z %W %o"
_TERSE_FS = "%n %i %l %t %s %S %b %f %a %c %d"

# GNU's file-system report (coreutils 9.7 stat -f), in its directives.
_FS_LAYOUT = (
    '  File: "%n"\n'
    "    ID: %-8i Namelen: %-7l Type: %T\n"
    "Block size: %-10s Fundamental block size: %S\n"
    "Blocks: Total: %-10b Free: %-10f Available: %a\n"
    "Inodes: Total: %-10c Free: %d"
)

_FS_STDIN = (
    "using '-' to denote standard input does not work in file system mode"
)

# What -f reports outside a workspace: nothing is known about the file
# system that holds a path.
_NO_FILE_SYSTEM = ("-", CapacityResult(state=CapacityState.UNKNOWN))

_EXHAUSTED = str(MemoryExhausted())
_BATCH_CHARS = 16384

StatfsFn = Callable[[PathSpec], Awaitable[tuple[str, CapacityResult]]]


@dataclass(frozen=True, slots=True)
class _FormatNeeds:
    """Which metadata groups and diagnostic paths a compiled format uses.

    Args:
        warnings (bool): whether the format emits ``--printf`` escape warnings.
        times (bool): whether the format references any timestamp directive.
        mode (bool): whether the format references ``%a``, ``%A``, or ``%f``.
        identity (bool): whether the format references ``%u/%U/%g/%G``.
        device (bool): whether the format references device or rdev fields.
        link (bool): whether the format references ``%N`` or default layout.
    """

    warnings: bool
    times: bool
    mode: bool
    identity: bool
    device: bool
    link: bool


def _stat_stamp(value: str | None) -> list[JsonValue] | None:
    """Parse an ISO timestamp into exact UTC ``[epoch_secs, nanos]`` or None.

    Args:
        value (str | None): backend ISO timestamp; a naive one is UTC.
    """
    if not value:
        return None
    try:
        when = datetime.fromisoformat(value)
    except ValueError:
        return None
    if when.tzinfo is None:
        when = when.replace(tzinfo=timezone.utc)
    delta = when.replace(microsecond=0) - datetime(
        1970, 1, 1, tzinfo=timezone.utc
    )
    return [delta.days * 86400 + delta.seconds, nanoseconds_of(value)]


def _file_kind(s: FileStat) -> str:
    """Map a ``FileStat``'s type onto the shared formatter's kind enum.

    Args:
        s (FileStat): the resolved stat.
    """
    if s.type == FileType.DIRECTORY:
        return "directory"
    if s.type == FileType.SYMLINK:
        return "symlink"
    if is_char_device(s):
        return "char_device"
    if s.type == FileType.FIFO:
        return "fifo"
    return "file"


def _file_record(
    s: FileStat,
    name: str,
    identity: Identity | None,
    needs: _FormatNeeds,
) -> dict[str, JsonValue]:
    """Build the resolved file metadata payload for one operand.

    Args:
        s (FileStat): the resolved stat.
        name (str): the operand as typed.
        identity (Identity | None): session owner and group defaults.
        needs (_FormatNeeds): metadata groups requested by the format.
    """
    record: dict[str, JsonValue] = {
        "name": byte_view(name),
        "kind": _file_kind(s),
        "size": None if size_unknown(s) else content_size(s),
        "blocks": block_count(s),
        "nlink": link_count(s),
    }
    if needs.link and s.type == FileType.SYMLINK:
        target = s.extra.get(LINK_TARGET_KEY)
        if target:
            record["link_target"] = byte_view(str(target))
    if needs.mode:
        record["posix_mode"] = posix_mode(s)
        record["mode_str"] = ls_mode_string(s)
    if needs.identity:
        record["uid"] = byte_view(id_text(owner_id(s.uid, identity)))
        record["owner"] = byte_view(
            owner_name(s.uid, identity) or UNKNOWN_ID_NAME
        )
        record["gid"] = byte_view(id_text(group_id(s.gid, identity)))
        record["group"] = byte_view(
            group_name(s.gid, identity) or UNKNOWN_ID_NAME
        )
    if needs.times:
        record["atime"] = _stat_stamp(s.atime or s.modified)
        record["mtime"] = _stat_stamp(s.modified)
        record["ctime"] = _stat_stamp(s.ctime)
        record["birthtime"] = _stat_stamp(s.birthtime)
    if needs.device:
        record["dev"] = s.dev
        dev = s.extra.get(DEVICE_NUMBERS_KEY) if s.extra else None
        if (
            isinstance(dev, (list, tuple))
            and len(dev) == 2
            and isinstance(dev[0], int)
            and isinstance(dev[1], int)
        ):
            record["rdev"] = [dev[0], dev[1]]
    return record


def _count_text(value: int | None) -> str | None:
    """Format an optional capacity integer as a decimal string.

    Args:
        value (int | None): the capacity count.
    """
    return None if value is None else str(int(value))


def _fs_record(
    name: str, kind: str, cap: CapacityResult
) -> dict[str, JsonValue]:
    """Build the resolved filesystem metadata payload for one operand.

    Args:
        name (str): the operand as typed.
        kind (str): the mount's VFS name.
        cap (CapacityResult): the mount's capacity.
    """
    quota = cap.state == CapacityState.QUOTA
    record: dict[str, JsonValue] = {
        "name": byte_view(name),
        "kind": byte_view(kind),
        "quota": quota,
    }
    if quota:
        record["total"] = _count_text(cap.total)
        record["used"] = _count_text(cap.used)
        record["available"] = _count_text(cap.available)
        record["inodes"] = _count_text(cap.inodes)
        record["inodes_used"] = _count_text(cap.inodes_used)
    return record


class _StatBatch:
    """Streams bounded NDJSON batches through the shared Rust ``stat`` formatter.

    Args:
        fmt (str | None): format string, or None for the default file layout.
        printf (bool): ``--printf`` mode (escapes enabled, no trailing newline).
        file_system (bool): ``-f`` filesystem mode.
    """

    def __init__(
        self, fmt: str | None, printf: bool, file_system: bool
    ) -> None:
        self._fmt = fmt
        self._printf = printf
        self._file_system = file_system
        self._stream: OpenStream | None = None
        self._needs: _FormatNeeds | None = None
        self._pending: list[str] = []
        self._pending_chars = 0
        self._chunks: list[bytes] = []
        self._notes: list[tuple[int, bytes]] = []
        self._offset = 0
        self._emitted = 0
        self._failed = False

    def ensure_open(self) -> _FormatNeeds:
        if self._needs is None:
            self._stream = open_stream(
                "stat",
                {
                    "format": None
                    if self._fmt is None
                    else byte_view(self._fmt),
                    "printf": self._printf,
                    "file_system": self._file_system,
                    "memory_room": memory_room(),
                },
            )
            meta = json.loads(self._stream.metadata())["needs"]
            self._needs = _FormatNeeds(
                warnings=bool(meta["warnings"]),
                times=bool(meta["times"]),
                mode=bool(meta["mode"]),
                identity=bool(meta["identity"]),
                device=bool(meta["device"]),
                link=bool(meta["link"]),
            )
        return self._needs

    def flush(self) -> None:
        if not self._pending:
            return
        assert self._stream is not None and self._needs is not None
        payload = "".join(self._pending).encode()
        self._pending.clear()
        self._pending_chars = 0
        try:
            rendered = self._stream.feed(payload)
        except StreamRefusal as exc:
            if exc.message == _EXHAUSTED:
                raise MemoryExhausted() from exc
            raise
        if self._needs.warnings:
            for local_at, msg in json.loads(self._stream.metadata())[
                "warnings"
            ]:
                self._notes.append(
                    (self._offset + int(local_at), from_byte_view(str(msg)))
                )
        self._chunks.append(rendered)
        self._offset += len(rendered)

    def add(self, record: Mapping[str, JsonValue]) -> None:
        line = json.dumps(record, separators=(",", ":")) + "\n"
        if self._pending and self._pending_chars + len(line) > _BATCH_CHARS:
            self.flush()
        self._pending.append(line)
        self._pending_chars += len(line)
        self._emitted += 1
        if self._pending_chars >= _BATCH_CHARS:
            self.flush()

    def fail(self, line: bytes) -> None:
        self.flush()
        self._notes.append((self._offset, line))
        self._failed = True

    def finish(self) -> CommandOutput:
        self.flush()
        return _noted(self._chunks, self._emitted, self._notes, self._failed)

    def close(self) -> None:
        if self._stream is not None:
            self._stream.close()
            self._stream = None


def _noted(
    chunks: list[bytes],
    emitted: int,
    notes: list[tuple[int, bytes]],
    failed: bool,
) -> CommandOutput:
    """The reports as output, each stderr line at its exact byte offset.

    Args:
        chunks (list[bytes]): rendered bytes for each succeeded operand.
        emitted (int): number of succeeded operand records rendered.
        notes (list[tuple[int, bytes]]): each stderr line and its byte offset.
        failed (bool): whether an operand failed.
    """
    io = IOResult(exit_code=1 if failed else 0)
    if emitted == 0:
        io.stderr = b"".join(line for _, line in notes) or None
        return None, io
    return at_offsets(b"".join(chunks), notes, io), io


async def _dispatched_statfs(
    dispatch: DispatchFn, path: PathSpec
) -> tuple[str, CapacityResult]:
    """statfs through the dispatcher.

    Args:
        dispatch (DispatchFn): the workspace op dispatcher.
        path (PathSpec): the operand.
    """
    result, _ = await dispatch("statfs", path)
    return cast(tuple[str, CapacityResult], result)


async def _file_systems(
    paths: list[PathSpec],
    fmt: str,
    probe: Callable[[PathSpec], Awaitable[FileStat]],
    statfs: StatfsFn | None,
    printf: bool = False,
) -> CommandOutput:
    """Report the file system each operand is on, GNU ``stat -f``.

    The operand stat settles that a path exists first, so a missing one
    fails in the words a plain stat would find for it.

    Args:
        paths (list[PathSpec]): operands.
        fmt (str): the format, in the file-system directives.
        probe (Callable[[PathSpec], Awaitable[FileStat]]): the operand
            stat.
        statfs (StatfsFn | None): the type name and capacity of a path's
            mount; None outside a workspace.
        printf (bool): ``--printf`` mode (escapes enabled, no trailing newline).
    """

    async def found(
        p: PathSpec,
    ) -> tuple[str, CapacityResult] | Exception | None:
        if p.raw_path == "-":
            return None
        try:
            await probe(p)
            return await statfs(p) if statfs is not None else _NO_FILE_SYSTEM
        except FS_ERRORS as exc:
            return exc.with_traceback(None)

    # The operands are asked about together, OPERAND_CONCURRENCY at once,
    # and reported in operand order.
    answers = await each_operand(paths, found)
    batch = _StatBatch(fmt, printf, True)
    try:
        for p, answer in zip(paths, answers, strict=True):
            if answer is None:
                batch.fail(encode_text(f"stat: {_FS_STDIN}\n"))
                continue
            if isinstance(answer, Exception):
                strerror = fs_strerror(answer)
                batch.fail(
                    encode_text(
                        "stat: cannot read file system information for "
                        f"{shell_quote_always(p.raw_path)}"
                        f"{f': {strerror}' if strerror is not None else ''}\n"
                    )
                )
                continue
            batch.ensure_open()
            kind, cap = answer
            batch.add(_fs_record(p.raw_path, kind, cap))
        return batch.finish()
    finally:
        batch.close()


async def stat(
    paths: list[PathSpec],
    *,
    stat_fn: Callable[..., Awaitable[FileStat]],
    c: str | None = None,
    f: bool = False,
    L: bool = False,
    printf: bool = False,
    terse: bool = False,
    links: LinkView | None = None,
    stat_path: StatPath | None = None,
    mounts: MountView | None = None,
    identity: Identity | None = None,
    statfs: StatfsFn | None = None,
    stdin: ByteSource | None = None,
) -> CommandOutput:
    """Report file status, GNU stat semantics.

    An operand ``-`` reports what standard input is attached to, as
    fstat answers it, and so does ``/dev/stdin`` (or ``/dev/fd/0``)
    under -L, which follows the link to it.

    Args:
        paths (list[PathSpec]): operands to stat.
        stat_fn (Callable): backend stat for a resolved path.
        c (str | None): output format string.
        f (bool): report the file system each operand is on instead.
        L (bool): dereference symlinks instead of reporting the link.
        printf (bool): ``c`` came from ``--printf``: its backslash
            escapes are read and no newline follows a report.
        terse (bool): ``-t``, the one-line layout, when no format is
            given.
        links (LinkView | None): the namespace's symlink facts;
            absent when the workspace holds no links.
        stat_path (StatPath | None): dispatcher-backed stat of one path,
            which is what answers a directory that exists only because
            mounts sit under it.
        mounts (MountView | None): the mount boundaries, so a mount root
            reports its own name rather than the backend's name for its
            root.
        identity (Identity | None): who the session is: the owner and
            group of an entry that reports none of its own, and the user
            database ``%U`` and ``%G`` name ids from; None outside a
            workspace, which is root.
        statfs (StatfsFn | None): the type name and capacity of the
            mount holding a path, for -f; None outside a workspace.
        stdin (ByteSource | None): standard input, which ``-`` reports.
    """
    if not paths:
        raise missing_operand_error("stat", None)
    if c is None and terse:
        c = _TERSE_FS if f else _TERSE
    if f:
        probe = partial(
            operand_stat,
            stat_fn=stat_fn,
            stat_path=stat_path,
            mounts=mounts,
            links=links,
        )
        return await _file_systems(
            paths, _FS_LAYOUT if c is None else c, probe, statfs, printf
        )

    async def found(p: PathSpec) -> FileStat | Exception:
        try:
            if p.raw_path == "-" or (L and is_stdin(p, dash=False)):
                return await stdin_fstat(stdin)
            # GNU stat lstats: a symlink operand reports the link itself,
            # not its target, unless -L asks to dereference. A link has no
            # backend inode, so the namespace is the only authority for it.
            linked = (
                None
                if L
                else stdin_link(p, stdin)
                or (links.stat_at(p.virtual) if links is not None else None)
            )
            if linked is not None:
                return linked
            return await operand_stat(
                p,
                stat_fn=stat_fn,
                stat_path=stat_path,
                mounts=mounts,
                links=links,
                follow=L,
            )
        except FS_ERRORS as exc:
            return exc.with_traceback(None)

    # The operands are stat'ed together, OPERAND_CONCURRENCY at once, and
    # reported in operand order.
    stats = await each_operand(paths, found)
    batch = _StatBatch(c, printf, False)
    try:
        for p, s in zip(paths, stats, strict=True):
            if isinstance(s, Exception):
                # GNU stat keeps reporting the remaining operands, exit 1.
                if p.raw_path == "-":
                    line = (
                        f"stat: cannot stat standard input: {fs_strerror(s)}\n"
                    )
                elif L and is_stdin(p, dash=False):
                    line = fs_error_line("stat", p, enoent(p))
                else:
                    line = fs_error_line("stat", p, s)
                batch.fail(encode_text(line))
                continue
            needs = batch.ensure_open()
            batch.add(_file_record(s, p.raw_path, identity, needs))
        return batch.finish()
    finally:
        batch.close()


def facts(fl: FlagView, operands: Sequence[str | PathSpec]) -> LineFacts:
    """A stat line reports a link itself unless ``-L``.

    Args:
        fl (FlagView): spec-validated view over the raw flag kwargs.
        operands (Sequence[str | PathSpec]): the line's operands.
    """
    return LineFacts(
        follows=Follow.LAST if fl.as_bool("dereference") else Follow.NONE
    )


__all__ = ["facts", "stat"]


CACHED_WORDS = ("default", "never", "always")


@dataclass(frozen=True, slots=True)
class StatFlags:
    format: str | None = None
    file_system: bool = False
    deref: bool = False
    printf: bool = False
    terse: bool = False


def parse_flags(flags: Mapping[str, FlagValue]) -> StatFlags:
    fl = FlagView(flags, spec=SPECS["stat"])
    # The later of -c and --printf sets the format, and either one
    # overrides -t.
    formats = fl.typed_order("format", "printf")
    last = formats[-1] if formats else None
    return StatFlags(
        format=None if last is None else fl.as_str(last),
        file_system=fl.as_bool("file_system"),
        deref=fl.as_bool("dereference"),
        printf=last == "printf",
        terse=fl.as_bool("terse"),
    )


async def stat_generic(
    paths: list[PathSpec],
    ctx: Context,
    stat_fn: StatFn,
    read_many: Callable[..., Awaitable[None]] | None = None,
) -> CommandOutput:
    """Run stat over resolved operands, GNU semantics; mirrors
    statGeneric. Several operands ask for their stats together.

    Args:
        paths (list[PathSpec]): Glob-resolved operands.
        ctx (Context): Flags and namespace facts from the dispatcher.
        stat_fn (StatFn): Bound stat called as ``stat_fn(path)``.
        read_many (Callable | None): offers the operands' stats together
            (``first_lines=0``) before each is stat'ed.
    """
    cached = FlagView(ctx.flags, spec=SPECS["stat"]).as_str("cached")
    if cached is not None:
        match = match_word(cached, CACHED_WORDS)
        if not isinstance(match, WordMatch):
            raise word_refusal_error(
                "stat", "--cached", cached, CACHED_WORDS, None, match.kind
            )
    parsed = parse_flags(ctx.flags)
    if read_many is not None and not parsed.file_system and len(paths) > 1:
        await read_many(paths, first_lines=0)
    statfs = (
        partial(_dispatched_statfs, ctx.vfs.dispatch)
        if ctx.vfs is not None
        else None
    )
    return await stat(
        paths,
        stat_fn=stat_fn,
        c=parsed.format,
        f=parsed.file_system,
        L=parsed.deref,
        printf=parsed.printf,
        terse=parsed.terse,
        links=links_of(ctx),
        stat_path=vfs_stat_path(ctx.vfs),
        mounts=mounts_of(ctx),
        identity=identity_of(ctx),
        statfs=statfs,
        stdin=ctx.stdin,
    )
