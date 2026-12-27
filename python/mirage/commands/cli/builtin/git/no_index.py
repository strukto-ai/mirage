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
from stat import S_IFMT

from dulwich.objects import Blob
from dulwich.repo import BaseRepo

from mirage.commands.cli.builtin.git.add import entry_mode
from mirage.commands.cli.builtin.git.changes import (
    ADDED,
    DELETED,
    MODIFIED,
    TYPE_CHANGED,
    pair_renames,
)
from mirage.commands.cli.builtin.git.diff_output import Change
from mirage.commands.cli.builtin.git.errors import (
    InaccessiblePathError,
    UnhashableFileError,
)
from mirage.commands.cli.builtin.git.io import (
    entry_bytes,
    lstat,
    read_names,
    stat_of,
)
from mirage.commands.cli.builtin.git.objects import VfsObjectStore
from mirage.commands.cli.builtin.git.patch import DEV_NULL
from mirage.commands.cli.builtin.git.tree import TreeEntry
from mirage.commands.cli.builtin.git.worktree import FileCount
from mirage.errors.fs import fs_strerror
from mirage.shell.bytes import decode_text, encode_text
from mirage.types import FileStat, FileType, PathSpec
from mirage.utils.path import gnu_basename
from mirage.utils.remnants import entry_name
from mirage.workspace.files import Files

# A path as it is named on the line, and what stands there.
End = tuple[str, FileStat]


def _place(start: str, word: str) -> PathSpec:
    return PathSpec.from_str_path(word, cwd=start)


async def _standing(vfs: Files, start: str, word: str) -> End:
    """A path and what stands there, a link reported as itself unless a
    slash after it asks for its folder.

    Args:
        vfs (Files): the session's files.
        start (str): absolute virtual path git is running in.
        word (str): the path as named on the line.

    Raises:
        InaccessiblePathError: nothing stands there, which git 2.56.1 says
            of the path as typed and 2.50.1 named from the top of the work
            tree.
    """
    folder = word.endswith("/")
    info = await (stat_of if folder else lstat)(vfs, _place(start, word))
    if info is None or (folder and info.type is not FileType.DIRECTORY):
        raise InaccessiblePathError(word)
    return word, info


def _below(folder: str, name: str) -> str:
    return f"{folder.removesuffix('/')}/{name}"


def _folder_of(end: End | None) -> str | None:
    """The folder an end is, None for a file or for no end.

    Args:
        end (End | None): the end.
    """
    if end is None or end[1].type is not FileType.DIRECTORY:
        return None
    return end[0]


async def _operands(
    vfs: Files, start: str, words: tuple[str, str]
) -> tuple[End | None, End | None]:
    """The two ends a line names, None for ``/dev/null``. Beside a file, a
    folder stands for the file of that name in it (git 2.50.1).

    Args:
        vfs (Files): the session's files.
        start (str): absolute virtual path git is running in.
        words (tuple[str, str]): the operands.

    Raises:
        InaccessiblePathError: nothing stands at one, or it is empty.
    """
    if "" in words:
        raise InaccessiblePathError("")
    folders = []
    for word in words:
        info = await stat_of(vfs, _place(start, word))
        folders.append(info is not None and info.type is FileType.DIRECTORY)
    left, right = words
    if folders == [True, False]:
        left = _below(left, gnu_basename(right))
    elif folders == [False, True]:
        right = _below(right, gnu_basename(left))
    old, new = [
        None if word == DEV_NULL else await _standing(vfs, start, word)
        for word in (left, right)
    ]
    return old, new


async def _pairs(
    vfs: Files,
    start: str,
    count: FileCount,
    old: End | None,
    new: End | None,
) -> list[tuple[End | None, End | None]]:
    """Every file at two ends beside the one of its name at the other, in
    the order of the names, folder by folder, each one in a folder
    counted.

    Args:
        vfs (Files): the session's files.
        start (str): absolute virtual path git is running in.
        count (FileCount): the files the folders have held so far.
        old (End | None): the old end, None for nothing.
        new (End | None): the new end, None for nothing.

    Raises:
        WorkTreeLimitError: a mount's ``walk_limit`` is spent.
    """
    left, right = _folder_of(old), _folder_of(new)
    files = (None if left else old), (None if right else new)
    found = [files] if any(files) else []
    listed: list[set[str]] = []
    for folder in (left, right):
        names = (
            []
            if folder is None
            else await read_names(vfs, _place(start, folder))
        )
        listed.append({entry_name(name) for name in names})
    for name in sorted(listed[0] | listed[1], key=encode_text):
        ends = [
            await _standing(vfs, start, _below(folder, name))
            if folder is not None and name in names
            else None
            for folder, names in zip((left, right), listed, strict=True)
        ]
        for end in ends:
            if end is not None and _folder_of(end) is None:
                count.add(_place(start, end[0]))
        found += await _pairs(vfs, start, count, ends[0], ends[1])
    return found


