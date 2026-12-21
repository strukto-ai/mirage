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

import errno
from contextlib import aclosing
from unittest.mock import AsyncMock, Mock

import pytest

from mirage.commands.builtin.generic.rev import rev_generic
from mirage.commands.config import Context
from mirage.io.cooperative import chunks
from mirage.io.types import materialize
from mirage.types import FileStat, FileType, PathSpec

INVALID_INPUT = (
    b"rev: fgetwc() failed: "
    b"Invalid or incomplete multibyte or wide character\n"
)


def test_rev_stdin(env):
    assert env.run("rev", stdin=b"hello\nworld\n") == "olleh\ndlrow\n"


def test_rev_file(env):
    env.create_file("f.txt", b"abc\ndef\n")
    assert env.run("rev /data/f.txt") == "cba\nfed\n"


@pytest.mark.asyncio
async def test_rev_keeps_input_failure_when_the_reader_closes():
    output, io = await rev_generic(
        [],
        [],
        Context(stdin=b"ab\nA\xff", env={"LC_ALL": "C"}),
        AsyncMock(side_effect=AssertionError("unexpected stat")),
        Mock(side_effect=AssertionError("unexpected read")),
    )
    assert output is not None
    async with aclosing(chunks(output)) as reader:
        assert await anext(reader) == b"ba\n"
        assert io.exit_code == 1
    assert io.exit_code == 1
    assert await io.materialize_stderr() == INVALID_INPUT


@pytest.mark.asyncio
async def test_rev_stops_before_reading_later_metadata():
    bad = PathSpec.from_str_path("/data/bad")
    unavailable = PathSpec.from_str_path("/data/unavailable")
    stat = AsyncMock(
        side_effect=[
            FileStat(name="bad", type=FileType.FILE),
            OSError(errno.EIO, "metadata unavailable"),
        ]
    )
    output, io = await rev_generic(
        [bad, unavailable],
        [],
        Context(env={"LC_ALL": "C"}),
        stat,
        Mock(return_value=b"ab\nA\xff"),
    )
    assert await materialize(output) == b"ba\n"
    assert io.exit_code == 1
    assert await io.materialize_stderr() == INVALID_INPUT
    stat.assert_awaited_once_with(bad)
