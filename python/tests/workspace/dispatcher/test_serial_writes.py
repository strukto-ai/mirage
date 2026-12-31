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

import pytest

from mirage.cache.file.config import CacheConfig
from mirage.io import OpReport
from mirage.io.constants import SPOOL_MEMORY_LIMIT
from mirage.io.stream import yield_bytes
from mirage.io.types import ByteSource
from mirage.observe.context import (
    record,
    start_op,
)
from mirage.types import (
    MountMode,
    PathSpec,
)
from mirage.vfs.base import VFS
from mirage.vfs.ram import RAMVFS
from mirage.workspace import Workspace


class _RewrittenRAM(RAMVFS):
    """Use the mount's pwrite fallback and yield before replacing the file."""

    pwrite = VFS.pwrite

    async def write(
        self, path: PathSpec, data: ByteSource, *, atomic: bool = False
    ) -> None:
        await asyncio.sleep(0)
        await super().write(path, data, atomic=atomic)


@pytest.mark.asyncio
async def test_offset_writes_to_one_path_all_land_on_a_splicing_store():
    # Four sessions' edits at once: each pwrite reads the file before any
    # writes it back, so without one writer at a time per path every
    # write puts back three bytes the others had just replaced.
    with Workspace({"/data/": _RewrittenRAM()}, mode=MountMode.WRITE) as ws:
        f = PathSpec.from_str_path("/data/f")
        await ws.dispatch("write", f, data=b"0123456789")
        await asyncio.gather(
            *(
                ws.dispatch("pwrite", f, data=letter, offset=offset)
                for letter, offset in (
                    (b"A", 0),
                    (b"B", 3),
                    (b"C", 6),
                    (b"D", 9),
                )
            )
        )
        got, _ = await ws.dispatch("read", f)
        assert bytes(got) == b"A12B45C78D"


class _FullRAM(RAMVFS):
    """A RAM mount that fills up: its pwrite refuses past the first
    window, or with ``rewrites`` it has no pwrite and its rewrite of the
    file is refused."""

    def __init__(self, rewrites: bool) -> None:
        super().__init__()
        self.rewrites = rewrites

    def supports(self, name: str) -> bool:
        return not (self.rewrites and name == "pwrite") and super().supports(
            name
        )

    async def pwrite(self, path: PathSpec, data: bytes, offset: int) -> None:
        if offset >= SPOOL_MEMORY_LIMIT:
            raise OSError(errno.ENOSPC, "No space left on device")
        await super().pwrite(path, data, offset)

    async def write(
        self, path: PathSpec, data: ByteSource, *, atomic: bool = False
    ) -> None:
        raise OSError(errno.ENOSPC, "No space left on device")


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "rewrites,landed", [(False, SPOOL_MEMORY_LIMIT), (True, 0)]
)
async def test_a_failed_streamed_pwrite_reports_what_landed(rewrites, landed):
    vfs = _FullRAM(rewrites)
    vfs.client.store.files["/f"] = b"x" * (3 * SPOOL_MEMORY_LIMIT)
    with Workspace({"/data/": vfs}, mode=MountMode.WRITE) as ws:
        report = OpReport()
        with pytest.raises(OSError):
            await ws.dispatch(
                "pwrite",
                PathSpec.from_str_path("/data/f"),
                data=yield_bytes(b"y" * (2 * SPOOL_MEMORY_LIMIT)),
                offset=0,
                report=report,
            )
        assert report.bytes == landed


