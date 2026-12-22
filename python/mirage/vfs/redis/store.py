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
import weakref
from collections.abc import AsyncIterator, Awaitable
from typing import cast
from uuid import uuid4

from mirage.vfs.redis.constants import (
    APPEND_STAGE_SCRIPT,
    COMMIT_STAGE_SCRIPT,
    READ_FILES_SCRIPT,
    READ_WINDOWS_SCRIPT,
    SCAN_COUNT,
    STAGE_TTL,
    TRUNCATE_SCRIPT,
)

try:
    from redis.asyncio import Redis
except ModuleNotFoundError as _err:
    if _err.name != "redis":
        raise
    raise ImportError(
        "RedisStore requires the 'redis' extra. "
        "Install with: pip install mirage-ai[redis]"
    ) from _err


def escape_glob(literal: str) -> str:
    """Quote a literal for a redis MATCH pattern.

    Args:
        literal (str): The text that must match verbatim, metacharacters
            ``*?[]\\`` included.

    Returns:
        str: The pattern with every glob metacharacter backslash-escaped.
    """
    return "".join(f"\\{ch}" if ch in "*?[]\\" else ch for ch in literal)


def confirmed_files(paths: list[str], replies: list[object]) -> bool:
    """Each listed file must answer SISMEMBER 0 and EXISTS 1, in that order."""
    return len(replies) == 2 * len(paths) and all(
        path != "/" and replies[2 * i] == 0 and replies[2 * i + 1] == 1
        for i, path in enumerate(paths)
    )


