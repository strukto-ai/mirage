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

import json
import logging
from collections.abc import Mapping
from datetime import datetime, timezone
from http import HTTPStatus
from typing import Any, NotRequired, TypedDict, cast

from mirage.core.gdrive.api import DriveApi
from mirage.core.gdrive.client import GDriveClient
from mirage.core.gdrive.fs.readdir import (
    items_naming,
    listed_names,
    unique_shared_drive_name,
    vfs_name,
)
from mirage.core.gdrive.resolve import root_context
from mirage.core.google.constants import FOLDER_MIME
from mirage.core.google.errors import GoogleApiError
from mirage.core.google.types import DriveFile
from mirage.events.base import DeltaHook
from mirage.events.delta import (
    changes_under,
    folder_path,
    just_made,
    lost_at,
    moved_below,
    settle,
)
from mirage.events.payload import virtual_of
from mirage.types import Delta, FileChangeKind, PathSpec

logger = logging.getLogger(__name__)


class FeedState(TypedDict):
    """What a Drive change-feed checkpoint holds."""

    token: str
    seen: NotRequired[dict[str, str]]
    root: NotRequired[str]
    folders: NotRequired[dict[str, list[str]]]


def _decode(checkpoint: str | None) -> FeedState | None:
    """What a change-feed checkpoint holds, None for a baseline.

    Args:
        checkpoint (str | None): What the previous read handed out.
    """
    if checkpoint is None:
        return None
    data = json.loads(checkpoint)
    state = data.get("drive") if isinstance(data, dict) else None
    if not isinstance(state, dict) or not isinstance(state.get("token"), str):
        return None
    return cast(FeedState, state)


def _is_folder(item: Mapping[str, Any]) -> bool:
    """Whether a changed item is a folder the hook places by name; a
    shared drive's root is named by the root listing instead.

    Args:
        item (dict[str, Any]): A Drive file or folder.
    """
    if item.get("mimeType") != FOLDER_MIME:
        return False
    return not (item.get("driveId") and not item.get("parents"))


def _relative(root: PathSpec, virtual: str) -> str:
    """A virtual path on the mount as a path below its root, "" for the
    root itself.

    Args:
        root (PathSpec): Event root.
        virtual (str): A virtual path on the root's mount.
    """
    top = virtual_of(root, "")
    return virtual.strip("/") if top == "/" else virtual[len(top) :].strip("/")


class _Places:
    """Where items sit on a Drive mount, found by their parents up to the
    mount root, for one read.

    Each folder looked up is kept (the name its folder's listing gives
    it, and its parent, by id) in ``folders``, which the checkpoint
    carries to the next read.
    """

    def __init__(
        self,
        drive: DriveApi,
        top: str,
        scoped: bool,
        folders: dict[str, list[str]],
    ) -> None:
        """Args:
        drive (DriveApi): The account's Drive client.
        top (str): The mount root's folder id.
        scoped (bool): Whether the mount is scoped to a folder.
        folders (dict[str, list[str]]): Each known folder's name and
            parent, by id; "" for a parent outside the mount.
        """
        self.folders = folders
        self._drive = drive
        self._top = top
        self._scoped = scoped
        self._drives: dict[str, str] | None = None
        self._drive_roots: set[str] = set()

    def kept(self) -> dict[str, list[str]]:
        """The folders the checkpoint carries: every one looked up but a
        shared drive's root, whose name the root listing assigns afresh
        whenever My Drive's own top entries change."""
        return {
            k: v for k, v in self.folders.items() if k not in self._drive_roots
        }

    async def under(self, parents: list[str]) -> str | None:
        """The mount path of the folder an item sits in, "" for the root,
        None when it is outside the mount.

        Args:
            parents (list[str]): The item's parents.
        """
        if not parents:
            return None
        if parents[0] == self._top:
            return ""
        return await self.folder(parents[0])

    async def folder(self, folder_id: str) -> str | None:
        """The mount path of a folder, None when it is outside the mount.

        Args:
            folder_id (str): The folder's id.
        """
        return await folder_path(
            folder_id, self._top, self.folders, self._look_up
        )

    async def folder_at(self, path: str) -> str | None:
        """The id of the folder at a mount path, among those looked up,
        None when none is.

        Args:
            path (str): The folder's path below the mount root.
        """
        if not path:
            return self._top
        for folder_id in list(self.folders):
            if await self.folder(folder_id) == path:
                return folder_id
        return None

    async def listed(self, item: DriveFile, parent: str) -> str:
        """The name its folder's listing gives ``item``: its own, or with
        its id when a newer item beside it shares it.

        Args:
            item (DriveFile): A Drive folder.
            parent (str): The folder it sits in.
        """
        siblings, _ = await items_naming(
            self._drive, parent, item.get("driveId"), {vfs_name(item)}
        )
        for sibling, name in zip(
            siblings, listed_names(siblings), strict=True
        ):
            if sibling.get("id") == item.get("id"):
                return name
        return vfs_name(item)

    async def _look_up(self, folder_id: str) -> list[str] | None:
        """A folder's name and parent, None when it is gone; a shared drive's
        root sits under an unscoped mount's root by the name its listing
        gives it, and nowhere on a scoped one.

        Args:
            folder_id (str): The folder's id.
        """
        try:
            item = await self._drive.get_file(folder_id)
        except GoogleApiError as exc:
            if exc.status != HTTPStatus.NOT_FOUND:
                raise
            logger.debug("drive folder %s is gone: %s", folder_id, exc)
            return None
        parents = item.get("parents") or []
        if item.get("driveId") and not parents:
            self._drive_roots.add(folder_id)
            name = "" if self._scoped else await self._drive_name(folder_id)
            return [name, self._top if name else ""]
        if not parents:
            return [vfs_name(item), ""]
        return [
            await self.listed(cast(DriveFile, item), parents[0]),
            parents[0],
        ]

    async def _drive_name(self, drive_id: str) -> str:
        """The name the root listing gives a shared drive, "" when the
        account no longer lists it.

        Args:
            drive_id (str): The shared drive's id.
        """
        if self._drives is None:
            taken = set(listed_names(await self._drive.list_files("root")))
            self._drives = {}
            for shared in await self._drive.list_shared_drives():
                name = unique_shared_drive_name(shared["name"], taken)
                taken.add(name)
                self._drives[shared["id"]] = name
        return self._drives.get(drive_id, "")


