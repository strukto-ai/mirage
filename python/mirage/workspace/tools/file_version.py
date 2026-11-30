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

import base64
import hashlib
import logging
import posixpath

from mirage.errors.fs import stale_write
from mirage.utils.path import resolve_path
from mirage.workspace.files import Files, reader_of

logger = logging.getLogger(__name__)


def fingerprint(content: bytes) -> str:
    """Version stamp for one file's stored bytes.

    Args:
        content (bytes): The bytes to stamp.

    Returns:
        str: A base64url digest, matching the TypeScript tracker's stamp.
    """
    digest = hashlib.sha256(content).digest()
    return base64.urlsafe_b64encode(digest).rstrip(b"=").decode("ascii")


class FileVersionTracker:
    """Refuses a write to a file that moved under the agent.

    Two stamps are kept per path because a read and an edit are
    different promises: `read` records what the agent was shown, and
    `read_for_edit` records what it is about to rewrite. A plain write
    is checked against the read stamp, an edit against the edit stamp.

    Stamps cover the rendered bytes, which is what the read tool hands
    the agent. The TypeScript tracker stamps the stored bytes instead;
    here that would let `edit` search bytes the agent never saw, since
    this side's read tool has always rendered.

    Args:
        vfs (Files): The file API to read and write through, run as the
            session whose reads are tracked.
        enabled (bool): False serves every call unchecked.
    """

    def __init__(self, vfs: Files, enabled: bool = True) -> None:
        self.vfs = vfs
        self._enabled = enabled
        self._read_versions: dict[str, str] = {}
        self._edit_versions: dict[str, str] = {}
        self._writes: dict[str, int] = {}
        self._seen: set[str] = set()

    def key(self, path: str) -> str:
        """The stamp key for a path: one key per file, not per spelling.

        `ops.read` and `ops.write` follow the namespace symlink table, so
        `/alias` and `/target` are the same file. Keying by the caller's
        spelling would give each its own stamp, and an edit that arrived
        through the other name would find no prior version and skip the
        staleness check entirely. The dots go after the links they sit
        behind, so ``/w/./a.txt`` and ``/w/a.txt`` share a stamp while
        ``link/..`` climbs from where the link leads.

        Args:
            path (str): Virtual path as the agent spelled it.

        Returns:
            str: The path with symlink prefixes resolved and its dots
            collapsed.
        """
        reader = reader_of(self.vfs)
        if not reader.linked:
            return resolve_path(path, "/")
        inner = posixpath.normpath(reader.follow(path))
        return posixpath.normpath(reader.follow(resolve_path(inner, "/")))

    async def _current_version(self, path: str) -> str | None:
        if not await self.vfs.exists(path):
            return None
        return fingerprint(await self.vfs.read(path))

    async def _assert_version(self, path: str, expected: str) -> None:
        if await self._current_version(path) != expected:
            raise stale_write(path)

    async def _record_write(self, path: str, key: str) -> None:
        # Stamp what a later read will return, not the bytes handed in.
        # A mount whose read op renders answers with something other than
        # what was stored, so stamping the input would make the very next
        # write or edit look stale with nobody having touched the file.
        if not self._enabled:
            return
        self._writes[key] = self._writes.get(key, 0) + 1
        version = await self._current_version(path)
        if version is None:
            self._read_versions.pop(key, None)
        else:
            self._read_versions[key] = version
        self._edit_versions.pop(key, None)

    def has_read(self, path: str) -> bool:
        """Whether a write may overwrite the file: the agent was shown all
        of it, or wrote all of it, since this tracker started, or nothing
        is checked. A read of a few lines does not count, so a write never
        replaces lines the agent did not see.

        Args:
            path (str): Virtual path.
        """
        return not self._enabled or self.key(path) in self._seen

    def mark_seen(self, path: str) -> None:
        """Record that the agent was shown all of the file.

        Args:
            path (str): Virtual path.
        """
        if self._enabled:
            self._seen.add(self.key(path))

    async def read(self, path: str) -> bytes:
        """Read a file and record what the agent was shown.

        The bytes fetched may predate a write that lands while the read
        is in flight, so such a read fetches once more: the agent is
        never shown bytes older than a write it already saw finish. A
        write that lands during the second fetch too leaves the stamp of
        what was shown, and the next write is refused as stale.

        Args:
            path (str): Virtual path.

        Returns:
            bytes: The stored bytes.
        """
        key = self.key(path)
        writes = self._writes.get(key)
        content = await self.vfs.read(path)
        if not self._enabled:
            return content
        if self._writes.get(key) != writes:
            content = await self.vfs.read(path)
        self._read_versions[key] = fingerprint(content)
        return content

    async def read_for_edit(self, path: str) -> bytes:
        """Read a file the agent is about to rewrite.

        Args:
            path (str): Virtual path.

        Returns:
            bytes: The stored bytes.

        Raises:
            StaleWriteError: The file moved since it was last read.
        """
        content = await self.vfs.read(path)
        if not self._enabled:
            return content
        key = self.key(path)
        version = fingerprint(content)
        read_version = self._read_versions.get(key)
        if read_version is not None and read_version != version:
            raise stale_write(path)
        self._edit_versions[key] = version
        return content

    async def write(self, path: str, content: str) -> None:
        """Write a file, refusing if it moved since it was read.

        Args:
            path (str): Virtual path.
            content (str): Text to write.

        Raises:
            StaleWriteError: The file moved since it was last read.
        """
        key = self.key(path)
        if self._enabled:
            read_version = self._read_versions.get(key)
            if read_version is not None:
                await self._assert_version(path, read_version)
        await self.vfs.write(path, content.encode("utf-8"))
        await self._record_write(path, key)
        if self._enabled:
            self._seen.add(key)

    async def batch_write(
        self, files: list[tuple[str, str]], edits: bool = False
    ) -> list[Exception | None]:
        """Write several files together, refusing all of them when any
        moved since it was read: every stamp is checked before any file
        is written. The files then go through ``Files.batch_write``, so a
        store that writes a batch lands them together, and each file
        written is stamped as ``write`` stamps one. A file whose stamp
        cannot be read back is still answered as written; it keeps the
        stamps it had, so the next write or edit of it asks for a fresh
        read.

        Args:
            files (list[tuple[str, str]]): each virtual path with its
                text; no file twice.
            edits (bool): check each file against its edit stamp, as
                ``write_edit`` does, rather than its read stamp.

        Returns:
            list[Exception | None]: one answer per file, in order: None
            for a file written, else why it was not.

        Raises:
            StaleWriteError: A file moved since it was last read.
        """
        keys = [self.key(path) for path, _ in files]
        if self._enabled:
            stamps = self._edit_versions if edits else self._read_versions
            for (path, _), key in zip(files, keys, strict=True):
                expected = stamps.get(key)
                if expected is not None:
                    await self._assert_version(path, expected)
        outcomes = await self.vfs.batch_write(
            [(path, content.encode("utf-8")) for path, content in files]
        )
        for (path, _), key, outcome in zip(files, keys, outcomes, strict=True):
            if outcome is not None:
                continue
            try:
                await self._record_write(path, key)
            except Exception as exc:
                logger.debug(
                    "stamping %s after its write failed: %s", path, exc
                )
                continue
            if self._enabled and not edits:
                self._seen.add(key)
        return outcomes

    async def write_edit(self, path: str, content: str) -> None:
        """Write an edit, refusing if it moved since it was read for edit.

        Args:
            path (str): Virtual path.
            content (str): Text to write.

        Raises:
            StaleWriteError: The file moved since it was read for edit.
        """
        key = self.key(path)
        if self._enabled:
            edit_version = self._edit_versions.get(key)
            if edit_version is not None:
                await self._assert_version(path, edit_version)
        await self.vfs.write(path, content.encode("utf-8"))
        await self._record_write(path, key)
