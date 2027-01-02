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
from collections.abc import AsyncIterator, Awaitable, Callable
from contextlib import aclosing, asynccontextmanager
from datetime import datetime
from typing import Any, BinaryIO, NoReturn, TypedDict, TypeVar, assert_never

from mirage.cache.context import condition_version
from mirage.cache.types import (
    ABSENT_WRITE,
    ANY_WRITE,
    AbsentWrite,
    AnyWrite,
    KnownVersions,
    MatchWrite,
    Measured,
    OwnRead,
    WriteCondition,
)
from mirage.concurrency.limiter import owned_task
from mirage.context.session_context import current_caller
from mirage.core.api.errors import PaginationStalledError
from mirage.core.object_store.errors import ConditionLostError
from mirage.core.object_store.types import (
    ChildEntry,
    ObjectMeta,
    ObjectStoreDriver,
    TreeEntry,
)
from mirage.core.s3.client import S3StorageClient
from mirage.core.s3.constants import (
    CONDITION_LOST_CODES,
    CONDITION_SUPPORT,
    MAX_PARTS,
    PART_DOUBLING,
    PART_SIZE,
    SCOPE_ERROR,
)
from mirage.core.s3.transport import (
    closing_body,
    create_s3_client,
    is_condition_lost,
    is_denied,
    is_key_gone,
    is_not_found,
)
from mirage.core.s3.types import CopyReceipt, S3Conn
from mirage.errors.fs import enoent
from mirage.errors.types import MoveError
from mirage.io.cooperative import chunks
from mirage.io.spool import ByteSpool
from mirage.io.types import ByteSource
from mirage.utils.constants import ABORT_JOIN_SECONDS
from mirage.utils.dates import to_iso_z
from mirage.utils.errors import MirageAbortError

logger = logging.getLogger(__name__)

DELETE_BATCH = 1000


class Listing(TypedDict, total=False):
    CommonPrefixes: list[dict[str, str]]
    Contents: list[dict[str, Any]]
    IsTruncated: bool
    NextContinuationToken: str


def _iso_of(modified: datetime | str | None) -> str:
    return (
        to_iso_z(modified)
        if isinstance(modified, datetime)
        else modified or ""
    )


async def _list_pages(
    conn: S3Conn, prefix: str, *, delimiter: str | None = None
) -> AsyncIterator[Listing]:
    params = {"Bucket": conn.config.bucket, "Prefix": prefix}
    if delimiter is not None:
        params["Delimiter"] = delimiter
    paginator = conn.client.get_paginator("list_objects_v2")
    seen: set[str] = set()
    async for page in paginator.paginate(**params):
        if page.get("IsTruncated") is True:
            token = page.get("NextContinuationToken")
            if not isinstance(token, str) or not token:
                raise ValueError(
                    "truncated S3 listing has no continuation token"
                )
            if token in seen:
                raise PaginationStalledError(token)
            seen.add(token)
        yield page


def _key_prefix_of(client: S3StorageClient) -> str:
    return client.config.key_prefix or ""


@asynccontextmanager
async def _connect(client: S3StorageClient) -> AsyncIterator[S3Conn]:
    # The client lives on the client and is closed with it, which is what
    # the driver contract means by "a store holding a live client on its
    # client". Opening one per operation cost ~49ms against ~2ms for a
    # reused one, so a battery of small ops paid the client, not the request.
    sdk = await client.cached_client(lambda: create_s3_client(client.config))
    yield S3Conn(client=sdk, config=client.config, provider=client.provider)


def _page_prefix_lookup(page: Listing) -> Callable[[str], bool | None]:
    prefixes = page.get("CommonPrefixes") or []
    contents = page.get("Contents") or []
    last_key = contents[-1]["Key"] if contents else ""
    truncated = page.get("IsTruncated", False)

    def lookup(prefix: str) -> bool | None:
        for row in prefixes:
            if row["Prefix"] >= prefix:
                return row["Prefix"] == prefix
        # Either sorted array can prove we have listed past the prefix.
        if truncated and last_key < prefix:
            return None
        return False

    return lookup


def _prefix_entry(
    prefix: str, page_prefix: Callable[[str], bool | None]
) -> ChildEntry:
    child = prefix.rstrip("/")
    if child:
        return ChildEntry(key=child, kind="d", page_prefix=page_prefix)
    return ChildEntry(key=prefix, kind="marker")


