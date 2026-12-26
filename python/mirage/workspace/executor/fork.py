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

from collections.abc import Awaitable, Callable

from mirage.context import current_caller, reset_caller, set_current_evaluation
from mirage.execution.process.handle import ProcessHandle
from mirage.execution.process.table import ProcessTable
from mirage.shell.constants import SHELL_IGNORED_SIGNALS
from mirage.types import PathSpec
from mirage.workspace.evaluation import EvaluationContext
from mirage.workspace.executor.traps import ignored_signals


async def fork_command(
    context: EvaluationContext,
    processes: ProcessTable,
    command: str,
    run: Callable[[EvaluationContext], Awaitable[int]],
    *,
    in_place: bool,
) -> tuple[int, int | None]:
    """Run one command as a process a program forks for it (xargs's
    command, find's ``-exec``): a child of the program's own, on a fork of
    the program's session, which the command's program then is, as the
    child execs it, so a nested shell's ``$$`` is that process's pid and
    a signal to it ends the command alone.

    Args:
        context (EvaluationContext): the program's evaluation.
        processes (ProcessTable): where the process starts.
        command (str): how ``ps`` shows it.
        run (Callable[[EvaluationContext], Awaitable[int]]): runs the
            command on the fork's evaluation and answers its status.
        in_place (bool): the command is a shell that runs as the process
            itself (a nested shell, a subshell), not a program it execs.

    Returns:
        tuple[int, int | None]: the command's status, and the signal
        that ended it, None for one that exited.

    Raises:
        BlockingIOError: the session already holds as many processes as
            it may.
    """
    session = context.session
    owner = current_caller().process
    if owner is not None:
        # The program runs on as itself, so the process is not the
        # command's to take.
        owner.one_command = False
    evaluation = context.fork()

    def started(process: ProcessHandle) -> None:
        evaluation.session.process_id = process.record.pid
        evaluation.frame.shell = None if in_place else process

    async def runner() -> int:
        token = set_current_evaluation(evaluation)
        try:
            return await run(evaluation)
        finally:
            reset_caller(token)

    process = processes.start(
        session_id=session.session_id,
        command=command,
        cwd=PathSpec.from_str_path(session.cwd),
        run=runner,
        parent=owner.record.pid if owner is not None else session.process_id,
        limit=session.processes.max,
        started=started,
        ignores=SHELL_IGNORED_SIGNALS | ignored_signals(session),
        program_ignores=ignored_signals(session),
        one_command=True,
        awaited=True,
        traits=current_caller().traits,
    )
    code = await process.reap(owner)
    return code, process.ended_by