class StreamWritingRAM(RAMVFS):
    def __init__(self):
        super().__init__()
        self.streamed = []
        self.chunk_sizes = []
        self.fail = False
        self.caches_reads = True

    async def write(self, path, data, *, atomic=False):
        if isinstance(data, bytes):
            return await super().write(path, data)
        self.streamed.append(("write", path.virtual))
        content = []
        async for chunk in data:
            self.chunk_sizes.append(len(chunk))
            if self.fail:
                await super().write(path, chunk)
                raise OSError("write failed after a prefix")
            content.append(chunk)
        await super().write(path, b"".join(content))

    async def append(self, path, data):
        if isinstance(data, bytes):
            return await super().append(path, data)
        self.streamed.append(("append", path.virtual))
        content = []
        async for chunk in data:
            self.chunk_sizes.append(len(chunk))
            content.append(chunk)
        await super().append(path, b"".join(content))


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "line,target,expected",
    [
        ("cat /src/f > /dst/out", "/dst/out", b"a\nb\nc"),
        ("cat /src/f >> /dst/out", "/dst/out", b"a\nb\nc"),
        ("cat /src/f | tee /dst/out", "/dst/out", b"a\nb\nc"),
        ("cp /src/f /dst/out", "/dst/out", b"a\nb\nc"),
        ("split -l 2 /src/f /dst/part", "/dst/partab", b"c"),
        ("sed -n 'w /dst/out' /src/f", "/dst/out", b"a\nb\nc"),
        ("""awk '{ print > "/dst/out" }' /src/f""", "/dst/out", b"a\nb\nc\n"),
        ("sort -o /dst/out /src/f", "/dst/out", b"a\nb\nc\n"),
        ("xxd -p /src/f /dst/out", "/dst/out", b"610a620a63\n"),
        ("sed -i s/a/A/ /dst/edit", "/dst/edit", b"A\nb\nc"),
    ],
)
async def test_named_outputs_reach_native_stream_writers(
    line, target, expected
):
    destination = StreamWritingRAM()
    ws = Workspace(
        {"/src": RAMVFS(), "/dst": destination}, mode=MountMode.WRITE
    )
    try:
        await ws.vfs.write("/src/f", b"a\nb\nc")
        await ws.vfs.write("/dst/edit", b"a\nb\nc")
        result = await asyncio.wait_for(ws.shell(line), 5)
        await result.materialize_stdout()
        assert result.exit_code == 0, await result.stderr_str()
        assert any(path == target for _, path in destination.streamed)
        assert await ws.vfs.read(target) == expected
        assert max(destination.chunk_sizes) <= 16384
    finally:
        await ws.close()


@pytest.mark.asyncio
@pytest.mark.parametrize("store", [RAMVFS, _RewrittenRAM])
async def test_a_streamed_pwrite_lets_its_name_go_while_its_source_waits(
    store,
):
    ws = Workspace({"/d/": store()}, mode=MountMode.WRITE)
    await ws.vfs.write("/d/f", b"0123456789")

    async def source():
        yield b"AB"
        await ws.vfs.append("/d/f", b"tail")
        yield b"CD"

    await asyncio.wait_for(ws.vfs.pwrite("/d/f", source(), 2), 5)
    assert await ws.vfs.read("/d/f") == b"01ABCD6789tail"


@pytest.mark.asyncio
async def test_failed_streamed_write_invalidates_old_content_and_closes_input():
    destination = StreamWritingRAM()
    ws = Workspace({"/dst": destination}, mode=MountMode.WRITE)
    closed = []
    try:
        await ws.vfs.write("/dst/f", b"old")
        assert await ws.vfs.read("/dst/f") == b"old"
        destination.fail = True

        async def source():
            try:
                yield b"new"
                yield b"tail"
            finally:
                closed.append(True)

        with pytest.raises(OSError, match="write failed"):
            await ws.vfs.write("/dst/f", source())
        assert closed == [True]
        assert not await ws.cache.exists("/dst/f")
        assert await ws.vfs.read("/dst/f") == b"new"
    finally:
        await ws.close()


