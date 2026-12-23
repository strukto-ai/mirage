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
import gc
from collections.abc import AsyncIterator
from unittest.mock import AsyncMock

import pytest

from mirage.commands.builtin.utils.operands import (
    each_operand,
    in_order,
    mount_points,
    names_output,
    normalized_read,
    operands_io,
    split_readable,
)
from mirage.context.session_context import (
    bind_caller,
    current_caller,
    reset_caller,
)
from mirage.io import IOResult
from mirage.io.stream import close_quietly
from mirage.types import FileStat, FileType, PathSpec
from mirage.view.types import MountView


def test_mount_points_skips_nested_mounts_and_sorts_siblings():
    roots = [
        "/a/child/deeper",
        "/😀",
        "/a-b",
        "/a/child",
        "/a.b/c",
        "/a",
        "/\ue000",
    ]
    mounts = MountView(
        descendants=lambda p: roots + ["/hidden"],
        visible_descendants=lambda p: roots,
        is_root=lambda p: p in roots,
        root_of=lambda p: "/",
    )
    assert mount_points(mounts, "/") == [
        "/a",
        "/a-b",
        "/a.b/c",
        "/\ue000",
        "/😀",
    ]


def _stat_over(files: dict[str, bytes], dirs: set[str] | None = None):
    typed = dirs or set()

    async def stat(path):
        if path.virtual in typed:
            return FileStat(name=path.virtual, type=FileType.DIRECTORY)
        if path.virtual not in files:
            raise FileNotFoundError(path.virtual)
        return FileStat(
            type=FileType.FILE,
            name=path.virtual,
            size=len(files[path.virtual]),
        )

    return stat


@pytest.mark.asyncio
async def test_normalized_read_defers_coroutines_for_unused_operands():
    read = AsyncMock(return_value=b"first\n")
    stream = normalized_read(read)
    path = PathSpec.from_str_path("/input")
    unused = stream(path)
    await close_quietly(unused)
    read.assert_not_called()
    assert [part async for part in stream(path)] == [b"first\n"]
    read.assert_awaited_once_with(path)


@pytest.mark.asyncio
async def test_normalized_read_closes_an_awaited_producer():
    closed = []

    async def producer():
        try:
            yield b"first\n"
            raise AssertionError("consumer fetched the tail")
        finally:
            closed.append(True)

    read = AsyncMock(return_value=producer())
    output = normalized_read(read)(PathSpec.from_str_path("/input"))
    assert await anext(output) == b"first\n"
    await close_quietly(output)
    assert closed == [True]


@pytest.mark.asyncio
async def test_split_readable_keeps_order_and_reports_missing():
    paths = [
        PathSpec.from_str_path("/m1.txt"),
        PathSpec.from_str_path("/f.txt"),
        PathSpec.from_str_path("/m2.txt"),
    ]
    good, err = await split_readable(
        paths, _stat_over({"/f.txt": b"x"}), "cat"
    )
    assert [p.virtual for p in good] == ["/f.txt"]
    assert err == (
        b"cat: /m1.txt: No such file or directory\n"
        b"cat: /m2.txt: No such file or directory\n"
    )


@pytest.mark.asyncio
async def test_split_readable_frees_a_failure_without_the_collector():
    gc.collect()
    gc.set_debug(gc.DEBUG_SAVEALL)
    try:
        await split_readable(
            [PathSpec.from_str_path("/m.txt")], _stat_over({}), "cat"
        )
        gc.collect()
        assert [e for e in gc.garbage if isinstance(e, OSError)] == []
    finally:
        gc.set_debug(0)
        gc.garbage.clear()


@pytest.mark.asyncio
async def test_split_readable_reports_stat_typed_dir_as_eisdir():
    good, err = await split_readable(
        [PathSpec.from_str_path("/sub")], _stat_over({}, dirs={"/sub"}), "head"
    )
    assert good == []
    assert err == b"head: error reading '/sub': Is a directory\n"


@pytest.mark.asyncio
async def test_split_readable_all_good_no_stderr():
    paths = [PathSpec.from_str_path("/f.txt")]
    good, err = await split_readable(
        paths, _stat_over({"/f.txt": b"x"}), "head"
    )
    assert [p.virtual for p in good] == ["/f.txt"]
    assert err == b""


@pytest.mark.asyncio
async def test_split_readable_propagates_non_fs_errors():
    async def stat(path):
        raise RuntimeError("backend broke")

    with pytest.raises(RuntimeError):
        await split_readable([PathSpec.from_str_path("/f.txt")], stat, "cat")


