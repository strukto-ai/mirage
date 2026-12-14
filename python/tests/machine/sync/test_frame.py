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

import pytest

from mirage.machine.sync.constants import SYNC_FRAME_LIMIT
from mirage.machine.sync.errors import GuestProtocolError
from mirage.machine.sync.frame import (
    SyncFrameFilter,
    parse_sync_frame,
    run_sync_mark,
)
from mirage.machine.sync.types import GuestTransfer

NONCE = "n1"
ARCHIVE = {"id": "x1", "parts": 1, "size": 3, "sha256": "a" * 64}
SEALED = {
    "archive": ARCHIVE,
    "entries": 1,
    "noop": False,
    "image": False,
    "exit": 0,
    "proof": "empty",
    "blockers": [],
    "carry": None,
    "scratch": [],
    "excluded": [],
}


def payload_of(report: dict, *tail: bytes) -> bytes:
    return json.dumps(report).encode() + b"\n" + b"".join(tail)


def framed(payload: bytes, nonce: str = NONCE) -> bytes:
    return run_sync_mark(nonce) + f"{len(payload)}\n".encode() + payload


async def filtered(chunks: list[bytes]) -> tuple[bytes, bytes | None]:
    """Feed ``chunks`` through a filter; what passed and the payload it
    kept."""
    passed: list[bytes] = []

    async def sink(data: bytes) -> None:
        passed.append(data)

    frame_filter = SyncFrameFilter(sink, run_sync_mark(NONCE))
    for chunk in chunks:
        await frame_filter.write(chunk)
    await frame_filter.finish()
    return b"".join(passed), frame_filter.payload


PAYLOAD = payload_of(
    {"v": 1, "run": "r1", "started": True, "exit": 0, "inline": {}}
)
STREAM = b"before\n" + framed(PAYLOAD) + b"\x1emirage-exit n1 0\n"


@pytest.mark.asyncio
async def test_takes_the_frame_out_wherever_the_stream_is_cut():
    for cut in range(len(STREAM) + 1):
        passed, kept = await filtered([STREAM[:cut], STREAM[cut:]])
        assert passed == b"before\n\x1emirage-exit n1 0\n"
        assert kept == PAYLOAD


@pytest.mark.asyncio
async def test_takes_it_out_a_byte_at_a_time():
    chunks = [bytes([byte]) for byte in STREAM]
    assert await filtered(chunks) == (
        b"before\n\x1emirage-exit n1 0\n",
        PAYLOAD,
    )


@pytest.mark.asyncio
async def test_keeps_a_payload_that_holds_marks_of_its_own_whole():
    inner = payload_of(
        {"v": 1, "run": "r1", "started": True, "inline": {"archive": 17}},
        b"\x1emirage-exit n1 ",
    )
    assert await filtered([framed(inner), b"after"]) == (b"after", inner)


@pytest.mark.asyncio
async def test_passes_another_runs_frame_and_a_length_it_cannot_read():
    other = framed(PAYLOAD, "n2")
    assert await filtered([other]) == (other, None)
    unread = b"\x1emirage-sync n1 12x\nrest"
    assert await filtered([unread]) == (unread, None)
    huge = f"\x1emirage-sync n1 {SYNC_FRAME_LIMIT + 1}\n".encode()
    assert await filtered([huge]) == (huge, None)


@pytest.mark.asyncio
async def test_drops_a_frame_cut_short_and_keeps_none():
    whole = framed(PAYLOAD)
    assert await filtered([whole[:-1]]) == (b"", None)


def test_reads_the_report_and_the_inline_bytes_in_order():
    frame = parse_sync_frame(
        payload_of(
            {
                "v": 1,
                "run": "r1",
                "started": True,
                "exit": 3,
                "sealed": SEALED,
                "inline": {"archive": 3, "carry": 2},
            },
            b"abc",
            b"de",
        )
    )
    assert (frame.run, frame.exit) == ("r1", 3)
    assert frame.sealed is not None
    assert frame.sealed.archive == GuestTransfer(**ARCHIVE)
    assert (frame.archive, frame.carry) == (b"abc", b"de")


def test_reads_a_refusal_before_the_program_and_a_claim():
    refused = parse_sync_frame(
        payload_of(
            {
                "v": 1,
                "run": "r1",
                "started": False,
                "error": {"code": "fence", "message": "m"},
            }
        )
    )
    assert refused.error is not None
    assert (refused.started, refused.error["code"], refused.sealed) == (
        False,
        "fence",
        None,
    )
    claimed = parse_sync_frame(
        payload_of(
            {
                "v": 1,
                "run": "r1",
                "started": False,
                "claim": {"state": "armed"},
            }
        )
    )
    assert claimed.claim == {"state": "armed"}


@pytest.mark.parametrize(
    "data",
    [
        b"no line",
        payload_of({"v": 2, "run": "r1", "started": True}),
        payload_of({"v": 1, "started": True}),
        payload_of(
            {"v": 1, "run": "r1", "started": True, "inline": {"archive": 4}},
            b"abc",
        ),
        payload_of({"v": 1, "run": "r1", "started": True}, b"left over"),
        payload_of({"v": 1, "run": "r1", "started": True, "exit": -1}),
        payload_of(
            {"v": 1, "run": "r1", "started": True, "inline": {"archive": "4"}}
        ),
        payload_of(
            {
                "v": 1,
                "run": "r1",
                "started": True,
                "sealed": {**SEALED, "proof": "maybe"},
            }
        ),
    ],
)
def test_refuses_a_payload_the_guest_could_not_have_written(data):
    with pytest.raises(GuestProtocolError):
        parse_sync_frame(data)


def test_reads_a_null_exit_and_a_null_inline_count_as_absent():
    frame = parse_sync_frame(
        payload_of(
            {
                "v": 1,
                "run": "r1",
                "started": False,
                "exit": None,
                "inline": {"archive": None},
            }
        )
    )
    assert (frame.exit, frame.archive) == (None, None)