class GDriveDeltaHook:
    """Checkpointed delta over Drive's change feed.

    Drive pings a channel with no body, so a ping reads ``changes.list``
    from the page token the last read handed out. A change names an item
    by id, with its name and parents, so the hook places it by its
    parents up to the mount root, keeping each folder it has looked up
    (name and parent, by id) in the checkpoint, where the folders' own
    changes keep them current. An item whose parents never reach the
    root is outside the mount. The checkpoint also keeps the path of each
    item a read placed: one that moves leaves that path, with everything
    below a folder, and one deleted, trashed or no longer shared leaves
    it. An item seen for the first time is created when it is as Drive
    made it (its created and modified times agree) and updated
    otherwise; one removed before any
    read placed it names nothing, and is left to the index's expiry. On
    an unscoped mount, whose root lists the shared drives, a shared drive
    made, renamed or left reports the root as unknown. Each read first
    applies the feed's folder renames and moves, so an item listed before
    its folder is still placed where the folder is now, and a shared
    drive is named afresh each read, as the root listing may rename it.
    An item the feed lists more than once is taken at its last change.
    """

    def __init__(self, client: GDriveClient) -> None:
        """Args:
        client (GDriveClient): Backend handle.
        """
        self._client = client

    async def pull(self, root: PathSpec, checkpoint: str | None) -> Delta:
        """Return the changes under ``root`` since ``checkpoint``.

        Args:
            root (PathSpec): Event root.
            checkpoint (str | None): The previous read's state, or None
                for a baseline.
        """
        drive = self._client.drive
        observed = datetime.now(timezone.utc)
        folder_id, _ = await root_context(self._client)
        scoped = folder_id != "root"
        state = _decode(checkpoint)
        if state is None:
            token = await drive.start_page_token()
            top = folder_id if scoped else (await drive.get_file("root"))["id"]
            return Delta(
                (),
                _encode(token, top, {}, {}),
            )
        found, token = await drive.list_changes(state["token"])
        top = str(state["root"])
        places = _Places(
            drive,
            top,
            scoped,
            {k: list(v) for k, v in (state.get("folders") or {}).items()},
        )
        seen: dict[str, str] = dict(state.get("seen") or {})
        changes: list[tuple[FileChangeKind, str]] = []
        unknown = False
        latest: dict[str, tuple[str, DriveFile | None, bool]] = {}
        for change in found:
            if change.get("changeType") == "drive":
                unknown = unknown or not scoped
                continue
            item_id = change.get("fileId")
            if not isinstance(item_id, str):
                continue
            item = change.get("file")
            if not isinstance(item, dict):
                item = None
            gone = bool(
                change.get("removed") or item is None or item.get("trashed")
            )
            if item_id == top:
                if gone:
                    changes.append(
                        (FileChangeKind.DELETE, virtual_of(root, ""))
                    )
                continue
            latest.pop(item_id, None)
            latest[item_id] = (item_id, item, gone)
        entries = list(latest.values())
        for item_id, _, _ in entries:
            if item_id not in seen and item_id in places.folders:
                placed = await places.folder(item_id)
                if placed is not None:
                    seen[item_id] = virtual_of(root, placed)
        before = _Places(drive, top, scoped, dict(places.folders))
        for item_id, item, gone in entries:
            if item is not None and _is_folder(item):
                parents = item.get("parents") or [""]
                places.folders[item_id] = [vfs_name(item), parents[0]]
            elif gone:
                places.folders.pop(item_id, None)
        moves: dict[str, str | None] = {}
        shares = await _Shares.read(drive, places, root, entries, seen)
        for item_id, item, _ in entries:
            if item_id in places.folders and item_id in shares.listed:
                places.folders[item_id][0] = shares.listed[item_id]
        await shares.follow(before, places, root, seen, moves)
        for item_id, item, gone in entries:
            where = None
            if item is not None:
                base = await places.under(item.get("parents") or [])
                if base is not None:
                    name = shares.listed.get(item_id, vfs_name(item))
                    where = virtual_of(root, f"{base}/{name}")
            if gone and where is not None:
                seen.setdefault(item_id, where)
            now = None if gone else where
            made = item is not None and just_made(
                item.get("createdTime"), item.get("modifiedTime")
            )
            was = settle(changes, seen, item_id, now, made)
            if was is not None and was != now:
                moves[was] = now
        moved_below(
            seen, moves, {item_id for item_id, _, _ in entries} | shares.placed
        )
        changes.extend(
            (FileChangeKind.UNKNOWN, virtual_of(root, folder))
            for folder in sorted(shares.crowded)
        )
        events = changes_under(root, changes, observed)
        if unknown:
            events.append(lost_at(root, observed))
        return Delta(
            tuple(events),
            _encode(token, top, places.kept(), seen),
        )


