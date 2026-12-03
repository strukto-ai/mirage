import asyncio

import pytest

from mirage.execution.process.config import ProcessPermissions
from mirage.execution.process.table import ProcessTable
from mirage.workspace.evaluation import EvaluationContext
from mirage.workspace.executor.fork import fork_command
from mirage.workspace.session import SessionState


@pytest.mark.asyncio
@pytest.mark.parametrize("in_place", [True, False])
async def test_a_forked_command_is_its_own_process_on_a_fork(in_place):
    context = EvaluationContext(SessionState(session_id="s"))
    processes = ProcessTable()
    seen = []

    async def run(evaluation):
        [record] = processes.records()
        seen.append(
            (
                evaluation.session is context.session,
                evaluation.session.process_id == record.pid,
                evaluation.frame.shell is None,
                record.command,
            )
        )
        return 3

    answer = await fork_command(
        context, processes, "echo a", run, in_place=in_place
    )
    assert (answer, seen) == (
        (3, None),
        [(False, True, in_place, "echo a")],
    )


@pytest.mark.asyncio
async def test_a_signal_ends_the_forked_command_alone():
    context = EvaluationContext(SessionState(session_id="s"))
    processes = ProcessTable()
    started = asyncio.Event()

    async def run(evaluation):
        started.set()
        await asyncio.Event().wait()
        return 0

    command = asyncio.create_task(
        fork_command(context, processes, "sleep", run, in_place=False)
    )
    await started.wait()
    [handle] = processes.live()
    handle.terminate(15)
    assert await command == (143, 15)


@pytest.mark.asyncio
async def test_a_session_at_its_process_limit_cannot_fork():
    session = SessionState(session_id="s", processes=ProcessPermissions(max=1))
    context = EvaluationContext(session)
    processes = ProcessTable()

    async def run(evaluation):
        with pytest.raises(BlockingIOError):
            await fork_command(
                context, processes, "second", run, in_place=False
            )
        return 0

    answer = await fork_command(
        context, processes, "first", run, in_place=False
    )
    assert answer == (0, None)
