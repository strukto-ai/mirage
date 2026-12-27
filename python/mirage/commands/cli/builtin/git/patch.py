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

import zlib
from base64 import b85encode
from collections.abc import Sequence
from stat import S_IFMT
from string import ascii_lowercase, ascii_uppercase

from dulwich.objects import Blob, ObjectID
from dulwich.repo import BaseRepo

from mirage.commands.cli.builtin.git.constants import (
    FUNCNAME_START,
    GIT_SPACE,
    GITLINK,
)
from mirage.commands.cli.builtin.git.format import Cut
from mirage.commands.cli.builtin.git.opcodes import (
    Opcode,
    group_opcodes,
    line_opcodes,
)
from mirage.commands.cli.builtin.git.render import quote_path
from mirage.commands.cli.builtin.git.repo import Abbreviator
from mirage.commands.cli.builtin.git.seen import readable
from mirage.commands.cli.builtin.git.summary import BINARY_SNIFF, gitlink_line
from mirage.commands.cli.builtin.git.tree import TreeEntry
from mirage.shell.bytes import encode_text

OID_HEX = 40
DEV_NULL = "/dev/null"
HUNK_CONTEXT = 3
FUNCNAME_BYTES = 80
HUNK_HEADER_BYTES = 128
# How many bytes a line of a binary patch holds, and the letter that says
# how many of them it has.
BINARY_LINE = 52
LINE_LENGTHS = ascii_uppercase + ascii_lowercase


def blob_data(repo: BaseRepo, entry: TreeEntry | None) -> bytes:
    """An entry's bytes: a blob's contents, a submodule's commit line.

    Args:
        repo (BaseRepo): repository to read blobs from.
        entry (TreeEntry | None): the (mode, id) pair, None for
            a missing side, which reads as empty.
    """
    if entry is None:
        return b""
    if entry[0] == GITLINK:
        return gitlink_line(entry[1])
    readable(repo, entry[1])
    obj = repo.object_store[ObjectID(entry[1])]
    assert isinstance(obj, Blob)
    return obj.data


def entry_id(entry: TreeEntry | None) -> bytes:
    """The object id an entry's side names: zeros for a missing side, and
    a gitlink's commit without the ``-dirty`` its work tree adds.

    Args:
        entry (TreeEntry | None): the (mode, id) pair or None.
    """
    return entry[1].removesuffix(b"-dirty") if entry else b"0" * OID_HEX


def short_oid(entry: TreeEntry | None, width: int, cut: Cut) -> str:
    """An entry's object id (``entry_id``) cut to ``width``.

    Args:
        entry (TreeEntry | None): the (mode, id) pair or None.
        width (int): how many hex digits to keep.
    """
    return cut(entry_id(entry), width)


def _literal(data: bytes) -> bytes:
    """One side of a binary patch: its size, then its deflated bytes, 52 to
    a line behind the letter that counts them.

    Args:
        data (bytes): the side's contents.
    """
    packed = zlib.compress(data, zlib.Z_BEST_SPEED)
    out = [b"literal %d\n" % len(data)]
    for at in range(0, len(packed), BINARY_LINE):
        part = packed[at : at + BINARY_LINE]
        count = LINE_LENGTHS[len(part) - 1].encode("ascii")
        out.append(count + b85encode(part, pad=True) + b"\n")
    return b"".join(out)


