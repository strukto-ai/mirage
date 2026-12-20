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

from collections.abc import AsyncIterator

import pytest

from mirage.core.machine.fs.create import create
from mirage.core.machine.fs.pwrite import pwrite
from mirage.core.machine.fs.truncate import truncate
from mirage.core.machine.fs.write import write, write_command
from mirage.errors.types import OperationNotSupportedError
from mirage.io.cooperative import CHUNK_SIZE
from tests.fixtures.machine import (
    InputlessMachine,
    ScriptedMachine,
    failed,
    ok,
)
from tests.fixtures.machine_files import bound, spec


def test_write_command_replaces_appends_or_stages():
    assert write_command("/tmp/x", append=False, atomic=False) == (
        "cat > '/tmp/x'"
    )
    assert write_command("/tmp/x", append=True, atomic=False) == (
        "cat >> '/tmp/x'"
    )
    staged = write_command("/tmp/x", append=False, atomic=True)
    name = staged.split()[2]
    assert name.startswith("'/tmp/x.mirage-")
    assert staged == (
        f"cat > {name} && mv -f -- {name} '/tmp/x'"
        f" || {{ rm -f -- {name}; exit 1; }}"
    )


def test_write_command_reads_a_known_size_and_no_more():
    assert write_command("/tmp/x", append=False, atomic=False, count=5) == (
        "head -c 5 > '/tmp/x'"
    )
    assert write_command("/tmp/x", append=True, atomic=False, count=0) == (
        "head -c 0 >> '/tmp/x'"
    )
    staged = write_command("/tmp/x", append=False, atomic=True, count=7)
    name = staged.split()[4]
    assert staged == (
        f"head -c 7 > {name} && mv -f -- {name} '/tmp/x'"
        f" || {{ rm -f -- {name}; exit 1; }}"
    )


async def _stream(*parts: bytes) -> AsyncIterator[bytes]:
    for part in parts:
        yield part


@pytest.mark.asyncio
async def test_write_counts_bytes_so_the_machine_waits_for_no_end():
    box = ScriptedMachine("box", lambda line, data: ok())
    await write(bound(box), "box", spec("/x"), b"hello")
    await write(bound(box), "box", spec("/x"), b"x" * (CHUNK_SIZE + 1))
    assert box.lines == [
        "head -c 5 > '/tmp/x'",
        f"head -c {CHUNK_SIZE + 1} > '/tmp/x'",
    ]
    assert box.fed == [b"hello", b"x" * (CHUNK_SIZE + 1)]


@pytest.mark.asyncio
async def test_write_counts_a_stream_that_ends_with_its_first_chunk():
    box = ScriptedMachine("box", lambda line, data: ok())
    await write(bound(box), "box", spec("/x"), _stream(b"hello"))
    await write(bound(box), "box", spec("/x"), _stream(), append=True)
    assert (box.lines, box.fed) == (
        ["head -c 5 > '/tmp/x'", "head -c 0 >> '/tmp/x'"],
        [b"hello", b""],
    )


@pytest.mark.asyncio
async def test_write_streams_a_longer_stream_to_cat_in_order():
    box = ScriptedMachine("box", lambda line, data: ok())
    await write(bound(box), "box", spec("/x"), _stream(b"a", b"b", b"c"))
    assert (box.lines, box.fed) == (["cat > '/tmp/x'"], [b"abc"])


@pytest.mark.asyncio
async def test_a_stream_that_fails_as_it_is_read_ahead_starts_no_write():
    async def broken() -> AsyncIterator[bytes]:
        yield b"a"
        raise OSError("source gone")

    box = ScriptedMachine("box", lambda line, data: ok())
    with pytest.raises(OSError, match="source gone"):
        await write(bound(box), "box", spec("/x"), broken())
    assert box.lines == []


@pytest.mark.asyncio
async def test_a_stream_read_ahead_is_closed_when_the_machine_never_takes_it():
    class Unreachable(ScriptedMachine):
        async def connect(self) -> None:
            raise ConnectionError("no route")

    closed = False

    async def parts() -> AsyncIterator[bytes]:
        nonlocal closed
        try:
            for part in (b"a", b"b", b"c"):
                yield part
        finally:
            closed = True

    box = Unreachable("box", lambda line, data: ok())
    with pytest.raises(ConnectionError, match="no route"):
        await write(bound(box), "box", spec("/x"), parts())
    assert closed


@pytest.mark.asyncio
async def test_a_write_the_machine_refuses_raises_its_error():
    said = b"sh: 1: cannot create /tmp/d: Is a directory\n"
    box = ScriptedMachine("box", lambda line, data: failed(said, 2))
    with pytest.raises(IsADirectoryError):
        await write(bound(box), "box", spec("/d"), b"x")


@pytest.mark.asyncio
async def test_a_machine_without_input_refuses_a_write():
    box = InputlessMachine("box", lambda line, data: ok())
    for op in (
        write(bound(box), "box", spec("/x"), b"new"),
        pwrite(bound(box), "box", spec("/z"), b"AB", 5),
    ):
        with pytest.raises(OperationNotSupportedError):
            await op
    assert box.lines == []


@pytest.mark.asyncio
async def test_pwrite_create_and_truncate_lines():
    box = ScriptedMachine("box", lambda line, data: ok())
    accessor = bound(box)
    await pwrite(accessor, "box", spec("/x"), b"ab", 7)
    await create(accessor, "box", spec("/x"))
    await truncate(accessor, "box", spec("/x"), 4, no_create=True)
    assert box.lines == [
        "head -c 2 | dd of='/tmp/x' seek=7 oflag=seek_bytes conv=notrunc"
        " status=none",
        ": >> '/tmp/x'",
        "truncate -c -s 4 -- '/tmp/x'",
    ]


@pytest.mark.asyncio
async def test_an_offset_or_length_that_is_not_a_number_is_refused():
    box = ScriptedMachine("box", lambda line, data: ok())
    accessor = bound(box)
    text = "1; touch /tmp/owned"
    for op in (
        pwrite(accessor, "box", spec("/x"), b"ab", text),
        truncate(accessor, "box", spec("/x"), text),
    ):
        with pytest.raises(TypeError):
            await op
    with pytest.raises(TypeError):
        write_command("/tmp/x", append=False, atomic=False, count=text)
    assert box.lines == []
