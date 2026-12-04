import logging
from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from functools import partial

from mirage.commands.builtin.constants import (
    FILE_HEADER_BYTES,
    FILE_TAIL_BYTES,
    MIME_BROKEN_SYMLINK,
    MIME_SYMLINK,
)
from mirage.commands.builtin.file_sniff import (
    describe_file,
    format_file_result,
)
from mirage.commands.builtin.utils.links import (
    links_of,
    mounts_of,
    stdin_link,
)
from mirage.commands.builtin.utils.operands import (
    normalized_read,
    operand_stat,
)
from mirage.commands.builtin.utils.output import format_records
from mirage.commands.builtin.utils.paths import vfs_stat_path
from mirage.commands.builtin.utils.stream import (
    attached_stat,
    is_stdin,
    resolve_source,
)
from mirage.commands.config import Context
from mirage.commands.spec import SPECS
from mirage.commands.spec.flag_view import FlagView
from mirage.commands.spec.types import FlagValue
from mirage.errors.constants import FS_ERRORS
from mirage.errors.fs import fs_strerror, walk_refusal
from mirage.io.async_line_iterator import AsyncLineIterator
from mirage.io.cooperative import read_prefix
from mirage.io.types import ByteSource, IOResult, materialize
from mirage.types import (
    DEVICE_NUMBERS_KEY,
    LINK_TARGET_KEY,
    FileStat,
    FileType,
    Follow,
    LineFacts,
    PathSpec,
    PolymorphicReadFn,
    ReadStreamFn,
    StatFn,
)
from mirage.utils.path import CycleError
from mirage.view.types import LinkView

_logger = logging.getLogger(__name__)

# The name GNU file gives standard input: the link it opens.
_STDIN_FILE = "/dev/stdin"


# GNU `file -i` reports a symlink by its inode type, never by whatever
# the target would have sniffed as.
async def _link_description(path: PathSpec, links: LinkView) -> str | None:
    """How ``file`` describes a symlink operand, or None if it is not one.

    GNU names the target verbatim as it was stored, and calls the link
    broken when the target does not resolve to anything. A cycle counts
    as broken: nothing is reachable through it either.

    Args:
        path (PathSpec): the operand being described.
        links (LinkView): the namespace's symlink facts.
    """
    row = links.stat_at(path.virtual)
    if row is None:
        return None
    target = row.extra.get(LINK_TARGET_KEY, "")
    try:
        resolved = links.resolve(path.virtual)
    except CycleError:
        return f"broken symbolic link to {target}"
    if not await links.exists(resolved):
        return f"broken symbolic link to {target}"
    return f"symbolic link to {target}"


def _special_description(s: FileStat, mime: bool) -> str | None:
    """How ``file`` describes a file it must not read, in libmagic's words:
    a character device, or a FIFO, whose read would drain it (``fifo
    (named pipe)``); None for any other file.

    Args:
        s (FileStat): the operand's stat.
        mime (bool): -i, the MIME spelling.
    """
    if s.type == FileType.FIFO:
        return "inode/fifo; charset=binary" if mime else "fifo (named pipe)"
    if s.type != FileType.CHAR_DEVICE:
        return None
    if mime:
        return "inode/chardevice; charset=binary"
    dev = s.extra.get(DEVICE_NUMBERS_KEY) if s.extra else None
    return (
        f"character special ({dev[0]}/{dev[1]})"
        if dev
        else "character special"
    )


async def _header(
    stream: PolymorphicReadFn,
    read_range: ReadStreamFn | None,
    path: PathSpec,
) -> bytes:
    """The first bytes of a file, the most ``file`` sniffs: one ranged
    read where the mount has one, else the stream, closed once they
    are in.

    Args:
        stream (PolymorphicReadFn): bound reader, ``stream(path)``.
        read_range (Callable | None): bound byte-window reader.
        path (PathSpec): the file.
    """
    if read_range is not None:
        return await materialize(
            read_range(path, offset=0, size=FILE_HEADER_BYTES)
        )
    return await read_prefix(normalized_read(stream)(path), FILE_HEADER_BYTES)


async def _tail(
    read_range: ReadStreamFn | None, path: PathSpec, size: int | None
) -> bytes | None:
    """The last bytes of a file longer than ``FILE_HEADER_BYTES``, where a
    gzip member keeps its length; None for a shorter file, or a mount
    with no ranged read.

    Args:
        read_range (Callable | None): bound byte-window reader.
        path (PathSpec): the file.
        size (int | None): its length.
    """
    if read_range is None or size is None or size <= FILE_HEADER_BYTES:
        return None
    try:
        return await materialize(
            read_range(
                path, offset=size - FILE_TAIL_BYTES, size=FILE_TAIL_BYTES
            )
        )
    except FS_ERRORS as exc:
        _logger.debug("file: may not read the end of %s: %s", path, exc)
        return None


