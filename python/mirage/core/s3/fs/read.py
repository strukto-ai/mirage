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
from mirage.core.object_store.fs.stat import object_stat
from mirage.core.s3.client import (
    closing_body,
    create_s3_client,
    is_condition_lost,
    is_denied,
    is_not_found,
    s3_key,
)
from mirage.core.s3.constants import BATCH_READS, ERROR_CODE
from mirage.core.s3.driver import DRIVER, _quoted, meta_of
from mirage.core.s3.types import S3Conn
from mirage.errors.fs import eacces, enoent, fs_error
from mirage.errors.types import FsCondition
from mirage.io.cooperative import CHUNK_SIZE
from mirage.io.stream import slice_stream
from mirage.io.types import materialize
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
    version: str | None = None,
) -> bytes:
    """Read bytes from S3, with optional range read.

    A ``version`` goes out as ``If-Match``, so the object replaced or
    removed since that ETag fails the read (EIO), as one replaced in the
    middle of a stream does.

    Args:
        accessor (S3Accessor): S3 accessor.
        path_spec (PathSpec): Object path.
        offset (int): Byte offset for range reads.
        size (int | None): Number of bytes for range reads.
        version (str | None): the ETag the bytes must come from; None
            pins nothing.
    """
    virtual = path_spec.virtual
    path = path_spec.mount_path
    config = accessor.config
    key = s3_key(path, config)
    kwargs = {"Bucket": config.bucket, "Key": key}
    pinned_revision = revision_for(virtual)
    if pinned_revision is not None:
        kwargs["VersionId"] = pinned_revision
    elif version is not None:
        kwargs["IfMatch"] = _quoted(version)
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
            # A gateway may ignore Range and return the entire object.
            status = resp.get("ResponseMetadata", {}).get("HTTPStatusCode")
            if (
                window is not None
                and status == 200
                and not resp.get("ContentRange")
            ):
                received = 0

                async def counted() -> AsyncIterator[bytes]:
                    nonlocal received
                    async with aclosing(
                        body.iter_chunks(CHUNK_SIZE)
                    ) as chunks:
                        async for chunk in chunks:
                            received += len(chunk)
                            yield chunk

                data = await materialize(slice_stream(counted(), offset, size))
            else:
                data = cast(bytes, await body.read())
                received = len(data)
        fingerprint, revision = _fp_rev_from_s3_response(resp)
        record(
            "read",
            virtual,
            "s3",
            received,
            timer,
            fingerprint=fingerprint,
            revision=revision,
        )
        # Only a whole read's token names the object; a window's does not.
        if window is None:
            publish_read(virtual, data, fingerprint)
        return data
    except Exception as exc:
        if "IfMatch" in kwargs and (
            is_condition_lost(exc) or is_not_found(exc)
        ):
            raise fs_error(virtual, FsCondition.EIO) from exc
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
    concurrent_reads: int,
) -> AsyncIterator[FileRead]:
    """Read many objects' line windows or stats for
    ``BaseVFS.read_many``, fetching only bytes a row keeps.

    A stat is one HEAD. A line window reserves ``LINE_WINDOW`` bytes of
    ``inline_bytes``, makes one ranged GET, and returns what the lines
    don't use. Up to ``BATCH_READS`` requests run at once, never more
    than ``concurrent_reads``. Directories, the mount root, objects a
    window can't cover and failed requests are left to the ordinary
    read.

    Args:
        accessor (S3Accessor): S3 accessor.
        paths (Sequence[PathSpec]): the files, all on this mount.
        first_lines (int | None): only the first N lines; 0 for the stat.
        last_lines (int | None): only the last N lines. One of
            ``first_lines`` and ``last_lines`` is set.
        inline_bytes (int | None): byte budget for all rows, None for
            no limit.
        concurrent_reads (int): the most requests the mount sends at
            once.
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

    async def head(path: PathSpec) -> FileRead | None:
        key = key_of(path)
        if key is None:
            return None
        try:
            meta = await DRIVER.head(conn, key)
        except Exception as exc:
            _leave(path, exc)
            return None
        if meta is None:
            return None
        return FileRead(path, b"", object_stat(raw_path_of(path), meta))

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

    async def window(path: PathSpec) -> FileRead | None:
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
            _leave(path, exc)
            return None
        finally:
            refund(LINE_WINDOW - kept)

    async def requested() -> AsyncIterator[PathSpec]:
        for path in {p.virtual: p for p in paths}.values():
            yield path

    rows = bounded_map_stream(
        requested(),
        head if first_lines == 0 else window,
        min(BATCH_READS, concurrent_reads),
    )
    async with aclosing(rows) as answered:
        async for row in answered:
            if row is not None:
                yield row


def _leave(path: PathSpec, exc: BaseException) -> None:
    """Log at debug level that a batch read left ``path`` out, naming
    only its error's code (``_error_name``).

    Args:
        path (PathSpec): the file left out.
        exc (BaseException): why.
    """
    logger.debug("batch read leaves %s: %s", path.virtual, _error_name(exc))


def _error_name(exc: BaseException) -> str:
    """The name to log for a failed request: its error code if that is
    a short token (``ERROR_CODE``), else its type. Never the message,
    which may hold a key or a credential.

    Args:
        exc (BaseException): the error.
    """
    response = getattr(exc, "response", None)
    if isinstance(response, dict):
        code = str(response.get("Error", {}).get("Code") or "")
        if ERROR_CODE.fullmatch(code):
            return code
    return type(exc).__name__


def _total(response: dict[str, Any]) -> int | None:
    """The object's size a ranged answer names (``bytes 0-65535/8388608``),
    None for an answer that holds the whole object.

    Args:
        response (dict[str, Any]): the GET's answer.
    """
    spelled = response.get("ContentRange")
    if not isinstance(spelled, str) or "/" not in spelled:
        return None
    total = spelled.rsplit("/", 1)[1]
    return int(total) if total.isdigit() else None


def _object_size(resp: dict[str, Any]) -> int | None:
    """The whole object's size from a ranged GET's response: the total
    in ``ContentRange``, or the body length when the store sent the
    whole object (only possible if it fits in ``LINE_WINDOW``). None
    otherwise.

    Args:
        resp (dict[str, Any]): the get_object response.
    """
    if resp.get("ContentRange"):
        return _total(resp)
    size = int(resp["ContentLength"])
    return size if size <= LINE_WINDOW else None
