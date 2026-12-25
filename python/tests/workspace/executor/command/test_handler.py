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

from dataclasses import dataclass

import pytest

from mirage.commands.errors import UsageError
from mirage.context import reset_caller, set_current_session
from mirage.errors.fs import enoent
from mirage.io import IOResult
from mirage.io.errors import PipeClosed
from mirage.io.types import Rows, materialize
from mirage.rs.errors import StreamRefusal
from mirage.shell.console import Channel
from mirage.shell.console.utils import interleaved
from mirage.types import HiddenPaths, PathSpec, Producer, Visibility
from mirage.workspace.executor.command.handler import (
    cli_voice,
    framed,
    mount_voice,
    run_handler,
)
from mirage.workspace.files import Files
from mirage.workspace.session import SessionState

PRODUCER = Producer(command="cat", prefixes=("/data/",))
MOUNT = mount_voice("cat", [])
LEAF = cli_voice("gh")
TYPED = mount_voice("cat", [PathSpec.from_str_path("notes.md", cwd="/data")])

pytestmark = pytest.mark.asyncio


async def _answer(stdout):
    return stdout, IOResult()


async def _raise(error):
    raise error


async def _stream(*chunks, error=None):
    for chunk in chunks:
        yield chunk
    if error is not None:
        raise error


def _run(body, voice=LEAF, **kwargs):
    return run_handler(body, "x", PRODUCER, voice, **kwargs)


class Drops:
    def __init__(self):
        self.count = 0

    async def __call__(self):
        self.count += 1


@pytest.mark.parametrize(
    "error,voice,code,stderr",
    [
        (UsageError("bad", 2), LEAF, 2, b"bad\n"),
        (RuntimeError("boom"), LEAF, 1, b"gh: boom\n"),
        (
            enoent("/data/notes.md"),
            TYPED,
            1,
            b"cat: notes.md: No such file or directory\n",
        ),
    ],
)
async def test_a_failure_drops_and_is_worded_in_the_callers_voice(
    error, voice, code, stderr
):
    drops = Drops()
    out, io = await _run(_raise(error), voice, drop=drops)
    assert (out, io.exit_code, io.stderr, io.producer) == (
        None,
        code,
        stderr,
        None,
    )
    assert drops.count == 1


async def test_a_closed_pipe_from_a_mount_reaches_the_executor_after_the_drop():
    drops = Drops()
    with pytest.raises(PipeClosed):
        await _run(_raise(PipeClosed()), MOUNT, drop=drops)
    assert drops.count == 1


@pytest.mark.parametrize(
    "lazy,early",
    [(True, False), (True, True), (False, False)],
    ids=["streamed", "closed", "bytes"],
)
async def test_a_write_drops_once_answered_and_again_once_its_stream_ends(
    lazy, early
):
    drops = Drops()
    stdout = _stream(b"a\n", b"b\n") if lazy else b"a\nb\n"
    out, _ = await _run(_answer(stdout), drop=drops)
    assert drops.count == 1
    if early:
        assert await anext(out) == b"a\n"
        await out.aclose()
    else:
        assert await materialize(out) == b"a\nb\n"
    assert drops.count == (2 if lazy else 1)


@pytest.mark.parametrize(
    "voice,error,stdout,stderr,code",
    [
        (MOUNT, RuntimeError("lost"), b"a\n", b"cat: lost\n", 1),
        (
            MOUNT,
            StreamRefusal("cat: memory exhausted", b"b\n", 2),
            b"a\nb\n",
            b"cat: memory exhausted\n",
            2,
        ),
        (LEAF, StreamRefusal("cut", b"b\n"), b"a\nb\n", b"gh: cut\n", 1),
    ],
)
async def test_an_answer_carries_the_producer_and_words_a_deferred_failure(
    voice, error, stdout, stderr, code
):
    out, io = await _run(_answer(_stream(b"a\n", error=error)), voice)
    assert io.producer is PRODUCER
    assert await materialize(out) == stdout
    assert (io.exit_code, io.stderr) == (code, stderr)


@dataclass(frozen=True)
class _Row:
    path: PathSpec


async def test_a_deferred_failure_follows_what_the_command_said():
    io = IOResult()

    async def output():
        yield b"one\n"
        io.add_stderr(b"gh: x: skipped\n")
        raise RuntimeError("boom")

    pairs = [
        pair async for pair in interleaved(framed(output(), io, LEAF), io)
    ]
    assert pairs == [
        (Channel.STDOUT, b"one\n"),
        (Channel.STDERR, b"gh: x: skipped\n"),
        (Channel.STDERR, b"gh: boom\n"),
    ]
    assert (io.exit_code, io.stderr) == (1, None)


async def test_rows_outside_a_workspace_lose_what_the_bound_session_hides():
    # Files with no namespace behind them hold no link and no mount, but
    # the session a line binds still hides its paths from the rows.
    async def listed(shown):
        return "".join(row.path.virtual + "\n" for row in shown).encode()

    async def body():
        rows = [_Row(PathSpec.from_str_path(p)) for p in ("/m/a", "/m/b.txt")]
        return None, IOResult(rows=Rows(rows, listed))

    async def no_calls(*_args, **_kwargs):
        raise AssertionError("no op expected")

    session = SessionState(
        session_id="agent",
        visibility=Visibility(paths=HiddenPaths(patterns=("/m/*.txt",))),
    )
    token = set_current_session(session)
    try:
        stdout, _io = await _run(body(), vfs=Files(no_calls))
    finally:
        reset_caller(token)
    assert await materialize(stdout) == b"/m/a\n"
