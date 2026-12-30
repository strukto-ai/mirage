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
from collections.abc import Collection, Mapping, Sequence
from dataclasses import replace
from typing import Any

import aiohttp

from mirage.core.gdrive.api import DriveApi
from mirage.core.gdrive.client import GDriveClient
from mirage.core.gdrive.constants import SLASH
from mirage.core.gdrive.fingerprint import drive_fingerprint
from mirage.core.gdrive.fs.tree import list_level
from mirage.core.gdrive.resolve import root_context
from mirage.core.google.constants import FOLDER_MIME, MIME_TO_EXT
from mirage.core.google.errors import GoogleApiError
from mirage.core.google.types import DriveFile
from mirage.errors.fs import enoent, enotdir
from mirage.types import DirListing, FileStat, FileType, PathSpec
from mirage.utils.constants import NAME_MAX_BYTES
from mirage.utils.filetype import content_type_for_path
from mirage.utils.sanitize import byte_length, truncate_bytes

logger = logging.getLogger(__name__)

_RESOURCE_TYPES = {
    FOLDER_MIME: "gdrive/folder",
    "application/vnd.google-apps.document": "gdrive/gdoc",
    "application/vnd.google-apps.spreadsheet": "gdrive/gsheet",
    "application/vnd.google-apps.presentation": "gdrive/gslide",
}


def unique_shared_drive_name(name: str, existing_names: set[str]) -> str:
    name = name.replace("/", SLASH)
    if name not in existing_names:
        return name
    filename = f"{name} [Shared Drive]"
    suffix = 2
    while filename in existing_names:
        filename = f"{name} [Shared Drive {suffix}]"
        suffix += 1
    return filename


def vfs_name(item: Mapping[str, Any]) -> str:
    """The rendered vfs filename for a Drive item, a ``/`` in its name
    shown as ``∕``, which ``drive_target_name`` turns back.

    Args:
        item (dict): Drive file resource.
    """
    ext = MIME_TO_EXT.get(item.get("mimeType") or "")
    name = str(item.get("name", "")).replace("/", SLASH)
    return f"{name}{ext}" if ext else name


def listed_names(items: Sequence[Mapping[str, Any]]) -> list[str]:
    """The name each of one folder's items lists under, in their order.

    Drive lets two items of a folder share a name: they are separate
    files with ids of their own, not revisions of one. The most recently
    modified keeps the name, the one a path names, and every other lists
    as ``<stem>__<id><ext>``, the id before the extension so the file
    still opens by its type, the stem cut so the name fits NAME_MAX. A
    name some item holds outright is never another's: an alias it would
    take carries a count after the id (``<stem>__<id>__2<ext>``, then 3,
    ...) until it is free.

    Args:
        items (Sequence[dict]): Drive file resources of one folder.
    """
    names = [vfs_name(item) for item in items]
    newest: dict[str, Mapping[str, Any]] = {}
    for name, item in zip(names, items, strict=True):
        best = newest.get(name)
        if best is None or str(item.get("modifiedTime") or "") > str(
            best.get("modifiedTime") or ""
        ):
            newest[name] = item
    taken = set(newest)
    listed: list[str] = []
    for name, item in zip(names, items, strict=True):
        if newest[name] is not item:
            name = _alias(item, name, taken)
            taken.add(name)
        listed.append(name)
    return listed


def _alias(item: Mapping[str, Any], name: str, taken: Collection[str]) -> str:
    """The first of ``name`` with the item's id, then with the id and a
    count (2, 3, ...), that no other name holds. Each count names a
    different suffix the stem is cut around, so the names differ and one
    is free within as many tries as names are taken.

    Args:
        item (dict): the Drive file resource.
        name (str): its rendered vfs filename.
        taken (Collection[str]): the names already given out.
    """
    count = 1
    alias = _with_id(item, name)
    while alias in taken:
        count += 1
        alias = _with_id(item, name, f"__{count}")
    return alias


def _with_id(item: Mapping[str, Any], name: str, count: str = "") -> str:
    """``name`` with the item's id, and ``count`` after it, before its
    extension.

    Args:
        item (dict): the Drive file resource.
        name (str): its rendered vfs filename.
        count (str): what follows the id, "" for nothing.
    """
    suffix = f"__{item.get('id', '')}{count}"
    mime = item.get("mimeType") or ""
    native = MIME_TO_EXT.get(mime)
    if native:
        stem, tail = name[: -len(native)], native
    elif mime == FOLDER_MIME:
        stem, tail = name, ""
    else:
        base, dot, ext = name.rpartition(".")
        stem, tail = (base, f".{ext}") if dot and base else (name, "")
    if byte_length(suffix + tail) >= NAME_MAX_BYTES:
        stem, tail = name, ""
    room = max(NAME_MAX_BYTES - byte_length(suffix + tail), 0)
    return f"{truncate_bytes(stem, room)}{suffix}{tail}"