async def _list_children(conn: S3Conn, pfx: str) -> AsyncIterator[ChildEntry]:
    async for page in _list_pages(conn, pfx, delimiter="/"):
        # A capped readdir can stop mid-page. Merge the two ordered arrays
        # before stripping the slash, so a-1 still precedes a/.
        prefixes = page.get("CommonPrefixes") or []
        page_prefix = _page_prefix_lookup(page)
        at = 0
        for obj in page.get("Contents") or []:
            key = obj["Key"]
            while at < len(prefixes) and prefixes[at]["Prefix"] <= key:
                yield _prefix_entry(prefixes[at]["Prefix"], page_prefix)
                at += 1
            relative = key[len(pfx) :]
            if relative and "/" not in relative:
                yield ChildEntry(
                    key=key,
                    kind="f",
                    size=obj.get("Size"),
                    modified=_iso_of(obj.get("LastModified")),
                    fingerprint=_etag_of(obj) or None,
                    page_prefix=page_prefix,
                )
            else:
                yield ChildEntry(key=key, kind="marker")
        while at < len(prefixes):
            yield _prefix_entry(prefixes[at]["Prefix"], page_prefix)
            at += 1


async def _list_subtree(conn: S3Conn, pfx: str) -> AsyncIterator[TreeEntry]:
    async for page in _list_pages(conn, pfx):
        for obj in page.get("Contents") or []:
            yield TreeEntry(
                key=obj["Key"],
                size=obj.get("Size", 0),
                modified=_iso_of(obj.get("LastModified")),
                fingerprint=_etag_of(obj) or None,
            )


def _etag_of(resp: dict[str, Any]) -> str:
    """Quote-stripped ETag from a head or put response, "" when absent.

    Returned as a possibly-empty str rather than ``str | None`` because
    ``_head`` needs both spellings: ``fingerprint`` drops an empty one
    while ``extra`` carries it verbatim, and a helper that folded "" to
    None would change ``FileStat.extra``'s shape.

    Args:
        resp (dict[str, Any]): the head_object or put_object response.
    """
    return str(resp.get("ETag") or "").strip('"')


def _version_of(resp: dict[str, Any]) -> str | None:
    """VersionId from a head or put response, None when unversioned.

    Args:
        resp (dict[str, Any]): the head_object or put_object response.
    """
    vid = resp.get("VersionId")
    return None if vid in (None, "", "null") else str(vid)


async def _head(conn: S3Conn, key: str) -> ObjectMeta | None:
    try:
        resp = await conn.client.head_object(
            Bucket=conn.config.bucket, Key=key
        )
    except Exception as exc:
        if is_not_found(exc):
            return None
        if is_denied(exc):
            raise _denied(key) from exc
        raise
    return meta_of(resp, resp["ContentLength"])


def meta_of(resp: dict[str, Any], size: int) -> ObjectMeta:
    """The object metadata in a HEAD or GET response.

    Args:
        resp (dict[str, Any]): the head_object or get_object response.
        size (int): the whole object's size; a ranged GET's
            ``ContentLength`` covers only the range.
    """
    etag_raw = _etag_of(resp)
    return ObjectMeta(
        size=size,
        modified=_iso_of(resp.get("LastModified")),
        fingerprint=etag_raw or None,
        revision=_version_of(resp),
        extra={"etag": etag_raw},
    )


async def _get(conn: S3Conn, key: str) -> bytes | None:
    got = await _get_versioned(conn, key, None)
    return got[0] if got is not None else None


async def _put(conn: S3Conn, key: str, data: bytes) -> ObjectMeta | None:
    return await _put_if(conn, key, data, ANY_WRITE)


def _quoted(token: str) -> str:
    """An ETag as the wire spells it; tokens are stored unquoted.

    Args:
        token (str): the ETag, quoted or not.
    """
    return token if token.startswith('"') else f'"{token}"'


def _condition(cond: WriteCondition) -> dict[str, str]:
    if isinstance(cond, AbsentWrite):
        return {"IfNoneMatch": "*"}
    if isinstance(cond, MatchWrite):
        return {"IfMatch": _quoted(cond.version)}
    if isinstance(cond, AnyWrite):
        return {}
    assert_never(cond)


async def _copy_object(
    conn: S3Conn,
    src_key: str,
    dst_key: str,
    cond: WriteCondition | None = None,
    source: str | None = None,
) -> CopyReceipt:
    """Copy ``src_key`` onto ``dst_key`` within the bucket.

    Args:
        conn (S3Conn): the open connection.
        src_key (str): the key copied.
        dst_key (str): the key written.
        cond (WriteCondition | None): the destination's condition.
        source (str | None): the version the source must still have.
    """
    extra = _condition(cond) if cond is not None else {}
    if source is not None:
        extra["CopySourceIfMatch"] = source
    response = await conn.client.copy_object(
        Bucket=conn.config.bucket,
        CopySource={"Bucket": conn.config.bucket, "Key": src_key},
        Key=dst_key,
        **extra,
    )

    if not isinstance(response, dict):
        return CopyReceipt(None, None)
    return CopyReceipt(
        _etag_of(response.get("CopyObjectResult") or {}) or None,
        _version_of(response),
        bool(
            (response.get("ResponseMetadata") or {}).get("RetryAttempts", 0)
            > 0
        ),
    )


