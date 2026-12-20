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
import logging
from functools import partial

import asyncssh

from mirage.accessor.ssh import SSHAccessor
from mirage.core.posix.fs.stat import parse_entries, tree_command
from mirage.core.posix.utils import join_root
from mirage.core.ssh.constants import SCOPE_ERROR
from mirage.core.ssh.fs.stat import attrs_to_file_stat
from mirage.errors.fs import eacces, listing_error
from mirage.types import FileStat, FileType, PathSpec
from mirage.utils.dates import wall_ns
from mirage.utils.key_prefix import raw_path_of

logger = logging.getLogger(__name__)

FIND_TYPES = {
    "d": asyncssh.FILEXFER_TYPE_DIRECTORY,
    "f": asyncssh.FILEXFER_TYPE_REGULAR,
}

# SFTP 3 has one code for every unresolvable name, so a component under a
# file arrives as SFTPNoSuchFile just like a component that is simply
# absent; later protocol versions split SFTPNotADirectory out. Both mean
# "this name does not resolve", which is what a probe asks.
UNRESOLVED = (
    asyncssh.SFTPNoSuchFile,
    asyncssh.SFTPNoSuchPath,
    asyncssh.SFTPNotADirectory,
)


async def _attrs_or_none(
    accessor: SSHAccessor, key: str
) -> asyncssh.SFTPAttrs | None:
    sftp = await accessor.sftp()
    try:
        return await sftp.stat(join_root(accessor.config.root, key))
    except UNRESOLVED:
        return None


async def _is_file(accessor: SSHAccessor, key: str) -> bool:
    attrs = await _attrs_or_none(accessor, key)
    return attrs is not None and attrs.type != asyncssh.FILEXFER_TYPE_DIRECTORY


async def _is_dir(accessor: SSHAccessor, key: str) -> bool:
    attrs = await _attrs_or_none(accessor, key)
    return attrs is not None and attrs.type == asyncssh.FILEXFER_TYPE_DIRECTORY


async def _row_of(
    accessor: SSHAccessor,
    remote: str,
    name: str,
    attrs: asyncssh.SFTPAttrs,
    now_ns: int,
) -> FileStat:
    """A listed entry as ``stat`` answers it.

    Readdir attrs are lstat-style, so a link is stat'ed once more, links
    followed, as ``stat`` reads it. A link that resolves to nothing the
    session may read keeps its listed name as a file.

    Args:
        accessor (SSHAccessor): the mount's connection.
        remote (str): the entry's remote path.
        name (str): its name.
        attrs (asyncssh.SFTPAttrs): its listed attributes.
        now_ns (int): this host's wall clock, read before the listing.
    """
    if attrs.type != asyncssh.FILEXFER_TYPE_SYMLINK:
        return attrs_to_file_stat(name, attrs, now_ns)
    sftp = await accessor.sftp()
    try:
        return attrs_to_file_stat(name, await sftp.stat(remote), now_ns)
    except (*UNRESOLVED, asyncssh.SFTPPermissionDenied) as exc:
        logger.debug("ssh readdir: %s resolves to nothing: %s", remote, exc)
        return FileStat(name=name, type=FileType.FILE)


async def readdir(
    accessor: SSHAccessor, path_spec: PathSpec
) -> list[FileStat]:
    virtual = path_spec.virtual
    path = raw_path_of(path_spec.dir if path_spec.pattern else path_spec)
    sftp = await accessor.sftp()
    now_ns = wall_ns()
    try:
        remote_path = join_root(accessor.config.root, path)
        entries = await sftp.readdir(remote_path)
        found: list[tuple[str, asyncssh.SFTPAttrs]] = []
        for entry in entries:
            name = entry.filename
            if isinstance(name, bytes):
                name = name.decode()
            if name in (".", ".."):
                continue
            found.append((name, entry.attrs))
        found.sort(key=lambda pair: pair[0])
        if len(found) > SCOPE_ERROR:
            logger.warning(
                "ssh readdir: %s returned %d entries (limit %d)",
                virtual,
                len(found),
                SCOPE_ERROR,
            )
        base = remote_path.rstrip("/")
        return list(
            await asyncio.gather(
                *(
                    _row_of(accessor, f"{base}/{name}", name, attrs, now_ns)
                    for name, attrs in found
                )
            )
        )
    except asyncssh.SFTPPermissionDenied as exc:
        raise eacces(virtual) from exc
    except UNRESOLVED:
        raise await listing_error(
            virtual,
            path,
            partial(_is_file, accessor),
            partial(_is_dir, accessor),
        )


async def read_tree(
    accessor: SSHAccessor,
    path_spec: PathSpec,
) -> dict[str, FileStat] | None:
    """Every file and directory under a directory, each as ``stat``
    answers it, from one find on the server, where a walk sends a
    readdir per directory.

    Only an exit of 0 with nothing on stderr, a directory at ``path``,
    and entries that are each a directory or a regular file answer: a
    server that runs no commands, a find without ``-printf`` (busybox,
    BSD), an entry it could not read, a link loop, a broken link or a
    special file leaves the walk to readdir, which reports each as it
    does today.

    Args:
        accessor (SSHAccessor): the mount's connection.
        path_spec (PathSpec): the directory.
    """
    scope = join_root(accessor.config.root, path_spec.mount_path)
    now_ns = wall_ns()
    try:
        status, out, err = await accessor.run(tree_command(scope))
    except (asyncssh.Error, OSError) as exc:
        logger.debug("ssh tree left to the walk: %s", exc)
        return None
    found = parse_entries(out) if status == 0 and not err else None
    if found is None:
        return None
    rows: dict[str, FileStat] = {}
    top = False
    for row in found:
        if row.kind not in FIND_TYPES:
            return None
        if not row.rel:
            top = row.kind == "d"
            continue
        rows[row.rel] = attrs_to_file_stat(
            row.rel.rsplit("/", 1)[-1],
            asyncssh.SFTPAttrs(
                type=FIND_TYPES[row.kind],
                size=row.size,
                permissions=row.mode,
                atime=row.atime,
                mtime=row.mtime,
            ),
            now_ns,
        )
    return rows if top else None
