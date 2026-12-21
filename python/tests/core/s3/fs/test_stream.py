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
import errno
from collections.abc import AsyncIterator, Callable
from typing import Any

import pytest

from mirage.accessor.s3 import S3Accessor
from mirage.core.s3.fs import stream as stream_module
from mirage.core.s3.fs.stream import read_stream
from mirage.errors.fs import StaleReadError
from mirage.io.cooperative import CHUNK_SIZE
from mirage.io.errors import PipeClosed
from mirage.types import PathSpec
from mirage.utils.ranges import FIRST_WINDOW
from mirage.vfs.s3.config import S3Config
from tests.core.s3.conftest import client_error

SPEC = PathSpec(vfs_path="k.txt", virtual="/s3/k.txt", directory="/s3/")
MIB = 1024 * 1024


class FakeBody:
    """A GET's body, counting the times it is handed back."""

    def __init__(self, data: bytes, store: "RangedStore") -> None:
        self.data = data
        self.store = store

    async def iter_chunks(self, size: int) -> AsyncIterator[bytes]:
        for at in range(0, len(self.data), size):
            yield self.data[at : at + size]

    def close(self) -> None:
        self.store.closed += 1


class RangedStore:
    """One object, answered as S3 answers a GET: a Range gets its window
    and the object's size, an If-Match that misses 412, a range past the
    end of an empty object 416. ``whole_from`` is the request from which
    it ignores Range and sends the whole object, ``caps`` the most bytes
    one ranged answer holds, ``knows_total`` whether an answer names the
    object's size or ``*``, ``empty_past_end`` whether a range past the
    end gets an empty answer rather than 416, as HTTP lets a server do
    all four, and ``empty_from`` the request from which an answer still
    names its range but brings none of it, as a cut transfer does."""

    def __init__(self, data: bytes, etag: str = '"e1"') -> None:
        self.data = data
        self.etag = etag
        self.asked: list[dict[str, Any]] = []
        self.closed = 0
        self.names_total = True
        self.whole_from: int | None = None
        self.caps: int | None = None
        self.knows_total = True
        self.empty_past_end = False
        self.empty_from: int | None = None
        self.whole_headers: dict[str, Any] = {"ContentLength": len(data)}
        self.first_range_headers: dict[str, Any] = {}
        self.total_from: int | None = None

    async def get_object(self, **kwargs: Any) -> dict[str, Any]:
        self.asked.append(kwargs)
        match = kwargs.get("IfMatch")
        if match is not None and match != self.etag:
            raise client_error("PreconditionFailed", 412, "GetObject")
        spelled = kwargs.get("Range")
        if spelled is None or (
            self.whole_from is not None and len(self.asked) > self.whole_from
        ):
            return {
                "Body": FakeBody(self.data, self),
                "ETag": self.etag,
                "ResponseMetadata": {"HTTPStatusCode": 200},
                **self.whole_headers,
            }
        first, last = (
            int(n) for n in spelled.removeprefix("bytes=").split("-")
        )
        if first >= len(self.data):
            if self.empty_past_end and self.data:
                return {"Body": FakeBody(b"", self), "ETag": self.etag}
            raise client_error("InvalidRange", 416, "GetObject")
        last = min(last, len(self.data) - 1)
        if self.caps is not None:
            last = min(last, first + self.caps - 1)
        cut = self.empty_from is not None and len(self.asked) > self.empty_from
        answer: dict[str, Any] = {
            "Body": FakeBody(
                b"" if cut else self.data[first : last + 1], self
            ),
            "ETag": self.etag,
            "ResponseMetadata": {"HTTPStatusCode": 206},
        }
        if self.names_total:
            names = self.knows_total or (
                self.total_from is not None
                and len(self.asked) > self.total_from
            )
            total = len(self.data) if names else "*"
            answer["ContentRange"] = f"bytes {first}-{last}/{total}"
        if len(self.asked) == 1:
            answer.update(self.first_range_headers)
        return answer