def facts(fl: FlagView, operands: Sequence[str | PathSpec]) -> LineFacts:
    """A file line describes a link itself unless the last of ``-L`` and
    ``-h`` is ``-L`` (file 5.46).

    Args:
        fl (FlagView): spec-validated view over the raw flag kwargs.
        operands (Sequence[str | PathSpec]): the line's operands.
    """
    return LineFacts(
        follows=(
            Follow.LAST
            if fl.typed_order("dereference", "no_dereference")[-1:]
            == ["dereference"]
            else Follow.NONE
        )
    )


# What GNU `file` says, `-i` or not, of a non-empty file it may not
# open; an empty one is `empty`, since it is never opened, but under -s.
NO_READ_PERMISSION = "regular file, no read permission"
EMPTY = "empty"


@dataclass(frozen=True, slots=True)
class FileFlags:
    """What ``file`` was asked to say and how to lay it out.

    Args:
        brief (bool): -b, no name column.
        mime (str): which part of a MIME answer it gives: ``""`` for a
            description, ``"both"`` (-i, or both of the next two),
            ``"type"`` (--mime-type) or ``"encoding"`` (--mime-encoding).
        pad (bool): names padded to the longest, unless -N.
        separator (str): -F, what follows a name.
        print0 (bool): -0, a NUL after each name.
        error_exit (bool): -E, a file it cannot stat is an error that
            fails the run, not a line of output.
        follow (bool): -L, the last of -L and -h, follows a link operand.
        special (bool): -s, a device is read as a file is.
    """

    brief: bool = False
    mime: str = ""
    pad: bool = True
    separator: str = ":"
    print0: bool = False
    error_exit: bool = False
    follow: bool = False
    special: bool = False


def parse_flags(flags: Mapping[str, FlagValue]) -> FileFlags:
    fl = FlagView(flags, spec=SPECS["file"])
    kind, charset = fl.as_bool("mime_type"), fl.as_bool("mime_encoding")
    mime = (
        "both"
        if fl.as_bool("mime") or (kind and charset)
        else "type"
        if kind
        else "encoding"
        if charset
        else ""
    )
    return FileFlags(
        brief=fl.as_bool("brief"),
        mime=mime,
        pad=not fl.as_bool("no_pad"),
        separator=fl.as_str("separator", ":"),
        print0=fl.as_bool("print0"),
        error_exit=fl.as_bool("E"),
        follow=fl.typed_order("dereference", "no_dereference")[-1:]
        == ["dereference"],
        special=fl.as_bool("special_files"),
    )


def _mime_part(desc: str, part: str) -> str:
    """The part of a MIME answer ``part`` asks for: the type or the
    charset, or the whole of it.

    Args:
        desc (str): ``type; charset=name``, as -i says it.
        part (str): ``"type"``, ``"encoding"``, or anything for all.
    """
    kind, found, charset = desc.partition("; charset=")
    if not found:
        return desc
    return kind if part == "type" else charset if part == "encoding" else desc


async def _stdin_header(reader: AsyncLineIterator) -> bytes:
    """Standard input's first bytes, as many as ``file`` sniffs, the rest
    left to a later ``-``.

    Args:
        reader (AsyncLineIterator): standard input's one cursor.
    """
    parts: list[bytes] = []
    got = 0
    while got < FILE_HEADER_BYTES:
        chunk = await reader.read_chunk()
        if chunk is None:
            break
        keep = chunk[: FILE_HEADER_BYTES - got]
        if len(keep) < len(chunk):
            reader.unread(chunk[len(keep) :])
        parts.append(keep)
        got += len(keep)
    return b"".join(parts)


def file_lines(
    rows: list[tuple[str, str]], flags: FileFlags, width: int | None = None
) -> list[str]:
    """Each operand's line: its name, the separator, padding to the
    longest operand as typed, then what it is; under -b what it is alone,
    as for an empty name.

    Args:
        rows (list[tuple[str, str]]): each operand's name and description.
        flags (FileFlags): the layout asked for.
        width (int | None): the longest operand as typed, which ``-``
            is though it shows as ``/dev/stdin``; None for the longest
            name shown.
    """
    if width is None:
        width = max((len(name) for name, _ in rows), default=0)
    lines: list[str] = []
    for name, desc in rows:
        if flags.brief or not name:
            lines.append(desc)
            continue
        pad = " " * (width - len(name)) if flags.pad else ""
        nul = "\0" if flags.print0 else ""
        lines.append(f"{name}{nul}{flags.separator}{pad} {desc}")
    return lines


