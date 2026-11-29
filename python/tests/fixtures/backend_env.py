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
import hashlib
import os
import uuid
from collections.abc import AsyncIterator, Iterator
from contextlib import ExitStack
from datetime import datetime, timezone
from pathlib import Path
from unittest.mock import patch

import pytest

from mirage.core.ram.mkdir import mkdir
from mirage.core.ram.write import write as mem_write
from mirage.io.types import ByteSource
from mirage.types import MountMode, PathSpec
from mirage.vfs.base import BaseVFS
from mirage.vfs.disk import DiskVFS
from mirage.vfs.ram import RAMVFS
from mirage.vfs.redis import RedisVFS
from mirage.vfs.s3 import S3VFS, S3Config
from mirage.workspace import Workspace
from tests.e2e.s3_mock import S3_SESSION

BUCKET = "test-bucket"
REGION = "us-east-1"
# A current timestamp: -mtime -N filters are honored by the s3 core, so a
# fixed past date would wrongly exclude freshly "written" objects.
LAST_MODIFIED = datetime.now(timezone.utc)


class AsyncMockBody:
    def __init__(self, data: bytes) -> None:
        self._data = data

    async def read(self) -> bytes:
        return self._data

    async def iter_chunks(self, chunk_size: int = 8192):
        for i in range(0, len(self._data), chunk_size):
            yield self._data[i : i + chunk_size]


class AsyncMockPaginator:
    def __init__(self, objects: dict[str, bytes]) -> None:
        self.objects = objects

    async def paginate(
        self, Bucket: str, Prefix: str = "", Delimiter: str | None = None
    ):
        del Bucket
        if Delimiter == "/":
            yield _paginate_directory(self.objects, Prefix)
        else:
            yield _paginate_flat(self.objects, Prefix)


class AsyncMockS3Client:
    def __init__(self, objects: dict[str, bytes]) -> None:
        self.objects = objects

    async def get_object(
        self, Bucket: str, Key: str, Range: str | None = None
    ) -> dict:
        del Bucket
        if Key not in self.objects:
            raise _mock_s3_error("NoSuchKey")
        data = self.objects[Key]
        if Range is not None:
            data = _slice_range(data, Range)
        return {"Body": AsyncMockBody(data)}

    async def head_object(self, Bucket: str, Key: str) -> dict:
        del Bucket
        if Key not in self.objects:
            raise _mock_s3_error("NoSuchKey")
        return {
            "ContentLength": len(self.objects[Key]),
            "LastModified": LAST_MODIFIED,
            "ETag": f'"{Key}"',
        }

    def get_paginator(self, name: str) -> AsyncMockPaginator:
        assert name == "list_objects_v2"
        return AsyncMockPaginator(self.objects)

    async def put_object(self, Bucket: str, Key: str, Body: bytes) -> dict:
        self.objects[Key] = Body
        return {"ETag": f'"{hashlib.md5(Body).hexdigest()}"'}

    async def delete_object(self, Bucket: str, Key: str) -> None:
        self.objects.pop(Key, None)

    async def copy_object(
        self, Bucket: str, CopySource: dict, Key: str
    ) -> None:
        src_key = CopySource["Key"]
        if src_key in self.objects:
            self.objects[Key] = self.objects[src_key]

    async def delete_objects(self, Bucket: str, Delete: dict) -> None:
        for obj in Delete.get("Objects", []):
            self.objects.pop(obj["Key"], None)

    async def list_objects_v2(
        self,
        Bucket: str,
        Prefix: str = "",
        Delimiter: str = "",
        MaxKeys: int = 1000,
        **kwargs,
    ) -> dict:
        if Delimiter == "/":
            return _paginate_directory(self.objects, Prefix)
        return _paginate_flat(self.objects, Prefix)

    async def __aenter__(self):
        return self

    async def __aexit__(self, *args):
        pass


class MockAsyncSession:
    def __init__(self, objects: dict[str, bytes]) -> None:
        self._client = AsyncMockS3Client(objects)

    def client(self, **kwargs):
        return self._client


def _mock_s3_error(code: str) -> Exception:
    exc = Exception(code)
    exc.response = {"Error": {"Code": code}}
    return exc


def _paginate_directory(objects: dict[str, bytes], prefix: str) -> dict:
    common_prefixes: set[str] = set()
    contents: list[dict[str, str | int]] = []
    for key, data in sorted(objects.items()):
        if not key.startswith(prefix):
            continue
        relative = key[len(prefix) :]
        if not relative:
            contents.append({"Key": key, "Size": len(data)})
            continue
        if "/" in relative:
            child = relative.split("/", 1)[0]
            common_prefixes.add(prefix + child + "/")
            continue
        contents.append({"Key": key, "Size": len(data)})
    return {
        "CommonPrefixes": [{"Prefix": v} for v in sorted(common_prefixes)],
        "Contents": contents,
    }