def _accessor(store: RangedStore) -> S3Accessor:
    accessor = S3Accessor(
        S3Config(
            bucket="b",
            region="us-east-1",
            aws_access_key_id="fake",
            aws_secret_access_key="fake",
        )
    )

    async def cached(_factory: Callable[[], Any]) -> RangedStore:
        return store

    accessor.cached_client = cached  # type: ignore[method-assign]
    return accessor


def _windows(store: RangedStore) -> list[str]:
    return [asked["Range"] for asked in store.asked if "Range" in asked]


@pytest.mark.asyncio
@pytest.mark.parametrize("size", [0, FIRST_WINDOW, MIB])
async def test_a_reader_that_needs_eof_streams_one_get(size):
    store = RangedStore(b"f" * size)
    data = b"".join(
        [
            c
            async for c in read_stream(
                _accessor(store), SPEC, consume_all=True
            )
        ]
    )
    assert data == store.data
    assert store.closed == len(store.asked) == 1
    assert not _windows(store)


@pytest.mark.asyncio
async def test_a_reader_that_needs_eof_can_still_stop():
    store = RangedStore(b"f" * MIB)
    source = read_stream(_accessor(store), SPEC, consume_all=True)
    assert len(await anext(source)) == CHUNK_SIZE
    await source.aclose()
    assert store.closed == len(store.asked) == 1


@pytest.mark.asyncio
async def test_a_truncated_whole_get_fails():
    store = RangedStore(b"partial")
    store.whole_headers = {"ContentLength": len(store.data) + 1}
    with pytest.raises(OSError) as raised:
        async for _ in read_stream(_accessor(store), SPEC, consume_all=True):
            pass
    assert raised.value.errno == errno.EIO
    assert store.closed == len(store.asked) == 1


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "headers",
    [
        {"ResponseMetadata": {"HTTPStatusCode": 206}},
        {"ContentRange": "bytes 0-2/9", "ContentLength": 3},
        {"ContentRange": "bytes 0-2/*"},
        {
            "ResponseMetadata": {"HTTPStatusCode": 206},
            "ContentRange": "bytes 0-2/9",
            "ContentLength": 3,
        },
    ],
)
async def test_partial_answer_to_a_whole_get_never_yields_a_prefix(headers):
    store = RangedStore(b"abc")
    store.whole_headers = headers
    source = read_stream(_accessor(store), SPEC, consume_all=True)
    with pytest.raises(OSError) as raised:
        await anext(source)
    assert raised.value.errno == errno.EIO
    assert store.closed == len(store.asked) == 1


@pytest.mark.asyncio
async def test_a_whole_get_without_a_length_drains_to_eof():
    store = RangedStore(b"f" * FIRST_WINDOW)
    store.whole_headers = {}
    source = read_stream(_accessor(store), SPEC, consume_all=True)
    assert b"".join([c async for c in source]) == store.data
    assert store.closed == len(store.asked) == 1


