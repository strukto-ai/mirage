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
import logging

import pytest

import mirage.commands.builtin.generic.shuf as command
from mirage.commands.builtin.generic.shuf import shuf_generic
from mirage.io.cooperative import CHUNK_SIZE
from mirage.io.spool import ByteSpool
from mirage.io.stream import close_quietly
from mirage.types import MountMode
from mirage.utils.ids import SeededIdSource
from mirage.vfs.ram import RAMVFS
from mirage.workspace import Workspace

# Pinned by shuf.test.ts too: one seed shuffles the same way on both
# hosts.
CASES = [
    ({"input_range": (1, 1000), "count": 5}, [], "263\n510\n609\n684\n499\n"),
    (
        {"input_range": (1, 18446744073709551615), "count": 3},
        [],
        "11217175675983945601\n2690887512640883574\n14695936735223002468\n",
    ),
    ({"echo": True}, ["a", "b", "c", "d", "e"], "d\na\nc\nb\ne\n"),
    (
        {"echo": True, "with_replacement": True, "count": 4},
        ["a", "b", "c", "d", "e"],
        "e\ne\nb\ne\n",
    ),
]
STDIN = b"1\n2\n3\n4\n5\n6\n"


async def _read_operand(*_):
    raise AssertionError("shuf read an operand it was not given")


async def _text(out) -> str:
    if isinstance(out, bytes):
        return out.decode()
    return b"".join([chunk async for chunk in out]).decode()


@pytest.mark.asyncio
@pytest.mark.parametrize("options,texts,expected", CASES)
async def test_shuf_draws_from_the_id_source(options, texts, expected):
    for _ in range(2):
        out, io = await shuf_generic(
            [],
            texts,
            read=_read_operand,
            ids=SeededIdSource(5),
            **options,
        )
        assert io.exit_code == 0
        assert await _text(out) == expected


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "options,expected",
    [
        ({}, "4\n1\n3\n2\n6\n5\n"),
        ({"with_replacement": True, "count": 4}, "5\n5\n2\n5\n"),
    ],
)
async def test_shuf_draws_records_from_the_id_source(options, expected):
    out, io = await shuf_generic(
        [],
        [],
        read=_read_operand,
        stdin=STDIN,
        ids=SeededIdSource(5),
        **options,
    )
    assert io.exit_code == 0
    assert await _text(out) == expected


# Past the spool's memory limit, so a shuffle scatters into buckets and
# a draw with replacement reads records back from disk.
LARGE = b"".join(b"%07d\n" % n for n in range(300_000))


async def _chunks(data: bytes, size: int):
    for start in range(0, len(data), size):
        yield data[start : start + size]


async def _digest(out) -> str:
    digest = hashlib.sha256()
    async for chunk in out:
        digest.update(chunk)
    return digest.hexdigest()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "options,expected,after",
    [
        (
            {},
            "8eb383374346a93ffbbdeb29edbebeccd4192ff7d4262267e4498ebf05d1a933",
            2601269980,
        ),
        (
            {"with_replacement": True, "count": 1000},
            "fb6124666c6999dbdc514f28a0023b37539fbe8a53a76be4816802053f86427a",
            2616697384,
        ),
    ],
)
@pytest.mark.parametrize("chunk", [4096, 65537])
async def test_shuf_replays_past_the_memory_limit(
    options, expected, after, chunk
):
    # Pinned by shuf.test.ts too, with the draw that follows, so a host
    # that drew once more or once less than the other shows here.
    ids = SeededIdSource(5)
    out, io = await shuf_generic(
        [],
        [],
        read=_read_operand,
        stdin=_chunks(LARGE, chunk),
        ids=ids,
        **options,
    )
    assert io.exit_code == 0
    assert await _digest(out) == expected
    assert ids.random_u32() == after


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "rows,expected,after",
    [
        (
            1,
            "0676561be74db478b3b56abfeb7da14cb94e9c535944518dc9c16eedc8919874",
            2628924735,
        ),
        (
            3,
            "3e560f541a346a4611f39bc97cf4d8bc0c319f2212288ae8286b95fcfaab7326",
            227733378,
        ),
    ],
)
async def test_shuf_replays_oversized_record_buckets(rows, expected, after):
    data = b"".join(
        bytes([97 + row]) * (1024 * 1024 + 32) + b"\n" for row in range(rows)
    )
    ids = SeededIdSource(5)
    output, io = await shuf_generic(
        [], [], read=_read_operand, stdin=_chunks(data, 4096), ids=ids
    )
    assert io.exit_code == 0
    assert await _digest(output) == expected
    assert ids.random_u32() == after


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "repeat,early", [(False, False), (True, False), (False, True)]
)
async def test_shuf_keeps_large_records_spilled_and_closes_spools(
    monkeypatch, repeat, early
):
    stores = []

    class CheckedSpool(ByteSpool):
        def __init__(self, *args, **kwargs):
            super().__init__(*args, **kwargs)
            stores.append(self)

        async def read(self, offset, size):
            assert size <= CHUNK_SIZE
            return await super().read(offset, size)

    monkeypatch.setattr(command, "ByteSpool", CheckedSpool)
    piece = b"x" * CHUNK_SIZE
    pieces = 17 * 1024 * 1024 // CHUNK_SIZE

    async def source():
        for _ in range(2):
            for _ in range(pieces):
                yield piece
            yield b"\n"

    output, io = await shuf_generic(
        [],
        [],
        read=_read_operand,
        stdin=source(),
        ids=SeededIdSource(5),
        count=2,
        with_replacement=repeat,
    )
    total = 0
    try:
        async for chunk in output:
            total += len(chunk)
            assert len(chunk) <= CHUNK_SIZE
            if early:
                break
    finally:
        await close_quietly(output)
    assert io.exit_code == 0
    assert total == (CHUNK_SIZE if early else 2 * (pieces * CHUNK_SIZE + 1))
    assert stores and all(store.closed for store in stores)


