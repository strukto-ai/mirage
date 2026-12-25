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

import posixpath
from collections.abc import Iterable
from typing import Any

from mirage.accessor.dropbox import DropboxAccessor
from mirage.cache.index.scope import command_key
from mirage.core.dropbox.api import lookup
from mirage.errors.fs import enoent
from mirage.types import FileStat, PathSpec
from mirage.utils.key_prefix import raw_path_of


def dropbox_path_of(accessor: DropboxAccessor, path: PathSpec) -> str:
    """Map a mount path to the Dropbox API path under the configured root.

    Args:
        accessor (DropboxAccessor): carries the normalized root_path.
        path (PathSpec): mount path to translate.
    """
    p = raw_path_of(path)
    key = p.strip("/")
    return accessor.root_path if not key else f"{accessor.root_path}/{key}"


def spelled_otherwise(path: PathSpec, entry: dict[str, Any] | None) -> bool:
    """Whether Dropbox answered for ``path`` with a name in another case.

    Dropbox matches a path case-insensitively, a listing does not: a file
    stored as ``N`` is not ``n``. An answer without a name proves nothing,
    and calling it absent would let a write go out over a file that is
    there.

    Args:
        path (PathSpec): the path asked for.
        entry (dict[str, Any] | None): the metadata Dropbox answered.
    """
    named = None if entry is None else entry.get("name")
    return isinstance(named, str) and named != posixpath.basename(
        path.vfs_path.strip("/")
    )


def _proven_folders(accessor: DropboxAccessor) -> set[str] | None:
    """The folders the running command has found spelled exactly, None
    outside a command.

    Args:
        accessor (DropboxAccessor): the mount's backend.
    """
    command = command_key()
    if command is None:
        return None
    return accessor.proven.setdefault(command, set())


def prove_folders(accessor: DropboxAccessor, folders: Iterable[str]) -> None:
    """Note the folders a listing of the running command named, which its
    reads below them need not ask about.

    Args:
        accessor (DropboxAccessor): the mount's backend.
        folders (Iterable[str]): their Dropbox paths, spelled as listed.
    """
    proven = _proven_folders(accessor)
    if proven is not None:
        proven.update(folders)


async def _named(
    accessor: DropboxAccessor, path: PathSpec, at: str
) -> dict[str, Any] | None:
    """The metadata at one component, None when nothing is there.

    Args:
        accessor (DropboxAccessor): the mount's backend.
        path (PathSpec): operand whose virtual spelling a refusal names.
        at (str): the component's Dropbox path.
    """
    entry = await lookup(accessor.token_manager, at)
    named = None if entry is None else entry.get("name")
    if isinstance(named, str) and named != posixpath.basename(at):
        raise enoent(path)
    return entry


async def check_path(
    accessor: DropboxAccessor, path: PathSpec, row: FileStat | None = None
) -> dict[str, Any] | None:
    """Validate each existing component without accepting service case aliases.

    A folder the running command has found spelled exactly already is not
    asked about again (``DropboxAccessor.proven``), and calls that reach
    it together ask once, so a walk's reads share the folders above them
    instead of each asking for every one. Only a folder is remembered,
    and only for the command: a streamed read runs as its output is
    pulled, after the command's own scope has closed, and is still its
    own. The final name is asked, since its entry is the answer, unless
    the caller has its row.

    Args:
        accessor (DropboxAccessor): backend and configured root.
        path (PathSpec): operand whose virtual spelling a refusal names.
        row (FileStat | None): what is at the path, as a listing or a
            stat named it.
    """
    key = raw_path_of(path).strip("/")
    parts = key.split("/") if key else []
    proven = _proven_folders(accessor)
    at = accessor.root_path
    for part in parts[:-1]:
        at = f"{at}/{part}"
        if proven is None:
            if await _named(accessor, path, at) is None:
                return None
        elif at not in proven:
            async with accessor.checks.with_lock(at):
                if at not in proven:
                    if await _named(accessor, path, at) is None:
                        return None
                    proven.add(at)
    if not parts or row is not None:
        return None
    at = f"{at}/{parts[-1]}"
    entry = await _named(accessor, path, at)
    if proven is not None and entry is not None:
        if entry.get(".tag") == "folder":
            proven.add(at)
    return entry


async def check_folder(accessor: DropboxAccessor, path: PathSpec) -> None:
    """Validate a folder about to be listed (``check_path``), unless the
    running command has found it already.

    Args:
        accessor (DropboxAccessor): backend and configured root.
        path (PathSpec): the folder, whose spelling a refusal names.
    """
    proven = _proven_folders(accessor)
    if proven is None or dropbox_path_of(accessor, path) not in proven:
        await check_path(accessor, path)
