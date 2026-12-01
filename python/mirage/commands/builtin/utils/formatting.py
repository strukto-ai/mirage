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

import logging
import re
from dataclasses import dataclass, replace
from datetime import datetime, timezone, tzinfo
from stat import filemode

from mirage.commands.builtin.utils import constants
from mirage.commands.builtin.utils.identity import (
    UNKNOWN_NAME,
    Identity,
    group_id,
    group_label,
    group_name,
    owner_id,
    owner_label,
    owner_name,
)
from mirage.commands.builtin.utils.strftime import gnu_strftime
from mirage.types import (
    DEVICE_NUMBERS_KEY,
    LINK_TARGET_KEY,
    FileStat,
    FileType,
    JsonValue,
    LsTimeKind,
)
from mirage.utils.clock import system_now
from mirage.utils.dates import iso_timestamp
from mirage.utils.stat_view import (
    ALL_MODE_BITS,
    BLOCK_UNIT,
    block_count,
    content_size,
    link_count,
    posix_mode,
    size_unknown,
)

logger = logging.getLogger(__name__)

_EPOCH = datetime(1970, 1, 1, tzinfo=timezone.utc)
# The unit ``ls -s`` and its ``total`` line count in when no
# ``--block-size`` names another, GNU's default output block size.
LS_BLOCK = 1024
# The fraction of a second as the stamp spells it.
_FRACTION = re.compile(r"\d\d:\d\d:\d\d\.(\d+)")


@dataclass(frozen=True, slots=True)
class BlockSize:
    """How ``--block-size`` scales the size column.

    Args:
        divisor (int): bytes per printed unit; sizes round up.
        suffix (str): what GNU prints after the count (``K``, ``kB``,
            nothing for a bare number).
        human_base (int | None): 1024 for ``human-readable``, 1000 for
            ``si``, None for a fixed divisor.
    """

    divisor: int = 1
    suffix: str = ""
    human_base: int | None = None


@dataclass(frozen=True, slots=True)
class LsColumns:
    """Which columns an ``ls`` row carries and how its time is spelled.

    Args:
        owner (bool): the owner column; ``-g`` drops it.
        group (bool): the group column; ``-o`` drops it.
        numeric (bool): ``-n``: print the owner and group as ids.
        inode (bool): ``-i``; a VFS has no inode, so the column is ``?``,
            the answer ``stat %i`` already gives.
        blocks (bool): ``-s``: the blocks each entry takes, in the
            ``--block-size`` unit, 1K by default.
        context (bool): ``-Z``; no security context here either, so ``?``
            as GNU prints it on a filesystem without one.
        time_kind (LsTimeKind): which timestamp the time column shows.
        time_style (str): ``locale`` (GNU's default six-month rule),
            ``full-iso``, ``long-iso``, ``iso``, or ``+FORMAT``.
        block_size (BlockSize | None): ``--block-size``, None for bytes.
        zone (tzinfo): the zone the command's ``TZ`` names, which the
            time column reads in; UTC when ``TZ`` is unset.
    """

    owner: bool = True
    group: bool = True
    numeric: bool = False
    author: bool = False
    inode: bool = False
    blocks: bool = False
    context: bool = False
    time_kind: LsTimeKind = LsTimeKind.MTIME
    time_style: str = "locale"
    block_size: BlockSize | None = None
    zone: tzinfo = timezone.utc


DEFAULT_COLUMNS = LsColumns()


def block_size_of(raw: JsonValue) -> BlockSize | None:
    """The size scale mirage-rs answered, checked for its shape.

    Args:
        raw (JsonValue): the ``block_size`` value of the scan.
    """
    if raw is None:
        return None
    if isinstance(raw, dict):
        divisor = raw.get("divisor")
        suffix = raw.get("suffix")
        base = raw.get("human_base")
        if (
            isinstance(divisor, str)
            and isinstance(suffix, str)
            and (base is None or type(base) is int)
        ):
            return BlockSize(int(divisor), suffix, base)
    raise TypeError(f"mirage-rs read block size as {raw!r}")


def scaled_size(n: int, block: BlockSize | None, human: bool) -> str:
    """The size column under ``-h`` or ``--block-size``, bytes otherwise.

    Args:
        n (int): the byte count.
        block (BlockSize | None): the ``--block-size`` scale, if any.
        human (bool): ``-h``, when no block size overrides it.
    """
    if block is None:
        return human_size(n) if human else str(n)
    if block.human_base == 1000:
        return human_scaled(n, 1000, ("", "k", "M", "G", "T", "P", "E"))
    if block.human_base is not None:
        return human_size(n)
    return f"{-(-n // block.divisor)}{block.suffix}"


