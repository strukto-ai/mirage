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

import hashlib
import json
import logging
import uuid
from collections.abc import AsyncIterator, Mapping
from dataclasses import asdict
from typing import Any, Literal, cast

from mirage.io.stream import rechunk
from mirage.io.types import ByteSource
from mirage.machine.sync.constants import (
    CONTROL_ATTEMPTS,
    CONTROL_LINE_BYTES,
    CONTROL_VERSION,
    SYNC_PART_BYTES,
    TRANSFER_DIGEST,
    TRANSFER_ID,
)
from mirage.machine.sync.errors import (
    GuestChannelLost,
    GuestHelperError,
    GuestProtocolError,
)
from mirage.machine.sync.types import (
    GUEST_CLAIMS,
    GuestClaim,
    GuestFailure,
    GuestProbe,
    GuestRoot,
    GuestState,
    GuestSyncTransport,
    GuestTransfer,
    ScratchPolicy,
    SealedCapture,
)
from mirage.types import JsonObject, JsonValue

logger = logging.getLogger(__name__)


def object_of(value: JsonValue, what: str) -> JsonObject:
    """``value`` as a JSON object, or a protocol error naming ``what``.

    Args:
        value (JsonValue): a decoded JSON value.
        what (str): what it should be, for the error.
    """
    if not isinstance(value, dict):
        raise GuestProtocolError(f"{what} is not an object")
    return value


def _text_of(obj: Mapping[str, Any], key: str) -> str:
    value = obj.get(key)
    if not isinstance(value, str):
        raise GuestProtocolError(f"{key} is not text")
    return value


def count_of(obj: Mapping[str, Any], key: str) -> int:
    """``obj[key]`` as a count, or a protocol error naming ``key``.

    Args:
        obj (Mapping[str, Any]): a decoded JSON object.
        key (str): the field.
    """
    value = obj.get(key)
    if (
        isinstance(value, bool)
        or not isinstance(value, int)
        or value < 0
        or value > 2**53 - 1
    ):
        raise GuestProtocolError(f"{key} is not a count")
    return value


def nullable_count_of(obj: Mapping[str, Any], key: str) -> int | None:
    """``obj[key]`` as a count, None when it is null or missing.

    Args:
        obj (Mapping[str, Any]): a decoded JSON object.
        key (str): the field.
    """
    return None if obj.get(key) is None else count_of(obj, key)


def _flag_of(obj: Mapping[str, Any], key: str) -> bool:
    value = obj.get(key)
    if not isinstance(value, bool):
        raise GuestProtocolError(f"{key} is not a flag")
    return value


def _list_of(obj: Mapping[str, Any], key: str) -> list[Any]:
    value = obj.get(key)
    if not isinstance(value, list):
        raise GuestProtocolError(f"{key} is not a list")
    return value


def _texts_of(obj: Mapping[str, Any], key: str) -> tuple[str, ...]:
    value = _list_of(obj, key)
    if not all(isinstance(item, str) for item in value):
        raise GuestProtocolError(f"{key} is not a list of text")
    return tuple(value)


