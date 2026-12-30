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
from collections.abc import AsyncIterator
from dataclasses import replace

import pytest

from mirage.commands.builtin.generic.cp.transfer import transfer_file
from mirage.errors.fs import eacces, enotsup
from mirage.io.stream import ensure_stream
from mirage.io.types import ByteSource
from mirage.types import (
    PathSpec,
    PrimitiveCopy,
)
from tests.fixtures.copy_strategies import (
    key,
    make_primitive,
    run_primitive,
    spec,
)


@pytest.mark.asyncio
async def test_primitive_read_failure_reports_cannot_open():
    files = {"/src/a.txt": b"AAA", "/src/b.txt": b"BBB", "/d/keep": b"K"}
    _, io = await run_primitive(
        files,
        {"/src", "/d"},
        ["/src/a.txt", "/src/b.txt", "/d"],
        read_fails={"/src/a.txt": PermissionError("/src/a.txt")},
    )
    assert io.exit_code == 1
    assert io.stderr == (
        b"cp: cannot open '/src/a.txt' for reading: Permission denied\n"
    )
    assert "/d/a.txt" not in files
    assert files["/d/b.txt"] == b"BBB"


@pytest.mark.asyncio
async def test_primitive_write_failure_reports_cannot_create():
    files = {"/src/a.txt": b"AAA", "/d/keep": b"K"}
    _, io = await run_primitive(
        files,
        {"/src", "/d"},
        ["/src/a.txt", "/d"],
        write_fails={"/d/a.txt": enotsup("notion", "write", "/d/a.txt")},
    )
    assert io.exit_code == 1
    assert io.stderr == (
        b"cp: cannot create regular file '/d/a.txt': Operation not supported\n"
    )
    assert files["/src/a.txt"] == b"AAA"


async def _no_copy(src: PathSpec, dst: PathSpec) -> None:
    raise enotsup("tidb_filesystem", "copy", dst)


@pytest.mark.asyncio
async def test_a_store_with_no_copy_moves_the_bytes():
    files = {"/src/a.txt": b"AAA"}
    _, strategy = make_primitive(files, {"/src", "/d"})
    errors: list[str] = []
    copied = await transfer_file(
        PrimitiveCopy(
            read=strategy.read,
            write=strategy.write,
            mkdir=strategy.mkdir,
            readdir=strategy.readdir,
            copy=_no_copy,
        ),
        spec("/src/a.txt"),
        spec("/d/a.txt"),
        "cp",
        errors,
    )

    assert copied
    assert errors == []
    assert files["/d/a.txt"] == b"AAA"


async def _never_removed(path: PathSpec) -> None:
    raise AssertionError(f"nothing refused {path.virtual}")


@pytest.mark.asyncio
async def test_a_forced_copy_of_standard_input_writes_as_it_arrives():
    # The source sends its second piece only once the destination took
    # the first: a copy that read standard input to its end before its
    # first write would wait on it for good.
    files: dict[str, bytes] = {}
    _, strategy = make_primitive(files, {"/d"})
    taken = asyncio.Event()

    async def read(p: PathSpec) -> AsyncIterator[bytes]:
        yield b"one"
        await taken.wait()
        yield b"two"

    async def write(p: PathSpec, data: ByteSource) -> None:
        got = b""
        async for chunk in ensure_stream(data):
            got += chunk
            taken.set()
        files[key(p)] = got

    errors: list[str] = []
    async with asyncio.timeout(10):
        copied = await transfer_file(
            replace(strategy, read=read, write=write),
            spec("/dev/stdin"),
            spec("/d/out"),
            "cp",
            errors,
            _never_removed,
        )

    assert copied
    assert errors == []
    assert files["/d/out"] == b"onetwo"


@pytest.mark.asyncio
async def test_a_forced_copy_gives_its_second_try_what_the_first_took():
    files: dict[str, bytes] = {}
    _, strategy = make_primitive(files, {"/d"})
    opened: list[str] = []
    tries: list[bytes] = []
    removed: list[str] = []

    async def read(p: PathSpec) -> AsyncIterator[bytes]:
        opened.append(key(p))
        yield b"one"
        yield b"two"

    async def write(p: PathSpec, data: ByteSource) -> None:
        got = b""
        async for chunk in ensure_stream(data):
            got += chunk
            if not tries:
                tries.append(got)
                raise eacces(p)
        tries.append(got)
        files[key(p)] = got

    async def remove(p: PathSpec) -> None:
        removed.append(key(p))

    errors: list[str] = []
    copied = await transfer_file(
        replace(strategy, read=read, write=write),
        spec("/dev/stdin"),
        spec("/d/out"),
        "cp",
        errors,
        remove,
    )

    assert copied
    assert errors == []
    assert opened == ["/dev/stdin"], "standard input is read once"
    assert tries == [b"one", b"onetwo"]
    assert removed == ["/d/out"]
    assert files["/d/out"] == b"onetwo"
