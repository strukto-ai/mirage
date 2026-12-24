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

import os
import stat
from pathlib import Path

import aiofiles

from mirage.bridge.sync import run_host_io
from mirage.observe.store import ObserverStoreBase


class DiskObserverStore(ObserverStoreBase):
    """ObserverStore backed by a directory of JSONL files.

    Args:
        root (str): Directory holding the recorder's files; created on
            first append.
    """

    def __init__(self, root: str) -> None:
        # A trailing slash makes lstat follow a directory symlink.
        self._root = str(Path(root)) if root else root

    def _abs(self, path: str) -> str:
        return os.path.join(self._root, path.lstrip("/"))

    async def append(self, path: str, data: bytes) -> None:
        """Append bytes to the file at path, creating parents.

        Args:
            path (str): File key.
            data (bytes): Bytes to append.
        """
        abs_path = self._abs(path)
        await run_host_io(
            os.makedirs, os.path.dirname(abs_path), exist_ok=True
        )
        async with aiofiles.open(abs_path, "ab") as f:
            await f.write(data)

    async def write(self, path: str, data: bytes) -> None:
        """Overwrite the file at path, creating parents.

        Args:
            path (str): File key.
            data (bytes): Full new content.
        """
        abs_path = self._abs(path)
        await run_host_io(
            os.makedirs, os.path.dirname(abs_path), exist_ok=True
        )
        async with aiofiles.open(abs_path, "wb") as f:
            await f.write(data)

    async def read_matching(self, suffix: str) -> dict[str, bytes]:
        """Read only the files whose key ends with suffix.

        Args:
            suffix (str): File-key suffix; empty matches everything.

        Returns:
            dict[str, bytes]: Mapping of matching key to content.
        """
        return await run_host_io(self._read_matching, suffix)

    def _read_matching(self, suffix: str) -> dict[str, bytes]:
        # One worker owns the lazy directory iterators and the reads,
        # without a trip to the executor for each open, read and close.
        files, _ = self._walk(suffix)
        return {key: Path(self._abs(key)).read_bytes() for key in files}

    async def clear(self) -> None:
        """Delete every stored file (snapshot-restore rewind)."""
        await run_host_io(self._clear)

    def _clear(self) -> None:
        files, dirs = self._walk()
        for key in files:
            os.unlink(self._abs(key))
        for directory in reversed(dirs):
            os.rmdir(directory)

    def _walk(self, suffix: str | None = None) -> tuple[list[str], list[str]]:
        """Collect matching keys, or all entries for clearing.

        Args:
            suffix (str | None): file suffix, or None to include links
                and collect parent directories before their children.
        """
        try:
            root = os.lstat(self._root)
        except FileNotFoundError:
            return [], []
        if not stat.S_ISDIR(root.st_mode):
            return [], []

        files: list[str] = []
        dirs: list[str] = []
        stack = [""]
        while stack:
            prefix = stack.pop()
            directory = self._abs(prefix) if prefix else self._root
            if suffix is None:
                dirs.append(directory)
            with os.scandir(directory) as entries:
                for entry in entries:
                    key = f"{prefix}/{entry.name}"
                    if entry.is_dir(follow_symlinks=False):
                        stack.append(key)
                    elif suffix is None or (
                        key.endswith(suffix)
                        and entry.is_file(follow_symlinks=False)
                    ):
                        files.append(key)
        return files, dirs