# What a stat field a VFS cannot know renders as, in `stat -c` and in
# the inode and block columns of `find -ls`.
UNKNOWN_STAT_FIELD = "?"

# FileStat.extra key marking an `ls` row whose stat failed: the listing
# named the entry, so GNU keeps its row, and every fact only a stat
# supplies prints as UNKNOWN_STAT_FIELD. Its type is a directory's when
# the listing slash-marked it, and unknown otherwise.
STAT_FAILED_KEY = "stat_failed"


def human_scaled(n: int, base: int, units: tuple[str, ...]) -> str:
    """The rounding GNU prints sizes with, shared by ``-h`` and ``-H``.

    Three rules, none of which fall out of a plain divide-and-format.
    Below one unit GNU prints the count alone -- ``24``, never ``24B``.
    Above it the value is rounded *up* to the precision shown, so 1025
    bytes is ``1.1K`` rather than ``1.0K``. And the decimal is dropped
    once the scaled value reaches ten, giving ``10K`` rather than
    ``10.0K``. Rounding up can carry past the base (1048575 bytes ceils
    to 1024K, which GNU shows as ``1.0M``), so the unit is re-chosen
    after rounding instead of once up front.

    Args:
        n (int): byte count.
        base (int): 1024 for ``-h``, 1000 for ``-H``.
        units (tuple[str, ...]): suffixes indexed by power; index 0 is
            unused because a sub-unit count carries no suffix at all.

    Returns:
        str: the size as GNU would print it.
    """
    if n < base:
        return str(n)
    i, divisor = 1, base
    while True:
        tenths = -(-n * 10 // divisor)
        if tenths < 100:
            return f"{tenths // 10}.{tenths % 10}{units[i]}"
        whole = -(-n // divisor)
        if whole < base or i == len(units) - 1:
            return f"{whole}{units[i]}"
        i += 1
        divisor *= base


def human_size(n: int) -> str:
    return human_scaled(n, 1024, ("", "K", "M", "G", "T", "P", "E"))


def ls_mode_string(s: FileStat) -> str:
    mode = posix_mode(s)
    if s.mode is not None:
        mode = (mode & ~ALL_MODE_BITS) | (s.mode & ALL_MODE_BITS)
    return filemode(mode)


def _parse_when(modified: str | None) -> datetime | None:
    """A stat timestamp as an aware UTC datetime, None when unreadable.

    Args:
        modified (str | None): the ISO timestamp, None when unknown.
    """
    if not modified:
        return None
    try:
        text = modified.replace("Z", "+00:00")
        return datetime.fromisoformat(text).astimezone(timezone.utc)
    except (ValueError, TypeError):
        return None


def _is_recent(when: float, *, find_rule: bool) -> bool:
    """GNU's "recent" test: within the last half year and not in the
    future for ls, findutils' wider window for ``find -ls``.

    Args:
        when (float): the timestamp as epoch seconds.
        find_rule (bool): findutils' window (old past 180 days, future
            past an hour) rather than ls's.
    """
    now = system_now()
    if find_rule:
        return not (
            now > when + constants.FIND_OLD_SECONDS
            or when > now + constants.FIND_FUTURE_SECONDS
        )
    return now - constants.LS_RECENT_SECONDS < when < now


def _ls_time_string(
    modified: str | None,
    *,
    find_rule: bool = False,
    zone: tzinfo = timezone.utc,
) -> str:
    """The time column: ``Mon DD HH:MM`` for a recent time, ``Mon DD  YYYY``
    for an old or future one, as GNU prints it, on ``zone``'s clock.

    Args:
        modified (str | None): the ISO timestamp, None when unknown.
        find_rule (bool): use findutils' window (old past 180 days,
            future past an hour) rather than ls's (the last half year,
            never the future).
        zone (tzinfo): the zone the command's ``TZ`` names.
    """
    dt = _parse_when(modified)
    if dt is None:
        return constants.EPOCH_LS_TIME
    try:
        dt = dt.astimezone(zone)
    except OverflowError as exc:
        logger.debug("%s does not fit a datetime in %s: %s", dt, zone, exc)
    month = constants.MONTHS[dt.month - 1]
    day = f"{dt.day:>2}"
    if _is_recent(dt.timestamp(), find_rule=find_rule):
        return f"{month} {day} {dt.hour:02d}:{dt.minute:02d}"
    return f"{month} {day}  {dt.year}"


def nanoseconds_of(modified: str | None) -> int:
    """The nanoseconds past the second a timestamp spells, 0 when it
    spells none: a ``datetime`` keeps only microseconds.

    Args:
        modified (str | None): the ISO timestamp.
    """
    match = _FRACTION.search(modified or "")
    return int(match.group(1).ljust(9, "0")[:9]) if match else 0


def full_iso_time(modified: str | None, zone: tzinfo | None = None) -> str:
    """A timestamp in GNU's full-iso layout, ``%Y-%m-%d %H:%M:%S.%N %z``.

    The nine fraction digits are the ones the stamp spells, so both hosts
    print what the backend recorded rather than what their clock type
    keeps (a ``datetime`` stops at microseconds, a JavaScript ``Date`` at
    milliseconds). The whole seconds never pass through a float, which
    would round ``9999-12-31T23:59:59.999999`` into year 10000. The time
    reads in ``zone``, UTC when None (a moment the zone would carry past
    year 9999 stays in UTC), and an unknown time is the epoch, as GNU
    renders a missing file's.

    Args:
        modified (str | None): the ISO timestamp, None when unknown.
        zone (tzinfo | None): the zone the command's ``TZ`` names.
    """
    stamp = _EPOCH
    digits = ""
    if modified and iso_timestamp(modified) is not None:
        stamp = datetime.fromisoformat(modified)
        if stamp.tzinfo is None:
            stamp = stamp.replace(tzinfo=timezone.utc)
        match = _FRACTION.search(modified)
        digits = match.group(1) if match else ""
    whole = stamp.replace(microsecond=0)
    try:
        whole = whole.astimezone(zone or timezone.utc)
    except OverflowError as exc:
        logger.debug(
            "%s does not fit a datetime in %s: %s", modified, zone, exc
        )
    fraction = digits.ljust(9, "0")[:9]
    return gnu_strftime(whole, f"%Y-%m-%d %H:%M:%S.{fraction} %z")


def context_time(modified: str | None, zone: tzinfo | None = None) -> str:
    """A timestamp as a context diff's header gives it, ``%a %b %e %T
    %Y``, read in ``zone`` (UTC when None); an unknown time is the epoch.

    Args:
        modified (str | None): the ISO timestamp, None when unknown.
        zone (tzinfo | None): the zone the command's ``TZ`` names.
    """
    stamp = _EPOCH
    if modified and iso_timestamp(modified) is not None:
        stamp = datetime.fromisoformat(modified)
        if stamp.tzinfo is None:
            stamp = stamp.replace(tzinfo=timezone.utc)
    whole = stamp.replace(microsecond=0)
    try:
        whole = whole.astimezone(zone or timezone.utc)
    except OverflowError as exc:
        logger.debug(
            "%s does not fit a datetime in %s: %s", modified, zone, exc
        )
    return gnu_strftime(whole, "%a %b %e %H:%M:%S %Y")


def styled_time(
    modified: str | None, style: str, zone: tzinfo = timezone.utc
) -> str:
    """The time column under ``--time-style``.

    ``full-iso``, ``long-iso`` and ``iso`` are GNU's three ISO shapes
    (``iso`` pads its year form to the width of its recent form, which
    is where its trailing space comes from); ``+FORMAT`` is a ``date``
    format, and one holding a newline names two, the first for a time
    outside the recent window and the second for one inside it. An
    unknown time renders the epoch, as the default style does. Each
    reads on ``zone``'s clock.

    Args:
        modified (str | None): the ISO timestamp, None when unknown.
        style (str): the style, ``posix-`` prefix already stripped.
        zone (tzinfo): the zone the command's ``TZ`` names.
    """
    if style == "locale":
        return _ls_time_string(modified, zone=zone)
    if style == "full-iso":
        return full_iso_time(modified, zone)
    dt = _parse_when(modified) or _EPOCH
    try:
        dt = dt.astimezone(zone)
    except OverflowError as exc:
        logger.debug("%s does not fit a datetime in %s: %s", dt, zone, exc)
    if style == "long-iso":
        return gnu_strftime(dt, "%Y-%m-%d %H:%M")
    recent = _is_recent(dt.timestamp(), find_rule=False)
    if style == "iso":
        return gnu_strftime(dt, "%m-%d %H:%M" if recent else "%Y-%m-%d ")
    fmt = style[1:]
    old_fmt, sep, recent_fmt = fmt.partition("\n")
    return gnu_strftime(dt, recent_fmt if sep and recent else old_fmt)


def time_of(s: FileStat, kind: LsTimeKind) -> str | None:
    """The timestamp an ``ls`` column shows for one row.

    A backend reports one clock, so the access time falls back to the
    modification time and the status-change time is the modification
    time (a plain write moves both together on POSIX); a birth time is
    something no backend here reports, so it stays unknown.

    Args:
        s (FileStat): the row.
        kind (LsTimeKind): which timestamp was asked for.
    """
    if kind is LsTimeKind.ATIME:
        return s.atime or s.modified
    if kind is LsTimeKind.BIRTH:
        return None
    return s.modified


def ls_name(s: FileStat) -> str:
    """The name column: GNU appends ``-> target`` for a symlink row.

    Args:
        s (FileStat): the row being rendered.
    """
    if s.type != FileType.SYMLINK:
        return s.name
    target = s.extra.get(LINK_TARGET_KEY)
    return f"{s.name} -> {target}" if target else s.name


def _ls_size_and_time(
    s: FileStat,
    human: bool,
    *,
    find_rule: bool = False,
    columns: LsColumns = DEFAULT_COLUMNS,
) -> tuple[str, str]:
    """The size and time columns of one ``ls -l`` row.

    A device row carries its major and minor numbers where GNU puts
    them. An entry with neither a size nor a time (a synthetic
    API-backend directory) shows ``-`` for the time rather than
    inventing the epoch, and so does a time kind no backend reports;
    its size is ``-`` too unless it is a directory, whose size is
    always ``DIR_SIZE``, or a FIFO, whose size is 0.

    Args:
        s (FileStat): the row's stat.
        human (bool): render the size with ``-h`` units.
        find_rule (bool): findutils' recent-time window, for ``-ls``.
        columns (LsColumns): which time to show, how to spell it, and
            the ``--block-size`` scale.
    """
    when_iso = time_of(s, columns.time_kind)
    known_time = columns.time_kind is not LsTimeKind.BIRTH
    dev = s.extra.get(DEVICE_NUMBERS_KEY) if s.extra else None
    if dev:
        when = (
            UNKNOWN_NAME
            if not known_time or when_iso is None
            else _ls_time_string(
                when_iso, find_rule=find_rule, zone=columns.zone
            )
            if find_rule
            else styled_time(when_iso, columns.time_style, columns.zone)
        )
        return f"{dev[0]}, {dev[1]}", when
    size = (
        UNKNOWN_NAME
        if size_unknown(s)
        else scaled_size(content_size(s), columns.block_size, human)
    )
    if not known_time or when_iso is None:
        return size, UNKNOWN_NAME
    if find_rule:
        return size, _ls_time_string(
            when_iso, find_rule=True, zone=columns.zone
        )
    return size, styled_time(when_iso, columns.time_style, columns.zone)


def block_text(
    blocks: int | None, block: BlockSize | None, human: bool
) -> str:
    """A count of 512-byte blocks as ``ls -s`` and its ``total`` line
    print it: in 1K units unless ``--block-size`` names another, rounded
    up, or scaled under ``-h``; ``?`` when unknown.

    Args:
        blocks (int | None): the 512-byte blocks, None when unknown.
        block (BlockSize | None): the ``--block-size`` scale, if any.
        human (bool): ``-h``, when no block size overrides it.
    """
    if blocks is None:
        return UNKNOWN_STAT_FIELD
    n = blocks * BLOCK_UNIT
    if block is None and not human:
        return str(-(-n // LS_BLOCK))
    return scaled_size(n, block, human)


def ls_total(stats: list[FileStat], columns: LsColumns, human: bool) -> str:
    """The ``total`` line over a listed directory's rows: the blocks they
    take, a row whose stat failed counting none; ``?`` when a row's
    blocks are unknown.

    Args:
        stats (list[FileStat]): the rows listed.
        columns (LsColumns): the ``--block-size`` scale.
        human (bool): ``-h``.
    """
    counts = [
        block_count(s) for s in stats if not s.extra.get(STAT_FAILED_KEY)
    ]
    blocks = (
        None if None in counts else sum(n for n in counts if n is not None)
    )
    return f"total {block_text(blocks, columns.block_size, human)}"


def _block_cells(
    stats: list[FileStat], columns: LsColumns, human: bool
) -> list[str]:
    """The ``-s`` column of each row, right-aligned to the widest, ``?``
    for a row whose stat failed.

    Args:
        stats (list[FileStat]): the rows.
        columns (LsColumns): the ``--block-size`` scale.
        human (bool): ``-h``.
    """
    cells = [
        UNKNOWN_STAT_FIELD
        if s.extra.get(STAT_FAILED_KEY)
        else block_text(block_count(s), columns.block_size, human)
        for s in stats
    ]
    width = max((len(cell) for cell in cells), default=1)
    return [cell.rjust(width) for cell in cells]


def ls_prefixes(
    stats: list[FileStat], columns: LsColumns, human: bool, context: bool
) -> list[str]:
    """What ``-i``, ``-s`` and (on a short row) ``-Z`` put in front of
    each row, in that order: ``?`` for the inode and the security
    context, which a VFS has none of, and the blocks the row takes.

    Args:
        stats (list[FileStat]): the rows.
        columns (LsColumns): the requested columns.
        human (bool): ``-h``, which scales the blocks.
        context (bool): whether ``-Z`` leads the row, as on a short one.
    """
    blocks = (
        _block_cells(stats, columns, human)
        if columns.blocks
        else [""] * len(stats)
    )
    inode = f"{UNKNOWN_STAT_FIELD} " if columns.inode else ""
    tail = f"{UNKNOWN_STAT_FIELD} " if context and columns.context else ""
    return [
        inode + (f"{cell} " if columns.blocks else "") + tail
        for cell in blocks
    ]


def format_ls_long(
    stats: list[FileStat],
    *,
    human: bool = False,
    identity: Identity | None = None,
    columns: LsColumns = DEFAULT_COLUMNS,
    names: list[str] | None = None,
) -> list[str]:
    """Render ``ls -l`` rows: mode, links, owner, group, size, time, name.

    The owner is the entry's uid when a backend or the attr overlay
    reports one, else the session's, named through the user database
    and printed as a number where it holds no name (always, under
    ``-n``); the group likewise, each padded to its column's widest
    cell. ``-g`` and ``-o``
    drop a column, ``--author`` adds the owner again after the group,
    ``-i`` leads with the inode column and ``-Z`` puts the context column
    before the size, each ``?``, as a filesystem with none of them prints
    it; ``-s`` leads with the blocks each row takes, after the inode. The
    link and block columns are right-aligned to their widest cell. A row
    whose stat failed prints the type letter the listing gave, then ``?``
    for every stat field, the time right-aligned in its column.

    Args:
        stats (list[FileStat]): the rows to render.
        human (bool): render sizes with ``-h`` units.
        identity (Identity | None): who the session is; None outside a
            workspace, which is root.
        columns (LsColumns): which columns to carry and how to spell the
            time.
        names (list[str] | None): the name column per row when the
            caller decorated it (``--hyperlink``), else the row's own.
    """
    cells = [
        (UNKNOWN_STAT_FIELD, UNKNOWN_STAT_FIELD)
        if s.extra.get(STAT_FAILED_KEY)
        else _ls_size_and_time(s, human, columns=columns)
        for s in stats
    ]
    width = max((len(size) for size, _ in cells), default=1)
    time_width = max((len(when) for _, when in cells), default=1)
    owners = [
        _id_cell(
            s,
            None if columns.numeric else owner_name(s.uid, identity),
            owner_id(s.uid, identity),
        )
        for s in stats
    ]
    groups = [
        _id_cell(
            s,
            None if columns.numeric else group_name(s.gid, identity),
            group_id(s.gid, identity),
        )
        for s in stats
    ]
    owner_width = max((len(text) for text, _ in owners), default=1)
    group_width = max((len(text) for text, _ in groups), default=1)
    links = [
        UNKNOWN_STAT_FIELD
        if s.extra.get(STAT_FAILED_KEY)
        else str(link_count(s))
        for s in stats
    ]
    links_width = max((len(text) for text in links), default=1)
    leads = ls_prefixes(stats, columns, human, context=False)
    out: list[str] = []
    for i, (s, (raw_size, when)) in enumerate(zip(stats, cells)):
        failed = bool(s.extra.get(STAT_FAILED_KEY))
        if failed:
            type_char = (
                "d" if s.type == FileType.DIRECTORY else UNKNOWN_STAT_FIELD
            )
            fields = [type_char + UNKNOWN_STAT_FIELD * 9]
        else:
            fields = [ls_mode_string(s)]
        fields.append(links[i].rjust(links_width))
        if columns.owner:
            fields.append(_pad_id(owners[i], owner_width))
        if columns.group:
            fields.append(_pad_id(groups[i], group_width))
        if columns.author:
            fields.append(_pad_id(owners[i], owner_width))
        if columns.context:
            fields.append(UNKNOWN_STAT_FIELD)
        fields.append(raw_size.rjust(width))
        fields.append(when.rjust(time_width) if failed else when)
        fields.append(names[i] if names is not None else ls_name(s))
        out.append(leads[i] + " ".join(fields))
    return out


def id_text(number: int | str) -> str:
    """An owner or group id as a numeric field prints it: the number, or
    ``?`` for a name the user database cannot resolve to one.

    Args:
        number (int | str): what ``owner_id`` or ``group_id`` answered.
    """
    return str(number) if isinstance(number, int) else UNKNOWN_STAT_FIELD


def _id_cell(
    s: FileStat, name: str | None, number: int | str
) -> tuple[str, bool]:
    """An owner or group cell of a long listing and whether it is a
    number, which GNU aligns right where it aligns a name left.

    Args:
        s (FileStat): the row.
        name (str | None): the name the user database holds, None for
            ``-n`` or an id it holds no name for.
        number (int | str): the id.
    """
    if s.extra.get(STAT_FAILED_KEY):
        return UNKNOWN_STAT_FIELD, False
    if name is None:
        return id_text(number), isinstance(number, int)
    return name, False


def _pad_id(cell: tuple[str, bool], width: int) -> str:
    """An owner or group cell padded to its column's width.

    Args:
        cell (tuple[str, bool]): the text and whether it is a number.
        width (int): the column's width.
    """
    text, number = cell
    return text.rjust(width) if number else text.ljust(width)


def escape_find_name(text: str) -> str:
    """Spell a name the way ``find -ls`` prints it.

    findutils escapes a name so one row stays one line and its fields
    stay in place: a backslash, a space and a double quote take a
    backslash, the C escapes stand for their control characters, and
    every other control character and every byte outside ASCII is an
    octal escape (``\\303\\274`` for ``ü``, as GNU prints it in the C
    locale). ``-print`` is untouched; only the listing is a table.

    Args:
        text (str): the name or link target as it is.
    """
    out: list[str] = []
    for ch in text:
        escaped = constants.FIND_LS_ESCAPES.get(ch)
        if escaped is not None:
            out.append(escaped)
        elif " " < ch < "\x7f":
            out.append(ch)
        else:
            out.append("".join(f"\\{byte:03o}" for byte in ch.encode()))
    return "".join(out)


def _find_ls_name(s: FileStat) -> str:
    """The name column of a ``find -ls`` row, escaped, with the link
    target escaped the same way.

    Args:
        s (FileStat): the row, named as find printed it.
    """
    name = escape_find_name(s.name)
    if s.type != FileType.SYMLINK:
        return name
    target = s.extra.get(LINK_TARGET_KEY)
    return f"{name} -> {escape_find_name(target)}" if target else name


def format_find_ls(
    s: FileStat, identity: Identity | None, zone: tzinfo = timezone.utc
) -> str:
    """Render one ``find -ls`` row in findutils' own layout.

    GNU's ``find -ls`` row is not ``ls -l``: it leads with the inode and
    the allocated 1K blocks, then fixes every column's width (inode 9,
    blocks 6, links 3, owner and group 8 left-aligned, size 8) instead
    of fitting them to the listing, so a consumer can count fields.
    The inode column carries ``?``, the answer ``stat %i`` already
    gives: a VFS has no inode, and a number invented for one would read
    as a fact. The blocks are ``%k``'s, the links ``%n``'s.
    The remaining columns are the ``ls -l`` ones, from the same
    helpers, so the two listings cannot disagree about a row; only the
    name is spelled differently, escaped (``escape_find_name``) so the
    row stays one line of fixed fields.

    Args:
        s (FileStat): the row, named as find printed it.
        identity (Identity | None): who the session is; None outside a
            workspace, which is root.
        zone (tzinfo): the zone the command's ``TZ`` names, which the
            time column reads in.
    """
    size, when = _ls_size_and_time(
        s, False, find_rule=True, columns=replace(DEFAULT_COLUMNS, zone=zone)
    )
    who = owner_label(s.uid, identity)
    grp = group_label(s.gid, identity)
    blocks = block_text(block_count(s), None, False)
    return (
        f"{UNKNOWN_STAT_FIELD:>9} {blocks:>6} "
        f"{ls_mode_string(s)} {link_count(s):>3} {who:<8} {grp:<8} "
        f"{size:>8} {when} {_find_ls_name(s)}"
    )
