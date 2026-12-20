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

from mirage.accessor.mcp import MCPAccessor
from mirage.core.mcp.constants import VALUE
from mirage.core.mcp.names import segments_of
from mirage.core.mcp.types import SkillFile
from mirage.errors.fs import enoent, enotdir
from mirage.types import FileStat, FileType, PathSpec
from mirage.utils.filetype import content_type_for_path

Rows = dict[tuple[str, ...], FileStat]


def parts_of(path: PathSpec, base: tuple[str, ...] = ()) -> tuple[str, ...]:
    """A path's names under the mount, after ``base``, the names the
    mount's root stands for.

    Args:
        path (PathSpec): the path.
        base (tuple[str, ...]): the names of the mount's root: none for
            the whole server, ``skills`` for its skills alone.
    """
    return (*base, *(part for part in path.mount_path.split("/") if part))


def _listed(
    files: dict[tuple[str, ...], tuple[str, int | None]],
    uri: str,
    size: int | None,
) -> None:
    named = segments_of(uri)
    if named is None:
        return
    known = files.get(named)
    if known is None or known[1] is None:
        files[named] = (uri, size)


async def rows_of(accessor: MCPAccessor) -> Rows:
    """Every path the server's resources make under the mount, by its
    names: each resource a file, sized as the listing says, under every
    directory above it; a resource that is also a directory keeps its
    bytes in ``~value`` inside it. A URI no name can carry is left out.
    A server with the skills extension adds every file its skills'
    manifests name, or a skill's SKILL.md where the manifest is dynamic.

    Args:
        accessor (MCPAccessor): the mount's server.
    """
    resources, skills = await asyncio.gather(
        accessor.list_resources(), accessor.list_skills()
    )
    files: dict[tuple[str, ...], tuple[str, int | None]] = {}
    for resource in resources:
        _listed(files, str(resource.uri), resource.size)
    for skill in skills:
        manifest = (
            skill.resources
            if isinstance(skill.resources, list)
            else [SkillFile(uri=skill.uri)]
        )
        for file in manifest:
            _listed(files, file.uri, file.size)
    dirs = {named[:end] for named in files for end in range(1, len(named))}
    rows: Rows = {
        named: FileStat(name=named[-1], type=FileType.DIRECTORY)
        for named in dirs
    }
    for named, (uri, size) in files.items():
        key = (*named, VALUE) if named in dirs else named
        rows[key] = FileStat(
            name=key[-1],
            type=FileType.FILE,
            size=size,
            content=content_type_for_path(key[-1]),
            extra={"uri": uri},
        )
    return rows


def absent(rows: Rows, parts: tuple[str, ...], path: PathSpec) -> OSError:
    """Why no row lies at a path: ENOTDIR when a resource lies above it,
    else ENOENT.

    Args:
        rows (Rows): the mount's rows.
        parts (tuple[str, ...]): the path's names.
        path (PathSpec): the path, for the message.
    """
    for end in range(1, len(parts)):
        above = rows.get(parts[:end])
        if above is not None and above.type != FileType.DIRECTORY:
            return enotdir(path)
    return enoent(path)


async def readdir(
    accessor: MCPAccessor, path: PathSpec, base: tuple[str, ...] = ()
) -> list[FileStat]:
    """A directory's entries, by name: the whole server's root holds
    ``resources`` and ``skills`` when the server lists any.

    Args:
        accessor (MCPAccessor): the mount's server.
        path (PathSpec): the directory.
        base (tuple[str, ...]): the names of the mount's root.

    Raises:
        FileNotFoundError: no resource lies under the path.
        NotADirectoryError: the path is a resource, or lies under one.
    """
    parts = parts_of(path, base)
    rows = await rows_of(accessor)
    if len(parts) > len(base):
        row = rows.get(parts)
        if row is None:
            raise absent(rows, parts, path)
        if row.type != FileType.DIRECTORY:
            raise enotdir(path)
    depth = len(parts) + 1
    return sorted(
        (
            row
            for named, row in rows.items()
            if len(named) == depth and named[: len(parts)] == parts
        ),
        key=lambda row: row.name,
    )
