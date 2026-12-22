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
from collections.abc import Callable
from functools import lru_cache
from pathlib import Path
from stat import S_ISLNK

from mirage.accessor.disk import DiskAccessor
from mirage.core.disk.errors import disk_error
from mirage.core.disk.fs.listing_version import folder_version
from mirage.core.disk.fs.stat import link_of, stat_of
from mirage.core.disk.utils import (
    read_entries,
    resolve_inside_sync,
    shown_target,
)
from mirage.errors.fs import enoent, enotdir
from mirage.types import DirListing, FileStat, MetadataFields, PathSpec
from mirage.utils.dates import ns_to_iso, wall_ns
from mirage.utils.key_prefix import raw_path_of

logger = logging.getLogger(__name__)


def _row_of(
    root: Path,
    entry: os.DirEntry[str],
    now_ns: int,
    versioned: bool,
    iso: Callable[[int], str],
    metadata_fields: MetadataFields,
) -> FileStat | None:
    """An entry as ``stat`` answers it, None for one removed during the
    scan or a link the mount hides.

    Args:
        root (Path): mount root on the host.
        entry (os.DirEntry[str]): the host entry.
        now_ns (int): the wall clock, read before the scan.
        versioned (bool): whether the mount stores folder versions.
        iso (Callable[[int], str]): the scan's timestamp formatter.
        metadata_fields (MetadataFields): requested fields for each entry.
    """
    try:
        st = entry.stat(follow_symlinks=False)
    except FileNotFoundError as exc:
        logger.debug("%s left during the scan: %s", entry.path, exc)
        return None
    if not S_ISLNK(st.st_mode):
        return stat_of(
            entry.name,
            st,
            now_ns,
            versioned,
            entry.path,
            iso,
            metadata_fields=metadata_fields,
        )
    target = shown_target(root, Path(entry.path))
    return None if target is None else link_of(entry.name, st, target, iso)


def _scan(
    root: Path,
    p: Path,
    versioned: bool,
    metadata_fields: MetadataFields = MetadataFields.ALL,
) -> DirListing:
    """The folder's entries, each as ``stat`` answers it, at its version.

    The version is read first: a change landing during the scan then
    leaves the stored version behind the folder's, and the next check
    re-lists instead of serving rows that missed it. A host link is
    listed unfollowed, or not at all when its target leaves the root
    (``shown_target``), and an entry removed during the scan is not
    listed.

    Args:
        root (Path): mount root on the host.
        p (Path): the host directory.
        versioned (bool): whether the mount stores folder versions.
        metadata_fields (MetadataFields): requested fields for each entry.
    """
    now_ns = wall_ns()
    version = folder_version(p, now_ns) if versioned else None
    iso = lru_cache(maxsize=1024)(ns_to_iso)
    rows = []
    for entry in read_entries(p, links=True):
        row = _row_of(root, entry, now_ns, versioned, iso, metadata_fields)
        if row is not None:
            rows.append(row)
    rows.sort(key=lambda row: row.name)
    return DirListing(rows, version=version)


async def readdir(
    accessor: DiskAccessor,
    path_spec: PathSpec,
    *,
    metadata_fields: MetadataFields = MetadataFields.ALL,
) -> DirListing:
    path = raw_path_of(path_spec.dir if path_spec.pattern else path_spec)

    def listed() -> DirListing:
        p = resolve_inside_sync(accessor.root, path_spec, path)
        # The kernel already separates ENOENT (a component does not exist)
        # from ENOTDIR (a component exists but is not a directory); let
        # listdir make that call instead of collapsing both into one errno.
        # Restamped onto the PathSpec so the virtual path, never the real
        # fs path, is reported.
        try:
            return _scan(
                accessor.root, p, accessor.folder_versions, metadata_fields
            )
        except FileNotFoundError as exc:
            raise enoent(path_spec) from exc
        except NotADirectoryError as exc:
            raise enotdir(path_spec) from exc
        except OSError as exc:
            raise disk_error(exc, path_spec.virtual) from exc

    return await asyncio.to_thread(listed)
