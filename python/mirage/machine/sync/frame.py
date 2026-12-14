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

from mirage.machine.sync.constants import (
    CONTROL_VERSION,
    FRAME_DIGITS,
    RUN_SYNC_MARK,
    SYNC_FRAME_LIMIT,
)
from mirage.machine.sync.errors import GuestProtocolError
from mirage.machine.sync.guest_helper import (
    failure_of,
    nullable_count_of,
    object_of,
    sealed_of,
)
from mirage.machine.sync.types import SyncFrame
from mirage.runtime.types import OutputFn


def run_sync_mark(nonce: str) -> bytes:
    """What one run's sync frame starts with: ``RUN_SYNC_MARK`` and the
    run's own word, so no program's output can forge it.

    Args:
        nonce (str): the run's own word.
    """
    return RUN_SYNC_MARK + f"{nonce} ".encode()


def _may_be_frame_length(digits: bytes) -> bool:
    """Whether ``digits``, the rest of a mark's line so far, may still be
    a frame's length."""
    return len(digits) <= FRAME_DIGITS and all(
        0x30 <= byte <= 0x39 for byte in digits
    )


def _frame_length(digits: bytes) -> int | None:
    """The payload length a mark's whole line names; None when it names
    none this run's supervisor writes."""
    if not digits or not _may_be_frame_length(digits):
        return None
    length = int(digits)
    return length if length <= SYNC_FRAME_LIMIT else None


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
            return self._hold_mark_start(data)
        tail = data[at + len(self._mark) :]
        end = tail.find(b"\n")
        if end < 0 and _may_be_frame_length(tail):
            self._held = data[at:]
            return data[:at]
        length = _frame_length(tail if end < 0 else tail[:end])
        if length is None:
            # Not a frame this run's supervisor wrote: let it all through.
            self._passing = True
            return data
        self._body = []
        self._need = length
        return data[:at] + self._read(tail[end + 1 :])

    def _hold_mark_start(self, data: bytes) -> bytes:
        """Hold the end of ``data`` that may still become the mark, and
        pass on the rest."""
        keep = min(len(data), len(self._mark) - 1)
        while keep > 0 and not self._mark.startswith(data[len(data) - keep :]):
            keep -= 1
        self._held = data[len(data) - keep :]
        return data[: len(data) - keep]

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
        count = nullable_count_of(inline, key)
        if count is None:
            return None
        data = payload[at : at + count]
        if len(data) != count:
            raise GuestProtocolError("sync frame is cut short")
        at += count
        return data

    archive = taken("archive")
    carry = taken("carry")
    if at != len(payload):
        raise GuestProtocolError("sync frame has bytes left over")
    return SyncFrame(
        run=run,
        started=started,
        exit=nullable_count_of(line, "exit"),
        sealed=None if "sealed" not in line else sealed_of(line["sealed"]),
        failed=None if "failed" not in line else failure_of(line["failed"]),
        error=None if "error" not in line else failure_of(line["error"]),
        claim=None
        if "claim" not in line
        else object_of(line["claim"], "sync frame's claim"),
        archive=archive,
        carry=carry,
    )
