from collections.abc import AsyncIterator
from contextlib import AbstractAsyncContextManager
from typing import cast

from opendal.exceptions import NotFound
from opendal.file import AsyncFile

from mirage.core.nextcloud.client import NextcloudClient
from mirage.core.nextcloud.constants import DEFAULT_CHUNK_SIZE
from mirage.core.nextcloud.util import nextcloud_key
from mirage.errors.fs import enoent
from mirage.observe.context import record_stream
from mirage.types import PathSpec


async def read_stream(
    client: NextcloudClient,
    path: PathSpec,
    chunk_size: int = DEFAULT_CHUNK_SIZE,
) -> AsyncIterator[bytes]:
    key = nextcloud_key(path)
    op = client.operator()
    rec = record_stream("read", path.virtual, "nextcloud")
    try:
        async with cast(
            AbstractAsyncContextManager[AsyncFile], await op.open(key, "rb")
        ) as f:
            while True:
                chunk = await f.read(chunk_size)
                if not chunk:
                    break
                chunk_bytes = bytes(chunk)
                if rec is not None:
                    rec.bytes += len(chunk_bytes)
                yield chunk_bytes
    except NotFound as exc:
        raise enoent(path) from exc
    if rec is not None:
        rec.complete = True
