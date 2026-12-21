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

from contextlib import aclosing
from unittest.mock import AsyncMock, Mock

import pytest

from mirage.commands.builtin.generic.rev import rev_generic
from mirage.commands.config import Context
from mirage.io.cooperative import chunks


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
    assert await io.materialize_stderr() == (
        b"rev: fgetwc() failed: Invalid or incomplete multibyte or wide character\n"
    )