def file_patch(
    repo: BaseRepo,
    ids: Abbreviator,
    name: str,
    origin: str,
    old: TreeEntry | None,
    new: TreeEntry | None,
    score: int | None,
    width: int,
    fully: bool = True,
    context: int = HUNK_CONTEXT,
    function_context: bool = False,
    force_text: bool = False,
    prefixes: tuple[str, str] = ("a/", "b/"),
    ignore: str = "",
    binary: bool = False,
) -> bytes:
    """One path's patch, headers and hunks, as git diff prints it.

    A change between a file and a symlink is split into a deletion and
    a creation, the two patches git diff prints for a type change. A ``---``
    or ``+++`` label holding a space ends in a tab, so a patch tool can
    tell where the name stops. A binary patch holds both sides whole, where
    git writes the shorter of that and a delta between them; ``git apply``
    reads either.

    Args:
        repo (BaseRepo): repository to read blobs from.
        ids (Abbreviator): the command's abbreviations, shared by
            everything it prints.
        name (str): the destination path, surrogate-escaped.
        origin (str): the source path, surrogate-escaped.
        old (TreeEntry | None): the source (mode, id), None
            for a created path.
        new (TreeEntry | None): the destination (mode, id),
            None for a deleted path.
        score (int | None): a rename's similarity, None when the path
            was not renamed.
        width (int): how many hex digits the index line keeps.
        fully (bool): ``core.quotePath``.
        context (int): the requested number of context lines.
        function_context (bool): ``-W``, widen hunks to whole functions.
        force_text (bool): render binary blobs as text under ``--text``.
        prefixes (tuple[str, str]): the labels the two sides go under.
        ignore (str): whitespace comparison mode.
        binary (bool): ``--binary``, write what a binary file holds.
    """
    if old and new and S_IFMT(old[0]) != S_IFMT(new[0]):
        rest = (
            score,
            width,
            fully,
            context,
            function_context,
            force_text,
            prefixes,
            ignore,
            binary,
        )
        return file_patch(
            repo, ids, origin, origin, old, None, *rest
        ) + file_patch(repo, ids, name, name, None, new, *rest)
    # Only ``--no-index`` names an absolute path; its slash is dropped here.
    source, target = (
        quote_path(prefix + path.removeprefix("/"), False, fully)
        for prefix, path in zip(prefixes, (origin, name), strict=True)
    )
    head = [f"diff --git {source} {target}"]
    if old is None and new:
        head.append(f"new file mode {new[0]:06o}")
    elif new is None and old:
        head.append(f"deleted file mode {old[0]:06o}")
    elif old and new and old[0] != new[0]:
        head += [f"old mode {old[0]:06o}", f"new mode {new[0]:06o}"]
    if score is not None:
        head += [
            f"similarity index {score}%",
            f"rename from {quote_path(origin, False, fully)}",
            f"rename to {quote_path(name, False, fully)}",
        ]
    if old and new and old[1] == new[1]:
        return encode_text("".join(line + "\n" for line in head))
    before, after = blob_data(repo, old), blob_data(repo, new)
    opaque = any(b"\0" in data[:BINARY_SNIFF] for data in (before, after))
    if binary and opaque:
        width = OID_HEX
    # A gitlink whose repository only has changes of its own records the
    # same commit, and git names no ids for it.
    if not (
        old and new and old[0] == GITLINK and entry_id(old) == entry_id(new)
    ):
        ids.learn_blocking(
            [entry_id(old), entry_id(new)] if width < OID_HEX else []
        )
        index = (
            f"index {short_oid(old, width, ids.cut)}"
            f"..{short_oid(new, width, ids.cut)}"
        )
        if old and new and old[0] == new[0]:
            index += f" {old[0]:06o}"
        head.append(index)
    source = source if old else DEV_NULL
    target = target if new else DEV_NULL
    if opaque and not force_text:
        head.append(
            "GIT binary patch"
            if binary
            else f"Binary files {source} and {target} differ"
        )
        body = (
            b"\n".join((_literal(after), _literal(before), b""))
            if binary
            else b""
        )
        return encode_text("".join(line + "\n" for line in head)) + body
    body = hunks(
        byte_lines(before),
        byte_lines(after),
        context,
        function_context,
        ignore,
    )
    if (
        ignore
        and not body
        and old
        and new
        and old[0] == new[0]
        and score is None
    ):
        return b""
    if body:
        head += [
            f"--- {source}{_label_tab(source)}",
            f"+++ {target}{_label_tab(target)}",
        ]
    return encode_text("".join(line + "\n" for line in head)) + body


def _label_tab(label: str) -> str:
    """The tab git puts after a ``---``/``+++`` label holding a space.

    Args:
        label (str): the file's label.
    """
    return "\t" if " " in label else ""


def byte_lines(data: bytes) -> list[bytes]:
    """Split a blob at each newline only, keeping them, as xdiff does.

    Args:
        data (bytes): the blob's bytes.
    """
    *whole, rest = data.split(b"\n")
    return [line + b"\n" for line in whole] + ([rest] if rest else [])


