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

import io
import shutil
import tempfile
from collections.abc import AsyncIterator, Awaitable, Callable
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any, BinaryIO, Literal, cast

from mirage.concurrency.limiter import run_blocking
from mirage.core.s3.client import S3StorageClient
from mirage.io.network import run_with_network
from mirage.types import PathSpec
from mirage.utils.loader import load_attr
from mirage.vfs.s3.config import S3Config
from mirage.workspace.snapshot.manifest import split_manifest_and_blobs
from mirage.workspace.snapshot.state import WorkspaceLike, to_state_dict
from mirage.workspace.snapshot.tar_io import Writable, read_tar, write_tar


@asynccontextmanager
async def _s3_client(
    config: S3Config, operation: Literal["read", "write"]
) -> AsyncIterator[tuple[S3StorageClient, Callable[..., Awaitable[Any]]]]:
    """Load the optional S3 driver off the event loop on first use."""
    try:
        op = await run_blocking(
            load_attr, f"mirage.core.s3.fs.{operation}:{operation}"
        )
    except ImportError as exc:
        raise ImportError(
            "An s3 snapshot requires the 's3' extra. "
            "Install with: pip install mirage-ai[s3]"
        ) from exc
    client = S3StorageClient(config)
    try:
        yield client, op
    finally:
        await client.close()


def _key_path(key: str) -> PathSpec:
    return PathSpec.from_str_path("/" + key.lstrip("/"))


class _Counted:
    """Provide ``tell`` for a tar target such as a pipe."""

    def __init__(self, target: Writable) -> None:
        """Wrap a target.

        Args:
            target (Writable): a writable file-like object.
        """
        self._target = target
        self.size = 0

    def write(self, data: bytes | memoryview) -> int:
        """Retry short writes. A return value of None accepts all bytes.

        Args:
            data (bytes | memoryview): the bytes.

        Raises:
            OSError: the target made no progress.
        """
        view = memoryview(data).cast("B")
        written = len(view)
        while view:
            taken = self._target.write(view)
            if taken == 0:
                raise OSError("the snapshot target took none of a write")
            view = view[len(view) if taken is None else taken :]
        self.size += written
        return written

    def tell(self) -> int:
        """Bytes written so far."""
        return self.size


async def snapshot(
    ws: WorkspaceLike,
    target: str | Path | Writable,
    *,
    compress: str | None = None,
    s3: S3Config | None = None,
) -> int:
    """Serialize a Workspace to a tar archive.

    Fingerprints come from ``ws._files.records`` (each read carries the
    backend's version marker captured at the moment of the read), so
    no live network round-trips are needed at snapshot time. Archive
    compression and host file I/O run off the workspace loop.

    Workspace.load and Workspace.copy own the inverse direction
    (construction). Snapshot does not construct Workspace — that
    keeps the dependency direction unidirectional: workspace → snapshot.

    Args:
        ws (WorkspaceLike): the workspace to snapshot.
        target (str | Path | Writable): filesystem path OR a writable file-like
            object (BytesIO, a pipe, etc.); with ``s3``, the object key.
        compress (str | None): None | "gz" | "bz2" | "xz".
        s3 (S3Config | None): an S3-like store to put the tar in, under
            its ``key_prefix``.

    Returns:
        int: the tar's size in bytes.
    """
    async with ws._quiesced():
        state = await to_state_dict(ws)
        manifest, blobs = split_manifest_and_blobs(state)
        if s3 is None and not hasattr(target, "write"):
            await run_blocking(
                write_tar, target, manifest, blobs, compress=compress
            )
            return (await run_blocking(Path(target).stat)).st_size
        if s3 is None:
            counted = _Counted(cast(Writable, target))
            await run_blocking(
                write_tar, counted, manifest, blobs, compress=compress
            )
            return counted.size
        buffer = io.BytesIO()
        await run_blocking(
            write_tar, buffer, manifest, blobs, compress=compress
        )
    async with _s3_client(s3, "write") as (client, write):
        await write(client, _key_path(cast(str, target)), buffer.getvalue())
    return buffer.tell()


async def read_snapshot(
    source: str | Path | BinaryIO,
    *,
    s3: S3Config | None = None,
    staging: Path | None = None,
    max_bytes: int | None = None,
    max_encoded_bytes: int | None = None,
) -> dict[str, Any]:
    """Read a snapshot tar back into a state dict.

    Args:
        source (str | Path | BinaryIO): filesystem path OR a readable file-like
            object; with ``s3``, the object key.
        s3 (S3Config | None): the S3-like store the tar is in.
        staging (Path | None): a directory disk mount files are
            extracted into, so the state names them by path rather
            than holding their bytes.
        max_bytes (int | None): maximum expanded archive size.
        max_encoded_bytes (int | None): maximum encoded size fetched
            from the snapshot store, independent of compression ratio.

    Returns:
        dict[str, Any]: the resolved state dict.
    """
    if s3 is not None:
        async with _s3_client(s3, "read") as (client, read):
            data = await read(
                client,
                _key_path(cast(str, source)),
                size=None
                if max_encoded_bytes is None
                else max_encoded_bytes + 1,
            )
            if max_encoded_bytes is not None and len(data) > max_encoded_bytes:
                raise ValueError("snapshot exceeds encoded size limit")
            source = io.BytesIO(data)

    return await run_blocking(read_tar, source, staging, max_bytes=max_bytes)


@asynccontextmanager
async def opened_snapshot(
    source: str | Path | BinaryIO,
    *,
    s3: S3Config | None = None,
    max_bytes: int | None = None,
    max_encoded_bytes: int | None = None,
) -> AsyncIterator[dict[str, Any]]:
    """A snapshot's state, read but not yet built, while its disk mount
    files are staged on disk rather than held in memory: a restore copies
    them in before this ends.

    Args:
        source (str | Path | BinaryIO): as ``read_snapshot`` takes it.
        s3 (S3Config | None): as ``read_snapshot`` takes it.
        max_bytes (int | None): maximum expanded archive size.
        max_encoded_bytes (int | None): maximum encoded size fetched
            from the snapshot store.
    """
    staging = Path(
        await run_blocking(tempfile.mkdtemp, prefix="mirage-restore-")
    )
    try:
        # The store is the loader's to reach, not the workspace's: a rule
        # bound to the restore leaves the read of its tar alone.
        yield await run_with_network(
            None,
            read_snapshot(
                source,
                s3=s3,
                staging=staging,
                max_bytes=max_bytes,
                max_encoded_bytes=max_encoded_bytes,
            ),
        )
    finally:
        await run_blocking(shutil.rmtree, staging, ignore_errors=True)