async def _entry_of(
    vfs: Files, start: str, repo: BaseRepo, end: End | None
) -> TreeEntry | None:
    """A file as a side of a diff, its blob held for this invocation only.

    Args:
        vfs (Files): the session's files.
        start (str): absolute virtual path git is running in.
        repo (BaseRepo): the repository whose store holds the blob.
        end (End | None): the file, None for nothing.

    Raises:
        UnhashableFileError: the file cannot be read.
    """
    if end is None:
        return None
    word, info = end
    try:
        data = await entry_bytes(vfs, _place(start, word), info)
    except PermissionError as exc:
        reason = fs_strerror(exc) or "Permission denied"
        raise UnhashableFileError(word, reason) from exc
    blob = Blob.from_string(data)
    store = repo.object_store
    assert isinstance(store, VfsObjectStore)
    store.hold(blob)
    return entry_mode(info), blob.id


def _renamed(
    repo: BaseRepo, rows: list[Change], threshold: int
) -> list[Change]:
    """The rows, with a file gone from one folder and one come to the other
    paired where git finds a rename. Synchronous, for a worker thread.

    Args:
        repo (BaseRepo): the repository whose store holds the blobs.
        rows (list[Change]): the rows, in the order they print.
        threshold (int): how alike two files have to be, in percent.
    """
    lone: dict[str, tuple[Change, TreeEntry]] = {}
    for row in rows:
        side = row.old or row.new
        if row.status in (ADDED, DELETED) and side is not None:
            lone[decode_text(row.path)] = row, side
    pairs = pair_renames(
        repo.object_store,
        {name: row.status for name, (row, _) in lone.items()},
        {name: side[1] for name, (_, side) in lone.items()},
        {name: S_IFMT(side[0]) for name, (_, side) in lone.items()},
        threshold,
    )
    out = []
    for row in rows:
        name = decode_text(row.path)
        if name in lone and name not in pairs:
            continue
        status, origin, score = pairs.get(name, (row.status, None, 0))
        if origin is not None:
            source = lone[origin][0]
            names = source.path, row.path
            row = Change(
                row.path,
                source.path,
                source.old,
                row.new,
                status,
                score,
                names,
            )
        out.append(row)
    return out


async def path_changes(
    vfs: Files,
    repo: BaseRepo,
    start: str,
    words: tuple[str, str],
    threshold: int | None,
) -> list[Change]:
    """What ``git diff --no-index`` compares: two files, or two folders file
    by file, as they stand and whatever a repository says of them.

    Args:
        vfs (Files): the session's files.
        repo (BaseRepo): the repository whose store holds the blobs.
        start (str): absolute virtual path git is running in.
        words (tuple[str, str]): the old path and the new.
        threshold (int | None): how alike two files have to be to pair as a
            rename, None to pair none.

    Raises:
        InaccessiblePathError: nothing stands at one of the paths.
        WorkTreeLimitError: a mount's ``walk_limit`` is spent.
    """
    rows: list[Change] = []
    ends = await _operands(vfs, start, words)
    count = FileCount(vfs, "the folders")
    for before, after in await _pairs(vfs, start, count, *ends):
        old = await _entry_of(vfs, start, repo, before)
        new = await _entry_of(vfs, start, repo, after)
        if old == new:
            continue
        names = (
            encode_text(before[0] if before else DEV_NULL),
            encode_text(after[0] if after else DEV_NULL),
        )
        path = names[1] if old is None else names[0]
        status = (
            ADDED
            if old is None
            else DELETED
            if new is None
            else TYPE_CHANGED
            if S_IFMT(old[0]) != S_IFMT(new[0])
            else MODIFIED
        )
        rows.append(Change(path, path, old, new, status, names=names))
    if threshold is None:
        return rows
    return await asyncio.to_thread(_renamed, repo, rows, threshold)
