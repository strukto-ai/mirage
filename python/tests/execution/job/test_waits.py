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

from mirage.execution.job import JobTable, JobWaits
from mirage.execution.job.waits import Hold
from mirage.io import IOResult
from mirage.shell.console import (
    Channel,
    JobConsole,
    JobOutput,
    Outside,
    StreamOwner,
)
from mirage.shell.descriptors import Inherited
from mirage.workspace.types import ExecutionNode

OWN = (None, Channel.STDOUT)
ERR = (None, Channel.STDERR)


@pytest.mark.asyncio
async def test_join_outlasts_every_job_including_ones_added_meanwhile():
    table = JobTable()
    waits = JobWaits(JobOutput(JobConsole()), JobConsole())
    gate = asyncio.Event()
    finished: list[str] = []

    async def late(job):
        await gate.wait()
        finished.append("late")
        return IOResult(), ExecutionNode(command="late", exit_code=0)

    async def first(job):
        waits.add(
            (await table.submit("late", late, cwd="/")).console.wait_finished,
            {OWN},
        )
        finished.append("first")
        return IOResult(), ExecutionNode(command="first", exit_code=0)

    waits.add(
        (await table.submit("first", first, cwd="/")).console.wait_finished,
        {OWN},
    )
    joined = asyncio.create_task(waits.join())
    await asyncio.sleep(0.01)
    assert not joined.done()
    gate.set()
    await asyncio.wait_for(joined, 5)
    assert finished == ["first", "late"]


def test_a_job_counts_only_through_a_stream_the_capture_reads():
    capture = JobOutput(JobConsole())
    waits = JobWaits(capture, JobConsole())
    assert waits.reached(capture, Channel.STDOUT) is waits
    assert waits.reached(capture, Channel.STDERR) is None
    assert waits.reached(JobOutput(capture), Channel.STDOUT) is waits
    piped = JobWaits(
        capture, JobConsole(), channels=frozenset({Channel.STDERR})
    )
    assert piped.reached(capture, Channel.STDERR) is piped


def test_a_job_counts_in_the_capture_around_it_through_what_this_does_not_read():
    # `$( { ...& } | cat )` with `3>&1` around the pipeline: the job's copy
    # of the substitution's stdout holds the `$( )`, not the stage's pipe.
    around = JobOutput(JobConsole())
    outer = JobWaits(around, JobConsole())
    shell = StreamOwner()
    pipe = JobConsole()
    pipe.outside = Outside(around, frozenset({shell}))
    stage = JobOutput(pipe)
    waits = JobWaits(stage, JobOutput(around), outer)
    copied = Inherited(shell, Channel.STDOUT)
    assert waits.reached(stage, copied) is outer
    own = Inherited(StreamOwner(), Channel.STDOUT)
    assert waits.reached(stage, own) is waits
    assert waits.reached(stage, Channel.STDOUT) is waits
    assert waits.reached(stage, Channel.STDERR) is None
    assert JobWaits(stage, JobOutput(around)).reached(stage, copied) is None


@pytest.mark.asyncio
async def test_what_the_other_jobs_write_goes_to_the_caller_once_it_ends():
    capture = JobOutput(JobConsole())
    rest = JobConsole()
    await JobWaits(capture, rest).join()
    await capture.emit(Channel.STDERR, b"late")
    assert await rest.snapshot(Channel.STDERR) == b"late"


@pytest.mark.asyncio
async def test_join_lets_go_of_a_child_that_closed_what_led_into_it():
    waits = JobWaits(JobOutput(JobConsole()), JobConsole())
    never = asyncio.Event()
    hold = waits.add(never.wait, {OWN})
    joined = asyncio.create_task(waits.join())
    hold.settle({OWN, ERR})
    await asyncio.sleep(0.01)
    assert not joined.done()
    hold.settle({ERR})
    await asyncio.wait_for(joined, 5)


def test_a_hold_stays_while_a_copy_still_writes_the_stream():
    shell = StreamOwner()
    hold = Hold({OWN, (shell, Channel.STDOUT)})
    hold.settle({ERR, (shell, Channel.STDOUT)})
    assert not hold.released.is_set()
    hold.settle({ERR, (StreamOwner(), Channel.STDOUT)})
    assert hold.released.is_set()


@pytest.mark.asyncio
async def test_join_fails_when_waiting_for_a_child_fails():
    waits = JobWaits(JobOutput(JobConsole()), JobConsole())

    async def broken() -> None:
        raise ConnectionError("store lost")

    waits.add(broken, {OWN})
    with pytest.raises(ConnectionError):
        await asyncio.wait_for(waits.join(), 5)


# A stage's job that waits on what runs after the pipeline (`( (until [ -e
# go ]; do sleep .1; done) & ) | true; touch go`) would hold it forever:
# bash's pipeline does not wait for it once the reader has gone. The job
# keeps writing into the pipe, where its next write fails.
@pytest.mark.asyncio
async def test_join_stops_once_the_reader_has_gone_and_hands_nothing_on():
    capture = JobOutput(JobConsole())
    target = capture.target
    leave = asyncio.Event()
    waits = JobWaits(capture, JobConsole(), gone=leave.wait)
    never = asyncio.Event()
    waits.add(never.wait, {OWN})
    joined = asyncio.create_task(waits.join())
    await asyncio.sleep(0.01)
    assert not joined.done()
    leave.set()
    await asyncio.wait_for(joined, 5)
    assert capture.target is target
