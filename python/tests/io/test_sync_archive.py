import asyncio
import hashlib
import json
from collections.abc import AsyncIterator
from dataclasses import replace
from pathlib import Path

import pytest

from mirage.io.cooperative import CHUNK_SIZE
from mirage.io.errors import SyncArchiveError
from mirage.io.sync_archive import (
    ArchiveBody,
    ArchiveControl,
    ArchiveDirectory,
    ArchiveEnd,
    ArchiveFile,
    ArchiveRecord,
    ArchiveRemove,
    ArchiveSymlink,
    decode_archive,
    encode_archive,
)
from mirage.io.yield_budget import YIELD_CALLS

CORPUS = json.loads(
    (
        Path(__file__).resolve().parents[3]
        / "rust"
        / "msync"
        / "tests"
        / "corpus.json"
    ).read_text()
)


def _frame(text: str) -> bytes:
    body = text.encode()
    return len(body).to_bytes(4, "big") + body


def _bytes_of(case: dict) -> bytes:
    out = bytearray()
    for part in case["parts"]:
        if isinstance(part, str):
            out += part.encode()
        elif "hex" in part:
            out += bytes.fromhex(part["hex"])
        elif "repeat" in part:
            out += bytes.fromhex(part["repeat"]) * part["count"]
        elif "count" in part:
            for index in range(part["count"]):
                out += _frame(
                    part["frame"].replace(
                        "{index}", str(index).zfill(part["width"])
                    )
                )
        else:
            out += _frame(part["frame"])
    return bytes(out)


async def _chunked(data: bytes, size: int):
    for at in range(0, len(data), size):
        yield data[at : at + size]


async def _collect(source) -> list:
    return [item async for item in source]


def _records_of(events: list) -> tuple[ArchiveControl, list[ArchiveRecord]]:
    control = events[0]
    entries: list[tuple[object, bytearray]] = []
    for event in events[1:]:
        if isinstance(event, ArchiveBody):
            entries[-1][1].extend(event.data)
        elif not isinstance(event, ArchiveEnd):
            entries.append((event, bytearray()))
    return control, [
        ArchiveRecord(entry=entry, body=bytes(body)) for entry, body in entries
    ]


def test_corpus_holds_its_cases_at_their_digests():
    assert len(CORPUS) == 65
    for case in CORPUS:
        assert hashlib.sha256(_bytes_of(case)).hexdigest() == case["sha256"], (
            case["name"]
        )


@pytest.mark.asyncio
@pytest.mark.parametrize("size", [1, 7, 4096, None])
async def test_each_case_decodes_as_its_reason_says(size):
    for case in CORPUS:
        data = _bytes_of(case)
        chunks = _chunked(data, size or max(len(data), 1))
        if "reason" in case:
            with pytest.raises(SyncArchiveError) as refused:
                await _collect(decode_archive(chunks))
            assert refused.value.reason == case["reason"], case["name"]
            continue
        control, records = _records_of(await _collect(decode_archive(chunks)))
        again = b"".join(await _collect(encode_archive(control, records)))
        assert again == data, case["name"]


CONTROL = ArchiveControl(
    purpose="apply",
    root="main",
    incarnation="0123456789abcdef0123456789abcdef",
    base=3,
    target=4,
)


@pytest.mark.asyncio
async def test_encode_accepts_the_largest_canonical_header():
    empty_header = '{"path":"a","target":"","type":"symlink"}'
    target = "x" * (65_536 - len(empty_header))
    entry = ArchiveSymlink(path="a", target=target)
    archive = b"".join(
        await _collect(encode_archive(CONTROL, [ArchiveRecord(entry)]))
    )
    assert (await _collect(decode_archive(archive)))[1] == entry


@pytest.mark.asyncio
@pytest.mark.parametrize("kib", [70, 200])
async def test_encode_refuses_a_header_past_the_frame_limit(kib):
    entry = ArchiveSymlink(path="a", target="x" * kib * 1024)
    with pytest.raises(SyncArchiveError) as refused:
        await _collect(encode_archive(CONTROL, [ArchiveRecord(entry)]))
    assert refused.value.reason == "header_length"


