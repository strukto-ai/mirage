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
from collections.abc import AsyncIterator

import aiohttp

from mirage.core.gdrive.client import GDriveClient
from mirage.core.gdrive.constants import PARENTS_PER_QUERY
from mirage.core.gdrive.fs.readdir import listed_names
from mirage.core.gdrive.fs.tree import list_level
from mirage.core.gdrive.resolve import root_context
from mirage.core.google.constants import FOLDER_MIME
from mirage.core.google.errors import GoogleApiError
from mirage.core.google.types import DriveFile
from mirage.types import FileStat, FileType, PathSpec
from mirage.utils.key_prefix import mounted_path

logger = logging.getLogger(__name__)

# Drive keeps an amount as one word, so 45 does not find 45.00, nor 250
# 1,250, where grep -w does.
_NUMBER = re.compile(r"(?<!\S)\$?[\d.,]*\d[\d.,]*(?!\S)")


async def iter_tree(
    client: GDriveClient,
    path: PathSpec,
    folder_id: str,
    drive_id: str | None,
) -> AsyncIterator[tuple[str, DriveFile, bool]]:
    """Walk a folder subtree, yielding (mount-relative path, item, is_dir).

    Batch folders one level at a time with ``list_level``. Visit children
    in listing order so each search result uses the same path as
    ``readdir``, including the alias of any duplicate name.

    Args:
        client (GDriveClient): backend client.
        path (PathSpec): directory to walk (mount-relative root allowed).
        folder_id (str): the directory's folder id.
        drive_id (str | None): its shared drive, if any.
    """
    level: list[tuple[str, str, str | None]] = [
        (path.vfs_path, folder_id, drive_id)
    ]
    while level:
        children = await list_level(
            client, [(fid, did) for _, fid, did in level]
        )
        below: list[tuple[str, str, str | None]] = []
        for rel, fid, did in level:
            items = children[fid]
            for name, item in sorted(
                zip(listed_names(items), items, strict=True),
                key=lambda pair: pair[0],
            ):
                child_rel = f"{rel}/{name}" if rel else name
                is_dir = item.get("mimeType") == FOLDER_MIME
                yield child_rel, item, is_dir
                if is_dir:
                    below.append(
                        (
                            child_rel,
                            str(item["id"]),
                            item.get("driveId") or did,
                        )
                    )
        level = below


async def files_containing(
    client: GDriveClient,
    text: str,
    under: PathSpec,
    entry: FileStat | None,
) -> list[PathSpec] | None:
    """The files under ``under`` Drive full-text search names.

    The folder is walked by id and Drive is asked which files in the
    walked folders hold the text. None when a listing or the search
    fails or times out, nothing is found, Drive skips a corpus, the
    scope is not a folder, or the text holds a plain number.

    Drive searches the text it extracted, not the bytes grep reads, so
    the answer can leave out a file that holds the text: a Docs, Sheets
    or Slides file (its JSON keys and ids), an office file, PDF or
    archive, the end of a large file, a word Drive splits differently
    (``foo.bar``), or a recent write.

    Args:
        client (GDriveClient): backend handle.
        text (str): the whole word searched for.
        under (PathSpec): the directory walked.
        entry (FileStat | None): what is at ``under``.
    """
    if _NUMBER.search(text):
        return None
    if not under.vfs_path.strip("/"):
        root, drive_id = await root_context(client)
    elif entry is None or entry.type is not FileType.DIRECTORY:
        return None
    else:
        root, drive_id = entry.extra["file_id"], entry.extra.get("drive_id")
    found: list[PathSpec] = []
    try:
        folders = [root]
        files: dict[str, list[PathSpec]] = {}
        async for rel, item, is_dir in iter_tree(
            client, under, root, drive_id
        ):
            if is_dir:
                folders.append(str(item["id"]))
            else:
                files.setdefault(str(item["id"]), []).append(
                    mounted_path(under, f"/{rel}")
                )
        drive = client.drive
        for start in range(0, len(folders), PARENTS_PER_QUERY):
            parents = folders[start : start + PARENTS_PER_QUERY]
            ids, complete = await drive.search_files(text, parents)
            if not complete:
                return None
            for file_id in ids:
                found.extend(files.get(file_id, []))
    except (OSError, aiohttp.ClientError, GoogleApiError) as exc:
        logger.debug("drive search failed (%s); reading every file", exc)
        return None
    return found or None
