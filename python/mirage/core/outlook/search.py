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

import aiohttp

from mirage.accessor.outlook import OutlookAccessor
from mirage.core.hierarchy.probe import row_at, rows_of
from mirage.core.hierarchy.scope import ROOT
from mirage.core.msgraph.client import GraphError
from mirage.core.outlook.fs.readdir import readdir
from mirage.core.outlook.fs.stat import stat
from mirage.core.outlook.scope import detect_scope
from mirage.types import DirListing, FileStat, PathSpec
from mirage.utils.key_prefix import mounted_path

logger = logging.getLogger(__name__)

# The directories above a message, walked down to its files.
WALKED = frozenset({ROOT, "folder", "day"})


def _child_of(directory: PathSpec, name: str) -> PathSpec:
    return mounted_path(
        directory, f"{directory.mount_path.rstrip('/')}/{name}"
    )


def _parent_of(path: PathSpec) -> PathSpec:
    return mounted_path(
        path, path.mount_path.rstrip("/").rpartition("/")[0] or "/"
    )


async def files_containing(
    accessor: OutlookAccessor,
    text: str,
    under: list[PathSpec],
) -> list[PathSpec] | None:
    """The message files under ``under`` whose text holds ``text`` in any
    case.

    Outlook's ``$search`` matches words, not substrings, and stops at
    1,000 messages, so it is not asked. The listing fetches every message
    in full anyway and, under a ``walk_limit``, keeps each one's rendered
    text, lowercased; a file holds only what a message says once it is
    delivered, so that text stays the file's. A folder's listing seeds
    its days, so a seeded day is not asked again. A day the folder's
    window does not list is still a day, as ``stat`` answers, once its
    folder is there. None for a text that is not ASCII, whose case a
    lowercased copy may not keep, when a listing kept no text, or when a
    listing fails or a directory is not there.

    Args:
        accessor (OutlookAccessor): the mailbox.
        text (str): plain text every match holds.
        under (list[PathSpec]): the directories walked.
    """
    if not text.isascii() or not under:
        return None
    needle = text.lower()
    found: list[PathSpec] = []
    try:
        pending: list[
            tuple[PathSpec, FileStat | None, list[FileStat] | None]
        ] = []
        for scope in under:
            kind = detect_scope(scope).kind
            if kind not in WALKED:
                continue
            row: FileStat | None
            if kind == "day":
                folder = (await row_at(readdir, accessor, _parent_of(scope)))[
                    0
                ]
                if folder is None:
                    return None
                row = await stat(accessor, scope, None, folder)
            else:
                row = (await row_at(readdir, accessor, scope))[0]
            pending.append((scope, row, None))
        while pending:
            current, row, seeded = pending.pop()
            listed = (
                await readdir(accessor, current, row)
                if seeded is None
                else seeded
            )
            seeds = listed.seeds if isinstance(listed, DirListing) else {}
            for child_row in rows_of(listed):
                child = _child_of(current, child_row.name)
                kind = detect_scope(child).kind
                if kind in WALKED:
                    pending.append(
                        (child, child_row, seeds.get(child_row.name))
                    )
                elif kind == "message":
                    kept = child_row.extra.get("text")
                    if not isinstance(kept, str):
                        return None
                    if needle in kept:
                        found.append(child)
    except (
        aiohttp.ClientError,
        GraphError,
        asyncio.TimeoutError,
        FileNotFoundError,
    ) as exc:
        logger.debug("outlook listing failed (%s); reading every file", exc)
        return None
    return found