@pytest.mark.asyncio
async def test_encode_writes_what_decode_reads_back():
    body = b"hello\n"
    records = [
        ArchiveRecord(
            entry=ArchiveDirectory(path="a", mode=0o755, mtime_ns=10**18)
        ),
        ArchiveRecord(
            entry=ArchiveFile(
                path="a/f",
                mode=0o644,
                mtime_ns=2,
                size=6,
                sha256=hashlib.sha256(body).hexdigest(),
            ),
            body=_chunked(body, 2),
        ),
        ArchiveRecord(entry=ArchiveSymlink(path="b", target="../x")),
        ArchiveRecord(entry=ArchiveRemove(path="c")),
    ]
    archive = b"".join(await _collect(encode_archive(CONTROL, records)))
    events = await _collect(decode_archive(archive))
    assert [event.type for event in events] == [
        "control",
        "directory",
        "file",
        "body",
        "symlink",
        "remove",
        "end",
    ]
    assert events[0] == CONTROL
    assert events[1] == records[0].entry
    assert events[3] == ArchiveBody(body)


@pytest.mark.asyncio
async def test_encode_yields_during_ready_empty_body_chunks() -> None:
    ran = asyncio.Event()
    data = b"x"

    async def body() -> AsyncIterator[bytes]:
        asyncio.get_running_loop().call_soon(ran.set)
        for _ in range(YIELD_CALLS):
            yield b""
        assert ran.is_set()
        yield data

    entry = ArchiveFile(
        "f", 0o644, 1, len(data), hashlib.sha256(data).hexdigest()
    )
    archive = b"".join(
        await _collect(encode_archive(CONTROL, [ArchiveRecord(entry, body())]))
    )
    assert (await _collect(decode_archive(archive)))[2] == ArchiveBody(data)


@pytest.mark.asyncio
async def test_encode_yields_within_one_large_ready_body() -> None:
    data = bytes((YIELD_CALLS + 1) * CHUNK_SIZE)
    entry = ArchiveFile(
        "f", 0o644, 1, len(data), hashlib.sha256(data).hexdigest()
    )
    ran = asyncio.Event()
    count, turned = 0, -1
    async for _ in encode_archive(CONTROL, [ArchiveRecord(entry, data)]):
        count += 1
        if count == 1:
            asyncio.get_running_loop().call_soon(ran.set)
        elif ran.is_set() and turned < 0:
            turned = count
    assert 0 < turned < count


@pytest.mark.asyncio
async def test_encode_refuses_a_body_that_does_not_match_its_digest():
    records = [
        ArchiveRecord(
            entry=ArchiveFile(
                path="f", mode=0o644, mtime_ns=1, size=1, sha256="0" * 64
            ),
            body=b"x",
        )
    ]
    with pytest.raises(SyncArchiveError) as refused:
        await _collect(encode_archive(CONTROL, records))
    assert refused.value.reason == "digest"


@pytest.mark.asyncio
async def test_encode_refuses_body_bytes_on_a_non_file():
    body = _frame('{"type":"remove","path":"z"}')
    records = [ArchiveRecord(ArchiveRemove("a"), body)]
    with pytest.raises(SyncArchiveError) as refused:
        await _collect(encode_archive(CONTROL, records))
    assert refused.value.reason == "size"


@pytest.mark.asyncio
async def test_encode_refuses_body_bytes_past_the_file_size():
    data = b"x"
    body = data + _frame('{"type":"remove","path":"z"}')
    entry = ArchiveFile(
        "f", 0o644, 1, len(data), hashlib.sha256(data).hexdigest()
    )
    records = [ArchiveRecord(entry, _chunked(body, 1))]
    with pytest.raises(SyncArchiveError) as refused:
        await _collect(encode_archive(CONTROL, records))
    assert refused.value.reason == "size"