@pytest.mark.asyncio
@pytest.mark.parametrize("failed_at", [0, 1])
@pytest.mark.parametrize("early", [False, True])
async def test_shuf_closes_every_spool_after_a_cleanup_failure(
    monkeypatch, caplog, failed_at, early
):
    closed = []
    original = ByteSpool.close
    first = OSError("first close failed")
    later = OSError("later close failed")

    async def failing_close(spool):
        closed.append(spool)
        await original(spool)
        if len(closed) == failed_at + 1:
            raise first
        if failed_at == 0 and len(closed) == 3:
            raise later

    monkeypatch.setattr(ByteSpool, "close", failing_close)
    caplog.set_level(logging.DEBUG, logger=command.__name__)
    output, io = await shuf_generic(
        [], ["a", "b"], read=_read_operand, echo=True, ids=SeededIdSource(5)
    )
    assert io.exit_code == 0
    if early:
        await close_quietly(output)
    else:
        with pytest.raises(OSError) as caught:
            await _text(output)
        assert caught.value is first
    await close_quietly(output)
    assert len(closed) == 3
    assert all(spool.closed for spool in closed)
    if failed_at == 0:
        assert "later close failed" in caplog.text


def test_shuf_r(env):
    data = b"a\nb\nc\n"
    result = env.run("shuf -r -n 5", stdin=data)
    lines = result.strip().splitlines()
    assert len(lines) == 5


def test_shuf_e(env):
    result = env.run("shuf -e a b c")
    lines = [ln.strip().lstrip("/") for ln in result.strip().splitlines()]
    assert sorted(lines) == ["a", "b", "c"]


def test_shuf_z(env):
    data = b"a\x00b\x00c\x00"
    result = env.run("shuf -z", stdin=data)
    assert result.endswith("\x00")
    assert sorted(result[:-1].split("\x00")) == ["a", "b", "c"]


def test_shuf_input_range_and_output(env):
    result = env.run("shuf -i 3-5 -n 3")
    assert set(result.splitlines()) == {"3", "4", "5"}
    env.run("shuf -i 1-1 -o /data/out.txt")
    assert env.run("cat /data/out.txt") == "1\n"


GNU_SHUF = [
    (
        "seq 5 > r; shuf -n 0 -e a b",
        "",
        "",
        0,
    ),
    (
        "seq 5 > r; shuf -i 5-1; echo rc=$?",
        "rc=1\n",
        "shuf: invalid input range: '5-1'\n",
        0,
    ),
    (
        "seq 5 > r; shuf -i x; echo rc=$?",
        "rc=1\n",
        "shuf: invalid input range: 'x'\n",
        0,
    ),
    (
        "shuf nope; echo rc=$?",
        "rc=1\n",
        "shuf: nope: No such file or directory\n",
        0,
    ),
    (
        "seq 5 > r; shuf -n x -e a; echo rc=$?",
        "rc=1\n",
        "shuf: invalid line count: 'x'\n",
        0,
    ),
    (
        "seq 5 > r; shuf -e; echo rc=$?",
        "rc=0\n",
        "",
        0,
    ),
    (
        "shuf -i 1-3 -e a; echo rc=$?",
        "rc=1\n",
        "shuf: cannot combine -e and -i options\n"
        "Try 'shuf --help' for more information.\n",
        0,
    ),
    (
        "shuf -e a b c | sort",
        "a\nb\nc\n",
        "",
        0,
    ),
    (
        "shuf -n 1 -e a",
        "a\n",
        "",
        0,
    ),
    (
        "shuf -e /data/x",
        "/data/x\n",
        "",
        0,
    ),
    (
        "shuf -e a -n 1",
        "a\n",
        "",
        0,
    ),
    (
        "shuf -n 0 -e a b",
        "",
        "",
        0,
    ),
    (
        "shuf -e",
        "",
        "",
        0,
    ),
    (
        "shuf -r -n 2 -e a",
        "a\na\n",
        "",
        0,
    ),
]


@pytest.mark.asyncio
@pytest.mark.parametrize(("line", "stdout", "stderr", "status"), GNU_SHUF)
async def test_shuf_answers_as_gnu_coreutils_does(
    line, stdout, stderr, status
):
    # Outputs from GNU coreutils 9.7 (debian:stable-slim), each line in a
    # fresh directory.
    ws = Workspace({"/data": RAMVFS()}, mode=MountMode.WRITE)
    try:
        await ws.shell("cd /data")
        io = await ws.shell(line)
        assert (
            await io.stdout_str(),
            await io.stderr_str(),
            io.exit_code,
        ) == (stdout, stderr, status)
    finally:
        await ws.close()
