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
from collections.abc import Awaitable, Callable
from typing import NamedTuple

from mirage.errors.fs import is_aborting, stale_write
from mirage.io.memory import run_with_memory
from mirage.utils.path import resolve_path
from mirage.workspace.agent.constants import READ_BYTES
from mirage.workspace.agent.errors import ReadTooLongError
from mirage.workspace.agent.io_text import held_lines, whole_or_stream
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


async def _read_bytes(vfs: Files, path: str) -> bytes:
    """Bypass renderers so reads, edits and version checks see the same bytes."""
    return await vfs.read(path, raw=True)


class Fetched(NamedTuple):
    """What a read brought back: all of a file, or only the lines asked
    for, if they fit."""

    data: bytes
    whole: bool
    refused: str | None = None


class FileVersionTracker:
    """Refuses a write to a file that moved under the agent.

    An edit checks the latest read, including a preview, and stamps the
    version it will modify. A whole-file write checks the version shown
    in full. A preview of a newer version cannot authorize an overwrite.

    Reads, edits and version checks use the same stored bytes. A filetype
    renderer can produce a view that would corrupt the file if written back.

    Args:
        vfs (Files): The file API to read and write through, run as the
            session whose reads are tracked.
        enabled (bool): False serves every call unchecked.
    """

    def __init__(self, vfs: Files, enabled: bool = True) -> None:
        self.vfs = vfs
        self._enabled = enabled
        self._read_versions: dict[str, str] = {}
        self._writes: dict[str, int] = {}
        self._full_versions: dict[str, str] = {}
        self._too_long: set[str] = set()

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
        return fingerprint(await _read_bytes(self.vfs, path))

    async def _assert_version(
        self, path: str, key: str, edit_version: str | None
    ) -> None:
        expected = (
            edit_version
            if edit_version is not None
            else self._read_versions.get(key)
        )
        if expected is None:
            # A read running beside this write found the file too long to
            # show whole.
            if key in self._too_long and await self.vfs.exists(path):
                raise stale_write(path)
            return
        incomplete = (
            edit_version is None and self._full_versions.get(key) != expected
        )
        if incomplete or await self._current_version(path) != expected:
            raise stale_write(path)

    async def _record_write(
        self, path: str, key: str, edit_version: str | None
    ) -> None:
        # Stamp what a later read will return, not the bytes handed in.
        # A mount whose read op renders answers with something other than
        # what was stored, so stamping the input would make the very next
        # write or edit look stale with nobody having touched the file.
        if not self._enabled:
            return
        self._writes[key] = self._writes.get(key, 0) + 1
        if edit_version is None:
            self._too_long.discard(key)
        version = await self._current_version(path)
        if version is None:
            self._read_versions.pop(key, None)
            self._full_versions.pop(key, None)
        else:
            self._read_versions[key] = version
            if (
                edit_version is None
                or self._full_versions.get(key) == edit_version
            ):
                self._full_versions[key] = version

    def has_read(self, path: str) -> bool:
        """Whether a write may overwrite the file: the agent was shown all
        of it, or wrote all of it, since this tracker started, or nothing
        is checked. A read of a few lines does not count, so a write never
        replaces lines the agent did not see.

        Args:
            path (str): Virtual path.
        """
        if not self._enabled:
            return True
        key = self.key(path)
        version = self._full_versions.get(key)
        return version is not None and version == self._read_versions.get(key)

    def read_too_long(self, path: str) -> bool:
        """Whether the last read of the file found it too long to be shown
        whole.

        Args:
            path (str): Virtual path.
        """
        return self.key(path) in self._too_long

    async def read(self, path: str) -> tuple[bytes, Callable[[], None]]:
        """Read all of a file, and record what the agent was shown.

        Args:
            path (str): Virtual path.

        Returns:
            tuple[bytes, Callable[[], None]]: The stored bytes and a
            callback to use only when this entire version was shown.
        """

        async def fetch() -> Fetched:
            return Fetched(await _read_bytes(self.vfs, path), True)

        found, mark_seen = await self._record(path, fetch)
        return found.data, mark_seen

    async def read_lines(
        self, path: str, skip: int, limit: int
    ) -> tuple[Fetched, Callable[[], None]]:
        """Read a file for a few of its lines: all of it, as ``read``
        does, or only those lines when it is longer than ``READ_BYTES``.
        The agent then holds no version of it, so an edit goes by the file
        as it is and a write over it is refused.

        Args:
            path (str): Virtual path.
            skip (int): number of leading lines to discard.
            limit (int): maximum number of lines to return.
        """

        async def fetch() -> Fetched:
            long = not self._enabled or await self._known_long(path)
            source = await self.vfs.read(path, raw=True, stream=True)
            found = source if long else await whole_or_stream(source)
            if isinstance(found, bytes):
                return Fetched(found, True)
            try:
                data = await held_lines(found, skip, limit)
            except ReadTooLongError as exc:
                return Fetched(b"", False, str(exc))
            # Fewer lines than asked for, from the first: that was the whole
            # file, whatever size it was said to have.
            return Fetched(data, skip == 0 and data.count(b"\n") < limit)

        memory = reader_of(self.vfs).memory
        return await self._record(
            path, lambda: run_with_memory(memory, fetch())
        )

    async def _known_long(self, path: str) -> bool:
        # A size the mount can't tell, or tells too late, is found by reading.
        try:
            size = (await self.vfs.stat(path)).size
        except Exception as exc:
            if is_aborting(exc):
                raise
            logger.debug("sizing %s before its read failed: %s", path, exc)
            return False
        return size is not None and size > READ_BYTES

    async def _record(
        self, path: str, fetch: Callable[[], Awaitable[Fetched]]
    ) -> tuple[Fetched, Callable[[], None]]:
        """Record what a read shows the agent.

        The bytes fetched may predate a write that lands while the read
        is in flight, so such a read fetches once more: the agent is
        never shown bytes older than a write it already saw finish. A
        write that lands during the second fetch too leaves the stamp of
        what was shown, and the next write is refused as stale.

        Args:
            path (str): Virtual path.
            fetch (Callable[[], Awaitable[Fetched]]): Reads the file.
        """
        key = self.key(path)
        writes = self._writes.get(key)
        found = await fetch()
        version = None
        if self._enabled:
            if self._writes.get(key) != writes:
                found = await fetch()
            if found.whole:
                version = fingerprint(found.data)
                self._read_versions[key] = version
                self._too_long.discard(key)
            else:
                self._read_versions.pop(key, None)
                self._full_versions.pop(key, None)
                self._too_long.add(key)
        if found.refused is not None:
            raise ReadTooLongError(found.refused)

        def mark_seen() -> None:
            if version is not None and self._read_versions.get(key) == version:
                self._full_versions[key] = version

        return found, mark_seen

    async def read_for_edit(self, path: str, edits: dict[str, str]) -> str:
        """Read a file the agent is about to rewrite.

        Args:
            path (str): Virtual path.
            edits (dict[str, str]): Version stamps for this edit batch.

        Returns:
            str: The stored text, preserving a leading byte order mark.

        Raises:
            StaleWriteError: The file moved since it was last read.
            ValueError: The file cannot be edited as UTF-8 text.
        """
        key = self.key(path)
        content = await _read_bytes(self.vfs, path)
        version = fingerprint(content) if self._enabled else None
        if (
            version is not None
            and self._read_versions.get(key, version) != version
        ):
            raise stale_write(path)
        try:
            text = content.decode("utf-8")
        except UnicodeDecodeError as exc:
            raise ValueError(f"file '{path}' is not valid UTF-8") from exc
        if version is not None:
            edits[key] = version
        return text

    async def batch_write(
        self, files: list[tuple[str, str]], edits: dict[str, str] | None = None
    ) -> list[Exception | None]:
        """Write files, one or several, refusing all of them when any
        moved since it was read: every stamp is checked before any file
        is written. The files then go through ``Files.batch_write``, so a
        store that writes a batch lands them together, and each file
        written is stamped with what a later read returns. A file whose
        stamp cannot be read back is still answered as written; it keeps
        the stamps it had, so the next write or edit of it asks for a
        fresh read.

        Args:
            files (list[tuple[str, str]]): each virtual path with its
                text; no file twice.
            edits (dict[str, str] | None): Consume the stamps from this
                batch's read_for_edit calls before any I/O.

        Returns:
            list[Exception | None]: one answer per file, in order: None
            for a file written, else why it was not.

        Raises:
            StaleWriteError: A file moved since it was last read.
        """
        pending: list[tuple[str, str, str | None]] = []
        for path, _ in files:
            key = self.key(path)
            version = edits.pop(key, None) if edits is not None else None
            if self._enabled and edits is not None and version is None:
                raise stale_write(path)
            pending.append((path, key, version))
        if self._enabled:
            for path, key, version in pending:
                await self._assert_version(path, key, version)
        outcomes = await self.vfs.batch_write(
            [(path, content.encode("utf-8")) for path, content in files]
        )
        for (path, key, version), outcome in zip(
            pending, outcomes, strict=True
        ):
            if outcome is not None:
                continue
            try:
                await self._record_write(path, key, version)
            except Exception as exc:
                logger.debug(
                    "stamping %s after its write failed: %s", path, exc
                )
        return outcomes