@pytest.mark.asyncio
async def test_a_whole_read_asks_windows_that_grow() -> None:
    data = bytes(range(256)) * (9 * MIB // 256)
    store = RangedStore(data)
    checked: list[int] = []
    got = b"".join(
        [
            c
            async for c in read_stream(
                _accessor(store), SPEC, 1 << 16, check_remaining=checked.append
            )
        ]
    )
    assert got == data
    assert _windows(store) == [
        "bytes=0-65535",
        "bytes=65536-131071",
        "bytes=131072-393215",
        "bytes=393216-1441791",
        "bytes=1441792-5636095",
        f"bytes=5636096-{9 * MIB - 1}",
    ]
    assert checked == [len(data) - end for end in (65536, 131072, 393216)]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("size", "asked"),
    [
        (
            200 * 1024,
            ["bytes=0-65535", "bytes=65536-131071", "bytes=131072-393215"],
        ),
        (
            2 * FIRST_WINDOW,
            ["bytes=0-65535", "bytes=65536-131071", "bytes=131072-393215"],
        ),
    ],
)
async def test_an_answer_that_names_no_total_reads_on_to_its_end(
    size: int, asked: list[str]
) -> None:
    store = RangedStore(bytes(range(256)) * (size // 256))
    store.names_total = False
    got = b"".join([c async for c in read_stream(_accessor(store), SPEC)])
    assert got == store.data
    assert _windows(store) == asked


@pytest.mark.asyncio
async def test_an_answer_that_ignores_the_range_is_the_whole_read() -> None:
    store = RangedStore(b"z" * (3 * FIRST_WINDOW))
    store.whole_from = 0
    got = b"".join([c async for c in read_stream(_accessor(store), SPEC)])
    assert got == store.data
    assert len(store.asked) == 1


@pytest.mark.asyncio
async def test_a_later_window_answered_whole_reads_on_from_its_offset() -> (
    None
):
    store = RangedStore(bytes(range(256)) * (3 * FIRST_WINDOW // 256))
    store.whole_from = 1
    got = b"".join([c async for c in read_stream(_accessor(store), SPEC)])
    assert got == store.data
    assert len(store.asked) == 2


@pytest.mark.asyncio
async def test_a_short_window_of_a_known_size_asks_for_the_rest() -> None:
    store = RangedStore(bytes(range(250)) * 240)
    store.caps = 30_000
    got = b"".join([c async for c in read_stream(_accessor(store), SPEC)])
    assert got == store.data
    assert _windows(store) == ["bytes=0-65535", "bytes=30000-59999"]


# A server may send less than a range asks and name no total (``bytes
# 0-29999/*``): a short answer then proves no end, and the read goes on
# from where its bytes stop until a range lies past the end.
@pytest.mark.asyncio
async def test_a_short_window_of_no_known_size_reads_on_to_the_end() -> None:
    store = RangedStore(bytes(range(250)) * 240)
    store.caps = 30_000
    store.knows_total = False
    got = b"".join([c async for c in read_stream(_accessor(store), SPEC)])
    assert got == store.data
    assert _windows(store) == [
        "bytes=0-65535",
        "bytes=30000-95535",
        "bytes=60000-322143",
    ]


# A server that answers a range past the end with nothing rather than
# 416 ends a read of no known size there.
@pytest.mark.asyncio
async def test_a_window_of_no_known_size_that_brings_nothing_ends() -> None:
    store = RangedStore(bytes(range(250)) * 120)
    store.knows_total = False
    store.empty_past_end = True
    got = b"".join([c async for c in read_stream(_accessor(store), SPEC)])
    assert got == store.data
    assert _windows(store) == ["bytes=0-65535", "bytes=30000-95535"]


# A later answer may name the size an earlier one left as `*`: the read
# takes it from there, so a short window short of it asks for the rest.
@pytest.mark.asyncio
async def test_a_size_a_later_answer_names_reads_on_to_it() -> None:
    store = RangedStore(bytes(range(250)) * 360)
    store.caps = 30_000
    store.knows_total = False
    store.total_from = 1
    got = b"".join([c async for c in read_stream(_accessor(store), SPEC)])
    assert got == store.data
    assert _windows(store) == [
        "bytes=0-65535",
        "bytes=30000-95535",
        "bytes=60000-89999",
    ]


# An answer that names a range but brings none of it was cut off: the
# read fails rather than ending there, as an append would write the
# object back as the part read so far.
@pytest.mark.asyncio
async def test_an_answer_that_brings_none_of_its_range_fails() -> None:
    store = RangedStore(bytes(range(250)) * 240)
    store.caps = 30_000
    store.knows_total = False
    store.empty_from = 1
    with pytest.raises(OSError) as failed:
        b"".join([c async for c in read_stream(_accessor(store), SPEC)])
    assert failed.value.errno == errno.EIO


@pytest.mark.asyncio
async def test_a_reader_that_stops_early_asks_one_window() -> None:
    store = RangedStore(b"x" * (4 * MIB))
    source = read_stream(_accessor(store), SPEC)
    assert await anext(source) == b"x" * 8192
    await source.aclose()
    assert _windows(store) == [f"bytes=0-{FIRST_WINDOW - 1}"]
    assert store.closed == 1


@pytest.mark.asyncio
async def test_a_verified_remaining_length_can_stop_before_the_next_get():
    store = RangedStore(b"x" * (2 * FIRST_WINDOW))
    store.empty_from = 1
    closed = PipeClosed()
    chunks: list[bytes] = []

    def stop(remaining: int) -> None:
        assert remaining == FIRST_WINDOW
        assert b"".join(chunks) == store.data[:FIRST_WINDOW]
        assert store.closed == len(store.asked) == 1
        raise closed

    with pytest.raises(PipeClosed) as failed:
        async for chunk in read_stream(
            _accessor(store), SPEC, check_remaining=stop
        ):
            chunks.append(chunk)
    assert failed.value is closed
    assert store.closed == len(store.asked) == 1


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "headers",
    [
        {"ContentRange": f"bytes 0-{FIRST_WINDOW - 1}/*"},
        {"ContentRange": f"bytes 1-{FIRST_WINDOW}/{2 * FIRST_WINDOW}"},
        {"ContentRange": f"bytes 0-{FIRST_WINDOW - 1}/{2**53}"},
        {"ContentLength": FIRST_WINDOW - 1},
        {"ResponseMetadata": None},
        {"ETag": ""},
    ],
)
async def test_an_unverified_window_keeps_the_next_get(headers):
    store = RangedStore(b"x" * (2 * FIRST_WINDOW))
    store.first_range_headers = headers
    store.empty_from = 1
    checked: list[int] = []
    with pytest.raises(OSError) as failed:
        async for _ in read_stream(
            _accessor(store), SPEC, check_remaining=checked.append
        ):
            pass
    assert failed.value.errno == errno.EIO
    assert checked == []
    assert store.closed == len(store.asked) == 2


@pytest.mark.asyncio
async def test_later_windows_name_the_first_ones_etag() -> None:
    store = RangedStore(b"y" * (FIRST_WINDOW + 10))
    got = b"".join([c async for c in read_stream(_accessor(store), SPEC)])
    assert len(got) == FIRST_WINDOW + 10
    assert "IfMatch" not in store.asked[0]
    assert store.asked[1]["IfMatch"] == '"e1"'


@pytest.mark.asyncio
async def test_an_object_replaced_mid_read_fails_the_read() -> None:
    store = RangedStore(b"z" * (FIRST_WINDOW * 2))
    checked: list[int] = []
    source = read_stream(
        _accessor(store), SPEC, check_remaining=checked.append
    )
    assert await anext(source)
    store.etag = '"e2"'
    with pytest.raises(StaleReadError) as raised:
        async for _ in source:
            pass
    assert raised.value.errno == errno.EIO
    assert checked == [FIRST_WINDOW]
    assert len(store.asked) == 2


@pytest.mark.asyncio
async def test_an_empty_object_reads_empty() -> None:
    store = RangedStore(b"")
    assert [c async for c in read_stream(_accessor(store), SPEC)] == []
    assert "Range" not in store.asked[-1]


async def _read_then_close(store: RangedStore, at_least: int) -> None:
    source = read_stream(_accessor(store), SPEC, 1 << 16)
    read = 0
    while read < at_least:
        read += len(await anext(source))
    for _ in range(3):
        await asyncio.sleep(0)
    await source.aclose()


@pytest.mark.asyncio
async def test_a_reader_in_a_windows_first_half_leaves_the_next_unasked() -> (
    None
):
    store = RangedStore(b"w" * (8 * MIB))
    await _read_then_close(store, 400_000)
    assert _windows(store)[-1] == "bytes=393216-1441791"


@pytest.mark.asyncio
async def test_a_window_asked_ahead_is_let_go_on_close() -> None:
    store = RangedStore(b"w" * (8 * MIB))
    await _read_then_close(store, 1_000_000)
    assert _windows(store)[-1] == "bytes=1441792-5636095"
    assert store.closed == len(store.asked)


@pytest.mark.asyncio
async def test_a_pinned_version_reads_it_without_if_match(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(stream_module, "revision_for", lambda _virtual: "v7")
    store = RangedStore(b"v" * (FIRST_WINDOW * 2))
    got = b"".join([c async for c in read_stream(_accessor(store), SPEC)])
    assert len(got) == FIRST_WINDOW * 2
    assert all(asked["VersionId"] == "v7" for asked in store.asked)
    assert all("IfMatch" not in asked for asked in store.asked)
