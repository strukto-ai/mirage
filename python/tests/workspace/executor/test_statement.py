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

import pytest

from mirage.io import IOResult
from mirage.shell.console import Channel, JobOutput
from mirage.shell.descriptors import Recorder
from mirage.shell.parse import parse
from mirage.workspace.executor.statement import (
    assignment_status,
    errexit_acts,
    finish_statement,
    forks,
    ignoring_errexit,
    interleaved,
    land,
    land_late,
    record_jobs,
    restore_status,
    snapshot_status,
    statement_output,
)
from mirage.workspace.frame import ExecutionFrame
from mirage.workspace.session import SessionState
from mirage.workspace.types import StatusWriter


@pytest.mark.asyncio
async def test_finish_statement_none_stdout_still_seeds():
    session = SessionState(session_id="t")
    io = IOResult(exit_code=1)
    assert await finish_statement(None, io, session) == b""
    assert session.last_exit_code == 1


@pytest.mark.asyncio
async def test_finish_statement_pulls_lazy_exit_code():
    session = SessionState(session_id="t")
    source = IOResult(exit_code=0)
    merged = await IOResult().merge(source)

    async def gen():
        yield b"out"
        source.exit_code = 4

    out = await finish_statement(gen(), merged, session)
    assert out == b"out"
    assert merged.exit_code == 4
    assert session.last_exit_code == 4


def test_assignment_status_tracks_substitutions():
    frame = ExecutionFrame()
    assert assignment_status(frame, frame.cmdsub_seq) == 0
    seq = frame.cmdsub_seq
    frame.cmdsub_seq += 1
    frame.cmdsub_status = 5
    assert assignment_status(frame, seq) == 5
    assert assignment_status(frame, frame.cmdsub_seq) == 0


def test_restore_status_puts_back_the_captured_shell_status():
    session = SessionState(session_id="t")
    session.last_exit_code = 3
    session.pipe_status = (0, 3)
    before = snapshot_status(session)
    session.last_exit_code = 0
    session.pipe_status = (0,)
    session._pipe_status_pending = (1,)
    restore_status(session, before, None)
    assert session.last_exit_code == 3
    assert session.pipe_status == (0, 3)
    assert session._pipe_status_pending is None


def test_restore_status_declines_over_a_status_another_line_stamped():
    # Two `execute()` calls can share a session, and a snapshot taken
    # before a concurrent line finished is older than that line's
    # result. Putting it back would resurrect a value the shell moved
    # past.
    session = SessionState(session_id="t")
    mine = StatusWriter()
    theirs = StatusWriter()
    session.last_exit_code = 1
    before = snapshot_status(session)

    session.last_exit_code = 0
    session.pipe_status = (0,)
    session.status_writer = theirs

    restore_status(session, before, mine)
    assert session.last_exit_code == 0
    assert session.pipe_status == (0,)

    restore_status(session, before, theirs)
    assert session.last_exit_code == 1


@pytest.mark.parametrize(
    ("line", "status", "errexit", "acts"),
    [
        ("false", 1, True, True),
        ("false", 0, True, False),
        ("false", 1, False, False),
        ("! true", 1, True, False),
    ],
)
def test_errexit_acts_where_set_e_ends_the_shell(line, status, errexit, acts):
    session = SessionState(session_id="s", shell_options={"errexit": errexit})
    node = parse(line).children[0]
    assert errexit_acts(node, status, session) is acts


@pytest.mark.parametrize(
    ("line", "words", "forked"),
    [
        ("head -c 1 f", None, True),
        ("(printf x)", None, True),
        ("printf x", None, False),
        ("g", None, False),
        ("command g", None, True),
        ("command -v head", None, False),
        ("{ head f; }", None, False),
        ("x=1", None, False),
        ("$cmd x", None, True),
        ("$cmd x", ("printf", "x"), False),
        ("$cmd x", ("head", "x"), True),
        ("$c head", ("command", "head"), True),
        ("$f", ("g",), False),
    ],
)
def test_forks_where_bash_runs_a_child(line, words, forked):
    session = SessionState(session_id="s", functions={"g": "g() { :; }"})
    assert forks(parse(line).children[0], session, words) is forked