def listed_rows(items: Sequence[Mapping[str, Any]]) -> list[FileStat]:
    """One folder's items as its listing names them (``listed_names``).

    A row listed under its id keeps the name it shares in
    ``extra["shared_name"]``: what it would list as alone, which a change
    that names it (a replace, a move undone) compares and writes back.

    Args:
        items (Sequence[dict]): Drive file resources of one folder.
    """
    rows: list[FileStat] = []
    for item, name in zip(items, listed_names(items), strict=True):
        row = stat_from_item(item)
        if row.name != name:
            row = replace(
                row, name=name, extra={**row.extra, "shared_name": row.name}
            )
        rows.append(row)
    return rows


def _drive_names(rendered: str) -> list[str]:
    """The Drive names an item may hold to list as ``rendered``: that
    name, and the name without a Google file's suffix.

    Args:
        rendered (str): a vfs filename.
    """
    names = [rendered]
    for ext in MIME_TO_EXT.values():
        if rendered.endswith(ext) and len(rendered) > len(ext):
            names.append(rendered[: -len(ext)])
    return names


async def _named_siblings(
    drive: DriveApi,
    folder_id: str,
    drive_id: str | None,
    rendered: Collection[str],
) -> list[DriveFile]:
    """A folder's untrashed items that list as one of ``rendered`` or
    share it, from one query.

    Args:
        drive (DriveApi): the Drive client.
        folder_id (str): the folder.
        drive_id (str | None): its shared drive, None for My Drive.
        rendered (Collection[str]): the vfs filenames.
    """
    names = sorted({name for one in rendered for name in _drive_names(one)})
    files = await drive.list_files(folder_id, drive_id=drive_id, names=names)
    return [item for item in files if vfs_name(item) in rendered]


async def items_naming(
    drive: DriveApi,
    folder_id: str,
    drive_id: str | None,
    rendered: Collection[str],
) -> tuple[list[DriveFile], bool]:
    """The items that decide what a folder's listing names ``rendered``,
    and whether they are the whole folder.

    A name held once and without ``__`` is no alias and becomes none, so
    the items of those names decide it, read in one query. An alias is
    settled only by the whole folder, since any other group's ids may
    spell it too, so when a name is held twice or carries ``__`` the
    folder is listed. So is it for a ``∕``, which may be a ``/`` or a
    ``∕`` of the Drive name, where a query matches one spelling.

    Args:
        drive (DriveApi): the Drive client.
        folder_id (str): the folder.
        drive_id (str | None): its shared drive, None for My Drive.
        rendered (Collection[str]): the vfs filenames.
    """
    if not any("__" in one or SLASH in one for one in rendered):
        items = await _named_siblings(drive, folder_id, drive_id, rendered)
        held = [vfs_name(item) for item in items]
        if len(held) == len(set(held)):
            return items, False
    return await drive.list_files(folder_id, drive_id=drive_id), True


def resource_type_for(mime: str) -> str:
    """The gdrive resource type of a Drive MIME type.

    Args:
        mime (str): the item's ``mimeType``.
    """
    return _RESOURCE_TYPES.get(mime, "gdrive/file")


