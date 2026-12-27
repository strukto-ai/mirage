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

from mirage.execution.job import JobTable
from mirage.io import IOResult
from mirage.workspace.executor.builtins.disown.disown import handle_disown
from mirage.workspace.types import ExecutionNode
from tests.fixtures.job_runners import submit_pending, submit_settled


async def _brief(job):
    await asyncio.sleep(0.05)
    return IOResult(), ExecutionNode(command="j", exit_code=0)


@pytest.mark.asyncio
async def test_disown_drops_a_job_from_the_table():
    table = JobTable()
    await table.submit("sleep", _brief, cwd="/")
    _, io, _ = await handle_disown(table, ["disown"])
    assert io.exit_code == 0
    assert table.list_jobs() == []
    await table.kill_all()


@pytest.mark.asyncio
async def test_disown_unknown_job_and_bad_option():
    _, io, _ = await handle_disown(JobTable(), ["disown", "%9"])
    assert io.exit_code == 1
    assert b"no such job" in io.stderr
    _, io, _ = await handle_disown(JobTable(), ["disown", "-x"])
    assert io.exit_code == 2


# What `wait` still knows of a job that was running and of one that had left
# the list with status 3, once the options dropped the first.
@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("options", "running", "ended"),
    [
        ([], [0], [3]),
        (["%2"], [0], [3]),
        (["-a", "%2"], [0], [3]),
        (["-r"], [], [3]),
        (["-ar"], [], [3]),
        (["-a"], [], []),
    ],
)
async def test_disown_a_and_r_forget_the_pids_they_drop(
    options, running, ended
):
    table = JobTable()
    left = await submit_settled(table, exit_code=3)
    await table.wait(left.id)
    job = await submit_pending(table)
    await table.pop_completed()
    _, io, _ = await handle_disown(table, ["disown", *options])
    assert (io.exit_code, table.list_jobs()) == (0, [])
    known = [
        list(table.saved_statuses("", j.pid).values()) for j in (job, left)
    ]
    assert known == [running, ended]
    await table.kill_all()
