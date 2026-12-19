from collections.abc import Awaitable, Callable, Mapping, Sequence
from dataclasses import dataclass
from functools import partial
from itertools import groupby
from typing import cast

from mirage.commands.builtin.constants import OPERAND_CONCURRENCY
from mirage.commands.builtin.utils.formatting import (
    full_iso_time,
    id_text,
    ls_mode_string,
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
from mirage.commands.builtin.utils.operands import at_offsets, operand_stat
from mirage.commands.builtin.utils.output import format_records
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
from mirage.concurrency.limiter import bounded_map
from mirage.errors.constants import FS_ERRORS
from mirage.errors.fs import enoent, fs_strerror
from mirage.errors.render import fs_error_line
from mirage.io.errors import MemoryExhausted
from mirage.io.memory import check_memory
from mirage.io.types import ByteSource, IOResult
from mirage.runtime.types import DispatchFn
from mirage.shell.bytes import byte_char, decode_text, encode_text
from mirage.types import (
    DEVICE_NUMBERS_KEY,
    LINK_TARGET_KEY,
    CapacityResult,
    CapacityState,
    FileStat,
    FileType,
    Follow,
    LineFacts,
    PathSpec,
    StatFn,
)
from mirage.utils.dates import iso_timestamp, iso_to_epoch
from mirage.utils.quote import (
    DQ_BLOCKERS,
    LEADING_SPECIAL,
    NAMED_ESCAPES,
    shell_quote_always,
)
from mirage.utils.stat_view import (
    ALL_MODE_BITS,
    BLKSIZE,
    BLOCK_UNIT,
    block_count,
    content_size,
    device_rdev,
    is_char_device,
    link_count,
    posix_mode,
    size_unknown,
)
from mirage.view.types import LinkView, MountView, StatPath

_STR_DIRECTIVES = frozenset("nNFUG")
# The ids, which a precision pads to that many digits, as printf pads
# an unsigned integer.
_ID_DIRECTIVES = frozenset("ug")

# The directives GNU knows (coreutils 9.7). It prints any other as a bare
# '?', which no width pads; one it knows that a VFS cannot answer is
# padded like the value it stands for.
_KNOWN = frozenset("aAbBCdDfFgGhimnNorRstTuUwWxXyYzZ%") | {
    "Hd",
    "Ld",
    "Hr",
    "Lr",
}

# The placeholders for a value that is not known, which a 0 flag pads
# with spaces rather than zeros.
_PLACEHOLDERS = frozenset({"-", "?"})
# The widest field printf takes, INT_MAX: past it a directive prints
# nothing, as GNU stat does.
_FIELD_MAX = 2147483647
# The longest field either host builds, V8's longest string: a longer one
# is "memory exhausted" on both, whatever the workspace's max_memory.
_FIELD_ROOM = (1 << 29) - 24

_FORMAT_FLAGS = frozenset("'-+ #0I")

# The conversions %H and %L split into a device's major and minor; in
# file-system mode they are no prefix at all.
_DEVICE_HALVES = "dr"

# GNU's file-system report (coreutils 9.7 stat -f), in its directives.
# What -t prints, as stat's own --help states it: one line of the fields
# a script splits on blanks.
_TERSE = "%n %s %b %f %u %g %D %i %h %t %T %X %Y %Z %W %o"
_TERSE_FS = "%n %i %l %t %s %S %b %f %a %c %d"

# The escapes --printf reads, each the byte it stands for.
_ESCAPES = {
    "a": 7,
    "b": 8,
    "e": 27,
    "f": 12,
    "n": 10,
    "r": 13,
    "t": 9,
    "v": 11,
    '"': 34,
    "\\": 92,
}
_HEX = "0123456789abcdefABCDEF"
_OCTAL = "01234567"

_FS_LAYOUT = (
    '  File: "%n"\n'
    "    ID: %-8i Namelen: %-7l Type: %T\n"
    "Block size: %-10s Fundamental block size: %S\n"
    "Blocks: Total: %-10b Free: %-10f Available: %a\n"
    "Inodes: Total: %-10c Free: %d"
)

# A mount reports its capacity in bytes; -f counts it in 1K blocks, the
# unit df reports in.
_FS_BLOCK = 1024

_FS_STRINGS = frozenset("nT")

_FS_KNOWN = frozenset("abcdfilnsStT%")

_FS_COUNTS = frozenset("abcdf")

_FS_STDIN = (
    "using '-' to denote standard input does not work in file system mode"
)

# What -f reports outside a workspace: nothing is known about the file
# system that holds a path.
_NO_FILE_SYSTEM = ("-", CapacityResult(state=CapacityState.UNKNOWN))

StatfsFn = Callable[[PathSpec], Awaitable[tuple[str, CapacityResult]]]

_ASCII_DIGITS = frozenset("0123456789")

_TYPE_LABELS = {
    FileType.DIRECTORY: "directory",
    FileType.SYMLINK: "symbolic link",
    FileType.CHAR_DEVICE: "character special file",
    FileType.FILE: "regular file",
    FileType.FIFO: "fifo",
}


@dataclass(frozen=True, slots=True)
class _FormatDirective:
    """One parsed ``%[flags][width][.precision]conversion`` directive.

    Args:
        end (int): index just past the directive in the format string.
        flags (str): any of ``# 0 + -``.
        width (str): minimum field width (digits) or empty.
        precision (str | None): precision digits, or None when absent.
        spec (str): the conversion char, H/L-prefixed for device major/minor.
    """

    end: int
    flags: str
    width: str
    precision: str | None
    spec: str


def _type_label(s: FileStat) -> str:
    label = (
        _TYPE_LABELS.get(s.type, "regular file") if s.type else "regular file"
    )
    if label == "regular file" and s.size == 0:
        return "regular empty file"
    return label


def _effective_mode(s: FileStat) -> int:
    return posix_mode(s) & ALL_MODE_BITS


def _epoch(iso: str | None) -> str:
    if not iso:
        return "0"
    try:
        return str(iso_to_epoch(iso))
    except (ValueError, TypeError):
        return "0"


def _needs_escape(char: str) -> bool:
    """Whether GNU spells a character as a ``$'..'`` escape: a control
    character, or any byte past ASCII, as the C locale prints it.

    Args:
        char (str): the character to test.
    """
    return char < " " or char >= "\x7f"


def _escape_char(char: str) -> str:
    """Spell one character the way bash's ``$'..'`` does, a character
    past ASCII as the octal escape of each of its UTF-8 bytes.

    Args:
        char (str): the character to escape.
    """
    named = NAMED_ESCAPES.get(char)
    if named is not None:
        return f"\\{named}"
    raw = char.encode("utf-8", "surrogateescape")
    return "".join(f"\\{byte:03o}" for byte in raw)


def _double_quotable(name: str) -> bool:
    """Whether a name holding an apostrophe still fits in double quotes.

    GNU only reaches for them when nothing else in the name would stay
    live inside them, so ``a'b`` renders as ``"a'b"`` but ``a'b$c`` does
    not. ``#`` and ``~`` count as special only away from the front.

    Args:
        name (str): the name to test.
    """
    for index, char in enumerate(name):
        if _needs_escape(char):
            return False
        if char in DQ_BLOCKERS and not (
            index == 0 and char in LEADING_SPECIAL
        ):
            return False
    return True


def _single_quoted(name: str) -> str:
    """Render single-quoted runs spliced with ``$'..'`` escape segments.

    Args:
        name (str): the name to quote.
    """
    parts: list[str] = []
    for index, (escaped, chars) in enumerate(groupby(name, _needs_escape)):
        run = "".join(chars)
        if not escaped:
            parts.append("'" + run.replace("'", "'\\''") + "'")
            continue
        # A leading escape keeps the empty quotes GNU emits; a trailing
        # one does not.
        if index == 0:
            parts.append("''")
        parts.append("$'" + "".join(_escape_char(c) for c in run) + "'")
    return "".join(parts) if parts else "''"


def _quote_name(name: str) -> str:
    """Shell-safe quoting for %N, mirroring GNU's default.

    Single quotes are the rule, with each apostrophe escaped as
    ``'\\''`` and every unprintable character lifted into a ``$'..'``
    segment. A name whose only awkward character is an apostrophe reads
    better in double quotes, and GNU renders that one case that way.

    Args:
        name (str): the file name to quote.
    """
    if "'" in name and _double_quotable(name):
        return f'"{name}"'
    return _single_quoted(name)


def _apply_flags(
    value: str, flags: str, width: str, precision: str | None, text: bool
) -> str:
    """Apply GNU printf flags/width/precision to a rendered directive,
    counting bytes as printf does.

    Args:
        value (str): the raw directive value.
        flags (str): any of ``' - + space # 0 I``.
        width (str): minimum field width (digits) or empty.
        precision (str | None): precision digits, or None when absent.
        text (bool): the directive prints a string, which a precision
            cuts short.
    """
    raw = encode_text(value)
    if precision is not None and text:
        raw = raw[: _field_number(precision)]
    pad = _field_number(width) - len(raw)
    if pad > 0:
        _check_field(len(raw) + pad)
        if "-" in flags:
            raw += b" " * pad
        elif "0" in flags and value not in _PLACEHOLDERS:
            raw = b"0" * pad + raw
        else:
            raw = b" " * pad + raw
    return decode_text(raw)


def _past_field_max(digits: str | None) -> bool:
    """Whether a width or precision is past :data:`_FIELD_MAX`.

    Args:
        digits (str | None): the width or precision as written.
    """
    significant = (digits or "").lstrip("0")
    return len(significant) > len(str(_FIELD_MAX)) or (
        _field_number(significant) > _FIELD_MAX
    )


def _check_field(size: int) -> None:
    """Refuse a field too long to build: past the workspace's memory
    budget or :data:`_FIELD_ROOM`.

    Args:
        size (int): the field's bytes once padded.

    Raises:
        MemoryExhausted: the field does not fit.
    """
    check_memory(size)
    if size > _FIELD_ROOM:
        raise MemoryExhausted()


def _field_number(digits: str | None) -> int:
    """A width or precision as a number, leading zeros and all; empty is
    0, as printf reads a bare ``.``.

    Args:
        digits (str | None): the width or precision as written, no
            longer than :data:`_FIELD_MAX` once its zeros are gone.
    """
    return int((digits or "").lstrip("0") or "0")


def _directive_value(
    spec: str, s: FileStat, name: str, identity: Identity | None
) -> str:
    if spec == "%":
        return "%"
    if spec == "n":
        return name
    if spec == "s":
        return "-" if size_unknown(s) else str(content_size(s))
    if spec == "F":
        return _type_label(s)
    if spec == "a":
        return format(_effective_mode(s), "o")
    if spec == "A":
        return ls_mode_string(s)
    if spec == "f":
        return format(posix_mode(s), "x")
    if spec == "u":
        return id_text(owner_id(s.uid, identity))
    if spec == "U":
        return owner_name(s.uid, identity) or UNKNOWN_ID_NAME
    if spec == "g":
        return id_text(group_id(s.gid, identity))
    if spec == "G":
        return group_name(s.gid, identity) or UNKNOWN_ID_NAME
    if spec == "x":
        return _stat_time(s.atime or s.modified)
    if spec == "X":
        return _epoch(s.atime or s.modified)
    if spec == "y":
        return _stat_time(s.modified)
    if spec == "Y":
        return _epoch(s.modified)
    if spec == "z":
        return _stat_time(s.ctime)
    if spec == "Z":
        return _epoch(s.ctime)
    if spec == "w":
        return _stat_time(s.birthtime)
    if spec == "W":
        return _epoch(s.birthtime)
    if spec == "B":
        return str(BLOCK_UNIT)
    if spec == "b":
        blocks = block_count(s)
        return "?" if blocks is None else str(blocks)
    if spec == "o":
        return str(BLKSIZE)
    if spec == "h":
        return str(link_count(s))
    if spec == "d":
        return "?" if s.dev is None else str(s.dev)
    if spec == "D":
        return "?" if s.dev is None else f"{s.dev:x}"
    dev = s.extra.get(DEVICE_NUMBERS_KEY) if s.extra else None
    if spec == "t":
        # rdev major in hex; a non-device has none, so 0 like GNU.
        return f"{dev[0]:x}" if dev else "0"
    if spec == "T":
        return f"{dev[1]:x}" if dev else "0"
    if spec in ("r", "R"):
        rdev = device_rdev(s)
        return str(rdev) if spec == "r" else f"{rdev:x}"
    if len(spec) == 2 and spec[0] in "HL":
        # %Hr/%Lr are rdev major/minor in decimal; %Hd/%Ld are the device
        # the file resides on: its mount's.
        half = 0 if spec[0] == "H" else 1
        if spec[1] in "rR":
            return str(dev[half]) if dev else "0"
        return "?" if s.dev is None else str(_device_halves(s.dev)[half])
    return "?"


def _device_halves(dev: int) -> tuple[int, int]:
    """A device number's major and minor, split as glibc's ``major(3)``
    and ``minor(3)`` split a ``dev_t``.

    Args:
        dev (int): the device number.
    """
    major = ((dev >> 8) & 0xFFF) | ((dev >> 32) & 0xFFFFF000)
    minor = (dev & 0xFF) | ((dev >> 12) & 0xFFFFFF00)
    return major, minor


def _name_parts(s: FileStat, name: str, quoted: bool) -> list[str]:
    """The fields ``%N`` renders: the name, plus a symlink's target.

    Args:
        s (FileStat): the stat being rendered.
        name (str): the operand as it was typed.
        quoted (bool): shell-quote each field. GNU only does so for a bare
            ``%N``; any flag, width or precision drops the quotes.
    """
    parts = [name]
    if s.type == FileType.SYMLINK:
        target = s.extra.get(LINK_TARGET_KEY)
        if target:
            parts.append(str(target))
    return [_quote_name(p) for p in parts] if quoted else parts


def _render_directive(
    d: _FormatDirective, s: FileStat, name: str, identity: Identity | None
) -> str:
    """Render one directive with its flags, width and precision applied.

    Args:
        d (_FormatDirective): the parsed directive.
        s (FileStat): the stat being rendered.
        name (str): the operand as it was typed.
        identity (Identity | None): who the session is, for %U and %G
            on an entry that reports no owner of its own.
    """
    if d.spec not in _KNOWN:
        return "?"
    if _past_field_max(d.width) or _past_field_max(d.precision):
        return ""
    if d.spec == "N":
        # GNU formats the name and a symlink's target as two separate
        # fields, so a width pads each one rather than the joined line.
        bare = not d.flags and not d.width and d.precision is None
        return " -> ".join(
            _apply_flags(part, d.flags, d.width, d.precision, True)
            for part in _name_parts(s, name, bare)
        )
    value = _directive_value(d.spec, s, name, identity)
    if "#" in d.flags and d.spec == "a" and not value.startswith("0"):
        value = "0" + value
    flags = d.flags
    if (
        d.spec in _ID_DIRECTIVES
        and d.precision is not None
        and value.isdigit()
    ):
        digits = _field_number(d.precision)
        _check_field(digits)
        value = "" if value == "0" and not digits else value.zfill(digits)
        flags = flags.replace("0", "")
    return _apply_flags(
        value, flags, d.width, d.precision, d.spec in _STR_DIRECTIVES
    )


def _fs_blocks(nbytes: int | None) -> str:
    """A byte count as 1K blocks, rounded up like df, or '-' unknown.

    Args:
        nbytes (int | None): the byte count.
    """
    return "-" if nbytes is None else str(-(-nbytes // _FS_BLOCK))


def _fs_value(spec: str, kind: str, cap: CapacityResult, name: str) -> str:
    """One file-system directive's value.

    A mount has no file system ID, name limit, type number or transfer
    size, so those print '?'. Its counts print '-' unless it reports a
    quota, as df shows them.

    Args:
        spec (str): the conversion character.
        kind (str): the mount's VFS name, df's Type.
        cap (CapacityResult): the mount's capacity.
        name (str): the operand as it was typed.
    """
    if spec == "%":
        return "%"
    if spec == "n":
        return name
    if spec == "T":
        return kind
    if spec == "S":
        return str(_FS_BLOCK)
    if spec not in _FS_COUNTS:
        return "?"
    if cap.state != CapacityState.QUOTA:
        return "-"
    if spec == "b":
        return _fs_blocks(cap.total)
    if spec == "a":
        return _fs_blocks(cap.available)
    if spec == "f":
        if cap.total is None or cap.used is None:
            return "-"
        return _fs_blocks(cap.total - cap.used)
    if spec == "c":
        return "-" if cap.inodes is None else str(cap.inodes)
    if cap.inodes is None or cap.inodes_used is None:
        return "-"
    return str(cap.inodes - cap.inodes_used)


def _render_fs_directive(
    d: _FormatDirective, kind: str, cap: CapacityResult, name: str
) -> str:
    """Render one file-system directive with its flags applied.

    Args:
        d (_FormatDirective): the parsed directive.
        kind (str): the mount's VFS name.
        cap (CapacityResult): the mount's capacity.
        name (str): the operand as it was typed.
    """
    if d.spec not in _FS_KNOWN:
        return "?"
    return _apply_flags(
        _fs_value(d.spec, kind, cap, name),
        d.flags,
        d.width,
        d.precision,
        d.spec in _FS_STRINGS,
    )


def _parse_format_directive(
    fmt: str, start: int, halves: str
) -> _FormatDirective | None:
    """Scan one GNU printf-style directive starting at a ``%``.

    Walks flags, width and precision with an explicit cursor so a long run
    of flag/width characters that never reaches a conversion char costs
    linear time instead of backtracking (CodeQL #247). Any character
    converts, and one GNU does not know prints '?'.

    Args:
        fmt (str): the whole format string.
        start (int): index of the leading ``%``.
        halves (str): the conversions an ``H`` or ``L`` prefix takes.
    """
    end = len(fmt)
    cursor = start + 1
    flags_start = cursor
    while cursor < end and fmt[cursor] in _FORMAT_FLAGS:
        cursor += 1
    flags = fmt[flags_start:cursor]

    width_start = cursor
    while cursor < end and fmt[cursor] in _ASCII_DIGITS:
        cursor += 1
    width = fmt[width_start:cursor]

    precision: str | None = None
    if cursor < end and fmt[cursor] == ".":
        cursor += 1
        precision_start = cursor
        while cursor < end and fmt[cursor] in _ASCII_DIGITS:
            cursor += 1
        precision = fmt[precision_start:cursor]

    if cursor >= end:
        return None
    spec = fmt[cursor]
    cursor += 1
    if spec in ("H", "L") and cursor < end and fmt[cursor] in halves:
        spec += fmt[cursor]
        cursor += 1
    return _FormatDirective(
        end=cursor, flags=flags, width=width, precision=precision, spec=spec
    )


def _escape(fmt: str, start: int, warnings: list[str]) -> tuple[str, int]:
    """The text one ``--printf`` backslash escape stands for.

    Up to three octal digits or two hex digits after ``x`` give a byte;
    the named escapes give theirs; any other character is printed as it
    is, with a warning, as is a backslash that ends the format.

    Args:
        fmt (str): the format string.
        start (int): the index of the backslash.
        warnings (list[str]): where a warning line is added.

    Returns:
        tuple[str, int]: the text, and the index after the escape.
    """
    cursor = start + 1
    if cursor == len(fmt):
        warnings.append("stat: warning: backslash at end of format\n")
        return "\\", cursor
    char = fmt[cursor]
    if char in _OCTAL:
        end = cursor
        while end < len(fmt) and end - cursor < 3 and fmt[end] in _OCTAL:
            end += 1
        return byte_char(int(fmt[cursor:end], 8)), end
    if char == "x" and cursor + 1 < len(fmt) and fmt[cursor + 1] in _HEX:
        end = cursor + 1
        while end < len(fmt) and end - cursor < 3 and fmt[end] in _HEX:
            end += 1
        return byte_char(int(fmt[cursor + 1 : end], 16)), end
    if char in _ESCAPES:
        return chr(_ESCAPES[char]), cursor + 1
    warnings.append(f"stat: warning: unrecognized escape '\\{char}'\n")
    return char, cursor + 1


def _format(
    fmt: str,
    halves: str,
    render: Callable[[_FormatDirective], str],
    warnings: list[tuple[int, str]] | None = None,
) -> str:
    """Expand a format string, each directive through ``render``.

    Args:
        fmt (str): the format string.
        halves (str): the conversions an ``H`` or ``L`` prefix takes.
        render (Callable[[_FormatDirective], str]): one directive's text.
        warnings (list[tuple[int, str]] | None): ``--printf``'s, which
            reads the backslash escapes and adds each warning here with
            where in the report it was said; None reads a backslash as
            itself.
    """
    parts: list[str] = []
    length = 0

    def put(text: str) -> None:
        nonlocal length
        parts.append(text)
        length += len(text)

    cursor = 0
    while cursor < len(fmt):
        start = fmt.find("%", cursor)
        if warnings is not None:
            slash = fmt.find("\\", cursor)
            if slash != -1 and (start == -1 or slash < start):
                put(fmt[cursor:slash])
                said: list[str] = []
                text, cursor = _escape(fmt, slash, said)
                warnings.extend((length, line) for line in said)
                put(text)
                continue
        if start == -1:
            put(fmt[cursor:])
            break
        put(fmt[cursor:start])
        directive = _parse_format_directive(fmt, start, halves)
        if directive is None:
            put("%")
            cursor = start + 1
            continue
        put(render(directive))
        cursor = directive.end
    return "".join(parts)


def _format_stat(
    fmt: str,
    s: FileStat,
    name: str,
    identity: Identity | None,
    warnings: list[tuple[int, str]] | None = None,
) -> str:
    return _format(
        fmt,
        _DEVICE_HALVES,
        partial(_render_directive, s=s, name=name, identity=identity),
        warnings,
    )


def _stat_time(value: str | None) -> str:
    """A known timestamp in GNU's layout, in UTC, or '-' when unknown.

    Args:
        value (str | None): backend ISO timestamp; a naive one is UTC.
    """
    if iso_timestamp(value) is None:
        return "-"
    return full_iso_time(value)


def _render_stat(s: FileStat, name: str, identity: Identity | None) -> str:
    """GNU coreutils 9.7's default layout, with unknown fields marked.

    A VFS has rendered bytes, modes, logical owners and its mount's
    device, and the blocks, IO block size and link count ``%b``, ``%o``
    and ``%h`` print, but no inode: that prints '?'. An absent size or
    time prints '-'. Each
    time is the one its directive prints (``%x %y %z %w``),
    the name is unquoted as GNU's default prints it, and times are UTC.

    Args:
        s (FileStat): the backend and namespace stat.
        name (str): operand spelling.
        identity (Identity | None): session owner and group defaults.
    """
    size = _directive_value("s", s, name, identity)
    uid = id_text(owner_id(s.uid, identity))
    gid = id_text(group_id(s.gid, identity))
    owner = owner_name(s.uid, identity) or UNKNOWN_ID_NAME
    group = group_name(s.gid, identity) or UNKNOWN_ID_NAME
    count = _directive_value("h", s, name, identity)
    links = f"Links: {count}"
    if is_char_device(s):
        major = _directive_value("Hr", s, name, identity)
        minor = _directive_value("Lr", s, name, identity)
        links = f"Links: {count:<5} Device type: {major},{minor}"
    blocks = _directive_value("b", s, name, identity)
    io_block = _directive_value("o", s, name, identity)
    shown = " -> ".join(_name_parts(s, name, False))
    device = "?" if s.dev is None else "{},{}".format(*_device_halves(s.dev))
    return (
        f"  File: {shown}\n"
        f"  Size: {size:<10}\tBlocks: {blocks:<10} "
        f"IO Block: {io_block:<6} {_type_label(s)}\n"
        f"Device: {device}\tInode: {'?':<10}  {links}\n"
        f"Access: ({_effective_mode(s):04o}/{ls_mode_string(s)})  "
        f"Uid: ({uid:>5}/{owner:>8})   Gid: ({gid:>5}/{group:>8})\n"
        f"Access: {_stat_time(s.atime or s.modified)}\n"
        f"Modify: {_stat_time(s.modified)}\n"
        f"Change: {_stat_time(s.ctime)}\n"
        f" Birth: {_stat_time(s.birthtime)}"
    )


def _render_one(
    s: FileStat,
    name: str,
    fmt: str | None,
    identity: Identity | None,
    warnings: list[tuple[int, str]] | None = None,
) -> str:
    """One operand's report: the ``-c`` format when given, else GNU's
    default layout.

    Args:
        s (FileStat): the backend and namespace stat.
        name (str): operand spelling.
        fmt (str | None): the ``-c`` format, or None for the default.
        identity (Identity | None): session owner and group defaults.
        warnings (list[tuple[int, str]] | None): ``--printf``'s escape
            warnings, each with where in the report it was said.
    """
    if fmt is not None:
        return _format_stat(fmt, s, name, identity, warnings)
    return _render_stat(s, name, identity)


def _records(lines: list[str], printf: bool) -> bytes:
    """The reports as output: one per line, or as ``--printf`` wrote them.

    Args:
        lines (list[str]): one report per operand.
        printf (bool): ``--printf``, which adds no newline of its own.
    """
    if printf:
        return encode_text("".join(lines))
    return format_records(lines)


def _report(
    lines: list[str],
    notes: list[tuple[int, int, bytes]],
    line: str,
    warnings: list[tuple[int, str]] | None,
) -> None:
    """Add one report, each warning it raised noted where in it it was
    said (GNU prints ``/f`` before a ``\\q`` warning and ``q`` after
    it), leaving the warnings empty.

    Args:
        lines (list[str]): the reports so far.
        notes (list[tuple[int, int, bytes]]): each stderr line with the
            report it goes in and the offset in that report.
        line (str): the report.
        warnings (list[tuple[int, str]] | None): ``--printf``'s escape
            warnings, each with where in the report it was said.
    """
    for at, text in warnings or ():
        notes.append((len(lines), at, encode_text(text)))
    if warnings:
        warnings.clear()
    lines.append(line)


def _noted(
    lines: list[str],
    notes: list[tuple[int, int, bytes]],
    printf: bool,
    failed: bool,
) -> tuple[ByteSource | None, IOResult]:
    """The reports as output, each stderr line where it was said.

    Args:
        lines (list[str]): one report per operand that printed.
        notes (list[tuple[int, int, bytes]]): each stderr line with the
            report it goes before or in and the offset in that report.
        printf (bool): ``--printf``, which adds no newline of its own.
        failed (bool): whether an operand failed.
    """
    io = IOResult(exit_code=1 if failed else 0)
    if not lines:
        io.stderr = b"".join(line for _, _, line in notes) or None
        return None, io
    starts = [0]
    for line in lines:
        starts.append(starts[-1] + len(_records([line], printf)))
    placed = [
        (
            starts[row]
            + (len(encode_text(lines[row][:at])) if row < len(lines) else 0),
            text,
        )
        for row, at, text in notes
    ]
    return at_offsets(_records(lines, printf), placed, io), io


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
    warnings: list[tuple[int, str]] | None = None,
) -> tuple[ByteSource | None, IOResult]:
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
        warnings (list[tuple[int, str]] | None): ``--printf``'s escape
            warnings, or None for ``-c``.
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

    lines: list[str] = []
    notes: list[tuple[int, int, bytes]] = []
    failed = False
    # The operands are asked about together, OPERAND_CONCURRENCY at once,
    # and reported in operand order.
    answers = await bounded_map(paths, found, OPERAND_CONCURRENCY)
    for p, answer in zip(paths, answers, strict=True):
        if answer is None:
            notes.append((len(lines), 0, encode_text(f"stat: {_FS_STDIN}\n")))
            failed = True
            continue
        if isinstance(answer, Exception):
            strerror = fs_strerror(answer)
            notes.append(
                (
                    len(lines),
                    0,
                    encode_text(
                        "stat: cannot read file system information for "
                        f"{shell_quote_always(p.raw_path)}"
                        f"{f': {strerror}' if strerror is not None else ''}\n"
                    ),
                )
            )
            failed = True
            continue
        kind, cap = answer
        render = partial(
            _render_fs_directive, kind=kind, cap=cap, name=p.raw_path
        )
        _report(lines, notes, _format(fmt, "", render, warnings), warnings)
    return _noted(lines, notes, warnings is not None, failed)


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
) -> tuple[ByteSource | None, IOResult]:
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
    warnings: list[tuple[int, str]] | None = [] if printf else None
    if f:
        probe = partial(
            operand_stat,
            stat_fn=stat_fn,
            stat_path=stat_path,
            mounts=mounts,
            links=links,
        )
        return await _file_systems(
            paths, _FS_LAYOUT if c is None else c, probe, statfs, warnings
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

    lines: list[str] = []
    notes: list[tuple[int, int, bytes]] = []
    failed = False
    # The operands are stat'ed together, OPERAND_CONCURRENCY at once, and
    # reported in operand order.
    stats = await bounded_map(paths, found, OPERAND_CONCURRENCY)
    for p, s in zip(paths, stats, strict=True):
        if isinstance(s, Exception):
            # GNU stat keeps reporting the remaining operands, exit 1.
            if p.raw_path == "-":
                line = f"stat: cannot stat standard input: {fs_strerror(s)}\n"
            elif L and is_stdin(p, dash=False):
                line = fs_error_line("stat", p, enoent(p))
            else:
                line = fs_error_line("stat", p, s)
            notes.append((len(lines), 0, encode_text(line)))
            failed = True
            continue
        _report(
            lines,
            notes,
            _render_one(s, p.raw_path, c, identity, warnings),
            warnings,
        )
    return _noted(lines, notes, printf, failed)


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
    texts: list[str],
    ctx: Context,
    stat_fn: StatFn,
    read_many: Callable[..., Awaitable[None]] | None = None,
) -> tuple[ByteSource | None, IOResult]:
    """Run stat over resolved operands, GNU semantics; mirrors
    statGeneric. Several operands ask for their stats together.

    Args:
        paths (list[PathSpec]): Glob-resolved operands.
        texts (list[str]): Non-path words, unused by stat.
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