@pytest.mark.asyncio
async def test_encode_refuses_a_short_body_before_pulling_the_next_record():
    async def records():
        yield ArchiveRecord(ArchiveFile("f", 0o644, 1, 10, "0" * 64), b"x")
        pytest.fail("the encoder pulled a record after an incomplete body")

    with pytest.raises(SyncArchiveError) as refused:
        await _collect(encode_archive(CONTROL, records()))
    assert refused.value.reason == "size"


@pytest.mark.asyncio
async def test_encode_closes_active_producers_when_closed():
    closed = []

    async def body():
        try:
            yield b"x"
            yield b"y"
        finally:
            closed.append("body")

    chunks = body()

    async def records():
        try:
            digest = hashlib.sha256(b"xy").hexdigest()
            yield ArchiveRecord(ArchiveFile("f", 0o644, 1, 2, digest), chunks)
        finally:
            closed.append("records")

    source = records()
    archive = encode_archive(CONTROL, source)
    try:
        await anext(archive)
        await anext(archive)
        assert await anext(archive) == b"x"
        await archive.aclose()
        assert closed == ["body", "records"]
    finally:
        await archive.aclose()
        await chunks.aclose()
        await source.aclose()


@pytest.mark.asyncio
@pytest.mark.parametrize("epoch", [float("nan"), float("inf"), -float("inf")])
async def test_encode_refuses_a_non_finite_control_field(epoch):
    with pytest.raises(SyncArchiveError) as refused:
        await _collect(encode_archive(replace(CONTROL, epoch=epoch), []))
    assert refused.value.reason == "field"


@pytest.mark.asyncio
@pytest.mark.parametrize("mode", [-1, 0o10000, 65536])
async def test_encode_refuses_a_directory_mode_as_the_field_rule(mode):
    records = [ArchiveRecord(ArchiveDirectory("d", mode, 1))]
    with pytest.raises(SyncArchiveError) as refused:
        await _collect(encode_archive(CONTROL, records))
    assert refused.value.reason == "field"


@pytest.mark.asyncio
@pytest.mark.parametrize("sha256", ["abc", "G" * 64])
async def test_encode_refuses_a_file_digest_as_the_field_rule(sha256):
    records = [ArchiveRecord(ArchiveFile("f", 0o644, 1, 0, sha256), b"")]
    with pytest.raises(SyncArchiveError) as refused:
        await _collect(encode_archive(CONTROL, records))
    assert refused.value.reason == "field"


HYDRATE = ArchiveControl(
    purpose="hydrate",
    root="main",
    incarnation="0123456789abcdef0123456789abcdef",
    target=1,
)


def _noise(length: int) -> bytes:
    out = bytearray(length)
    x = 0x9E3779B9
    for i in range(length):
        x ^= (x << 13) & 0xFFFFFFFF
        x ^= x >> 17
        x ^= (x << 5) & 0xFFFFFFFF
        out[i] = x & 0xFF
    return bytes(out)


async def _archive_of(body: bytes) -> bytes:
    entry = ArchiveFile(
        "f", 0o644, 1, len(body), hashlib.sha256(body).hexdigest()
    )
    return b"".join(
        await _collect(encode_archive(HYDRATE, [ArchiveRecord(entry, body)]))
    )


def _body_of(events: list) -> bytes:
    return b"".join(e.data for e in events if isinstance(e, ArchiveBody))


@pytest.mark.asyncio
async def test_decode_reports_the_transfer_digest_once_the_whole_archive_decodes():
    archive = await _archive_of(b"hello\n")
    digests: list[str] = []
    await _collect(decode_archive(archive, digests.append))
    assert digests == [hashlib.sha256(archive).hexdigest()]

    for damaged in (archive[:-1], archive + b"\0"):
        seen: list[str] = []
        with pytest.raises(SyncArchiveError):
            await _collect(decode_archive(damaged, seen.append))
        assert seen == []


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "size", [96 * 1024 - 1, 96 * 1024, 96 * 1024 + 1, None]
)
async def test_decode_takes_each_body_from_large_chunks(size):
    body = _noise(3 * 96 * 1024)
    archive = await _archive_of(body)
    source = archive if size is None else _chunked(archive, size)
    assert _body_of(await _collect(decode_archive(source))) == body
