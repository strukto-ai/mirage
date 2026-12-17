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

import logging
from collections.abc import AsyncIterator, Sequence
from contextlib import aclosing
from typing import Any, cast

from mirage.accessor.s3 import S3Accessor
from mirage.cache.context import publish_read
from mirage.concurrency.limiter import bounded_map_stream
from mirage.core.generic.constants import LINE_WINDOW
from mirage.core.generic.lines import leading_lines, trailing_lines
from mirage.core.object_store.driver import ObjectMeta
from mirage.core.object_store.stat import object_stat, proves_directory
from mirage.core.s3.client import (
    closing_body,
    create_s3_client,
    is_denied,
    is_not_found,
    s3_key,
)
from mirage.core.s3.constants import BATCH_READS
from mirage.core.s3.driver import DRIVER, meta_of
from mirage.core.s3.types import S3Conn
from mirage.errors.fs import MissingPathError, eacces, enoent
from mirage.observe.context import record, revision_for, start_op
from mirage.types import FileRead, PathSpec
from mirage.utils.key_prefix import raw_path_of
from mirage.utils.ranges import is_unsatisfiable_range, range_header

logger = logging.getLogger(__name__)


def _fp_rev_from_s3_response(
    resp: dict[str, Any],
) -> tuple[str | None, str | None]:
    """Extract ``(fingerprint, revision)`` from a boto GET response.

    Args:
        resp (dict): The raw response dict from ``client.get_object``.

    Returns:
        tuple[str | None, str | None]: ``(ETag-without-quotes,
        VersionId)``. ``VersionId`` is None on non-versioned buckets
        (boto returns the literal string ``"null"`` there, which we
        normalize to None).
    """
    etag = resp.get("ETag", "").strip('"') or None
    vid = resp.get("VersionId")
    if vid == "null":
        vid = None
    return etag, vid


async def read(
    accessor: S3Accessor,
    path_spec: PathSpec,
    offset: int = 0,
    size: int | None = None,
) -> bytes:
    """Read bytes from S3, with optional range read.

    Args:
        accessor (S3Accessor): S3 accessor.
        path_spec (PathSpec): Object path.
        offset (int): Byte offset for range reads.
        size (int | None): Number of bytes for range reads.
    """
    virtual = path_spec.virtual
    path = path_spec.mount_path
    config = accessor.config
    key = s3_key(path, config)
    kwargs = {"Bucket": config.bucket, "Key": key}
    pinned_revision = revision_for(virtual)
    if pinned_revision is not None:
        kwargs["VersionId"] = pinned_revision
    window = range_header(offset, size)
    if window is not None:
        kwargs["Range"] = window
    # The accessor's cached client, not a fresh one: opening a client costs
    # ~160ms against ~2ms for a reused one, so a read-heavy battery paid the
    # client rather than the request.
    client = await accessor.cached_client(lambda: create_s3_client(config))
    timer = start_op()
    try:
        resp = await client.get_object(**kwargs)
        async with closing_body(resp["Body"]) as body:
            data = cast(bytes, await body.read())
        fingerprint, revision = _fp_rev_from_s3_response(resp)
        record(
            "read",
            virtual,
            "s3",
            len(data),
            timer,
            fingerprint=fingerprint,
            revision=revision,
        )
        # Only a whole read's token names the object; a window's does not.
        if window is None:
            publish_read(virtual, data, fingerprint)
        return data
    except Exception as exc:
        if (
            hasattr(exc, "response")
            and exc.response.get("Error", {}).get("Code") == "NoSuchKey"
        ):
            raise enoent(virtual)
        if is_denied(exc):
            raise eacces(virtual) from exc
        raise