def transfer_of(value: JsonValue) -> GuestTransfer:
    """A transfer reference, checked as the guest checks one.

    Args:
        value (JsonValue): the decoded reference.
    """
    obj = object_of(value, "transfer")
    transfer = GuestTransfer(
        id=_text_of(obj, "id"),
        parts=count_of(obj, "parts"),
        size=count_of(obj, "size"),
        sha256=_text_of(obj, "sha256"),
    )
    if (
        not TRANSFER_ID.fullmatch(transfer.id)
        or not TRANSFER_DIGEST.fullmatch(transfer.sha256)
        or transfer.size == 0
        or transfer.parts != -(-transfer.size // SYNC_PART_BYTES)
    ):
        raise GuestProtocolError("invalid transfer reference")
    return transfer


def failure_of(value: JsonValue) -> GuestFailure:
    """A typed refusal: a code and a message, with whatever details it
    adds.

    Args:
        value (JsonValue): the decoded refusal.
    """
    obj = object_of(value, "refusal")
    _text_of(obj, "code")
    _text_of(obj, "message")
    return obj


def sealed_of(value: JsonValue) -> SealedCapture:
    """A sealed capture's reply.

    Args:
        value (JsonValue): the decoded reply.
    """
    obj = object_of(value, "sealed capture")
    proof = _text_of(obj, "proof")
    if proof not in ("empty", "frozen"):
        raise GuestProtocolError("unknown proof")
    return SealedCapture(
        archive=transfer_of(obj.get("archive")),
        entries=count_of(obj, "entries"),
        noop=_flag_of(obj, "noop"),
        image=_flag_of(obj, "image"),
        exit=nullable_count_of(obj, "exit"),
        proof=cast(Literal["empty", "frozen"], proof),
        blockers=tuple(_list_of(obj, "blockers")),
        carry=None
        if obj.get("carry") is None
        else transfer_of(obj.get("carry")),
        scratch=_texts_of(obj, "scratch"),
        excluded=_texts_of(obj, "excluded"),
    )


def root_of(value: JsonValue) -> GuestRoot:
    """One replica's record.

    Args:
        value (JsonValue): the decoded record.
    """
    obj = object_of(value, "replica")
    sealed = (
        None
        if obj.get("sealed") is None
        else object_of(obj.get("sealed"), "seal")
    )
    return GuestRoot(
        root=_text_of(obj, "root"),
        path=_text_of(obj, "path"),
        incarnation=_text_of(obj, "incarnation"),
        cursor=nullable_count_of(obj, "cursor"),
        pending=nullable_count_of(obj, "pending"),
        sealed=None
        if sealed is None
        else (_text_of(sealed, "attempt"), _text_of(sealed, "sha256")),
        armed=None if obj.get("armed") is None else _text_of(obj, "armed"),
        exec_active=obj.get("exec_active") is True,
    )


def _roots_of(reply: Mapping[str, Any]) -> tuple[GuestRoot, ...]:
    return tuple(root_of(root) for root in _list_of(reply, "roots"))


class GuestHelper:
    """The guest's control operations over one transport, each request
    one JSON line answered by one reply line that names it."""

    def __init__(self, transport: GuestSyncTransport) -> None:
        self._transport = transport

    async def _request(
        self,
        op: str,
        fields: Mapping[str, Any] | None = None,
        id: str | None = None,
    ) -> JsonObject:
        """Send ``op`` and return its reply's fields, or raise the
        guest's refusal."""
        request_id = id or str(uuid.uuid4())
        line = (
            json.dumps(
                {
                    "v": CONTROL_VERSION,
                    "id": request_id,
                    "op": op,
                    **(fields or {}),
                }
            )
            + "\n"
        )
        if len(line.encode()) > CONTROL_LINE_BYTES:
            raise GuestProtocolError(
                f"{op} request is longer than one control line"
            )
        for attempt in range(1, CONTROL_ATTEMPTS + 1):
            try:
                raw = await self._transport.exchange(line)
            except GuestChannelLost as exc:
                if attempt == CONTROL_ATTEMPTS:
                    raise
                logger.debug(
                    "guest %s: channel lost, sending it again: %s", op, exc
                )
                continue
            try:
                parsed = json.loads(raw)
            except ValueError as exc:
                raise GuestProtocolError(f"{op} reply is not JSON") from exc
            reply = object_of(parsed, f"{op} reply")
            if (
                reply.get("v") != CONTROL_VERSION
                or reply.get("id") != request_id
            ):
                raise GuestProtocolError(
                    f"{op} reply has the wrong version or id"
                )
            if reply.get("ok") is not True:
                raise GuestHelperError(failure_of(reply.get("error")))
            return reply
        raise GuestChannelLost(f"guest {op} was never answered")

    async def probe(self) -> GuestProbe:
        """The guest build and its replicas."""
        reply = await self._request("probe")
        return GuestProbe(
            version=count_of(reply, "version"),
            msync=count_of(reply, "msync"),
            package_version=_text_of(reply, "package_version"),
            roots=_roots_of(reply),
        )

    async def claim_of(self, root: str, run: str) -> GuestClaim | None:
        """What the guest's replica of ``root`` knows of run ``run``, or
        None when it never claimed it (or holds no replica of ``root``).
        Once admission is closed past the run's generation, None means the
        run's line never started and never will.

        Args:
            root (str): the synced root's ID.
            run (str): the run to ask about.
        """
        reply = await self._request("state", {"root": root, "run": run})
        roots = _list_of(reply, "roots")
        if not roots:
            return None
        claim = object_of(roots[0], "replica").get("claim")
        if claim is None:
            return None
        if claim not in GUEST_CLAIMS:
            raise GuestProtocolError("claim is not a known claim")
        return cast(GuestClaim, claim)

    async def state(self, root: str | None = None) -> GuestState:
        """Admission, the run groups, and the replicas (``root``'s alone
        when given).

        Args:
            root (str | None): the one replica to report.
        """
        reply = await self._request(
            "state", {} if root is None else {"root": root}
        )
        return GuestState(
            admission=object_of(reply.get("admission"), "admission"),
            group=object_of(reply.get("group"), "group"),
            roots=_roots_of(reply),
        )

    async def freeze(self, timeout_ms: int | None = None) -> None:
        """Freeze every run group, waiting up to ``timeout_ms`` (the
        guest's default when None) for the kernel to report them frozen;
        admission must be closed. Groups that do not freeze in time fail
        ``freeze_timeout``, naming the groups still ``blocking``, and are
        released.

        Args:
            timeout_ms (int | None): how long to wait for the freeze.
        """
        await self._request(
            "freeze", {} if timeout_ms is None else {"timeout_ms": timeout_ms}
        )

    async def thaw(self) -> None:
        """Release every run group a freeze held."""
        await self._request("thaw", {})

    async def close_admission(self, generation: int) -> None:
        """Close admission through ``generation``, so no run at or below
        it starts.

        Args:
            generation (int): the generation to close through.
        """
        await self._request("close_admission", {"generation": generation})

    async def hydrate(
        self,
        *,
        root: str,
        path: str,
        incarnation: str,
        revision: int,
        archive: GuestTransfer,
    ) -> GuestRoot:
        """Make the replica at ``path`` from the uploaded hydrate
        archive.

        Args:
            root (str): the root's identity.
            path (str): where the replica goes on the machine.
            incarnation (str): the replica's incarnation.
            revision (int): the revision the archive holds.
            archive (GuestTransfer): the uploaded archive.
        """
        return root_of(
            await self._request(
                "hydrate",
                {
                    "root": root,
                    "path": path,
                    "incarnation": incarnation,
                    "revision": revision,
                    "archive": asdict(archive),
                },
            )
        )

    async def capture(
        self,
        *,
        root: str,
        incarnation: str,
        epoch: int,
        attempt: str,
        base: int,
        scratch: ScratchPolicy,
    ) -> SealedCapture:
        """Seal what changed since the replica's baseline as run
        ``attempt``.

        Args:
            root (str): the root's identity.
            incarnation (str): the replica's incarnation.
            epoch (int): the lease epoch the run was armed in.
            attempt (str): the run.
            base (int): the revision the replica holds.
            scratch (ScratchPolicy): the exclude and include rules.
        """
        return sealed_of(
            await self._request(
                "capture",
                {
                    "root": root,
                    "incarnation": incarnation,
                    "epoch": epoch,
                    "attempt": attempt,
                    "base": base,
                    "scratch": {
                        "exclude": list(scratch.exclude),
                        "include": list(scratch.include),
                    },
                },
            )
        )

    async def ack(
        self,
        *,
        root: str,
        incarnation: str,
        attempt: str,
        sha256: str,
        revision: int,
    ) -> GuestRoot:
        """Take the sealed capture ``attempt`` as published at
        ``revision``.

        Args:
            root (str): the root's identity.
            incarnation (str): the replica's incarnation.
            attempt (str): the sealed run.
            sha256 (str): its archive's digest.
            revision (int): the revision it was published at.
        """
        return root_of(
            await self._request(
                "ack",
                {
                    "root": root,
                    "incarnation": incarnation,
                    "attempt": attempt,
                    "sha256": sha256,
                    "revision": revision,
                },
            )
        )

    async def discard_attempt(
        self, *, root: str, incarnation: str, attempt: str, sha256: str
    ) -> GuestRoot:
        """Drop the sealed capture ``attempt`` and keep the baseline it
        was taken from.

        Args:
            root (str): the root's identity.
            incarnation (str): the replica's incarnation.
            attempt (str): the sealed run.
            sha256 (str): its archive's digest.
        """
        return root_of(
            await self._request(
                "discard_attempt",
                {
                    "root": root,
                    "incarnation": incarnation,
                    "attempt": attempt,
                    "sha256": sha256,
                },
            )
        )

    async def drop_root(self, *, root: str, incarnation: str) -> None:
        """Drop the root's replica ``incarnation``, one the lease no longer
        names, with its folder while that is still the one hydrated. A
        root the guest does not hold is already dropped.

        Args:
            root (str): the root's identity.
            incarnation (str): the replica's incarnation.
        """
        await self._request(
            "drop_root", {"root": root, "incarnation": incarnation}
        )

    async def drop_transfer(self, id: str) -> None:
        """Remove transfer ``id`` from the guest.

        Args:
            id (str): the transfer.
        """
        await self._request("drop_transfer", id=id)

    async def upload(self, source: ByteSource) -> GuestTransfer:
        """Upload ``source`` as a new transfer, in parts, and return its
        reference.

        Args:
            source (ByteSource): the bytes.
        """
        transfer_id = str(uuid.uuid4())
        digest = hashlib.sha256()
        parts = 0
        size = 0
        try:
            async for part in rechunk(source, SYNC_PART_BYTES):
                digest.update(part)
                await self._transport.upload(transfer_id, parts, part)
                parts += 1
                size += len(part)
            if size == 0:
                raise GuestProtocolError("a transfer cannot be empty")
        except BaseException:
            if parts > 0:
                try:
                    await self.drop_transfer(transfer_id)
                except Exception:
                    logger.debug(
                        "could not drop transfer %s",
                        transfer_id,
                        exc_info=True,
                    )
            raise
        return GuestTransfer(transfer_id, parts, size, digest.hexdigest())

    async def download(self, transfer: GuestTransfer) -> AsyncIterator[bytes]:
        """The bytes of ``transfer``, part by part, checked against its
        digest at the end.

        Args:
            transfer (GuestTransfer): the transfer.
        """
        digest = hashlib.sha256()
        for part in range(transfer.parts):
            data = await self._transport.download(transfer.id, part)
            if len(data) != min(
                SYNC_PART_BYTES, transfer.size - part * SYNC_PART_BYTES
            ):
                raise GuestProtocolError("transfer part has the wrong size")
            digest.update(data)
            yield data
        if digest.hexdigest() != transfer.sha256:
            raise GuestProtocolError("transfer does not match its digest")
