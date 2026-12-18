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

from mirage.accessor.s3 import S3Accessor
from mirage.core.s3.client import (
    closing_body,
    create_s3_client,
    is_condition_lost,
    is_denied,
    is_not_found,
    s3_key,
)
from mirage.core.s3.constants import (
    FIRST_WINDOW,
    LAST_WINDOW,
    PREFETCH_WINDOW,
    WINDOW_GROWTH,
)
from mirage.core.s3.read import _fp_rev_from_s3_response
from mirage.errors.fs import eacces, enoent, fs_error
from mirage.errors.types import FsCondition
from mirage.observe.context import record_stream, revision_for
from mirage.types import PathSpec
from mirage.utils.ranges import range_header

DEFAULT_CHUNK_SIZE = 8192

logger = logging.getLogger(__name__)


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


def _unsatisfiable(exc: Exception) -> bool:
    """Whether a ranged GET was refused for asking past the end, as an
    empty object answers any range (416).

    Args:
        exc (Exception): the error the GET raised.
    """
    response = getattr(exc, "response", None)
    if not isinstance(response, dict):
        return False
    code = response.get("Error", {}).get("Code")
    status = response.get("ResponseMetadata", {}).get("HTTPStatusCode")
    return bool(code == "InvalidRange" or status == 416)


async def read_stream(
    accessor: S3Accessor,
    path_spec: PathSpec,
    chunk_size: int = DEFAULT_CHUNK_SIZE,
    *,
    on_version: Callable[[str | None], None] | None = None,
) -> AsyncIterator[bytes]:
    """Async generator yielding chunks of an S3 object, a window at a time.

    The object is asked for in ranged GETs, ``FIRST_WINDOW`` twice and each
    next one ``WINDOW_GROWTH`` times larger up to ``LAST_WINDOW``, so a
    reader that stops early (``head``, ``grep -q``, ``file``) costs about
    what it read rather than all a whole-object GET had sent by the time it
    let go, and a whole read costs a few more requests and no more bytes.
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
        accessor (S3Accessor): S3 accessor.
        path_spec (PathSpec): Object path.
        chunk_size (int): Size of each chunk in bytes.
        on_version (Callable | None): receive the token of this exact stream.
    """
    virtual = path_spec.virtual
    pinned_revision = revision_for(virtual)
    config = accessor.config
    # The accessor's cached client, not a fresh one. It outlives this
    # generator, which is what a stream needs: the body is consumed after
    # the call that produced it returns.
    client = await accessor.cached_client(lambda: create_s3_client(config))
    asked: dict[str, Any] = {
        "Bucket": config.bucket,
        "Key": s3_key(path_spec.mount_path, config),
    }
    if pinned_revision is not None:
        asked["VersionId"] = pinned_revision
    try:
        try:
            response = await client.get_object(
                **asked, Range=range_header(0, FIRST_WINDOW)
            )
        except Exception as exc:
            if not _unsatisfiable(exc):
                raise
            response = await client.get_object(**asked)
    except Exception as exc:
        if is_not_found(exc):
            raise enoent(virtual) from exc
        if is_denied(exc):
            raise eacces(virtual) from exc
        raise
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
            answer: dict[str, Any] = await client.get_object(
                **asked, Range=range_header(offset, size)
            )
            return answer
        except Exception as exc:
            if is_condition_lost(exc) or is_not_found(exc):
                raise fs_error(virtual, FsCondition.EIO) from exc
            if is_denied(exc):
                raise eacces(virtual) from exc
            raise

    at = 0
    size = FIRST_WINDOW
    ahead: asyncio.Future[dict[str, Any]] | None = None
    try:
        while True:
            if total is None:
                # A later answer may name the size an earlier one did not.
                total = _total(response)
            grown = size if at == 0 else min(size * WINDOW_GROWTH, LAST_WINDOW)
            following = at + size
            more = total is not None and following < total
            whole = _whole(response)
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
                    if not _unsatisfiable(exc):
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
    async with closing_body(outcome["Body"]):
        pass
