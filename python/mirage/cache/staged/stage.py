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

from collections.abc import Iterable
from contextlib import AbstractAsyncContextManager

from mirage.cache.lock import KeyHold, KeyLock
from mirage.cache.staged.types import StagedFile
from mirage.cache.types import Measured
from mirage.errors.fs import edquot
from mirage.types import PathSpec, Visibility
from mirage.utils.key_prefix import under_path


class StagedRoom:
    """The bytes every unit of one workspace holds at once, against the
    workspace's ``staged_limit``.

    Args:
        limit (int): the most bytes the units may hold together.
    """

    def __init__(self, limit: int) -> None:
        self.limit = limit
        self.held = 0

    def take(self, size: int, path: PathSpec) -> None:
        """Hold ``size`` more bytes, or refuse the write with EDQUOT.

        Args:
            size (int): the bytes the write adds; a write that shrinks a
                held file gives its bytes back instead.
            path (PathSpec): the file written, for the refusal.

        Raises:
            QuotaExceededError: the units would hold more than the limit.
        """
        self.check(size, path)
        self.held += size

    def check(self, size: int, path: PathSpec) -> None:
        """Refuse with EDQUOT a write that would add ``size`` bytes past
        the limit, holding nothing.

        Args:
            size (int): the bytes the write would add.
            path (PathSpec): the file written, for the refusal.

        Raises:
            QuotaExceededError: the units would hold more than the limit.
        """
        if size > 0 and self.held + size > self.limit:
            raise edquot(path)

    def give(self, size: int) -> None:
        """Give back ``size`` bytes a unit no longer holds.

        Args:
            size (int): the bytes given back.
        """
        self.held -= size


class Stage:
    """The writes one unit holds on its staged mounts until it ends: one
    command, or one tool call.

    Only the unit itself reads what it holds; every other command and
    session reads the stores, which take the files once the unit ends.
    A file is held whole, with the version the session had seen of it
    when the unit first wrote it, which its landing is checked against.

    Args:
        room (StagedRoom): the room the workspace's units share.
    """

    def __init__(self, room: StagedRoom) -> None:
        self._room = room
        self._files: dict[str, StagedFile] = {}
        self._landed: set[str] = set()
        self._closed = False
        self._writing = KeyLock()

    def __bool__(self) -> bool:
        return bool(self._files)

    @property
    def open(self) -> bool:
        """Whether the unit still holds its writes: once it ends, a write
        it makes late (a stream pulled after it settled) lands at once."""
        return not self._closed

    def close(self) -> None:
        """End the unit: it holds no write it makes from now on."""
        self._closed = True

    def drop(self) -> None:
        """End the unit and land none of what it holds, as a cancelled
        unit does."""
        self._closed = True
        self.release(self.files())

    @property
    def limit(self) -> int:
        """The most bytes the workspace's units may hold together."""
        return self._room.limit

    def writing(self, virtual: str) -> AbstractAsyncContextManager[KeyHold]:
        """Hold the unit's file at ``virtual`` for one write, so two writes
        of it at once each build on what the other left.

        Args:
            virtual (str): the file's virtual path.
        """
        return self._writing.with_lock(virtual)

    def ensure_room(self, path: PathSpec, size: int) -> None:
        """Refuse with EDQUOT, before its bytes are made, a write that
        would leave the unit holding ``size`` bytes for ``path`` past the
        workspace's ``staged_limit``; what it holds there now is given
        back first.

        Args:
            path (PathSpec): the file.
            size (int): the bytes it would hold for it.

        Raises:
            QuotaExceededError: holding them would pass the limit.
        """
        old = self._files.get(path.virtual)
        self._room.check(size - (0 if old is None else len(old.data)), path)

    def held(self, virtual: str) -> StagedFile | None:
        """The file the unit holds at ``virtual``, None when it holds
        none there.

        Args:
            virtual (str): the file's virtual path.
        """
        return self._files.get(virtual)

    def hold(
        self,
        path: PathSpec,
        prefix: str,
        data: bytes,
        base: Measured | None,
        vis: Visibility | None = None,
        appended: bool = False,
        mount_id: str = "",
    ) -> None:
        """Hold ``data`` for ``path``: its whole content, or with
        ``appended`` all the unit has appended to it.

        A file held already keeps the version its first whole write was
        based on, since that is what the unit's change to it starts from;
        an append depends on no version, so a file only appended to takes
        the one its first whole write is based on.

        Args:
            path (PathSpec): the file.
            prefix (str): the prefix of the mount it lands on.
            data (bytes): its whole content, or the bytes appended.
            base (Measured | None): the version the session has seen of
                it, ABSENT for no file, None where it never looked.
            vis (Visibility | None): the session's view.
            appended (bool): ``data`` is what the unit appended.
            mount_id (str): the mount holding it, which must still serve
                ``prefix`` for it to land.

        Raises:
            QuotaExceededError: holding it would pass the workspace's
                ``staged_limit``.
        """
        old = self._files.get(path.virtual)
        self._room.take(
            len(data) - (0 if old is None else len(old.data)), path
        )
        self._files[path.virtual] = StagedFile(
            path,
            prefix,
            data,
            base if old is None or old.appended else old.base,
            vis,
            appended,
            mount_id,
        )

    def files(self) -> list[StagedFile]:
        """Every file the unit holds, in the order it first held them."""
        return list(self._files.values())

    def under(self, virtual: str) -> list[StagedFile]:
        """The files the unit holds at ``virtual`` or below it.

        Args:
            virtual (str): a file or a folder.
        """
        return [
            f
            for f in self._files.values()
            if under_path(f.path.virtual, virtual)
        ]

    def names_in(self, folder: str) -> list[str]:
        """The virtual paths of the files the unit holds directly in
        ``folder``.

        Args:
            folder (str): the folder listed.
        """
        parent = folder.rstrip("/") or "/"
        return [
            virtual
            for virtual in self._files
            if (virtual.rsplit("/", 1)[0] or "/") == parent
        ]

    def note_landed(self, held: StagedFile) -> None:
        """Note that a landing of the unit wrote ``held``: a landing that
        fails after it is not that file's failure.

        Args:
            held (StagedFile): a file the unit held.
        """
        self._landed.add(held.path.virtual)

    def landed(self, virtual: str) -> bool:
        """Whether a landing of the unit wrote the file at ``virtual``.

        Args:
            virtual (str): the file's virtual path.
        """
        return virtual in self._landed

    def release(self, files: Iterable[StagedFile]) -> None:
        """Stop holding ``files``: they landed, or the unit dropped them.

        Args:
            files (Iterable[StagedFile]): files the unit holds.
        """
        for held in files:
            if self._files.get(held.path.virtual) is held:
                del self._files[held.path.virtual]
                self._room.give(len(held.data))
