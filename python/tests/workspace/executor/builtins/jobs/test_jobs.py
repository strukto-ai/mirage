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


import re

import pytest

from mirage import RAMVFS, MountMode, Workspace
from mirage.execution.job import JobTable
from mirage.workspace.executor.builtins.jobs.jobs import handle_jobs
from tests.fixtures.job_runners import (
    submit_pending,
    submit_settled,
)
from tests.fixtures.shell_lines import shell_lines
from tests.sim.loop import run as run_in_virtual_time

RUNNING = "[1]+  Running                 sleep 100 &\n"
DONE = "[1]+  Done                    sleep 1\n"


@pytest.mark.asyncio
async def test_jobs_prints_nothing_when_the_table_is_empty():
    out, io, _ = await handle_jobs(JobTable(), ["jobs"])
    assert out == b""
    assert io.exit_code == 0


@pytest.mark.asyncio
async def test_jobs_lists_id_status_and_command():
    table = JobTable()
    done = await submit_settled(table, command="foo")
    pending = await submit_pending(table, command="bar")
    await table.wait(done.id)
    out, _, _ = await handle_jobs(table, ["jobs"])
    assert b"[1]-  Done                    foo\n" in out
    assert b"[2]+  Running                 bar &\n" in out
    await table.kill(pending.id)


@pytest.mark.asyncio
async def test_jobs_reaps_the_completed_entries_it_reported():
    table = JobTable()
    job = await submit_settled(table)
    await table.wait(job.id)
    await handle_jobs(table, ["jobs"])
    assert table.list_jobs() == []


# bash's child shell starts with a copy of its shell's list. Once it has listed
# a running job, its own `jobs -n` leaves that job out, and one it reported as
# ended is gone from its copy; its shell still shows both.
@pytest.mark.parametrize(
    ("started", "line", "said"),
    [
        (
            "sleep 100 &",
            'echo "$(jobs -n; echo in; jobs -n)"; jobs -n; echo out; jobs -n',
            f"{RUNNING}in\n{RUNNING}out\n",
        ),
        (
            "sleep 100 &",
            'jobs; echo "$(jobs -n; echo in)"; sleep 90 & echo "$(jobs -n)"',
            f"{RUNNING}in\n[2]+  Running                 sleep 90 &\n",
        ),
        (
            "sleep 100 &",
            'echo "$(jobs; echo "$(jobs -n; echo in)"; jobs)"; jobs -n',
            f"{RUNNING}in\n{RUNNING}{RUNNING}",
        ),
        (
            "sleep 100 &",
            'echo "$(echo "$(jobs -n)"; jobs -n; echo in; jobs -n)"',
            f"{RUNNING}{RUNNING}in\n",
        ),
        (
            "sleep 100 &",
            "exec 3< <(sleep 1; jobs -n); jobs; cat <&3",
            RUNNING * 2,
        ),
        (
            "sleep 1 & sleep 2",
            'echo "$(jobs; echo in; jobs)"; jobs; echo out; jobs',
            f"{DONE}in\n{DONE}out\n",
        ),
        (
            "sleep 1 & sleep 2",
            'echo "$(jobs; echo "$(jobs; echo in)"; jobs %1 2>&1)"; jobs',
            f"{DONE}in\nbash: line 1: jobs: %1: no such job\n{DONE}",
        ),
        (
            "sleep 100 & sleep 1 & sleep 2",
            'echo "$(jobs %2; echo in; jobs)"; jobs',
            f"[2]+  Done                    sleep 1\nin\n{RUNNING}"
            "[1]-  Running                 sleep 100 &\n"
            "[2]+  Done                    sleep 1\n",
        ),
        (
            "sleep 100 & sleep 1 & sleep 2",
            'f() { cat "$1"; }; echo "$(jobs %2; f <(sleep 1; jobs) | cat)"',
            f"[2]+  Done                    sleep 1\n{RUNNING}",
        ),
    ],
)
def test_a_child_shell_marks_what_it_lists_for_itself(started, line, said):
    async def run() -> str:
        ws = Workspace({"/": RAMVFS()}, mode=MountMode.WRITE)
        try:
            await ws.shell(started)
            return await (await ws.shell(line)).stdout_str()
        finally:
            await ws.close()

    assert run_in_virtual_time(run())[0] == said


def test_jobs_names_a_command_as_the_shell_prints_it():
    [(out, _, _)] = shell_lines(
        "sleep 1 >/dev/null & (sleep 1)& sleep 1 2>/dev/null|&cat & "
        "jobs; jobs '%( sleep'; jobs -l %%; wait"
    )
    assert re.sub(r" +\d{3,} ", " N ", out) == (
        "[1]   Running                 sleep 1 > /dev/null &\n"
        "[2]-  Running                 ( sleep 1 ) &\n"
        "[3]+  Running                 sleep 1 2> /dev/null 2>&1 | cat &\n"
        "[2]-  Running                 ( sleep 1 ) &\n"
        "[3]+ N Running                 sleep 1 2> /dev/null 2>&1\n"
        " N                       | cat &\n"
    )
