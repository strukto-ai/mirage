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

import logging
from contextlib import aclosing

import pytest

from mirage.commands.builtin.generic.crossmount.utils import (
    naming_failures,
    stream_operands,
)
from mirage.errors.types import (
    CommandTimeoutError,
    GlobLimitError,
    SearchIndexError,
    StoreError,
    WalkLimitError,
)
from mirage.io.errors import MemoryExhausted
from mirage.io.types import IOResult
from mirage.policy.errors import PolicyError
from mirage.types import PathSpec


async def _reporting_run(cmd, operands, words, bag, stdin=None):
    async def out():
        yield f"{operands[0].virtual}\n".encode()
        yield f"{operands[0].virtual}/x\n".encode()

    return out(), IOResult(
        stderr=b"find: '/m1/c': Permission denied\n", exit_code=1
    )


@pytest.mark.asyncio
async def test_a_reader_that_stops_inside_a_run_keeps_what_it_reported():
    scopes = [PathSpec.from_str_path("/m1"), PathSpec.from_str_path("/m2")]
    stream, io = await stream_operands(_reporting_run, "find", scopes, [], {})
    async with aclosing(stream) as output:
        assert await anext(output) == b"/m1\n"
    assert io.stderr == b"find: '/m1/c': Permission denied\n"
    assert io.exit_code == 1


FILE = PathSpec.from_str_path("/m/f")


@pytest.mark.asyncio
async def test_a_stores_own_failure_is_named_at_its_path(caplog):
    caplog.set_level(logging.DEBUG, logger="mirage")
    down = RuntimeError("HTTP 500 from the service")

    async def broken():
        yield b"first\n"
        raise down

    async def dispatch(name, path, /, **kwargs):
        if name == "read":
            return broken(), IOResult()
        raise down

    named = naming_failures(dispatch)
    with pytest.raises(StoreError) as caught:
        await named("stat", FILE)
    failure = caught.value
    assert (str(failure), failure.filename) == (str(down), "/m/f")
    assert (failure.errno, failure.__cause__) == (None, down)
    stream, _ = await named("read", FILE)
    async with aclosing(stream) as output:
        assert await anext(output) == b"first\n"
        with pytest.raises(StoreError, match="HTTP 500"):
            await anext(output)
    # The failure itself is for whoever runs the host.
    logged = [r for r in caplog.records if r.name.endswith("crossmount.utils")]
    assert [(r.levelno, r.exc_info[1]) for r in logged] == [
        (logging.DEBUG, down)
    ] * 2


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "failure",
    [
        FileNotFoundError("/m/f"),
        PermissionError("/m/f"),
        GlobLimitError("*", 1),
        SearchIndexError("search a word of 3 or more letters"),
        WalkLimitError(FILE, 1),
        MemoryExhausted(),
        PolicyError("broken"),
        CommandTimeoutError("cat", 1),
    ],
    ids=lambda failure: type(failure).__name__,
)
async def test_a_failure_with_words_of_its_own_stays_what_it_is(failure):
    async def dispatch(name, path, /, **kwargs):
        raise failure

    with pytest.raises(type(failure)) as caught:
        await naming_failures(dispatch)("stat", FILE)
    assert caught.value is failure


@pytest.mark.asyncio
async def test_a_refused_walk_keeps_the_words_of_the_refusal():
    refusal = ValueError("more than 2 files in scope; narrow the path")

    async def dispatch(name, path, /, **kwargs):
        raise refusal

    with pytest.raises(ValueError) as caught:
        await naming_failures(dispatch)("before_full_walk", FILE)
    assert caught.value is refusal