class RedisStore:
    def __init__(
        self,
        url: str = "redis://localhost:6379/0",
        client: Redis | None = None,
        key_prefix: str = "mirage:fs:",
    ) -> None:
        self._url = url
        self._explicit_client = client
        self._prefix = key_prefix
        self._clients: dict[int, Redis] = {}

    @property
    def _client(self) -> Redis:
        if self._explicit_client is not None:
            return self._explicit_client
        try:
            loop = asyncio.get_running_loop()
        except RuntimeError:
            loop = None
        loop_id = id(loop) if loop is not None else 0
        client = self._clients.get(loop_id)
        if client is not None:
            return client
        client = Redis.from_url(self._url)
        self._clients[loop_id] = client
        if loop is not None:
            weakref.finalize(loop, self._clients.pop, loop_id, None)
        return client

    @property
    def key_prefix(self) -> str:
        """Namespace every key of this store carries.

        Public because a keyspace notification arrives as a raw key
        and the reader has to strip the same namespace this store
        stamps on.
        """
        return self._prefix

    def _fk(self, path: str) -> str:
        return f"{self._prefix}file:{path}"

    def _dk(self) -> str:
        return f"{self._prefix}dir"

    def _mk(self, path: str) -> str:
        return f"{self._prefix}modified:{path}"

    def _ak(self, path: str) -> str:
        return f"{self._prefix}attrs:{path}"

    async def get_file(self, path: str) -> bytes | None:
        return await cast(
            "Awaitable[bytes | None]", self._client.get(self._fk(path))
        )

    async def get_files(
        self, paths: list[str], limit: int, room: int | None
    ) -> list[bytes | None]:
        """The bytes of each file ``paths`` names, in one round trip that
        sizes each on the server before reading it: None for one that is
        absent or empty, longer than ``limit``, or past what is left of
        ``room`` once the files before it took theirs.

        Args:
            paths (list[str]): mount-relative paths of the files.
            limit (int): the most bytes worth reading for one file.
            room (int | None): the most bytes the files may come to
                together, None for no bound.
        """
        if not paths:
            return []
        replies = await cast(
            "Awaitable[list[bytes | str | None]]",
            self._client.eval(
                READ_FILES_SCRIPT,
                len(paths),
                *(self._fk(p) for p in paths),
                limit,
                "" if room is None else room,
            ),
        )
        return [
            None
            if data is None
            else data
            if isinstance(data, bytes)
            else str(data).encode()
            for data in replies
        ]

    async def get_windows(
        self, paths: list[str], offset: int, size: int, lengths: list[int]
    ) -> list[tuple[int, bytes]]:
        """Each file's length and a byte range of it, read together in
        one round trip so they match. The range is read only when the
        length is the one expected; otherwise its bytes are empty. A
        missing key has length 0.

        Args:
            paths (list[str]): mount-relative paths of the files.
            offset (int): first byte of the range; negative counts from
                the end.
            size (int): how many bytes, more than zero.
            lengths (list[int]): the length each file must have for its
                range to be read.
        """
        if not paths:
            return []
        replies = await cast(
            "Awaitable[list[list[int | bytes | str]]]",
            self._client.eval(
                READ_WINDOWS_SCRIPT,
                len(paths),
                *(self._fk(p) for p in paths),
                offset,
                offset + size - 1,
                *lengths,
            ),
        )
        return [
            (
                int(length),
                data if isinstance(data, bytes) else str(data).encode(),
            )
            for length, data in replies
        ]

    async def get_file_range(
        self, path: str, offset: int, size: int | None
    ) -> bytes | None:
        """A byte window of a stored file, or None when the key is absent.

        ``GETRANGE`` slices server-side, so a window costs the window
        rather than the whole value on the wire. Its bounds are
        inclusive and ``-1`` means the last byte, which is how "to the
        end" is spelled.

        ``EXISTS`` rides along in the same pipeline because ``GETRANGE``
        answers an empty string for a missing key, for an empty file and
        for a window past the end alike; without it a read of a deleted
        path would return b"" instead of raising.

        Args:
            path (str): mount-relative path of the file.
            offset (int): first byte to read.
            size (int | None): how many bytes, or None for the rest.
        """
        key = self._fk(path)
        if size == 0:
            # GETRANGE 0 -1 means the whole value, not an empty window.
            return b"" if await self._client.exists(key) else None
        end = -1 if size is None else offset + size - 1
        async with self._client.pipeline(transaction=False) as pipe:
            pipe.exists(key)
            pipe.getrange(key, offset, end)
            exists, data = await pipe.execute()
        if not exists:
            return None
        return data if isinstance(data, bytes) else str(data).encode()

    async def set_file(self, path: str, data: bytes) -> None:
        await self._client.set(self._fk(path), data)

    async def set_files(self, files: list[tuple[str, bytes]], ts: str) -> None:
        """Replace several files and stamp each ``ts``, all in one
        ``MULTI``/``EXEC``, so a reader sees all of them or none.

        Args:
            files (list[tuple[str, bytes]]): each path with its bytes.
            ts (str): the modification time every file takes.
        """
        async with self._client.pipeline(transaction=True) as pipe:
            for path, data in files:
                pipe.set(self._fk(path), data)
                pipe.set(self._mk(path), ts)
            await pipe.execute()

    async def append_file(self, path: str, data: bytes) -> None:
        await self._client.append(self._fk(path), data)

    async def set_file_range(
        self, path: str, offset: int, data: bytes
    ) -> None:
        await self._client.setrange(self._fk(path), offset, data)

    async def open_stage(self, path: str) -> str:
        """An empty stage for ``path``: a key beside the files that an
        atomic write streams to, expiring ``STAGE_TTL`` seconds after its
        last block.

        Args:
            path (str): the file the stage replaces.

        Returns:
            str: the stage's key.
        """
        stage = f"{self._prefix}tmp:{path}:{uuid4().hex}"
        await self._client.set(stage, b"", ex=STAGE_TTL)
        return stage

    async def append_stage(self, stage: str, data: bytes) -> bool:
        """Put the stage's expiry off and add ``data`` to its end.

        Args:
            stage (str): the stage's key.
            data (bytes): the next block.

        Returns:
            bool: False, with nothing added, once the stage expired.
        """
        added = await cast(
            "Awaitable[int]",
            self._client.eval(APPEND_STAGE_SCRIPT, 1, stage, data, STAGE_TTL),
        )
        return bool(added)

    async def commit_stage(
        self, stage: str, path: str, ts: str, size: int
    ) -> bool:
        """Name the stage in the file's place at once, and stamp it.

        Args:
            stage (str): the stage's key.
            path (str): the file.
            ts (str): its modification time.
            size (int): the bytes the writer sent to the stage.

        Returns:
            bool: False, with nothing changed, once the stage expired or
                holds other than ``size`` bytes.
        """
        landed = await cast(
            "Awaitable[int]",
            self._client.eval(
                COMMIT_STAGE_SCRIPT,
                3,
                stage,
                self._fk(path),
                self._mk(path),
                ts,
                size,
            ),
        )
        return bool(landed)

    async def drop_stage(self, stage: str) -> None:
        await self._client.delete(stage)

    async def truncate_file(
        self, path: str, length: int, modified: str, no_create: bool = False
    ) -> bool:
        result = await cast(
            "Awaitable[int]",
            self._client.eval(
                TRUNCATE_SCRIPT,
                2,
                self._fk(path),
                self._mk(path),
                length,
                modified,
                "1" if no_create else "0",
            ),
        )
        return bool(result)

    async def del_file(self, path: str) -> None:
        await self._client.delete(self._fk(path))

    async def has_file(self, path: str) -> bool:
        return bool(await self._client.exists(self._fk(path)))

    async def scan_files(self, prefix: str) -> AsyncIterator[str]:
        """Yield matching files in scan order, without reading directories.

        Args:
            prefix (str): literal mount-relative path prefix.
        """
        head = self._fk("")
        async for key in self._client.scan_iter(
            match=escape_glob(head + prefix) + "*", count=SCAN_COUNT
        ):
            text = key.decode() if isinstance(key, bytes) else key
            yield text[len(head) :]

    async def scan_paths(self, prefix: str) -> AsyncIterator[tuple[str, bool]]:
        """Yield descendant keys a page at a time, with their directory flag."""
        async for path in self.scan_files(prefix):
            yield path, False
        async for key in self._client.sscan_iter(
            self._dk(), match=escape_glob(prefix) + "*", count=SCAN_COUNT
        ):
            yield key.decode() if isinstance(key, bytes) else key, True

    async def list_files(self, prefix: str = "") -> list[str]:
        result = [path async for path in self.scan_files(prefix)]
        result.sort()
        return result

    async def file_len(self, path: str) -> int:
        return await cast(
            "Awaitable[int]", self._client.strlen(self._fk(path))
        )

    async def sum_lengths(self, paths: list[str]) -> int:
        """Sum one batch of file lengths on a single connection.

        Args:
            paths (list[str]): mount-relative file names.
        """
        async with self._client.pipeline(transaction=False) as pipe:
            for path in paths:
                pipe.strlen(self._fk(path))
            return sum(await pipe.execute())

    async def has_dir(self, path: str) -> bool:
        if path == "/":
            return True
        return bool(
            await cast(
                "Awaitable[int]", self._client.sismember(self._dk(), path)
            )
        )

    async def add_dir(self, path: str) -> None:
        await cast("Awaitable[int]", self._client.sadd(self._dk(), path))

    async def remove_dir(self, path: str) -> None:
        await cast("Awaitable[int]", self._client.srem(self._dk(), path))

    async def list_dirs(self) -> set[str]:
        members = await cast(
            "Awaitable[set[bytes]]", self._client.smembers(self._dk())
        )
        return {"/"} | {
            m.decode() if isinstance(m, bytes) else m for m in members
        }

    async def get_modified(self, path: str) -> str | None:
        val = await self._client.get(self._mk(path))
        if val is None:
            return None
        return val.decode() if isinstance(val, bytes) else val

    async def set_modified(self, path: str, ts: str) -> None:
        await self._client.set(self._mk(path), ts)

    async def del_modified(self, path: str) -> None:
        await self._client.delete(self._mk(path))

    async def get_attrs(self, path: str) -> dict[str, str]:
        raw = await cast(
            "Awaitable[dict[bytes, bytes]]",
            self._client.hgetall(self._ak(path)),
        )
        return {
            (k.decode() if isinstance(k, bytes) else k): (
                v.decode() if isinstance(v, bytes) else v
            )
            for k, v in raw.items()
        }

    async def info_memory(self) -> dict[str, int | float | str]:
        """The server's ``INFO memory`` section, field by field."""
        return await cast(
            "Awaitable[dict[str, int | float | str]]",
            self._client.info("memory"),
        )

    async def stat_many(
        self, paths: list[tuple[str, bool]]
    ) -> list[tuple[dict[str, str], int | None, str | None]]:
        """The attributes, length and modified time of many paths, what
        ``get_attrs``, ``file_len`` and ``get_modified`` answer for each,
        in one pipeline. A directory has no length.

        Args:
            paths (list[tuple[str, bool]]): each path, and whether it is
                a directory.
        """
        if not paths:
            return []
        async with self._client.pipeline(transaction=False) as pipe:
            for path, is_dir in paths:
                pipe.hgetall(self._ak(path))
                if not is_dir:
                    pipe.strlen(self._fk(path))
                pipe.get(self._mk(path))
            replies = iter(await pipe.execute())
        out: list[tuple[dict[str, str], int | None, str | None]] = []
        for _path, is_dir in paths:
            raw = next(replies)
            size = None if is_dir else int(next(replies))
            modified = next(replies)
            out.append(
                (
                    {
                        (k.decode() if isinstance(k, bytes) else k): (
                            v.decode() if isinstance(v, bytes) else v
                        )
                        for k, v in raw.items()
                    },
                    size,
                    modified.decode()
                    if isinstance(modified, bytes)
                    else modified,
                )
            )
        return out

    async def confirm_files(self, paths: list[str]) -> bool:
        """Check the presence and type of listed files as stat_at does.

        Args:
            paths (list[str]): normalized paths relative to this mount.
        """
        if not paths:
            return True
        async with self._client.pipeline(transaction=False) as pipe:
            for path in paths:
                pipe.sismember(self._dk(), path)
                pipe.exists(self._fk(path))
            replies = await pipe.execute()
        return confirmed_files(paths, replies)

    async def stat_at(
        self, path: str
    ) -> tuple[bool, bool, dict[str, str], int, str | None]:
        """Whether a directory and a file are at ``path``, and the
        attributes, length and modified time kept under its name, what
        ``has_dir``, ``has_file`` and ``stat_many`` answer, in one
        pipeline: one round trip on one connection.

        Args:
            path (str): the normalized path.
        """
        async with self._client.pipeline(transaction=False) as pipe:
            pipe.sismember(self._dk(), path)
            pipe.exists(self._fk(path))
            pipe.hgetall(self._ak(path))
            pipe.strlen(self._fk(path))
            pipe.get(self._mk(path))
            is_dir, is_file, raw, size, modified = await pipe.execute()
        return (
            path == "/" or bool(is_dir),
            bool(is_file),
            {
                (k.decode() if isinstance(k, bytes) else k): (
                    v.decode() if isinstance(v, bytes) else v
                )
                for k, v in raw.items()
            },
            int(size),
            modified.decode() if isinstance(modified, bytes) else modified,
        )

    async def set_attrs(self, path: str, fields: dict[str, str]) -> None:
        await cast(
            "Awaitable[int]", self._client.hset(self._ak(path), mapping=fields)
        )

    async def del_attrs(self, path: str) -> None:
        await self._client.delete(self._ak(path))

    async def clear(self) -> None:
        quoted = escape_glob(self._prefix)
        prefixes = [
            f"{quoted}file:*",
            f"{quoted}tmp:*",
            f"{quoted}modified:*",
            f"{quoted}attrs:*",
        ]
        for pattern in prefixes:
            keys: list[str | bytes] = []
            async for k in self._client.scan_iter(pattern, count=SCAN_COUNT):
                keys.append(k)
            if keys:
                await self._client.delete(*keys)
        await self._client.delete(self._dk())

    async def close(self) -> None:
        if self._explicit_client is not None:
            return
        for client in self._clients.values():
            await client.aclose()
        self._clients.clear()
