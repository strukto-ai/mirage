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
import logging
import re
from collections.abc import AsyncIterator, Callable
from typing import Any

from mirage.core.s3.client import S3StorageClient
from mirage.core.s3.constants import (
    DEFAULT_CHUNK_SIZE,
    LAST_WINDOW,
    PREFETCH_WINDOW,
)
from mirage.core.s3.fs.read import _fp_rev_from_s3_response, _total
from mirage.core.s3.transport import (
    closing_body,
    create_s3_client,
    is_condition_lost,
    is_denied,
    is_not_found,
    s3_key,
)
from mirage.errors.fs import StaleReadError, eacces, enoent, fs_error
from mirage.errors.types import FsCondition
from mirage.io.constants import CHUNK_SIZE
from mirage.observe.context import record_stream, revision_for
from mirage.types import PathSpec
from mirage.utils.ranges import (
    is_unsatisfiable_range,
    range_header,
    window_sizes,
)

logger = logging.getLogger(__name__)


def _declared(response: dict[str, Any]) -> int | None:
    """How many bytes a ranged answer says it holds (``bytes
    0-29999/*`` holds 30000), None for one that names no range.

    Args:
        response (dict[str, Any]): the GET's answer.
    """
    spelled = response.get("ContentRange")
    if not isinstance(spelled, str):
        return None
    found = re.fullmatch(r"\s*bytes\s+(\d+)-(\d+)/(?:\*|\d+)\s*", spelled)
    if found is None:
        return None
    return int(found[2]) - int(found[1]) + 1


def _unsized(response: dict[str, Any]) -> bool:
    """Whether a ranged answer names the range it holds but not the
    object's size (``bytes 0-29999/*``).

    Args:
        response (dict[str, Any]): the GET's answer.
    """
    spelled = response.get("ContentRange")
    return isinstance(spelled, str) and spelled.strip().endswith("/*")


def _whole(response: dict[str, Any]) -> bool:
    """Whether an answer to a ranged GET holds the whole object: a 200,
    which a server that ignores ``Range`` sends.

    Args:
        response (dict[str, Any]): the GET's answer.
    """
    meta = response.get("ResponseMetadata", {})
    return isinstance(meta, dict) and meta.get("HTTPStatusCode") == 200


