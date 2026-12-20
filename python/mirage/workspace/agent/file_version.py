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
from collections.abc import Callable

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
        self._edit_versions: dict[str, str] = {}
        self._writes: dict[str, int] = {}
        self._full_versions: dict[str, str] = {}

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
        return fingerprint(await self.vfs.read(path, raw=True))

    async def _assert_version(self, path: str, key: str, edits: bool) -> None:
        stamps = self._edit_versions if edits else self._read_versions
        expected = stamps.get(key)
        if expected is None:
            return
        full = None if edits else self._full_versions.get(key)
        changed = full is not None and full != expected
        if changed or await self._current_version(path) != expected:
            raise stale_write(path)

    async def _record_write(self, path: str, key: str, edits: bool) -> None:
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
            self._full_versions.pop(key, None)
        else:
            self._read_versions[key] = version
            if not edits or (
                key in self._full_versions
                and self._full_versions[key] == self._edit_versions.get(key)
            ):
                self._full_versions[key] = version
        self._edit_versions.pop(key, None)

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

    async def read(self, path: str) -> tuple[bytes, Callable[[], None]]:
        """Read a file and record what the agent was shown.

        The bytes fetched may predate a write that lands while the read
        is in flight, so such a read fetches once more: the agent is
        never shown bytes older than a write it already saw finish. A
        write that lands during the second fetch too leaves the stamp of
        what was shown, and the next write is refused as stale.

        Args:
            path (str): Virtual path.

        Returns:
            tuple[bytes, Callable[[], None]]: The stored bytes and a
            callback to use only when this entire version was shown.
        """
        key = self.key(path)
        writes = self._writes.get(key)
        content = await self.vfs.read(path, raw=True)
        version = None
        if self._enabled:
            if self._writes.get(key) != writes:
                content = await self.vfs.read(path, raw=True)
            version = fingerprint(content)
            self._read_versions[key] = version

        def mark_seen() -> None:
            if version is not None and self._read_versions.get(key) == version:
                self._full_versions[key] = version

        return content, mark_seen

    async def read_for_edit(self, path: str) -> str:
        """Read a file the agent is about to rewrite.

        Args:
            path (str): Virtual path.

        Returns:
            str: The stored text, preserving a leading byte order mark.

        Raises:
            StaleWriteError: The file moved since it was last read.
            ValueError: The file cannot be edited as UTF-8 text.
        """
        content = await self.vfs.read(path, raw=True)
        if self._enabled:
            key = self.key(path)
            version = fingerprint(content)
            read_version = self._read_versions.get(key)
            if read_version is not None and read_version != version:
                raise stale_write(path)
            self._edit_versions[key] = version
        try:
            return content.decode("utf-8")
        except UnicodeDecodeError as exc:
            raise ValueError(f"file '{path}' is not valid UTF-8") from exc

    async def batch_write(
        self, files: list[tuple[str, str]], edits: bool = False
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
            edits (bool): check each file against the stamp its read for
                edit took (``read_for_edit``), rather than its read stamp.

        Returns:
            list[Exception | None]: one answer per file, in order: None
            for a file written, else why it was not.

        Raises:
            StaleWriteError: A file moved since it was last read.
        """
        keys = [self.key(path) for path, _ in files]
        if self._enabled:
            for (path, _), key in zip(files, keys, strict=True):
                await self._assert_version(path, key, edits)
        outcomes = await self.vfs.batch_write(
            [(path, content.encode("utf-8")) for path, content in files]
        )
        for (path, _), key, outcome in zip(files, keys, outcomes, strict=True):
            if outcome is not None:
                continue
            try:
                await self._record_write(path, key, edits)
            except Exception as exc:
                logger.debug(
                    "stamping %s after its write failed: %s", path, exc
                )
        return outcomes