def hunks(
    old: list[bytes],
    new: list[bytes],
    count: int = HUNK_CONTEXT,
    function_context: bool = False,
    ignore: str = "",
) -> bytes:
    """The ``@@`` hunks of a two-way patch, as git diff prints them.

    Each header carries the nearest earlier line of the old side that
    starts with a letter, ``_`` or ``$`` (git's default funcname), and
    keeps the previous hunk's when none lies between the two.

    Args:
        old (list[bytes]): the old side's lines, newlines kept.
        new (list[bytes]): the new side's lines, newlines kept.
        count (int): the requested number of context lines.
        function_context (bool): ``-W``, widen each hunk to the whole
            function around its change.
        ignore (str): whitespace comparison mode.
    """
    out = []
    context = b""
    searched = -1
    codes = line_opcodes(old, new, ignore)
    groups = group_opcodes(codes, count)
    if function_context:
        groups = _function_groups(old, codes, groups)
    for group in groups:
        start, stop = group[0][1], group[-1][2]
        found = next(
            (
                old[k]
                for k in range(start - 1, searched, -1)
                if old[k] and chr(old[k][0]) in FUNCNAME_START
            ),
            None,
        )
        searched = start - 1
        if found is not None:
            context = whole_chars(found[:FUNCNAME_BYTES].rstrip(GIT_SPACE))
        head = encode_text(
            f"@@ -{_span(start, stop)} +{_span(group[0][3], group[-1][4])} @@"
        )
        if context:
            head += b" " + context[: HUNK_HEADER_BYTES - len(head) - 2]
        out.append(head + b"\n")
        for tag, i1, i2, j1, j2 in group:
            if tag == "equal":
                out.extend(_hunk_line(b" ", line) for line in new[j1:j2])
                continue
            out.extend(_hunk_line(b"-", line) for line in old[i1:i2])
            out.extend(_hunk_line(b"+", line) for line in new[j1:j2])
    return b"".join(out)


def _function_groups(
    old: list[bytes],
    codes: Sequence[Opcode],
    groups: list[list[Opcode]],
) -> list[list[Opcode]]:
    """Widen changed ranges to Git's default function boundaries.

    Pinned against Git 2.47.3 (Debian stable) and 2.50.1.

    Args:
        old (list[bytes]): original lines.
        codes (Sequence[Opcode]): diff opcodes.
        groups (list[list[Opcode]]): bounded hunks.
    """
    boundaries = [
        i
        for i, line in enumerate(old)
        if line and chr(line[0]) in FUNCNAME_START
    ]
    ranges: list[tuple[int, int]] = []
    for group in groups:
        changes = [code for code in group if code[0] != "equal"]
        start = min(
            group[0][1],
            max((i for i in boundaries if i <= changes[0][1]), default=0),
        )
        end = min(
            (
                i
                for i in boundaries
                if i >= max(changes[-1][2], changes[-1][1] + 1)
            ),
            default=len(old),
        )
        while (
            end < len(old)
            and end > changes[-1][2]
            and not old[end - 1].strip()
        ):
            end -= 1
        end = max(end, group[-1][2])
        if ranges and start <= ranges[-1][1]:
            ranges[-1] = (ranges[-1][0], max(end, ranges[-1][1]))
        else:
            ranges.append((start, end))
    result = []
    for start, end in ranges:
        group = []
        for tag, i1, i2, j1, j2 in codes:
            if tag == "equal":
                lo, hi = max(start, i1), min(end, i2)
                if lo < hi:
                    group.append((tag, lo, hi, j1 + lo - i1, j1 + hi - i1))
            elif i1 <= end and i2 >= start:
                group.append((tag, i1, i2, j1, j2))
        result.append(group)
    return result


def whole_chars(data: bytes) -> bytes:
    """``data`` without the UTF-8 sequence its end cuts short, as git
    trims a hunk header's function name once it has cut it to 80 bytes
    and dropped the trailing blanks (git 2.47.3), a lone lead byte
    included.

    Args:
        data (bytes): the cut function name.
    """
    for back in range(1, min(4, len(data)) + 1):
        byte = data[-back]
        if byte < 0x80:
            return data
        if byte >= 0xC0:
            need = 2 if byte < 0xE0 else 3 if byte < 0xF0 else 4
            return data if back >= need else data[:-back]
    return data


def _span(start: int, stop: int) -> str:
    """A hunk range: ``start,count``, the count dropped when it is one.

    Args:
        start (int): the first line, counted from zero.
        stop (int): one past the last line.
    """
    if stop - start == 1:
        return str(start + 1)
    return f"{start + 1 if stop > start else start},{stop - start}"


def _hunk_line(marker: bytes, line: bytes) -> bytes:
    """One hunk line, with git's marker when it has no newline.

    Args:
        marker (bytes): ``b' '``, ``b'-'`` or ``b'+'``.
        line (bytes): the line, with its newline when it has one.
    """
    if line.endswith(b"\n"):
        return marker + line
    return marker + line + b"\n\\ No newline at end of file\n"