async def file_generic(
    paths: list[PathSpec],
    texts: list[str],
    ctx: Context,
    stream: PolymorphicReadFn,
    stat_fn: StatFn,
    read_range: ReadStreamFn | None = None,
) -> tuple[ByteSource | None, IOResult]:
    parsed = parse_flags(ctx.flags)
    i = bool(parsed.mime)
    links = links_of(ctx)
    stat_operand = partial(
        operand_stat,
        stat_fn=stat_fn,
        stat_path=vfs_stat_path(ctx.vfs),
        mounts=mounts_of(ctx),
        links=links,
    )
    if not paths:
        return None, IOResult(exit_code=1, stderr=b"file: missing operand\n")
    io = IOResult()
    rows: list[tuple[str, str]] = []

    def said(p: PathSpec, result: FileType | str, mime: bool) -> None:
        desc = format_file_result(p.raw_path, result, True, mime)
        rows.append((p.raw_path, _mime_part(desc, parsed.mime)))

    stdin = AsyncLineIterator(resolve_source(ctx.stdin))
    for p in paths:
        if p.raw_path == "-":
            # GNU reads standard input, whatever is attached, and names
            # it by the link it opens; one it cannot read fails the run.
            try:
                header = await _stdin_header(stdin)
            except FS_ERRORS as exc:
                io.exit_code = 1
                reason = fs_strerror(exc) or str(exc)
                rows.append(
                    (
                        _STDIN_FILE,
                        f"ERROR: cannot read `{_STDIN_FILE}' ({reason})",
                    )
                )
                continue
            desc = describe_file(header, None, None, i)
            rows.append((_STDIN_FILE, _mime_part(desc, parsed.mime)))
            continue
        attached = is_stdin(p, dash=False)
        standing = stdin_link(p, ctx.stdin) if attached else None
        if standing is not None and not parsed.follow:
            # /dev/stdin is Linux's link to the descriptor's own entry,
            # and that entry a link to what the descriptor has open.
            target = standing.extra.get(LINK_TARGET_KEY)
            said(
                p,
                MIME_SYMLINK if i else f"symbolic link to {target}",
                False,
            )
            continue
        if links is not None:
            described = await _link_description(p, links)
            if described is not None:
                link_mime = (
                    MIME_BROKEN_SYMLINK
                    if described.startswith("broken ")
                    else MIME_SYMLINK
                )
                said(p, link_mime if i else described, False)
                continue
        try:
            if p.walk_error is not None:
                raise walk_refusal(p)
            s = await attached_stat(stat_operand, ctx.stdin, p)
        except FS_ERRORS as exc:
            # GNU says what it cannot open as that file's line and goes on;
            # -E makes it an error that fails the run.
            reason = fs_strerror(exc) or str(exc)
            if parsed.error_exit:
                io.exit_code = 1
                rows.append(
                    (
                        p.raw_path,
                        f"ERROR: cannot stat `{p.raw_path}' ({reason})",
                    )
                )
            else:
                rows.append(
                    (p.raw_path, f"cannot open `{p.raw_path}' ({reason})")
                )
            continue
        if s.type == FileType.DIRECTORY:
            said(p, FileType.DIRECTORY, i)
            continue
        if s.type == FileType.SYMLINK:
            # A link its store reports is never followed, so its target
            # is as unreachable as a broken link's.
            target = s.extra.get(LINK_TARGET_KEY, "")
            said(
                p,
                MIME_BROKEN_SYMLINK
                if i
                else f"broken symbolic link to {target}",
                False,
            )
            continue
        if parsed.special and s.type == FileType.FIFO:
            # file 5.46 reads no FIFO, and has no reason to name.
            io.exit_code = 1
            rows.append((p.raw_path, "ERROR: (null)"))
            continue
        special = None if parsed.special else _special_description(s, i)
        if special is not None:
            said(p, special, False)
            continue
        if s.size == 0 and not parsed.special:
            said(p, EMPTY, i)
            continue
        try:
            header = (
                await _stdin_header(stdin)
                if attached
                else await _header(stream, read_range, p)
            )
        except PermissionError as exc:
            _logger.debug("file: may not read %s: %s", p.virtual, exc)
            said(p, NO_READ_PERMISSION, False)
            continue
        except Exception as exc:
            _logger.debug(
                "file: failed to read header for %s: %s", p.virtual, exc
            )
            header = b""
        if not header and not parsed.special:
            said(p, EMPTY, i)
            continue
        tail = None if attached else await _tail(read_range, p, s.size)
        desc = describe_file(header, s.size, tail, i)
        rows.append((p.raw_path, _mime_part(desc, parsed.mime)))
    width = max((len(p.raw_path) for p in paths), default=0)
    return format_records(file_lines(rows, parsed, width)), io
