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
from dataclasses import replace

import pytest

from mirage import RAMVFS, MountMode, Workspace
from mirage.commands.builtin.utils.stream import (
    is_stdin,
    operand_label,
    read_stdin_async,
    resolve_source,
    stdin_stat,
    stdin_stream,
    stream_output,
)
from mirage.io.stream import async_chain, yield_bytes
from mirage.rs.stream import open_stream
from mirage.types import FileStat, FileType, PathSpec


@pytest.mark.asyncio
@pytest.mark.parametrize("data", [None, b"", b"input"])
async def test_stdin_preserves_absence_and_empty_bytes(data):
    assert await read_stdin_async(data) is data
    assert [part async for part in resolve_source(data)] == [data or b""]


@pytest.mark.asyncio
async def test_read_stdin_drains_multiple_chunks():
    assert await read_stdin_async(async_chain([b"hel", b"lo"])) == b"hello"


@pytest.mark.asyncio
async def test_resolving_stdin_preserves_the_producers_identity():
    source = yield_bytes(b"input")
    assert resolve_source(source) is source
    assert await read_stdin_async(source) == b"input"


def _operand(raw: str, virtual: str) -> PathSpec:
    return PathSpec(
        vfs_path=virtual.strip("/"),
        virtual=virtual,
        directory="/",
        resolved=True,
        raw_path=raw,
    )


def test_operand_label_names_only_a_dash_stdin():
    # GNU grep, head and tail call only `-` standard input: /dev/stdin
    # reads the same bytes and is named as the path it is.
    dash = _operand("-", "/-")
    dev = _operand("/dev/stdin", "/dev/stdin")
    assert (is_stdin(dash), is_stdin(dev)) == (True, True)
    assert operand_label(dash, "(standard input)") == "(standard input)"
    assert operand_label(dev, "(standard input)") == "/dev/stdin"
    assert operand_label(_operand("a.txt", "/data/a.txt"), "-") == "a.txt"


def test_dash_false_keeps_a_dash_a_file_and_dev_stdin_stdin():
    # util-linux rev and binutils strings open `-` as a path; only
    # /dev/stdin reads stdin for them.
    dash = _operand("-", "/-")
    dev = _operand("/dev/stdin", "/dev/stdin")
    assert (is_stdin(dash, dash=False), is_stdin(dev, dash=False)) == (
        False,
        True,
    )


@pytest.mark.asyncio
async def test_stdin_stat_and_stream_honor_dash():
    backend_hits: list[str] = []

    async def stat(path: PathSpec) -> FileStat:
        backend_hits.append(path.virtual)
        return FileStat(name="-", type=FileType.FILE)

    async def read(path: PathSpec) -> bytes:
        backend_hits.append(path.virtual)
        return b"backend"

    dash = _operand("-", "/-")
    dev = _operand("/dev/stdin", "/dev/stdin")
    probe = stdin_stat(stat, dash=False)
    assert (await probe(dev)).type == FileType.FIFO
    assert (await probe(dash)).type == FileType.FILE
    stream = stdin_stream(read, b"piped", dash=False)
    assert b"".join([c async for c in stream(dev)]) == b"piped"
    assert b"".join([c async for c in stream(dash)]) == b"backend"
    assert backend_hits == ["/-", "/-"]


@pytest.mark.asyncio
async def test_unstarted_output_closes_its_source_without_pulling():
    class Source:
        def __init__(self):
            self.closed = 0

        def __aiter__(self):
            return self

        async def __anext__(self):
            raise AssertionError("unstarted output pulled input")

        async def aclose(self):
            self.closed += 1

    source = Source()
    output = stream_output(
        open_stream("base64", {"mode": "decode", "ignore_garbage": False}),
        source,
    )
    await output.aclose()
    await output.aclose()
    assert source.closed == 1


@pytest.mark.asyncio
async def test_concurrent_close_cancels_a_pending_input_read():
    entered = asyncio.Event()

    class Source:
        def __init__(self):
            self.closed = 0

        def __aiter__(self):
            return self

        async def __anext__(self):
            entered.set()
            await asyncio.Future()
            return b"YWJj"

        async def aclose(self):
            self.closed += 1

    source = Source()
    output = stream_output(
        open_stream("base64", {"mode": "decode", "ignore_garbage": False}),
        source,
    )
    reading = asyncio.create_task(anext(output))
    await entered.wait()
    await asyncio.wait_for(output.aclose(), 0.5)
    with pytest.raises(asyncio.CancelledError):
        await reading
    await output.aclose()
    assert source.closed == 1
    with pytest.raises(StopAsyncIteration):
        await anext(output)
    fresh = stream_output(
        open_stream("base64", {"mode": "decode", "ignore_garbage": False}),
        b"YWJj",
    )
    assert b"".join([part async for part in fresh]) == b"abc"


class _PinnedRAM(RAMVFS):
    """A RAM mount whose ``f`` stats at its current length, six bytes,
    while its read serves the older version a line pins, three."""

    async def stat(self, path):
        info = await super().stat(path)
        return replace(info, size=6) if path.virtual.endswith("/f") else info


# A file pinned to an older version (a restore's revisions) reads that
# version, but the descriptor's stat gives today's length: a seek from it
# would count bytes the version does not hold, so the redirect is read
# through instead.
@pytest.mark.asyncio
async def test_a_pinned_redirect_is_read_through():
    vfs = _PinnedRAM()
    await vfs.write(PathSpec.from_str_path("/f"), b"abc")
    ws = Workspace({"/data": vfs}, mode=MountMode.WRITE)
    try:
        ws._registry.mount_for("/data/f").revisions["/data/f"] = "v1"
        io = await ws.shell("wc -c < /data/f; tail -c 2 < /data/f")
        assert await io.stdout_str() == "3\nbc"
    finally:
        await ws.close()


class _PipeRAM(RAMVFS):
    """A RAM mount whose ``p`` stats as a disk's named pipe does, a file
    of size zero with permission bits, while its read serves what the
    pipe's writer sends, three bytes."""

    async def stat(self, path):
        info = await super().stat(path)
        if path.virtual.endswith("/p"):
            return replace(info, size=0, mode=0o644)
        return info


# A redirect from such a pipe is read through: a seek by its stat would
# count nothing and print nothing, and leave its writer unread.
@pytest.mark.asyncio
async def test_a_redirect_from_a_pipe_stat_as_a_file_is_read_through():
    vfs = _PipeRAM()
    await vfs.write(PathSpec.from_str_path("/p"), b"abc")
    ws = Workspace({"/data": vfs}, mode=MountMode.WRITE)
    try:
        io = await ws.shell("wc -c < /data/p; tail -c 2 < /data/p")
        assert await io.stdout_str() == "3\nbc"
    finally:
        await ws.close()