def stat_from_item(item: Mapping[str, Any]) -> FileStat:
    """The stat of one Drive file resource, as a listing, ``files.get``
    or an upload's reply returns it.

    Pure, so an upload's reply parses the same as a stat. A missing
    ``mimeType`` reads as a plain file: natives are refused before any
    upload, so a reply without one names bytes. ``extra`` carries what
    the functions handed the stat act on: the file id, its shared drive,
    its MIME type, the folders it was filed in, the Drive name when it
    holds a ``∕`` its path cannot tell from a ``/``, and the md5 and head
    revision a read checks.

    Args:
        item (dict[str, Any]): a Drive file resource with ``ITEM_FIELDS``.
    """
    name = vfs_name(item)
    mime = item.get("mimeType") or ""
    modified = item.get("modifiedTime", "")
    extra: dict[str, Any] = {"file_id": item.get("id"), "mime_type": mime}
    if item.get("driveId"):
        extra["drive_id"] = item["driveId"]
    if item.get("parents"):
        extra["parents"] = list(item["parents"])
    if SLASH in item.get("name", ""):
        extra["drive_name"] = item["name"]
    if mime == FOLDER_MIME:
        return FileStat(
            name=name, type=FileType.DIRECTORY, modified=modified, extra=extra
        )
    resource_type = resource_type_for(mime)
    ext = MIME_TO_EXT.get(mime)
    if item.get("md5Checksum"):
        extra["md5_checksum"] = item["md5Checksum"]
    if item.get("headRevisionId"):
        extra["head_revision_id"] = item["headRevisionId"]
    # Binary files download raw, so Drive's size is the rendered byte
    # length. Google-apps files render to JSON, so Drive's source size
    # must not become FileStat.size (see the CLAUDE.md FUSE rules); it
    # lives in extra instead.
    source_size = int(item.get("size") or item.get("quotaBytesUsed") or 0)
    if ext and source_size:
        extra["source_size"] = source_size
    size = (
        int(item["size"]) if not ext and item.get("size") is not None else None
    )
    return FileStat(
        name=name,
        size=size,
        type=FileType.FILE,
        content=content_type_for_path(name),
        modified=modified,
        fingerprint=drive_fingerprint(
            resource_type,
            item.get("md5Checksum"),
            item.get("headRevisionId"),
            modified,
        ),
        extra={**extra, "resource_type": resource_type},
    )


async def live_row(
    client: GDriveClient, path: PathSpec, entry: FileStat | None
) -> FileStat | None:
    """What is at ``path`` now, for a change about to be made to it.

    A listed row names its item by id, and another client may have moved,
    renamed or trashed the item since, or filed a newer item of its name
    beside it, which takes the name: a change made by that id would land
    on a file at another path. The items that decide the name are read
    (``items_naming``: one query, or the whole folder once an alias is
    in play). When they still give the path to the item, with the
    folders the listing gave it, its row answers; otherwise the folder's
    listing answers what it names at the path, None for nothing. A row
    that names no folder (a Shared Drive) is taken as is.

    Args:
        client (GDriveClient): Drive client.
        path (PathSpec): the path about to change.
        entry (FileStat | None): what its folder's listing named there.
    """
    row, _ = await live_beside(client, path, entry)
    return row


async def live_beside(
    client: GDriveClient, path: PathSpec, entry: FileStat | None
) -> tuple[FileStat | None, set[str]]:
    """What is at ``path`` now (``live_row``), and the ids of the items
    read to tell it: every one that shares its name among them.

    Args:
        client (GDriveClient): Drive client.
        path (PathSpec): the path about to change.
        entry (FileStat | None): what its folder's listing named there.
    """
    if entry is None:
        return None, set()
    folders = entry.extra.get("parents")
    if not folders:
        return entry, {entry.extra["file_id"]}
    drive = client.drive
    drive_id = entry.extra.get("drive_id")
    files, whole = await items_naming(
        drive, folders[0], drive_id, {entry.name}
    )
    row = next(
        (one for one in listed_rows(files) if one.name == entry.name), None
    )
    if whole or (
        row is not None
        and row.extra["file_id"] == entry.extra["file_id"]
        and row.extra.get("parents") == folders
    ):
        return row, {item["id"] for item in files}
    logger.debug("listed row for %s moved; listing again", path.virtual)
    files = await drive.list_files(folders[0], drive_id=drive_id)
    row = next(
        (one for one in listed_rows(files) if one.name == entry.name), None
    )
    return row, {item["id"] for item in files}


