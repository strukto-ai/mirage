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

import hashlib
from collections.abc import Iterable
from os.path import commonprefix
from struct import Struct
from struct import error as StructError
from typing import NamedTuple

from dulwich.index import (
    EXTENDED_FLAG_INTEND_TO_ADD,
    EXTENDED_FLAG_SKIP_WORKTREE,
    FLAG_EXTENDED,
    FLAG_NAMEMASK,
    FLAG_STAGEMASK,
    FLAG_STAGESHIFT,
    IndexEntry,
)
from dulwich.objects import hex_to_sha, sha_to_hex

from mirage.commands.cli.builtin.git.errors import CorruptIndexError, GitError
from mirage.shell.bytes import decode_text

# The file, as git's index-format page lays it out: a header, the rows, the
# extensions, and the SHA-1 of them all.
SIGNATURE = b"DIRC"
HEADER = Struct(">4sLL")
SHA_BYTES = 20
# A row's fixed bytes are ten 32-bit stat fields, the id and 16 bits of flags,
# of which two are the merge stage and twelve the path's length. The extended
# bit says that 16 more follow.
FIXED = Struct(">10L20sH")
EXTENDED = Struct(">H")
KNOWN = EXTENDED_FLAG_INTEND_TO_ADD | EXTENDED_FLAG_SKIP_WORKTREE
EXTENSION = Struct(">4sL")
SHORT = ".git/index: index file smaller than expected"


class IndexRow(NamedTuple):
    """A row of the index file: its path, its merge stage and its entry."""

    path: bytes
    stage: int
    entry: IndexEntry


def parse_index(data: bytes) -> tuple[int, list[IndexRow]]:
    """The version of an index file and its rows.

    A broken file is refused in git's words. So is an extension with a
    lowercase name, which git may not pass over: the rows alone would say
    something else. Pinned against git 2.50.1.

    Args:
        data (bytes): the whole file.
    """
    end = len(data) - SHA_BYTES
    if end < HEADER.size:
        raise GitError(SHORT)
    signature, version, count = HEADER.unpack_from(data)
    if signature != SIGNATURE:
        raise CorruptIndexError(f"bad signature 0x{signature.hex()}")
    if version not in (2, 3, 4):
        raise CorruptIndexError(f"bad index version {version}")
    body = data[:end]
    rows: list[IndexRow] = []
    at, path = HEADER.size, b""
    try:
        for _ in range(count):
            row, at = _read_row(body, at, version, path)
            rows.append(row)
            path = row.path
    except (IndexError, StructError, ValueError) as exc:
        raise GitError(SHORT) from exc
    while at + EXTENSION.size <= end:
        name, size = EXTENSION.unpack_from(data, at)
        if not name[:1].isupper():
            raise CorruptIndexError(
                f"index uses {decode_text(name)} extension, "
                "which we do not understand"
            )
        at += EXTENSION.size + size
    return version, rows


def _read_row(
    data: bytes, start: int, version: int, before: bytes
) -> tuple[IndexRow, int]:
    """One row, and where the next starts.

    Args:
        data (bytes): the file without its checksum.
        start (int): where the row starts.
        version (int): the file's version.
        before (bytes): the path of the row before, which version 4 spells
            this one's path from.
    """
    fixed = FIXED.unpack_from(data, start)
    dev, ino, mode, uid, gid, size, sha, flags = fixed[4:]
    at = start + FIXED.size
    extended = 0
    if flags & FLAG_EXTENDED:
        (extended,) = EXTENDED.unpack_from(data, at)
        at += EXTENDED.size
        if extended & ~KNOWN:
            raise GitError(
                f"unknown index entry format 0x{extended << 16:08x}"
            )
    kept = b""
    if version == 4:
        cut, at = _read_cut(data, at)
        if cut > len(before):
            raise GitError(
                "malformed name field in the index, near path "
                f"'{decode_text(before)}'"
            )
        kept = before[: len(before) - cut]
    nul = data.index(b"\0", at)
    path = kept + data[at:nul]
    # No entry leaves the working tree.
    if b".." in path.split(b"/"):
        raise GitError(f"invalid path '{decode_text(path)}'")
    entry = IndexEntry(
        ctime=fixed[:2],
        mtime=fixed[2:4],
        dev=dev,
        ino=ino,
        mode=mode,
        uid=uid,
        gid=gid,
        size=size,
        sha=sha_to_hex(sha),
        flags=flags & ~(FLAG_NAMEMASK | FLAG_EXTENDED),
        extended_flags=extended,
    )
    row = IndexRow(path, (flags & FLAG_STAGEMASK) >> FLAG_STAGESHIFT, entry)
    if version == 4:
        return row, nul + 1
    return row, start + _padded_length(nul - start)