async def read_stream(
    client: S3StorageClient,
    path_spec: PathSpec,
    chunk_size: int | None = None,
    *,
    on_version: Callable[[str | None], None] | None = None,
    consume_all: bool = False,
    check_remaining: Callable[[int], None] | None = None,
) -> AsyncIterator[bytes]:
    """Async generator yielding chunks of an S3 object, a window at a time.

    A reader that expects to drain the stream gets one GET, still pulled
    in bounded chunks. A partial answer to that GET fails before any
    bytes are yielded. A complete answer may be chunked without a length.
    For other readers the object is asked for in
    ranged GETs of the sizes ``window_sizes``
    gives, up to ``LAST_WINDOW``, so a reader that stops early (``head``,
    ``grep -q``, ``file``) costs about what it read rather than all a
    whole-object GET had sent by the time it let go, and a whole read
    costs a few more requests and no more bytes.
    From ``PREFETCH_WINDOW`` on, the next window is asked for once half of
    this one is read, so a reader that stops in the first half of a window
    leaves the next unasked. Every window after the first names the first
    one's ETag (or the pinned version), so the windows are one version of
    the object, as one GET would be: an object replaced or removed
    mid-read fails the read (EIO) rather than mixing two. A ranged
    answer that names its range but no total (``bytes 0-29999/*``) is
    read on from where its bytes stop, a window at a time, until a range
    lies past the end (416) or an answer brings nothing, as a short one
    proves no end there; one whose body falls short of the range it
    names fails the read (EIO). One that names no range at all (no
    ``Content-Range``) is read on a window at a time until one comes
    back short, and one that holds the whole object (a 200) ends the
    read, from the byte its window asked for. A window that comes back
    short of a known size asks for the rest, and one that brings nothing
    fails the read (EIO).

    Args:
        client (S3StorageClient): S3 client.
        path_spec (PathSpec): Object path.
        chunk_size (int | None): Size of each chunk in bytes. A full
            scan defaults to the command reader's cooperative chunk size.
        on_version (Callable | None): receive the token of this exact stream.
        consume_all (bool): the reader expects to reach EOF.
        check_remaining (Callable | None): may stop the read after a verified
            window and before the next window is requested.
    """
    virtual = path_spec.virtual
    if chunk_size is None:
        chunk_size = CHUNK_SIZE if consume_all else DEFAULT_CHUNK_SIZE
    pinned_revision = revision_for(virtual)
    config = client.config
    # The client's cached client, not a fresh one. It outlives this
    # generator, which is what a stream needs: the body is consumed after
    # the call that produced it returns.
    sdk = await client.cached_client(lambda: create_s3_client(config))
    asked: dict[str, Any] = {
        "Bucket": config.bucket,
        "Key": s3_key(path_spec.mount_path, config),
    }
    if pinned_revision is not None:
        asked["VersionId"] = pinned_revision
    sizes = window_sizes(LAST_WINDOW)
    size = next(sizes)
    try:
        try:
            first = {} if consume_all else {"Range": range_header(0, size)}
            response = await sdk.get_object(**asked, **first)
        except Exception as exc:
            if consume_all or not is_unsatisfiable_range(exc):
                raise
            response = await sdk.get_object(**asked)
    except Exception as exc:
        if is_not_found(exc):
            raise enoent(virtual) from exc
        if is_denied(exc):
            raise eacces(virtual) from exc
        raise
    if consume_all:
        meta = response.get("ResponseMetadata")
        if (
            response.get("Body") is None
            or response.get("ContentRange") is not None
            or (isinstance(meta, dict) and meta.get("HTTPStatusCode") == 206)
        ):
            await _discard_unread(response.get("Body"))
            raise fs_error(virtual, FsCondition.EIO)
    rec = record_stream("read", virtual, "s3")
    fingerprint, revision = _fp_rev_from_s3_response(response)
    if on_version is not None:
        on_version(fingerprint)
    if rec is not None:
        rec.fingerprint = fingerprint
        rec.revision = revision
    total = _total(response)
    etag = response.get("ETag")
    if pinned_revision is None and etag:
        asked["IfMatch"] = etag

    async def window(offset: int, size: int) -> dict[str, Any]:
        try:
            answer: dict[str, Any] = await sdk.get_object(
                **asked, Range=range_header(offset, size)
            )
            return answer
        except Exception as exc:
            if is_condition_lost(exc) or is_not_found(exc):
                raise StaleReadError(path_spec) from exc
            if is_denied(exc):
                raise eacces(virtual) from exc
            raise

    at = 0
    ahead: asyncio.Future[dict[str, Any]] | None = None
    try:
        while True:
            if total is None:
                # A later answer may name the size an earlier one did not.
                total = _total(response)
            grown = next(sizes)
            following = at + size
            more = total is not None and following < total
            whole = consume_all or _whole(response)
            prefetch = more and size >= PREFETCH_WINDOW and not whole
            skip = at if whole else 0
            received = 0
            async with closing_body(response["Body"]) as body:
                async for chunk in body.iter_chunks(chunk_size):
                    received += len(chunk)
                    if rec is not None:
                        rec.bytes += len(chunk)
                    if skip:
                        if skip >= len(chunk):
                            skip -= len(chunk)
                            continue
                        chunk, skip = chunk[skip:], 0
                    if (
                        prefetch
                        and ahead is None
                        and total is not None
                        and received * 2 >= size
                    ):
                        ahead = asyncio.ensure_future(
                            window(following, min(grown, total - following))
                        )
                    yield chunk
            if whole:
                if consume_all:
                    expected = response.get("ContentLength")
                    if expected is not None and received != expected:
                        raise fs_error(virtual, FsCondition.EIO)
                break
            if total is None:
                # A short answer that names its range but no total proves no
                # end: a server may send less than a range asks (``bytes
                # 0-29999/*``), so the read goes on from where its bytes stop
                # until a range lies past the end, or one brings nothing. One
                # that names no range at all ends there, as nothing says
                # where its bytes stand.
                declared = _declared(response)
                if declared is not None and received < declared:
                    # A body short of the range its answer names was cut
                    # off: ending there would drop the rest, and an append
                    # would write the object back as the part read.
                    raise fs_error(virtual, FsCondition.EIO)
                if received != size and not (received and _unsized(response)):
                    break
                following = at + received
                try:
                    response = await window(following, grown)
                except Exception as exc:
                    if not is_unsatisfiable_range(exc):
                        raise
                    logger.debug(
                        "s3 window past the end of %s: %r", virtual, exc
                    )
                    break
                at, size = following, grown
                continue
            if at + received >= total:
                break
            if not received:
                raise fs_error(virtual, FsCondition.EIO)
            if received < size:
                following = at + received
            meta = response.get("ResponseMetadata")
            if (
                check_remaining is not None
                and ahead is None
                and received == size
                and total < 2**53
                and isinstance(meta, dict)
                and meta.get("HTTPStatusCode") == 206
                and response.get("ContentRange")
                == f"bytes {at}-{following - 1}/{total}"
                and response.get("ContentLength", received) == received
                and (
                    response.get("VersionId") == pinned_revision
                    if pinned_revision is not None
                    else isinstance(etag, str)
                    and bool(etag)
                    and response.get("ETag") == etag
                )
            ):
                check_remaining(total - following)
            if ahead is None or received < size:
                if ahead is not None:
                    await _let_go(ahead)
                response = await window(
                    following, min(grown, total - following)
                )
            else:
                response = await ahead
            ahead = None
            at, size = following, grown
    finally:
        if ahead is not None:
            await _let_go(ahead)
    if rec is not None:
        rec.complete = True


async def _let_go(ahead: asyncio.Future[dict[str, Any]]) -> None:
    """Drop a window asked for ahead that nobody will read: cancel the
    request, or hand back the connection its answer holds.

    Args:
        ahead (asyncio.Future[dict[str, Any]]): the window's GET.
    """
    ahead.cancel()
    outcome = (await asyncio.gather(ahead, return_exceptions=True))[0]
    if isinstance(outcome, BaseException):
        if not isinstance(outcome, asyncio.CancelledError):
            logger.debug("s3 window asked ahead failed unread: %r", outcome)
        return
    await _discard_unread(outcome["Body"])


async def _discard_unread(body: Any) -> None:
    """Release a body without starting to consume it.

    Args:
        body (Any): the unopened GET body.
    """
    async with closing_body(body):
        pass