def test_operands_io_exit_codes():
    assert operands_io(b"").exit_code == 0
    assert operands_io(b"").stderr is None
    failed = operands_io(b"cat: /x: No such file or directory\n")
    assert failed.exit_code == 1
    assert failed.stderr == b"cat: /x: No such file or directory\n"


@pytest.mark.asyncio
async def test_normalized_read_accepts_bytes_awaitable_and_stream():
    async def gives_bytes(path):
        return b"bytes"

    async def gives_stream(path):
        yield b"st"
        yield b"ream"

    p = PathSpec.from_str_path("/f")
    read = normalized_read(gives_bytes)
    assert [c async for c in read(p)] == [b"bytes"]
    read = normalized_read(gives_stream)
    assert [c async for c in read(p)] == [b"st", b"ream"]


class _Operands:
    """Each operand's output is its name, opened when asked."""

    def __init__(self) -> None:
        self.opened: list[str] = []
        self.closed: list[str] = []

    def open(self, name: str) -> AsyncIterator[bytes]:
        self.opened.append(name)
        return self._body(name)

    async def _body(self, name: str) -> AsyncIterator[bytes]:
        try:
            yield name.encode()
        finally:
            self.closed.append(name)


@pytest.mark.asyncio
async def test_in_order_opens_each_operand_when_the_output_reaches_it():
    operands = _Operands()
    io = IOResult()
    line = b"cat: /x: No such file or directory\n"
    out = in_order(["a", line, "b"], io, operands.open)
    assert operands.opened == []
    assert await anext(out) == b"a"
    assert (operands.opened, io.stderr) == (["a"], None)
    assert await anext(out) == b"b"
    assert (operands.opened, operands.closed) == (["a", "b"], ["a"])
    assert io.stderr == line


# The closed pipe ends the reference's tool before it reaches the later
# operands, so their lines go unsaid (`cat big missing | head -n 1`).
@pytest.mark.asyncio
async def test_in_order_stopped_early_opens_no_more_and_says_no_later_line():
    operands = _Operands()
    io = IOResult()
    out = in_order(["a", "b", b"late\n"], io, operands.open)
    assert await anext(out) == b"a"
    await out.aclose()
    assert (operands.opened, operands.closed) == (["a"], ["a"])
    assert io.stderr is None


@pytest.mark.asyncio
async def test_in_order_opens_an_operand_as_the_command_that_asked():
    callers = []

    async def body() -> AsyncIterator[bytes]:
        yield b"a"

    def open_part(name: str) -> AsyncIterator[bytes]:
        callers.append(current_caller())
        return body()

    command = current_caller().changed({"command": "cat"})
    token = bind_caller(command)
    try:
        out = in_order(["a"], IOResult(), open_part)
    finally:
        reset_caller(token)
    assert [chunk async for chunk in out] == [b"a"]
    assert len(callers) == 1 and callers[0] is command


@pytest.mark.asyncio
async def test_each_operand_takes_the_next_item_as_soon_as_a_call_ends():
    # The first item is slow: the quick ones after it end and the next
    # ones start in their slots, so the fourth starts while the first
    # still runs.
    started: list[int] = []
    overlapped = False

    async def fn(item: int) -> int:
        nonlocal overlapped
        started.append(item)
        if item == 0:
            for _ in range(200):
                if 3 in started:
                    overlapped = True
                    break
                await asyncio.sleep(0)
        return item * 10

    assert await each_operand([0, 1, 2, 3, 4], fn, 2) == [0, 10, 20, 30, 40]
    assert overlapped


@pytest.mark.asyncio
async def test_each_operand_raises_the_first_failure_in_operand_order():
    # The second item fails first and the first after it, so a loop over
    # the items would have met the first item's failure; the third is
    # still out when that failure lands, and is cancelled.
    cancelled = asyncio.Event()

    async def fn(item: int) -> int:
        if item == 0:
            for _ in range(3):
                await asyncio.sleep(0)
            raise ValueError("first")
        if item == 1:
            raise RuntimeError("second")
        try:
            await asyncio.Event().wait()
        except asyncio.CancelledError:
            cancelled.set()
            raise
        return item

    with pytest.raises(ValueError, match="first"):
        await each_operand([0, 1, 2], fn)
    assert cancelled.is_set()


def test_names_output_counts_a_pattern_as_more_than_one_name():
    one = PathSpec.from_str_path("/a")
    glob = PathSpec(virtual="/a*", directory="/", vfs_path="a*", pattern="a*")
    assert not names_output([])
    assert not names_output([one])
    assert not names_output(["a*"])
    assert names_output([one, "b"])
    assert names_output([glob])