async def readdir(
    client: GDriveClient,
    path_spec: PathSpec,
    entry: FileStat | None = None,
) -> list[FileStat] | DirListing:
    """A folder's children, each as ``stat`` answers it.

    The mount root lists the scoped folder, or My Drive and the Shared
    Drives the account sees; any other folder is listed by the id its
    parent's listing named.

    Args:
        client (GDriveClient): Drive client.
        path_spec (PathSpec): the folder.
        entry (FileStat | None): what is at the folder.
    """
    target = path_spec.dir if path_spec.pattern else path_spec
    if not target.vfs_path.strip("/"):
        folder_id, drive_id = await root_context(client)
    elif entry is None:
        raise enoent(path_spec.virtual)
    elif entry.type is not FileType.DIRECTORY:
        # Listing a file's id answers with an empty child set rather than
        # an error, so the listing that named it decides: opendir(2) says
        # ENOTDIR for `ls /data/a.txt/x`.
        raise enotdir(path_spec.virtual)
    else:
        folder_id = entry.extra["file_id"]
        drive_id = entry.extra.get("drive_id")
    drive = client.drive
    files = await drive.list_files(folder_id=folder_id, drive_id=drive_id)
    rows = listed_rows(files)
    complete = True
    if folder_id == "root" and not target.vfs_path.strip("/"):
        # Shared Drive enumeration is best-effort: if the account can't list
        # them (missing scope, API error, network), still return My Drive
        # contents. A folder-scoped mount lists only the folder's children,
        # so shared drives never surface there.
        try:
            shared_drives = await drive.list_shared_drives()
        except (OSError, aiohttp.ClientError, GoogleApiError):
            logger.debug("Unable to list Google Shared Drives", exc_info=True)
            shared_drives = []
            complete = False
        existing_names = {row.name for row in rows}
        for d in shared_drives:
            filename = unique_shared_drive_name(d["name"], existing_names)
            existing_names.add(filename)
            rows.append(
                FileStat(
                    name=filename,
                    type=FileType.DIRECTORY,
                    extra={
                        "file_id": d["id"],
                        "mime_type": FOLDER_MIME,
                        "drive_id": d["id"],
                        "resource_type": "gdrive/shared_drive",
                    },
                )
            )
    # Deterministic vfs order: glob expansion and walkers follow readdir
    # order, so sort by rendered filename (Drive returns modifiedTime desc).
    rows.sort(key=lambda row: row.name)
    # A root whose Shared Drives could not be listed is short: kept as
    # rows, it would pin a My-Drive-only root as the whole listing until
    # it expired, hiding Shared Drives after the cause clears.
    return rows if complete else DirListing(rows, partial=True)


async def read_tree(
    client: GDriveClient,
    path: PathSpec,
    entry: FileStat | None = None,
    limit: int | None = None,
) -> dict[str, FileStat] | None:
    """Every item under a folder, each as its folder's listing renders it,
    read a level at a time (``list_level``): a query per level and corpus
    where a walk sends a listing per folder.

    The folder's own children are its listing, so the mount root keeps
    its Shared Drives and a folder that is not there raises what a
    listing raises. Each item sits under the name its folder's listing
    gives it, so of two items with one name the newest keeps it and the
    other takes its id (``listed_rows``). None when that listing is short
    (Shared Drives it could not list), or when a level below it fails, so
    the walk lists what is there and reports, or skips, each folder on
    its own.
    None too once it holds more than ``limit`` items, which no level
    is paged past.

    Args:
        client (GDriveClient): backend client.
        path (PathSpec): the directory.
        entry (FileStat | None): what is at the directory.
        limit (int | None): the most entries a walk can still keep.
    """
    listed = await readdir(client, path, entry)
    if isinstance(listed, DirListing):
        return None
    found: dict[str, FileStat] = {}
    level = _placed(found, "", listed, None)
    while level:
        if limit is not None and len(found) > limit:
            return None
        left = None if limit is None else limit - len(found) + 1
        try:
            children = await list_level(client, list(level.values()), left)
        except (OSError, aiohttp.ClientError, GoogleApiError) as exc:
            logger.debug(
                "drive tree of %s left to the walk: %s", path.virtual, exc
            )
            return None
        if left is not None and sum(map(len, children.values())) >= left:
            return None
        below: dict[str, tuple[str, str | None]] = {}
        for rel, (folder_id, drive_id) in level.items():
            rows = sorted(
                listed_rows(children[folder_id]), key=lambda row: row.name
            )
            below.update(_placed(found, rel, rows, drive_id))
        level = below
    if limit is not None and len(found) > limit:
        return None
    return found


def _placed(
    found: dict[str, FileStat],
    rel: str,
    rows: list[FileStat],
    drive_id: str | None,
) -> dict[str, tuple[str, str | None]]:
    """Put a folder's rows into a tree read, and answer the folders among
    them by path, each with its id and shared drive.

    Args:
        found (dict[str, FileStat]): the tree read so far.
        rel (str): the folder's path below the read's top, "" for the top.
        rows (list[FileStat]): the folder's rows, in listing order.
        drive_id (str | None): the folder's shared drive.
    """
    folders: dict[str, tuple[str, str | None]] = {}
    for row in rows:
        key = f"{rel}/{row.name}" if rel else row.name
        found[key] = row
        folders.pop(key, None)
        if row.type is FileType.DIRECTORY:
            folders[key] = (
                str(row.extra["file_id"]),
                row.extra.get("drive_id") or drive_id,
            )
    return folders