def _padded_length(length: int) -> int:
    """A row's length with the one to eight NULs after its path, a multiple
    of eight.

    Args:
        length (int): the row's length without them.
    """
    return (length + 8) & ~7


def _read_cut(data: bytes, at: int) -> tuple[int, int]:
    """How many bytes a path drops from the end of the one before, and where
    what it adds starts.

    Args:
        data (bytes): the file.
        at (int): where the number starts.
    """
    cut = data[at] & 0x7F
    while data[at] & 0x80:
        at += 1
        cut = (cut + 1) << 7 | data[at] & 0x7F
    return cut, at + 1


def _written_cut(cut: int) -> bytes:
    """``_read_cut``'s number as the file spells it: seven bits to a byte,
    the lowest last, each byte but that one marked and counting from one.

    Args:
        cut (int): the number.
    """
    out = [cut & 0x7F]
    while cut := cut >> 7:
        cut -= 1
        out.append(0x80 | cut & 0x7F)
    return bytes(reversed(out))


def render_index(version: int, rows: Iterable[IndexRow]) -> bytes:
    """The index file holding ``rows``, in the order git keeps: the path's
    bytes, then the stage.

    Version 4 stays 4. Any other is 3 where a row has extended flags and 2
    where none has, as git writes it (git 2.50.1).

    Args:
        version (int): the version the file had.
        rows (Iterable[IndexRow]): the rows.
    """
    ordered = sorted(rows, key=lambda row: row[:2])
    if version != 4:
        flagged = any(row.entry.extended_flags for row in ordered)
        version = 3 if flagged else 2
    out = bytearray(HEADER.pack(SIGNATURE, version, len(ordered)))
    before = b""
    for path, stage, entry in ordered:
        start = len(out)
        flags = entry.flags & ~(FLAG_STAGEMASK | FLAG_NAMEMASK)
        flags |= stage << FLAG_STAGESHIFT | min(len(path), FLAG_NAMEMASK)
        if entry.extended_flags:
            flags |= FLAG_EXTENDED
        out += FIXED.pack(
            *_stamp(entry.ctime),
            *_stamp(entry.mtime),
            entry.dev,
            entry.ino,
            entry.mode,
            entry.uid,
            entry.gid,
            entry.size,
            hex_to_sha(entry.sha),
            flags,
        )
        if entry.extended_flags:
            out += EXTENDED.pack(entry.extended_flags)
        if version == 4:
            shared = len(commonprefix((before, path)))
            out += _written_cut(len(before) - shared) + path[shared:] + b"\0"
        else:
            out += path
            out += bytes(start + _padded_length(len(out) - start) - len(out))
        before = path
    return bytes(out) + hashlib.sha1(out).digest()


def _stamp(time: int | float | tuple[int, int]) -> tuple[int, int]:
    """A time as a row holds it, seconds then nanoseconds.

    Args:
        time (int | float | tuple[int, int]): the entry's own, a plain
            number for one that Mirage wrote.
    """
    return time if isinstance(time, tuple) else (int(time), 0)