async def _folder_was(
    places: _Places, root: PathSpec, seen: dict[str, str], path: str
) -> str | None:
    """The id of the folder that was at a mount path when the last read
    ended: one placed there then, else one there now, None for none.

    Args:
        places (_Places): Where folders sit.
        root (PathSpec): Event root.
        seen (dict[str, str]): Each placed item's path, by id, as the
            last read left them.
        path (str): The folder's path below the mount root.
    """
    if path:
        for folder_id in places.folders:
            was = seen.get(folder_id)
            if was is not None and _relative(root, was) == path:
                return folder_id
    return await places.folder_at(path)


class _Shares:
    """How the names items share fall in the folders one read touches.

    Drive lets items of a folder share a name, and a listing names the
    newest by it and each older one by its id (``listed_names``), so a
    change to one of them moves the others' paths: a newer one filed
    takes the name, the newest leaving gives it back. Each folder an item
    of the read is in, or left, is asked once for the items that decide
    those names (``items_naming``). A folder where an item the feed did not
    name holds a name beside another, or one the read's newest left, or
    whose id a touched name spells, is crowded: names moved there past what
    the feed says, so it is reported UNKNOWN for a fresh inventory.
    """

    def __init__(self) -> None:
        self.listed: dict[str, str] = {}
        self.crowded: set[str] = set()
        self.placed: set[str] = set()
        self._crowded_folders: set[str] = set()
        self._siblings: list[tuple[str, DriveFile]] = []

    @classmethod
    async def read(
        cls,
        drive: DriveApi,
        places: _Places,
        root: PathSpec,
        entries: list[tuple[str, DriveFile | None, bool]],
        seen: dict[str, str],
    ) -> "_Shares":
        """Ask each touched folder for the items of the touched names.

        Args:
            drive (DriveApi): The account's Drive client.
            places (_Places): Where folders sit.
            root (PathSpec): Event root.
            entries (list): Each changed item, by id, with its gone flag.
            seen (dict[str, str]): Each placed item's path, by id.
        """
        shares = cls()
        changed = {item_id for item_id, _, _ in entries}
        wanted: dict[str, set[str]] = {}
        left: dict[str, set[str]] = {}
        corpus: dict[str, str | None] = {}
        for item_id, item, gone in entries:
            slot = None
            if item is not None and item.get("parents"):
                parent = item["parents"][0]
                base = await places.under(item["parents"])
                if base is not None:
                    slot = (parent, vfs_name(item))
                    wanted.setdefault(parent, set()).add(slot[1])
                    if gone:
                        left.setdefault(parent, set()).add(slot[1])
                    corpus[parent] = item.get("driveId")
            was = seen.get(item_id)
            if was is None:
                continue
            old_dir, _, old_name = _relative(root, was).rpartition("/")
            folder = await _folder_was(places, root, seen, old_dir)
            base = None if folder is None else await places.folder(folder)
            if folder is None or base is None:
                shares.crowded.add(old_dir)
                continue
            if gone or slot != (folder, old_name):
                wanted.setdefault(folder, set()).add(old_name)
                left.setdefault(folder, set()).add(old_name)
                corpus.setdefault(
                    folder, item.get("driveId") if item is not None else None
                )
        for folder, names in wanted.items():
            siblings, _ = await items_naming(
                drive, folder, corpus.get(folder), names
            )
            held: dict[str, int] = {}
            kept: set[str] = set()
            for sibling in siblings:
                name = vfs_name(sibling)
                held[name] = held.get(name, 0) + 1
                if sibling["id"] not in changed:
                    kept.add(name)
            for name in names & kept:
                if held[name] > 1 or name in left.get(folder, set()):
                    shares._crowded_folders.add(folder)
            for sibling, name in zip(
                siblings, listed_names(siblings), strict=True
            ):
                shares.listed[sibling["id"]] = name
                if sibling["id"] not in changed:
                    shares._siblings.append((folder, sibling))
                    # A touched name may spell this item's alias.
                    if any(f"__{sibling['id']}" in one for one in names):
                        shares._crowded_folders.add(folder)
        return shares

    async def follow(
        self,
        before: _Places,
        places: _Places,
        root: PathSpec,
        seen: dict[str, str],
        moves: dict[str, str | None],
    ) -> None:
        """Carry what the read did not name to the names it lists under
        now: a kept folder's name, and a placed item's path, a folder's
        new path among ``moves`` so what it holds follows. Each path it
        writes is where the item is now, so it joins ``placed``, which
        the read's folder moves leave as it is. A kept folder no read has
        named is placed first where the last read left it, since paths
        below it are kept. Every kept folder's name is settled before any
        path is read, so a path below a folder the read renamed is the
        folder's new one, and so is a crowded folder's.

        Args:
            before (_Places): Where folders sat when the last read ended.
            places (_Places): Where folders sit.
            root (PathSpec): Event root.
            seen (dict[str, str]): Each placed item's path, by id.
            moves (dict[str, str | None]): Each moved folder's old path
                and its new one.
        """
        for folder, sibling in self._siblings:
            if sibling["id"] in places.folders:
                if (
                    sibling["id"] not in seen
                    and sibling["id"] in before.folders
                ):
                    placed = await before.folder(sibling["id"])
                    if placed is not None:
                        seen[sibling["id"]] = virtual_of(root, placed)
                places.folders[sibling["id"]] = [
                    self.listed[sibling["id"]],
                    folder,
                ]
        for folder in self._crowded_folders:
            path = await places.under([folder])
            if path is not None:
                self.crowded.add(path)
        for folder, sibling in self._siblings:
            sibling_id = sibling["id"]
            name = self.listed[sibling_id]
            was = seen.get(sibling_id)
            base = await places.under([folder])
            if was is None or base is None:
                continue
            now = virtual_of(root, f"{base}/{name}")
            self.placed.add(sibling_id)
            if was == now:
                continue
            seen[sibling_id] = now
            if sibling.get("mimeType") == FOLDER_MIME:
                moves[was] = now


def _encode(
    token: str,
    top: str,
    folders: dict[str, list[str]],
    seen: dict[str, str],
) -> str:
    """Encode the state the next read starts from.

    Args:
        token (str): The page token the next read starts at.
        top (str): The mount root's folder id.
        folders (dict[str, list[str]]): Each known folder's name and
            parent, by id.
        seen (dict[str, str]): Each placed item's path, by id.
    """
    state = {"token": token, "root": top, "folders": folders, "seen": seen}
    return json.dumps({"drive": state}, sort_keys=True)


def build_delta_hook(client: GDriveClient) -> DeltaHook:
    """Build the Google Drive delta hook (``GDriveDeltaHook``).

    Args:
        client (GDriveClient): Backend handle.
    """
    return GDriveDeltaHook(client)