async def read_many(
    accessor: S3Accessor,
    paths: Sequence[PathSpec],
    first_lines: int | None,
    last_lines: int | None,
    inline_bytes: int | None,
) -> AsyncIterator[FileRead | MissingPathError]:
    """Several objects' bytes, line windows or stats, ``BATCH_READS``
    requests at a time, as ``BaseVFS.read_many`` asks, fetching no byte
    a row does not keep.

    A whole read HEADs every object first, then GETs, in the order asked,
    those whose sizes fit in what is left of ``inline_bytes``; with no
    bound, which the mount sends when its listings size every file within
    the batch, it GETs each object at once. A line
    window reserves ``LINE_WINDOW`` bytes of it before a ranged GET from
    the end it needs, and gives back what the lines do not keep. A stat
    is a HEAD; a key it finds no object at is left to the ordinary
    lookup, since most are directories (``ls``). A read of a key no
    object holds is a missing path once no key sits below it. The mount
    root, a path spelled as a directory, an object a window does not
    cover, and a failed request are left out for the ordinary read to
    meet.

    Args:
        accessor (S3Accessor): S3 accessor.
        paths (Sequence[PathSpec]): the files, all on this mount.
        first_lines (int | None): only the first N lines; 0 for the stat.
        last_lines (int | None): only the last N lines.
        inline_bytes (int | None): the most bytes the rows keep
            together, None for no bound.
    """
    config = accessor.config
    client = await accessor.cached_client(lambda: create_s3_client(config))
    conn = S3Conn(client=client, config=config)
    left = inline_bytes

    def reserved(size: int) -> bool:
        nonlocal left
        if left is None:
            return True
        if size > left:
            return False
        left -= size
        return True

    def refund(size: int) -> None:
        nonlocal left
        if left is not None:
            left += size

    def key_of(path: PathSpec) -> str | None:
        raw = raw_path_of(path)
        if raw.endswith("/") or not raw.strip("/"):
            return None
        return s3_key(path.mount_path, config)

    async def missing(path: PathSpec, key: str) -> MissingPathError | None:
        try:
            if not await proves_directory(
                DRIVER, conn, key.rstrip("/") + "/", path
            ):
                return MissingPathError(path)
        except Exception as exc:
            logger.debug(
                "batch read leaves %s: %s", path.virtual, _error_name(exc)
            )
        return None

    async def head(
        path: PathSpec,
    ) -> tuple[PathSpec, str, ObjectMeta] | MissingPathError | None:
        key = key_of(path)
        if key is None:
            return None
        try:
            meta = await DRIVER.head(conn, key)
        except Exception as exc:
            logger.debug(
                "batch read leaves %s: %s", path.virtual, _error_name(exc)
            )
            return None
        if meta is not None:
            return path, key, meta
        return None if first_lines == 0 else await missing(path, key)

    async def whole(
        path: PathSpec, key: str, expected: int | None
    ) -> FileRead | MissingPathError | None:
        try:
            resp = await client.get_object(Bucket=config.bucket, Key=key)
            async with closing_body(resp["Body"]) as body:
                size = int(resp["ContentLength"])
                if expected is not None and size != expected:
                    return None
                data = cast(bytes, await body.read())
        except Exception as exc:
            if is_not_found(exc):
                return await missing(path, key)
            logger.debug(
                "batch read leaves %s: %s", path.virtual, _error_name(exc)
            )
            return None
        if len(data) != size:
            return None
        return FileRead(
            path, data, object_stat(raw_path_of(path), meta_of(resp, size))
        )

    async def ranged(
        key: str,
    ) -> tuple[bytes, int, dict[str, Any] | None] | None:
        span = (
            f"bytes=0-{LINE_WINDOW - 1}"
            if first_lines is not None
            else f"bytes=-{LINE_WINDOW}"
        )
        try:
            resp = await client.get_object(
                Bucket=config.bucket, Key=key, Range=span
            )
        except Exception as exc:
            if not is_unsatisfiable_range(exc):
                raise
            return b"", 0, None
        async with closing_body(resp["Body"]) as body:
            total = _object_size(resp)
            if total is None:
                return None
            data = cast(bytes, await body.read())
        return data, total, resp

    async def window(path: PathSpec) -> FileRead | MissingPathError | None:
        key = key_of(path)
        if key is None or not reserved(LINE_WINDOW):
            return None
        kept = 0
        try:
            found = await ranged(key)
            if found is None:
                return None
            data, total, resp = found
            if resp is None:
                meta = await DRIVER.head(conn, key)
                if meta is None or meta.size:
                    return None
                return FileRead(
                    path, b"", object_stat(raw_path_of(path), meta)
                )
            complete = len(data) == total
            lines = (
                leading_lines(data, first_lines, complete)
                if first_lines is not None
                else trailing_lines(data, cast(int, last_lines), complete)
            )
            if lines is None:
                return None
            kept = len(lines)
            return FileRead(
                path,
                lines,
                object_stat(raw_path_of(path), meta_of(resp, total)),
            )
        except Exception as exc:
            if is_not_found(exc):
                return await missing(path, key)
            logger.debug(
                "batch read leaves %s: %s", path.virtual, _error_name(exc)
            )
            return None
        finally:
            refund(LINE_WINDOW - kept)

    async def requested() -> AsyncIterator[PathSpec]:
        for path in {p.virtual: p for p in paths}.values():
            yield path

    if first_lines is not None or last_lines is not None:
        rows = bounded_map_stream(
            requested(), head if first_lines == 0 else window, BATCH_READS
        )
        async with aclosing(rows) as answered:
            async for row in answered:
                if isinstance(row, tuple):
                    path, _, meta = row
                    yield FileRead(
                        path, b"", object_stat(raw_path_of(path), meta)
                    )
                elif row is not None:
                    yield row
        return

    if left is None:

        async def unsized(
            path: PathSpec,
        ) -> FileRead | MissingPathError | None:
            key = key_of(path)
            return None if key is None else await whole(path, key, None)

        async with aclosing(
            bounded_map_stream(requested(), unsized, BATCH_READS)
        ) as reads:
            async for row in reads:
                if row is not None:
                    yield row
        return

    found: dict[str, tuple[PathSpec, str, ObjectMeta]] = {}
    async with aclosing(
        bounded_map_stream(requested(), head, BATCH_READS)
    ) as heads:
        async for row in heads:
            if isinstance(row, MissingPathError):
                yield row
            elif row is not None:
                found[row[0].virtual] = row
    fitting = [
        item
        for virtual in {p.virtual: p for p in paths}
        if (item := found.get(virtual)) is not None and reserved(item[2].size)
    ]

    async def chosen() -> AsyncIterator[tuple[PathSpec, str, ObjectMeta]]:
        for item in fitting:
            yield item

    async def sized(
        item: tuple[PathSpec, str, ObjectMeta],
    ) -> FileRead | MissingPathError | None:
        path, key, meta = item
        return await whole(path, key, meta.size)

    async with aclosing(
        bounded_map_stream(chosen(), sized, BATCH_READS)
    ) as bodies:
        async for read in bodies:
            if read is not None:
                yield read


def _error_name(exc: BaseException) -> str:
    """What a failed request's error is called, never its message, which
    a store may fill with the key or a credential.

    Args:
        exc (BaseException): the error.
    """
    response = getattr(exc, "response", None)
    if isinstance(response, dict):
        code = response.get("Error", {}).get("Code")
        if code:
            return str(code)
    return type(exc).__name__


def _object_size(resp: dict[str, Any]) -> int | None:
    """The whole object's size from a ranged GET's response: the total
    its ``ContentRange`` names, or its length when the store sent the
    whole object, which it may only when that fits in ``LINE_WINDOW``;
    None otherwise.

    Args:
        resp (dict[str, Any]): the get_object response.
    """
    span = resp.get("ContentRange")
    if span:
        total = str(span).rpartition("/")[2]
        return int(total) if total.isdigit() else None
    size = int(resp["ContentLength"])
    return size if size <= LINE_WINDOW else None
