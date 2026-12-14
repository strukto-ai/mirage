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

import json
from collections.abc import Mapping
from dataclasses import dataclass
from typing import Any

from mirage.machine.sync.guest_helper import (
    CONTROL_VERSION,
    GuestFailure,
    GuestProtocolError,
    SealedCapture,
    failure_of,
    object_of,
    sealed_of,
)
from mirage.runtime.types import OutputFn

# The mark ahead of a supervised run's sync frame on stderr, a record
# separator first so no program's output starts with it.
RUN_SYNC_MARK = b"\x1emirage-sync "
# The most digits a frame's length has.
_FRAME_DIGITS = 9
# The most bytes a frame may carry: the guest fits its header line and the
# archive and carry-back it inlines within 1 MiB.
SYNC_FRAME_LIMIT = 1024 * 1024


@dataclass(frozen=True, slots=True)
class SyncFrame:
    """What one supervised run's sync frame reports.

    ``started`` says whether ``pre`` armed the run and its program
    started; ``exit`` is the program's status once it ran; ``sealed`` the
    run's sealed capture; ``failed`` why its capture failed after its
    program ran; ``error`` why ``pre`` refused the run, or why ``post``
    itself failed; ``claim`` what the guest already knew of a run it had
    claimed before; ``archive`` and ``carry`` the bytes the frame carried
    inline.
    """

    run: str
    started: bool
    exit: int | None
    sealed: SealedCapture | None
    failed: GuestFailure | None
    error: GuestFailure | None
    claim: Mapping[str, Any] | None
    archive: bytes | None
    carry: bytes | None


def run_sync_mark(nonce: str) -> bytes:
    """What one run's sync frame starts with: ``RUN_SYNC_MARK`` and the
    run's own word, so no program's output can forge it.

    Args:
        nonce (str): the run's own word.
    """
    return RUN_SYNC_MARK + f"{nonce} ".encode()


def _is_digit(byte: int) -> bool:
    return 0x30 <= byte <= 0x39


class SyncFrameFilter:
    """One run's stderr with its sync frame taken out: the mark, the
    payload's length on the rest of that line, then that many bytes. The
    payload is kept in ``payload`` and never passed on, so the frame never
    reaches the program's stderr. Only an ending that may still become the
    mark, or a frame not yet whole, is held; everything else passes as it
    arrives, and all of it once the frame is out. A frame cut short is
    dropped.
    """

    def __init__(self, sink: OutputFn, mark: bytes) -> None:
        """
        Args:
            sink (OutputFn): receives the stream without the frame.
            mark (bytes): what the run's frame starts with
                (``run_sync_mark``).
        """
        self._sink = sink
        self._mark = mark
        self.payload: bytes | None = None
        self._held = b""
        self._body: list[bytes] | None = None
        self._need = 0
        self._passing = False

    async def write(self, data: bytes) -> None:
        """Pass on what can no longer be, or hold, the frame."""
        out = data
        if not self._passing:
            held = self._held + data
            self._held = b""
            out = self._take(held) if self._body is None else self._read(held)
        if out:
            await self._sink(out)

    async def finish(self) -> None:
        """Pass on what is still held once the stream has ended; drop a
        frame cut short."""
        held = self._held
        self._held = b""
        self._body = None
        self._passing = True
        if held:
            await self._sink(held)

    def _take(self, data: bytes) -> bytes:
        """What ``data`` passes on while no frame has started."""
        at = data.find(self._mark)
        if at < 0:
            keep = min(len(data), len(self._mark) - 1)
            while keep > 0 and not self._mark.startswith(
                data[len(data) - keep :]
            ):
                keep -= 1
            self._held = data[len(data) - keep :]
            return data[: len(data) - keep]
        tail = data[at + len(self._mark) :]
        end = tail.find(b"\n")
        digits = tail if end < 0 else tail[:end]
        counted = len(digits) <= _FRAME_DIGITS and all(
            _is_digit(byte) for byte in digits
        )
        if end < 0 and counted:
            self._held = data[at:]
            return data[:at]
        length = int(digits) if counted and digits else -1
        if length < 0 or length > SYNC_FRAME_LIMIT:
            # Not a frame this run's supervisor wrote: let it all through.
            self._passing = True
            return data
        self._body = []
        self._need = length
        return data[:at] + self._read(tail[end + 1 :])

    def _read(self, data: bytes) -> bytes:
        """What ``data`` passes on while the frame's payload is still
        arriving."""
        taken = data[: self._need]
        if self._body is not None:
            self._body.append(taken)
        self._need -= len(taken)
        if self._need > 0:
            return b""
        self.payload = b"".join(self._body or [])
        self._body = None
        self._passing = True
        return data[len(taken) :]


def parse_sync_frame(payload: bytes) -> SyncFrame:
    """The run's report in a sync frame's payload: one JSON line, then the
    archive and carry-back bytes it counts as inline, in that order.
    Raises ``GuestProtocolError`` for a payload the guest could not have
    written.

    Args:
        payload (bytes): the frame's payload
            (``SyncFrameFilter.payload``).
    """
    end = payload.find(b"\n")
    if end < 0:
        raise GuestProtocolError("sync frame has no report line")
    try:
        parsed = json.loads(payload[:end].decode())
    except ValueError as exc:
        raise GuestProtocolError("sync frame report is not JSON") from exc
    line = object_of(parsed, "sync frame report")
    if line.get("v") != CONTROL_VERSION:
        raise GuestProtocolError("sync frame has the wrong version")
    run = line.get("run")
    started = line.get("started")
    if not isinstance(run, str) or not isinstance(started, bool):
        raise GuestProtocolError("sync frame names no run")
    inline = object_of(line.get("inline", {}), "sync frame's inline counts")
    at = end + 1

    def taken(key: str) -> bytes | None:
        nonlocal at
        count = inline.get(key)
        if count is None:
            return None
        if isinstance(count, bool) or not isinstance(count, int) or count < 0:
            raise GuestProtocolError(
                f"sync frame's inline {key} is not a count"
            )
        data = payload[at : at + count]
        if len(data) != count:
            raise GuestProtocolError("sync frame is cut short")
        at += count
        return data

    archive = taken("archive")
    carry = taken("carry")
    if at != len(payload):
        raise GuestProtocolError("sync frame has bytes left over")
    exit_code = line.get("exit")
    if exit_code is not None and (
        isinstance(exit_code, bool) or not isinstance(exit_code, int)
    ):
        raise GuestProtocolError("sync frame's exit is not a status")
    return SyncFrame(
        run=run,
        started=started,
        exit=exit_code,
        sealed=None if "sealed" not in line else sealed_of(line.get("sealed")),
        failed=None
        if "failed" not in line
        else failure_of(line.get("failed")),
        error=None if "error" not in line else failure_of(line.get("error")),
        claim=None
        if "claim" not in line
        else object_of(line.get("claim"), "sync frame's claim"),
        archive=archive,
        carry=carry,
    )