T = TypeVar("T")


def _lost_condition(exc: Exception, matched: bool) -> bool:
    """Whether a conditioned request lost its condition.

    A version sent with ``If-Match`` loses on a 412, and on a 404 too: AWS
    answers that way for a key deleted since it was read.

    Args:
        exc (Exception): the error the request raised.
        matched (bool): whether the request carried an ``If-Match``.
    """
    return is_condition_lost(exc) or (matched and is_key_gone(exc))


async def _guarded(key: str, call: Awaitable[T], matched: bool = False) -> T:
    try:
        return await call
    except Exception as exc:
        if _lost_condition(exc, matched):
            raise ConditionLostError(
                [key], gone=not is_condition_lost(exc)
            ) from exc
        raise


async def _put_if(
    conn: S3Conn,
    key: str,
    data: bytes | BinaryIO,
    cond: WriteCondition,
    size: int | None = None,
) -> ObjectMeta | None:
    # The ETag is read through the same helper _head uses, so the token a
    # write stamps and the token a later stat reports are one spelling.
    # A write carries no type of its own, so the mount's default is the
    # one the store keeps and serves back.
    content_type = conn.config.default_content_type
    resp = await _guarded(
        key,
        conn.client.put_object(
            Bucket=conn.config.bucket,
            Key=key,
            Body=data,
            **({} if size is None else {"ContentLength": size}),
            **({"ContentType": content_type} if content_type else {}),
            **_condition(cond),
        ),
        matched=condition_version(cond) is not None,
    )
    return ObjectMeta(
        size=len(data) if isinstance(data, bytes) else size or 0,
        fingerprint=_etag_of(resp) or None,
        revision=_version_of(resp),
    )