def _paginate_flat(objects: dict[str, bytes], prefix: str) -> dict:
    return {
        "Contents": [
            {"Key": k, "Size": len(v), "LastModified": LAST_MODIFIED}
            for k, v in sorted(objects.items())
            if k.startswith(prefix)
        ]
    }


def _slice_range(data: bytes, range_spec: str) -> bytes:
    if not range_spec.startswith("bytes="):
        return data
    bounds = range_spec.removeprefix("bytes=").split("-", 1)
    start = int(bounds[0]) if bounds[0] else 0
    end = int(bounds[1]) if bounds[1] else len(data) - 1
    return data[start : end + 1]


async def _drain(ait: AsyncIterator[bytes]) -> list[bytes]:
    return [chunk async for chunk in ait]


def _collect(stdout: ByteSource | None) -> bytes:
    if stdout is None:
        return b""
    if isinstance(stdout, bytes):
        return stdout
    return b"".join(asyncio.run(_drain(stdout)))


class BackendEnv:
    """One backend mounted read-write at /data, with /data as the cwd.

    Args:
        vfs (BaseVFS): the backend under test.
        resource_type (str): "ram", "s3", "disk" or "redis".
        objects (dict[str, bytes] | None): the fake bucket behind an s3
            backend.
        disk_root (Path | None): the folder behind a disk backend.
    """

    def __init__(
        self,
        vfs: BaseVFS,
        resource_type: str,
        objects: dict[str, bytes] | None = None,
        disk_root: Path | None = None,
    ) -> None:
        self.vfs = vfs
        self.resource_type = resource_type
        self.objects = objects
        self.disk_root = disk_root
        self.ws = Workspace(
            {"/data": (vfs, MountMode.WRITE)},
            mode=MountMode.WRITE,
        )

    def create_file(self, name: str, content: bytes) -> None:
        """Put a file under /data straight into the backend's store.

        Args:
            name (str): the path under /data, without a leading slash.
            content (bytes): the file's bytes.
        """
        if self.resource_type == "disk":
            assert self.disk_root is not None
            path = self.disk_root / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(content)
        elif self.resource_type == "s3":
            assert self.objects is not None
            self.objects[name] = content
        elif self.resource_type == "redis":
            self._redis_write("/" + name, content)
        else:
            self._memory_write("/" + name, content)

    def _redis_write(self, path: str, content: bytes) -> None:
        store = self.vfs._store
        parts = path.strip("/").split("/")
        for i in range(1, len(parts)):
            asyncio.run(store.add_dir("/" + "/".join(parts[:i])))
        asyncio.run(store.set_file(path, content))

    def _memory_write(self, path: str, content: bytes) -> None:
        accessor = self.vfs.accessor
        parts = path.strip("/").split("/")
        for i in range(1, len(parts)):
            folder = "/" + "/".join(parts[:i])
            if folder not in accessor.store.dirs:
                asyncio.run(mkdir(accessor, PathSpec.from_str_path(folder)))
        asyncio.run(mem_write(accessor, PathSpec.from_str_path(path), content))

    def run(self, cmd: str, stdin: bytes | None = None) -> str:
        """Run a line in the workspace and return its stdout as text.

        Args:
            cmd (str): the shell line.
            stdin (bytes | None): what the line reads on stdin.

        Returns:
            str: the line's stdout, decoded with replacement.
        """
        self.ws._cwd = "/data"
        io = asyncio.run(self.ws.shell(cmd, stdin=stdin))
        return _collect(io.stdout).decode(errors="replace")


BACKENDS = ["ram", "s3", "disk"]
if "REDIS_URL" in os.environ:
    BACKENDS.append("redis")


@pytest.fixture(params=BACKENDS)
def env(
    request: pytest.FixtureRequest, tmp_path: Path
) -> Iterator[BackendEnv]:
    """Each backend in turn, mounted at /data.

    Args:
        request (pytest.FixtureRequest): carries the backend's name.
        tmp_path (Path): the folder a disk backend serves.

    Yields:
        BackendEnv: the mounted backend.
    """
    if request.param == "s3":
        objects: dict[str, bytes] = {}
        vfs = S3VFS(
            S3Config(
                bucket=BUCKET,
                region=REGION,
                aws_access_key_id="testing",
                aws_secret_access_key="testing",
            )
        )
        with ExitStack() as stack:
            stack.enter_context(
                patch(S3_SESSION, return_value=MockAsyncSession(objects))
            )
            yield BackendEnv(vfs, "s3", objects=objects)
    elif request.param == "disk":
        disk_root = tmp_path / "disk_root"
        disk_root.mkdir()
        yield BackendEnv(
            DiskVFS(root=str(disk_root)), "disk", disk_root=disk_root
        )
    elif request.param == "redis":
        prefix = f"mirage:test:{uuid.uuid4().hex[:8]}:"
        redis = RedisVFS(url=os.environ["REDIS_URL"], key_prefix=prefix)
        yield BackendEnv(redis, "redis")
        asyncio.run(redis._store.clear())
    else:
        yield BackendEnv(RAMVFS(), "ram")