def test_ignoring_errexit_scopes_the_context():
    session = SessionState(session_id="s", shell_options={"errexit": True})
    node = parse("false").children[0]
    with ignoring_errexit(session):
        assert not errexit_acts(node, 1, session)
        with ignoring_errexit(session):
            pass
        assert session.errexit_ignored
    assert errexit_acts(node, 1, session)


@pytest.mark.asyncio
async def test_statements_without_late_output_leave_no_job_writes_queued():
    session = SessionState(session_id="t")
    jobs = session.tty.jobs
    merged = IOResult()
    for _ in range(32):
        recorder = Recorder()
        leave = record_jobs(session, recorder)
        await land_late(recorder, leave, None, None, [], merged)
    assert jobs.recorder is None
    assert jobs._turns == 0


@pytest.mark.asyncio
async def test_a_job_writing_before_its_statement_lands_follows_it():
    # A job that writes after the statement's output was taken but before
    # it landed lands after it; one that writes once the recording ended
    # goes straight on to the shell.
    session = SessionState(session_id="t")
    shell = Recorder()
    jobs = JobOutput(shell)
    session.job_output = jobs
    recorder = Recorder()
    leave = record_jobs(session, recorder)
    await jobs.emit(Channel.STDOUT, b"statement\n")
    written = await statement_output(recorder, None, IOResult(), None, shell)
    await jobs.emit(Channel.STDOUT, b"late\n")
    merged = await land(written, shell, [], IOResult())
    await land_late(recorder, leave, None, shell, [], merged)
    await jobs.emit(Channel.STDOUT, b"after\n")
    assert b"".join([data for _, data in await shell.take()]) == (
        b"statement\nlate\nafter\n"
    )


@pytest.mark.asyncio
async def test_a_job_writing_once_its_statement_stopped_recording_waits():
    # What a job writes once the recording ended waits until what was
    # recorded has landed, so it cannot overtake it.
    session = SessionState(session_id="t")
    shell = Recorder()
    jobs = JobOutput(shell)
    session.job_output = jobs
    recorder = Recorder()
    leave = record_jobs(session, recorder)
    await jobs.emit(Channel.STDOUT, b"a\n")
    await jobs.emit(Channel.STDOUT, b"b\n")
    landing = asyncio.ensure_future(
        land_late(recorder, leave, None, shell, [], IOResult())
    )
    await asyncio.sleep(0)
    await jobs.emit(Channel.STDOUT, b"c\n")
    await landing
    assert b"".join([data for _, data in await shell.take()]) == b"a\nb\nc\n"


@pytest.mark.asyncio
async def test_interleaved_puts_handed_errors_among_the_output():
    io = IOResult()

    async def stream():
        io.stderr_pieces.append(b"e1")
        yield b"o1"
        io.stderr_pieces.append(b"e2")
        yield b"o2"
        io.stderr_pieces.append(b"e3")

    assert [pair async for pair in interleaved(stream(), io)] == [
        (Channel.STDERR, b"e1"),
        (Channel.STDOUT, b"o1"),
        (Channel.STDERR, b"e2"),
        (Channel.STDOUT, b"o2"),
        (Channel.STDERR, b"e3"),
    ]
    assert io.stderr_pieces is None
    assert not io.stderr


@pytest.mark.asyncio
async def test_interleaved_stopped_early_keeps_what_it_did_not_say():
    io = IOResult()

    async def stream():
        io.stderr_pieces.extend([b"e1", b"e2"])
        yield b"o1"

    pairs = interleaved(stream(), io)
    assert await anext(pairs) == (Channel.STDERR, b"e1")
    await pairs.aclose()
    assert io.stderr == b"e2"
    assert io.stderr_pieces is None