@pytest.mark.asyncio
@pytest.mark.parametrize("budget,kept", [(None, b"new"), (2, None)])
async def test_a_streamed_write_keeps_what_fits_the_drain_budget(
    budget, kept, monkeypatch
):
    destination = StreamWritingRAM()
    ws = Workspace(
        {"/dst": destination}, mode=MountMode.WRITE, cache=CacheConfig()
    )
    ws.cache.max_drain_bytes = budget
    tokens = []
    original = destination.write

    async def write(path, data, *, atomic=False):
        if isinstance(data, bytes):
            return await original(path, data)
        tokens.append((await ws.cache.fingerprints([path.virtual]))[0])
        assert not await ws.cache.exists(path.virtual)
        await original(path, data, atomic=atomic)
        record("write", path.virtual, "ram", 3, start_op(), fingerprint="v2")

    monkeypatch.setattr(destination, "write", write)
    try:
        await ws.vfs.write("/dst/f", b"old")
        await ws.cache.set("/dst/f", b"old", fingerprint="v1")
        await ws.vfs.write("/dst/f", yield_bytes(b"new"))
        assert tokens == ["v1"]
        assert await ws.cache.get("/dst/f") == kept
        assert (await ws.cache.fingerprints(["/dst/f"]))[0] == "v2"
    finally:
        await ws.close()


class UnreadWriteSource:
    def __init__(self):
        self.closed = False

    def __aiter__(self):
        return self

    async def __anext__(self):
        raise AssertionError("a refused write pulled its input")

    async def aclose(self):
        self.closed = True


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "mode,session_id,error",
    [
        (MountMode.READ, None, PermissionError),
        (MountMode.WRITE, "missing", KeyError),
    ],
)
async def test_refused_write_closes_input_without_pulling_it(
    mode, session_id, error
):
    ws = Workspace({"/dst": RAMVFS()}, mode=mode)
    source = UnreadWriteSource()
    try:
        with pytest.raises(error):
            await ws.vfs.write("/dst/f", source, session_id=session_id)
        assert source.closed
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_streamed_writes_record_the_bytes_they_sent():
    ws = Workspace({"/dst": StreamWritingRAM()}, mode=MountMode.WRITE)
    try:
        await ws.vfs.write("/dst/f", yield_bytes(b"new"))
        await ws.vfs.append("/dst/f", yield_bytes(b"tail"))
        assert [
            (r.op, r.bytes)
            for r in ws.vfs.records
            if r.op in ("write", "append")
        ] == [("write", 3), ("append", 4)]
    finally:
        await ws.close()


class QuietSource:
    def __init__(self):
        self.asked = asyncio.Event()
        self.done = asyncio.Event()

    def __aiter__(self):
        return self

    async def __anext__(self):
        self.asked.set()
        await self.done.wait()
        raise StopAsyncIteration


@pytest.mark.asyncio
async def test_an_empty_streamed_append_keeps_no_copy_from_before_it_waited():
    ws = Workspace({"/dst": StreamWritingRAM()}, mode=MountMode.WRITE)
    source = QuietSource()
    try:
        await ws.vfs.write("/dst/f", b"old")
        await ws.cache.set("/dst/f", b"old", fingerprint="v1")
        quiet = asyncio.create_task(ws.vfs.append("/dst/f", source))
        await source.asked.wait()
        await ws.vfs.append("/dst/f", b"new")
        source.done.set()
        await quiet
        assert await ws.cache.get("/dst/f") != b"old"
        assert await ws.vfs.read("/dst/f") == b"oldnew"
    finally:
        await ws.close()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "line,expected",
    [
        ("head -n 3 /dst/f >> /dst/f", {"/dst/f": b"a\nb\nca\nb\nc"}),
        (
            "sed -n -e 'w /dst/a' -e 'w /dst/b' /dst/f",
            {"/dst/a": b"a\nb\nc", "/dst/b": b"a\nb\nc"},
        ),
    ],
)
async def test_streamed_writes_never_reread_or_reopen_their_output(
    line, expected
):
    destination = StreamWritingRAM()
    ws = Workspace({"/dst": destination}, mode=MountMode.WRITE)
    try:
        await ws.vfs.write("/dst/f", b"a\nb\nc")
        result = await asyncio.wait_for(ws.shell(line), 5)
        assert result.exit_code == 0, await result.stderr_str()
        for path, data in expected.items():
            assert await ws.vfs.read(path) == data
        streamed = [path for _, path in destination.streamed]
        assert "/dst/f" not in streamed
        assert all(streamed.count(path) <= 1 for path in expected)
    finally:
        await ws.close()
