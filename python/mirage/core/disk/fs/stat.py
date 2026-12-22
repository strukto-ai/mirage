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
import os
import sys
from collections.abc import Callable
from stat import S_ISDIR, S_ISLNK

from mirage.accessor.disk import DiskAccessor
from mirage.core.disk.errors import disk_errors
from mirage.core.disk.fingerprint import token_of
from mirage.core.disk.utils import resolve_inside_sync, shown_target
from mirage.errors.fs import enoent
from mirage.shell.bytes import encode_text
from mirage.types import (
    LINK_TARGET_KEY,
    FileStat,
    FileType,
    MetadataFields,
    PathSpec,
)
from mirage.utils.dates import ns_to_iso, wall_ns
from mirage.utils.filetype import content_type_for_path

logger = logging.getLogger(__name__)

# Linux counts a folder's links as itself, its "." and each subfolder's
# "..", and its blocks as ext4 allocates them. Other hosts count
# otherwise (APFS counts every entry and gives a folder no blocks), so
# there the folder's links are counted as Linux would and its blocks
# left to the ext4 default.
LINUX = sys.platform.startswith("linux")


def _folder_links(path: str) -> int | None:
    """A folder's link count as Linux has it: 2, and 1 per subfolder;
    None for one that went before it was counted.

    Args:
        path (str): the folder on the host.
    """
    try:
        with os.scandir(path) as entries:
            return 2 + sum(
                entry.is_dir(follow_symlinks=False) for entry in entries
            )
    except OSError as exc:
        logger.debug("%s: links not counted: %s", path, exc)
        return None


def stat_of(
    name: str,
    st: os.stat_result,
    now_ns: int,
    versioned: bool,
    path: str,
    iso: Callable[[int], str] = ns_to_iso,
    *,
    metadata_fields: MetadataFields = MetadataFields.ALL,
) -> FileStat:
    """What ``stat`` answers for a host entry, from its host stat.

    Args:
        name (str): the entry's name.
        st (os.stat_result): its host stat.
        now_ns (int): the wall clock, read before the stat.
        versioned (bool): whether the mount stores folder versions.
        path (str): where the entry is on the host, whose subfolders
            give a folder its link count off Linux.
        iso (Callable[[int], str]): the timestamp formatter.
        metadata_fields (MetadataFields): requested fields for this entry.
    """
    directory = S_ISDIR(st.st_mode)
    kind = FileType.DIRECTORY if directory else FileType.FILE
    # The host already returned the file size. Always keep it, even for
    # a names-only walk, as DiskVFS declares sizes_always_known.
    size = None if directory else st.st_size
    if metadata_fields == MetadataFields.BASIC:
        return FileStat(name=name, type=kind, size=size)

    full = metadata_fields == MetadataFields.ALL
    links = None
    if full or metadata_fields & MetadataFields.NLINK:
        links = _folder_links(path) if directory and not LINUX else st.st_nlink
    blocks = None
    if (full or metadata_fields & MetadataFields.BLOCKS) and (
        not directory or LINUX
    ):
        blocks = getattr(st, "st_blocks", None)
    birthtime = None
    if full or metadata_fields & MetadataFields.BIRTHTIME:
        born = getattr(st, "st_birthtime", None)
        if born is not None:
            birthtime = iso(round(born * 1_000_000_000))

    # The folder fingerprint is its listing version. Host uid/gid stay
    # out of the row because ownership lives in the namespace overlay.
    fingerprint = None
    if (full or metadata_fields & MetadataFields.FINGERPRINT) and (
        not directory or versioned
    ):
        fingerprint = token_of(st, now_ns)
    content = None
    if not directory and (full or metadata_fields & MetadataFields.CONTENT):
        content = content_type_for_path(name)
    return FileStat(
        name=name,
        size=size,
        type=kind,
        modified=iso(st.st_mtime_ns)
        if full or metadata_fields & MetadataFields.MODIFIED
        else None,
        fingerprint=fingerprint,
        content=content,
        mode=st.st_mode & 0o7777
        if full or metadata_fields & MetadataFields.MODE
        else None,
        atime=iso(st.st_atime_ns)
        if full or metadata_fields & MetadataFields.ATIME
        else None,
        ctime=iso(st.st_ctime_ns)
        if full or metadata_fields & MetadataFields.CTIME
        else None,
        birthtime=birthtime,
        nlink=links,
        blocks=blocks,
    )


def link_of(
    name: str,
    st: os.stat_result,
    target: str,
    iso: Callable[[int], str] = ns_to_iso,
) -> FileStat:
    """What ``stat`` answers for a host link the mount shows, as the
    namespace answers for its own: the target travels in ``extra``, the
    size is its byte length and the mode is left to the formatter.

    Args:
        name (str): the link's name.
        st (os.stat_result): its host lstat.
        target (str): its target, as ``shown_target`` passed it.
        iso (Callable[[int], str]): the timestamp formatter.
    """
    return FileStat(
        name=name,
        size=len(encode_text(target)),
        modified=iso(st.st_mtime_ns),
        type=FileType.SYMLINK,
        atime=iso(st.st_atime_ns),
        ctime=iso(st.st_ctime_ns),
        extra={LINK_TARGET_KEY: target},
    )


async def stat(
    accessor: DiskAccessor,
    path_spec: PathSpec,
    *,
    metadata_fields: MetadataFields = MetadataFields.ALL,
) -> FileStat:
    def row() -> FileStat:
        p = resolve_inside_sync(accessor.root, path_spec, link=True)
        now_ns = wall_ns()
        # One stat, restamped: an existence check first would read ENOTDIR
        # (a path under a plain file) as plain absence. Only the root,
        # which may be an alias, is followed.
        with disk_errors(path_spec.virtual):
            root = str(p) == os.path.abspath(accessor.root)
            st = os.stat(p, follow_symlinks=root)
        if not S_ISLNK(st.st_mode):
            return stat_of(
                p.name,
                st,
                now_ns,
                accessor.folder_versions,
                str(p),
                metadata_fields=metadata_fields,
            )
        target = shown_target(accessor.root, p)
        if target is None:
            raise enoent(path_spec)
        return link_of(p.name, st, target)

    return await asyncio.to_thread(row)