async def _put_stream(
    conn: S3Conn, key: str, data: ByteSource, cond: WriteCondition
) -> ObjectMeta:
    if not isinstance(cond, AnyWrite) and not conn.provider.conditional_parts:
        async with ByteSpool() as spool:
            await spool.fill(data)
            if spool.size > 5 * 1024**3:
                raise ValueError("s3: single PUT exceeds 5 GiB")
            meta = await _put_if(
                conn, key, await spool.file(), cond, spool.size
            )
            assert meta is not None
            return meta
    upload: str | None = None
    parts: list[dict[str, Any]] = []
    # TODO(MIRAGE-38): spool parts past 64 MiB; this holds a whole part.
    buffer = bytearray()
    size = 0
    args = {"Bucket": conn.config.bucket, "Key": key}

    async def send_part(body: bytearray) -> None:
        if len(parts) >= MAX_PARTS:
            raise ValueError("s3: streamed upload exceeds 10000 parts")
        number = len(parts) + 1
        response = await conn.client.upload_part(
            **args, UploadId=upload, PartNumber=number, Body=body
        )
        parts.append({"PartNumber": number, "ETag": response["ETag"]})

    try:
        async with aclosing(chunks(data)) as source:
            async for chunk in source:
                size += len(chunk)
                view = memoryview(chunk)
                while view:
                    part = (
                        PART_SIZE
                        if conn.provider.equal_parts
                        else PART_SIZE << (len(parts) // PART_DOUBLING)
                    )
                    take = part - len(buffer)
                    buffer += view[:take]
                    view = view[take:]
                    if len(buffer) < part:
                        continue
                    if upload is None:
                        content_type = conn.config.default_content_type
                        opened = await conn.client.create_multipart_upload(
                            **args,
                            **(
                                {"ContentType": content_type}
                                if content_type
                                else {}
                            ),
                        )
                        upload = opened["UploadId"]
                    await send_part(buffer)
                    buffer = bytearray()
        if upload is None:
            meta = await _put_if(conn, key, bytes(buffer), cond)
            assert meta is not None
            return meta
        if buffer:
            await send_part(buffer)
        response = await _guarded(
            key,
            conn.client.complete_multipart_upload(
                **args,
                UploadId=upload,
                MultipartUpload={"Parts": parts},
                **_condition(cond),
            ),
            matched=condition_version(cond) is not None,
        )
        upload = None
        return ObjectMeta(
            size=size,
            fingerprint=_etag_of(response) or None,
            revision=_version_of(response),
        )
    finally:
        if upload is not None:
            try:
                await conn.client.abort_multipart_upload(
                    **args, UploadId=upload
                )
            except Exception as exc:
                logger.debug(
                    "aborting multipart upload %s failed: %s", key, exc
                )


async def _get_versioned(
    conn: S3Conn, key: str, revision: str | None
) -> tuple[bytes, str | None] | None:
    kwargs = {"Bucket": conn.config.bucket, "Key": key}
    if revision is not None:
        kwargs["VersionId"] = revision
    try:
        resp = await conn.client.get_object(**kwargs)
    except Exception as exc:
        if revision is None:
            if is_not_found(exc):
                return None
            if is_denied(exc):
                raise _denied(key) from exc
        elif is_key_gone(exc):
            # A pinned revision gone from the store is no file, not absence.
            raise enoent(key) from exc
        raise
    async with closing_body(resp["Body"]) as body:
        data: bytes = await body.read()
    return data, _etag_of(resp) or None


async def _copy_if(
    conn: S3Conn, src_key: str, dst_key: str, cond: WriteCondition
) -> bool:
    try:
        await _copy_object(conn, src_key, dst_key, cond)
    except Exception as exc:
        # A 404 is lost only while the source is still there.
        lost = is_condition_lost(exc)
        probe_failed = False
        if (
            not lost
            and condition_version(cond) is not None
            and is_key_gone(exc)
        ):
            try:
                lost = await _head(conn, src_key) is not None
            except Exception:
                probe_failed = True
                logger.debug(
                    "source probe failed for %s", src_key, exc_info=True
                )
        if lost:
            gone = not is_condition_lost(exc)
            raise ConditionLostError([dst_key], gone=gone) from exc
        if probe_failed or not is_not_found(exc):
            raise
        logger.debug("copy source %s is missing", src_key, exc_info=True)
        return False
    return True


async def _delete_if(conn: S3Conn, key: str, cond: WriteCondition) -> None:
    await _guarded(
        key,
        conn.client.delete_object(
            Bucket=conn.config.bucket, Key=key, **_condition(cond)
        ),
    )


async def _copy_loser(
    conn: S3Conn,
    src_key: str,
    dst_key: str,
    cond: WriteCondition,
    source: str,
) -> tuple[str, Measured]:
    """Which end of a refused copy changed: the destination or the source.

    S3 answers 412 for either condition, so the destination is looked up:
    one no longer at the version sent is the end that lost; otherwise the
    source's pin did. Only a refusal pays for the lookup.

    Args:
        conn (S3Conn): the open connection.
        src_key (str): the source key, pinned by ``CopySourceIfMatch``.
        dst_key (str): the destination key.
        cond (WriteCondition): the destination's condition.
        source (str): the source's pin.

    Returns:
        tuple[str, Measured]: the key that changed and the version it lost
        on, ABSENT when it is gone.
    """
    try:
        held = condition_version(cond)
        if held is not None:
            meta = await _head(conn, dst_key)
            if meta is None:
                return dst_key, OwnRead.ABSENT
            if _quoted(meta.fingerprint or "") != _quoted(held):
                return dst_key, _quoted(held)
        if await _head(conn, src_key) is None:
            return src_key, OwnRead.ABSENT
    except Exception:
        # Unknown which end changed: name the source; both keep versions.
        logger.debug("copy loser lookup failed for %s", dst_key, exc_info=True)
    return src_key, _quoted(source)


def _lost_on(
    key: str, version: Measured, landed: bool = False
) -> ConditionLostError:
    """A refusal of ``key``, keeping the version it lost on unless gone.

    Args:
        key (str): the key whose condition lost.
        version (Measured): the version it was measured on, ABSENT when the
            key no longer exists.
        landed (bool): the move's copy landed before the loss.
    """
    if version is OwnRead.ABSENT:
        return ConditionLostError([key], landed=landed, gone=True)
    return ConditionLostError(
        [key], landed=landed, versions={key: _quoted(version)}
    )


def _delete_rejected(exc: Exception) -> bool:
    """Whether the first delete attempt was explicitly refused.

    Args:
        exc (Exception): the SDK's delete error, before classification.
    """
    response = getattr(exc, "response", None)
    if not isinstance(response, dict):
        return False
    metadata = response.get("ResponseMetadata") or {}
    return bool(
        response.get("Error", {}).get("Code") == "PreconditionFailed"
        and metadata.get("RetryAttempts", 0) == 0
    )


async def _recover_copy(
    conn: S3Conn, dst_key: str, receipt: CopyReceipt, absent: bool
) -> tuple[bool, Exception | None, str | None]:
    """Undo only the copy identified by its response.

    Args:
        conn (S3Conn): the open connection.
        dst_key (str): the destination key.
        receipt (CopyReceipt): the confirmed copy's identity.
        absent (bool): the copy atomically required an absent destination.
    """
    if receipt.revision is not None and receipt.retried:
        return (
            False,
            None,
            "copy was retried; earlier copied versions may remain",
        )
    condition: dict[str, str]
    if receipt.revision is not None:
        condition = {"VersionId": receipt.revision}
    elif absent and receipt.fingerprint:
        condition = {"IfMatch": _quoted(receipt.fingerprint)}
    else:
        reason = (
            "copy identity unavailable"
            if absent
            else "destination was not confirmed new"
        )
        return False, None, reason
    try:
        await conn.client.delete_object(
            Bucket=conn.config.bucket, Key=dst_key, **condition
        )
    except Exception as exc:
        if is_key_gone(exc):
            return True, None, None
        logger.debug("recovering a failed move's copy failed", exc_info=True)
        return False, exc, "conditional cleanup failed"
    return True, None, None


async def _join_move(task: asyncio.Task[T]) -> bool:
    """Join a move's owned request within the cancellation grace.

    Args:
        task (asyncio.Task): the request whose outcome must be known.
    """
    deadline = asyncio.get_running_loop().time() + ABORT_JOIN_SECONDS
    while not task.done():
        remaining = deadline - asyncio.get_running_loop().time()
        if remaining <= 0:
            task.cancel()
            await asyncio.gather(task, return_exceptions=True)
            return False
        try:
            await asyncio.wait({task}, timeout=remaining)
        except asyncio.CancelledError:
            logger.debug("joining a cancelled move's owned request")
    return not task.cancelled()


async def _recover_cancelled_copy(
    conn: S3Conn, dst_key: str, receipt: CopyReceipt, absent: bool
) -> None:
    """Give cancellation cleanup its own bounded lifetime.

    Args:
        conn (S3Conn): the open connection.
        dst_key (str): the copied destination key.
        receipt (CopyReceipt): the confirmed copy's identity.
        absent (bool): whether the copy required absence atomically.
    """
    cleanup = owned_task(_recover_copy(conn, dst_key, receipt, absent))
    if not await _join_move(cleanup) or not cleanup.result()[0]:
        logger.warning("S3 move cancelled; destination cleanup incomplete")


async def _move_file_if(
    conn: S3Conn,
    src_key: str,
    dst_key: str,
    cond: WriteCondition,
    source: str | None,
) -> bool:
    # S3 compensation intentionally differs from GNU's cross-device mv:
    # a confirmed delete refusal can undo a copy that has its own identity.
    if source is None:
        meta = await _head(conn, src_key)
        if meta is None:
            return False
        source = meta.fingerprint or ""
    source = _quoted(source)
    if isinstance(cond, AnyWrite):
        try:
            if await _head(conn, dst_key) is None:
                cond = ABSENT_WRITE
        except PermissionError:
            logger.debug(
                "move destination inspection refused; recovery needs a version ID",
                exc_info=True,
            )
    try:
        receipt = await _copy_object(conn, src_key, dst_key, cond, source)
    except Exception as exc:
        if not _lost_condition(exc, matched=True):
            raise
        if isinstance(cond, AbsentWrite):
            try:
                destination = await _head(conn, dst_key)
            except Exception:
                logger.debug("copy destination probe failed", exc_info=True)
                destination = None
            if destination is not None:
                raise ConditionLostError([dst_key]) from exc
        named, version = await _copy_loser(
            conn, src_key, dst_key, cond, source
        )
        raise _lost_on(named, version) from exc
    try:
        await asyncio.sleep(0)
        stop = current_caller().stop
        if stop is not None and stop.is_set():
            raise MirageAbortError()
    except (asyncio.CancelledError, MirageAbortError):
        await _recover_cancelled_copy(
            conn, dst_key, receipt, isinstance(cond, AbsentWrite)
        )
        raise
    deletion = owned_task(
        conn.client.delete_object(
            Bucket=conn.config.bucket, Key=src_key, IfMatch=source
        )
    )
    try:
        await _guarded(src_key, asyncio.shield(deletion), matched=True)
    except asyncio.CancelledError:
        if await _join_move(deletion):
            source_error = deletion.exception()
            if isinstance(source_error, Exception) and _delete_rejected(
                source_error
            ):
                await _recover_cancelled_copy(
                    conn, dst_key, receipt, isinstance(cond, AbsentWrite)
                )
            elif source_error is not None:
                logger.warning(
                    "S3 move cancelled; source deletion outcome unknown, "
                    "destination may remain"
                )
        else:
            logger.warning(
                "S3 move cancelled; source deletion outcome unknown, "
                "destination may remain"
            )
        raise
    except ConditionLostError as exc:
        pinned: Measured = OwnRead.ABSENT if exc.gone else source
        failure = _lost_on(src_key, pinned, landed=True)
        if (
            exc.__cause__ is not None
            and isinstance(exc.__cause__, Exception)
            and _delete_rejected(exc.__cause__)
        ):
            cleanup = owned_task(
                _recover_copy(
                    conn, dst_key, receipt, isinstance(cond, AbsentWrite)
                )
            )
            try:
                recovered, recovery_error, reason = await asyncio.shield(
                    cleanup
                )
            except asyncio.CancelledError:
                if not await _join_move(cleanup) or not cleanup.result()[0]:
                    logger.warning(
                        "S3 move cancelled; destination cleanup incomplete"
                    )
                raise
            failure.recovered = recovered
            failure.recovery_error = recovery_error
            failure.recovery_reason = reason
        else:
            failure.recovered = False
            failure.recovery_reason = "source deletion outcome is unknown"
        raise failure from exc
    except Exception as exc:
        raise MoveError(exc, "source deletion outcome is unknown") from exc
    return True


async def _known_pages(
    conn: S3Conn, pfx: str, known: KnownVersions
) -> AsyncIterator[list[tuple[str, str]]]:
    """Each listing page under ``pfx``, every key with its version.

    The version the agent read where there is one, else the listing's,
    one page at a time.

    Args:
        conn (S3Conn): the open connection.
        pfx (str): the key prefix walked.
        known (KnownVersions): the mount's versions for the listed keys.
    """
    async for page in _list_pages(conn, pfx):
        listed = [
            (obj["Key"], _quoted(str(obj.get("ETag") or "")))
            for obj in page.get("Contents") or []
        ]
        if not listed:
            continue
        versions = await known([key for key, _ in listed])
        yield [
            (key, _quoted(versions[key]) if key in versions else token)
            for key, token in listed
        ]


def _denied(key: str) -> PermissionError:
    """The error for a key the store refuses this caller (403).

    Unnamed, as a kernel's EACCES is: the key carries the mount's prefix,
    so the command names its own operand instead. Mirrors TS ``denied``.

    Args:
        key (str): the refused key.
    """
    return PermissionError(f"S3 refused '{key}'")


def _delete_refused(failed: list[str]) -> PermissionError:
    """The error for keys a DeleteObjects refused in the body of its 200.

    Args:
        failed (list[str]): the refused keys, in the order reported.
    """
    return PermissionError(
        f"S3 refused to delete {len(failed)} object(s), "
        f"starting at {failed[0]!r}"
    )


async def _delete_batch(
    conn: S3Conn, listed: list[tuple[str, str]]
) -> tuple[list[tuple[str, Measured]], list[str]]:
    """Delete each listed key only while it is the version listed.

    Args:
        conn (S3Conn): the open connection.
        listed (list[tuple[str, str]]): each key with the ETag it must
            still carry.

    Returns:
        tuple[list[tuple[str, Measured]], list[str]]: the keys a newer write
        changed, which were kept, each with the ETag it was measured on,
        and the keys the store refused for another reason.
    """
    lost: list[tuple[str, Measured]] = []
    failed: list[str] = []
    for start in range(0, len(listed), DELETE_BATCH):
        batch = listed[start : start + DELETE_BATCH]
        sent = dict(batch)
        resp = await conn.client.delete_objects(
            Bucket=conn.config.bucket,
            Delete={"Objects": [{"Key": k, "ETag": e} for k, e in batch]},
        )
        # A refusal comes back per key in the body of a 200.
        for err in (resp or {}).get("Errors") or []:
            key = str(err.get("Key", ""))
            if err.get("Code") in CONDITION_LOST_CODES:
                lost.append((key, sent.get(key, OwnRead.ABSENT)))
            else:
                failed.append(key)
    return lost, failed


def _raise_lost_before(
    lost: list[tuple[str, Measured]],
    exc: Exception,
    untouched: dict[str, Measured],
) -> NoReturn:
    """Raise a walk's later failure, carrying the keys it lost before it.

    Args:
        lost (list[tuple[str, Measured]]): keys lost so far, each with the
            version it was measured on.
        exc (Exception): the failure that stopped the walk.
        untouched (dict[str, Measured]): the other end of each refused
            copy, which keeps its version without being named.

    Raises:
        ConditionLostError: some keys were lost before ``exc``.
        Exception: ``exc``, when none were.
    """
    if lost:
        raise ConditionLostError(
            [key for key, _ in lost],
            versions={**untouched, **dict(lost)},
            error=exc,
        ) from exc
    raise exc


def _raise_kept(
    lost: list[tuple[str, Measured]],
    failed: list[str],
    untouched: dict[str, Measured],
) -> None:
    """Raise for the keys a prefix op kept.

    Lost keys keep the versions they were measured on; a key the store
    refused for another reason is the error reported, the lost keys
    carried with it.

    Args:
        lost (list[tuple[str, Measured]]): keys a newer write changed, each
            with the version it was measured on.
        failed (list[str]): keys the store refused for another reason.
        untouched (dict[str, Measured]): the other end of each refused
            copy, which keeps its version without being named.

    Raises:
        ConditionLostError: some keys were lost.
        PermissionError: no key was lost and some were refused.
    """
    refusal = _delete_refused(failed) if failed else None
    if lost:
        raise ConditionLostError(
            [key for key, _ in lost],
            versions={**untouched, **dict(lost)},
            error=refusal,
        )
    if refusal is not None:
        raise refusal


async def _delete_prefix_if(
    conn: S3Conn, pfx: str, known: KnownVersions
) -> None:
    lost: list[tuple[str, Measured]] = []
    failed: list[str] = []
    try:
        async for listed in _known_pages(conn, pfx, known):
            page_lost, page_failed = await _delete_batch(conn, listed)
            lost += page_lost
            failed += page_failed
    except Exception as exc:
        _raise_lost_before(lost, exc, {})
    _raise_kept(lost, failed, {})


async def _move_prefix_if(
    conn: S3Conn,
    src_pfx: str,
    dst_pfx: str,
    known: KnownVersions,
    dst_known: KnownVersions,
) -> bool:
    found = False
    lost: list[tuple[str, Measured]] = []
    failed: list[str] = []
    moved: list[tuple[str, str]] = []
    untouched: dict[str, Measured] = {}
    try:
        async for listed in _known_pages(conn, src_pfx, known):
            found = True
            targets = {
                key: f"{dst_pfx}{key[len(src_pfx) :]}" for key, _ in listed
            }
            held = await dst_known(list(targets.values()))
            for key, token in listed:
                dst_key = targets[key]
                held_version = held.get(dst_key)
                cond = MatchWrite(held_version) if held_version else ANY_WRITE
                try:
                    await _copy_object(conn, key, dst_key, cond, token)
                except Exception as exc:
                    if not _lost_condition(exc, matched=True):
                        raise
                    if held_version:
                        loser = await _copy_loser(
                            conn, key, dst_key, cond, token
                        )
                        lost.append(loser)
                        # The end left alone keeps its version, as a file mv's.
                        if loser[0] == key:
                            untouched[dst_key] = _quoted(held_version)
                        else:
                            untouched[key] = _quoted(token)
                    else:
                        # A source gone (404) keeps what the session last saw of it.
                        lost.append(
                            (
                                key,
                                token
                                if is_condition_lost(exc)
                                else OwnRead.ABSENT,
                            )
                        )
                    continue
                moved.append((key, token))
        # As any failed copy, a lost one keeps the whole source: deleting
        # the rest would split the directory across both ends.
        if not lost:
            # A batch at a time, so a later batch's failure keeps what one
            # lost.
            for start in range(0, len(moved), DELETE_BATCH):
                batch_lost, batch_failed = await _delete_batch(
                    conn, moved[start : start + DELETE_BATCH]
                )
                lost += batch_lost
                failed += batch_failed
    except Exception as exc:
        _raise_lost_before(lost, exc, untouched)
    _raise_kept(lost, failed, untouched)
    return found


async def _delete_file(conn: S3Conn, key: str) -> None:
    await conn.client.delete_object(Bucket=conn.config.bucket, Key=key)


async def _delete_prefix(conn: S3Conn, pfx: str) -> None:
    async for page in _list_pages(conn, pfx):
        keys = [{"Key": obj["Key"]} for obj in page.get("Contents") or []]
        if keys:
            resp = await conn.client.delete_objects(
                Bucket=conn.config.bucket, Delete={"Objects": keys}
            )
            # A refused key comes back in the body of a 200.
            failed = [
                str(err.get("Key", ""))
                for err in (resp or {}).get("Errors") or []
            ]
            if failed:
                raise _delete_refused(failed)


async def _copy_file(conn: S3Conn, src_key: str, dst_key: str) -> bool:
    try:
        await _copy_object(conn, src_key, dst_key)
    except Exception as exc:
        if not is_not_found(exc):
            raise
        logger.debug("copy source %s is missing", src_key, exc_info=True)
        return False
    return True


async def _move_file(conn: S3Conn, src_key: str, dst_key: str) -> bool:
    # The source is classified before anything is copied rather than by
    # letting copy_object fail: stores disagree about a missing source
    # (S3 and MinIO even spell the code differently, and a lenient
    # S3-compatible store accepts the copy and writes nothing), and on
    # that last one an error-driven fallback would delete a source whose
    # copy never landed. Only a classified not-found answers False; every
    # other failure propagates rather than reading as a directory.
    try:
        await conn.client.head_object(Bucket=conn.config.bucket, Key=src_key)
    except Exception as exc:
        if is_denied(exc):
            raise _denied(src_key) from exc
        if not is_not_found(exc):
            raise
        return False
    if not await _copy_file(conn, src_key, dst_key):
        raise enoent(src_key)
    await conn.client.delete_object(Bucket=conn.config.bucket, Key=src_key)
    return True


async def _move_prefix(conn: S3Conn, src_pfx: str, dst_pfx: str) -> bool:
    """Relocate every key under ``src_pfx`` to the matching key under
    ``dst_pfx``.

    A directory is a key prefix plus the empty marker object mkdir
    writes, and listing on the prefix returns both, so one walk moves the
    marker and the whole subtree together.

    Args:
        conn (S3Conn): open connection.
        src_pfx (str): source key prefix, trailing slash included.
        dst_pfx (str): destination key prefix, trailing slash included.

    Returns:
        bool: whether any key was found under the source prefix.
    """
    moved: list[dict[str, str]] = []
    async for page in _list_pages(conn, src_pfx):
        for obj in page.get("Contents") or []:
            key = obj["Key"]
            await _copy_object(conn, key, f"{dst_pfx}{key[len(src_pfx) :]}")
            moved.append({"Key": key})
    if not moved:
        return False
    # Deleted only after every copy landed: a partial move that dropped
    # the source would lose the entries that had not been copied yet.
    failed: list[str] = []
    for start in range(0, len(moved), DELETE_BATCH):
        resp = await conn.client.delete_objects(
            Bucket=conn.config.bucket,
            Delete={"Objects": moved[start : start + DELETE_BATCH]},
        )
        # DeleteObjects reports a refused key in the body of a 200, so a
        # response that raises nothing can still have deleted nothing.
        # Ignoring it would leave the source tree in place beside the
        # copy and call the move a success.
        for err in (resp or {}).get("Errors") or []:
            failed.append(str(err.get("Key", "")))
    if failed:
        # Both trees survive, which is what GNU mv leaves behind when the
        # unlink half fails after the copy half succeeded. PermissionError
        # because a refused delete is a lock or a policy in practice, and
        # because it is in FS_ERRORS: mv reports the operand and keeps
        # going instead of aborting the whole command line.
        raise PermissionError(
            f"S3 refused to delete {len(failed)} source object(s) after "
            f"copying, starting at {failed[0]!r}"
        )
    return True


async def _probe_prefix(conn: S3Conn, pfx: str) -> bool:
    try:
        resp = await conn.client.list_objects_v2(
            Bucket=conn.config.bucket, Prefix=pfx, Delimiter="/", MaxKeys=1
        )
    except Exception as exc:
        if is_denied(exc):
            raise _denied(pfx) from exc
        raise
    return bool(resp.get("CommonPrefixes") or resp.get("Contents"))


DRIVER: ObjectStoreDriver[S3StorageClient, S3Conn] = ObjectStoreDriver(
    vfs="s3",
    condition_support=CONDITION_SUPPORT,
    scope_error=SCOPE_ERROR,
    key_prefix_of=_key_prefix_of,
    connect=_connect,
    list_children=_list_children,
    list_subtree=_list_subtree,
    head=_head,
    get=_get,
    put=_put,
    delete_file=_delete_file,
    delete_prefix=_delete_prefix,
    move_file=_move_file,
    move_prefix=_move_prefix,
    copy_file=_copy_file,
    probe_prefix=_probe_prefix,
    is_not_found=is_not_found,
    put_if=_put_if,
    put_stream=_put_stream,
    get_versioned=_get_versioned,
    copy_if=_copy_if,
    delete_if=_delete_if,
    move_file_if=_move_file_if,
    move_prefix_if=_move_prefix_if,
    delete_prefix_if=_delete_prefix_if,
    found=lambda client: client.found,
)
