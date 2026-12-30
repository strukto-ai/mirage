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

from mirage.context import get_current_evaluation
from mirage.execution.job import JobHandle, JobState, JobTable
from mirage.execution.job.constants import JUST_ENDED_SECONDS
from mirage.io import IOResult
from mirage.io.types import ByteSource
from mirage.shell.bytes import encode_text
from mirage.shell.constants import NOT_FOUND_STATUS
from mirage.shell.voice import shell_voice
from mirage.view.types import SessionView
from mirage.workspace.evaluation import EvaluationContext
from mirage.workspace.executor.background import report_jobs
from mirage.workspace.executor.builtins.constants import (
    AMBIGUOUS_SPEC,
    IDENTIFIER_RE,
)
from mirage.workspace.executor.builtins.jobspec import (
    job_of_operand,
    job_result,
    on_machine,
    saved_on_machine,
    scanning_while,
    session_of,
)
from mirage.workspace.executor.builtins.shared import (
    builtin_usage,
    identifier_line,
)
from mirage.workspace.session import SessionState
from mirage.workspace.types import ExecutionNode


async def _wait_first(job_table: JobTable, jobs: list[JobHandle]) -> JobHandle:
    """Block until the first of several jobs ends, and return it.

    Args:
        job_table (JobTable): the session's jobs.
        jobs (list[JobHandle]): the candidates, all present in the table.
    """
    for job in jobs:
        if job.state != JobState.RUNNING:
            return await job_table.wait(job.id, job.session_id)
    tasks = {
        asyncio.ensure_future(job_table.wait(job.id, job.session_id)): job
        for job in jobs
    }
    try:
        done, _ = await asyncio.wait(
            tasks, return_when=asyncio.FIRST_COMPLETED
        )
    finally:
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)
    first = min(done, key=lambda t: tasks[t].id)
    return tasks[first]


async def _reaped(
    job_table: JobTable, job: JobHandle, cmd_str: str
) -> tuple[ByteSource | None, IOResult, ExecutionNode]:
    """Report one finished job's status, and reap it.

    Its output already went where its shell writes as it was written.

    Args:
        job_table (JobTable): the session's jobs.
        job (JobHandle): the job, already finished.
        cmd_str (str): the command line, for the node.
    """
    # Reaped like GNU bash reaps a job waited on by id, so a later bare
    # `wait` does not answer for it again.
    await job_table.reap(job.id, job.session_id)
    return (
        None,
        IOResult(exit_code=job.exit_code),
        ExecutionNode(command=cmd_str, exit_code=job.exit_code),
    )


async def handle_wait(
    job_table: JobTable,
    parts: list[str],
    session: SessionState | None = None,
    view: SessionView | None = None,
) -> tuple[ByteSource | None, IOResult, ExecutionNode]:
    """Wait for background jobs (``_wait_for``) until they end or the shell
    takes a signal it traps: then it answers 128 plus the signal at once,
    as bash's does, with the operands it already refused, and the action
    runs as it returns. A signal it takes to run its EXIT action before it
    dies of it cuts the wait short the same way.

    Args:
        job_table (JobTable): the session's jobs.
        parts (list[str]): the command words, `wait` first.
        session (SessionState | None): shell session state, for `-p`.
        view (SessionView | None): the gated session view.
    """
    if session is None or not (
        any(session.signal_traps.values())
        or (session.exit_trap and not session.exit_trap_inherited)
    ):
        return await _wait_for(job_table, parts, session, view)
    arrived = session.signal_arrived = asyncio.Event()
    if session.pending_signals or session.fatal_signal is not None:
        arrived.set()
    said: list[str] = []
    waiting = asyncio.ensure_future(
        _wait_for(job_table, parts, session, view, said)
    )
    signalled = asyncio.ensure_future(arrived.wait())
    try:
        await asyncio.wait(
            (waiting, signalled), return_when=asyncio.FIRST_COMPLETED
        )
    finally:
        session.signal_arrived = None
        signalled.cancel()
        if not waiting.done():
            waiting.cancel()
            await asyncio.wait((waiting,))
    if not waiting.cancelled():
        return waiting.result()
    code = 128 + (
        min(session.pending_signals)
        if session.pending_signals
        else session.fatal_signal or 0
    )
    return (
        None,
        IOResult(exit_code=code, stderr=encode_text("".join(said)) or None),
        ExecutionNode(command=" ".join(parts), exit_code=code),
    )


async def _wait_for(
    job_table: JobTable,
    parts: list[str],
    session: SessionState | None = None,
    view: SessionView | None = None,
    said: list[str] | None = None,
) -> tuple[ByteSource | None, IOResult, ExecutionNode]:
    """Wait for background jobs, with bash's option surface.

    A job's output went where its shell writes as it was written, so
    `wait` prints none, as bash's does. Bare `wait` joins every job;
    `wait ID...` joins those and answers the last one's status; `-n`
    joins the first of the given jobs (or of all) to finish and answers
    its status, 127 when there is nothing to wait for; `-p VAR` stores
    the id of the job whose status is answered, and unsets VAR when
    none is (which is the bare form, since it reports no one job);
    `-f` is accepted, since waiting already lasts until a job ends;
    `-m MACHINE` or `--machine MACHINE` reads a pid as that machine's.

    `-p` stores the PID `$!` and `jobs -p` show. While it waits it looks
    at the machines every couple of seconds, so a program whose exec
    stays open ends when it does.
    A spec naming no job is bash's own message and 127; a word that is
    neither is `not a pid or valid job spec` and 1.

    Args:
        job_table (JobTable): the session's jobs.
        parts (list[str]): the command words, `wait` first.
        session (SessionState | None): shell session state, for `-p`.
        view (SessionView | None): the gated session view.
        said (list[str] | None): takes each operand's refusal as it is
            found, for a wait a signal cuts short to report.
    """
    cmd_str = " ".join(parts)
    sid = session_of(session)
    shell = None if session is None else session.process_id
    next_job = False
    var: str | None = None
    machine: str | None = None
    specs: list[str] = []
    i = 1
    while i < len(parts):
        word = parts[i]
        if specs or not word.startswith("-") or word == "-":
            specs.append(word)
            i += 1
            continue
        if word == "--":
            specs.extend(parts[i + 1 :])
            break
        if word.startswith("--machine="):
            machine = word.partition("=")[2]
            i += 1
            continue
        if word == "--machine":
            if i + 1 >= len(parts):
                return job_result(
                    cmd_str,
                    f"{shell_voice()}wait: --machine: option requires an "
                    f"argument\n{builtin_usage('wait')}",
                    2,
                )
            machine = parts[i + 1]
            i += 2
            continue
        j = 1
        while j < len(word):
            ch = word[j]
            if ch == "n":
                next_job = True
            elif ch == "f":
                pass
            elif ch in ("p", "m"):
                rest = word[j + 1 :]
                if not rest and i + 1 >= len(parts):
                    return job_result(
                        cmd_str,
                        f"{shell_voice()}wait: -{ch}: option requires an "
                        f"argument\n{builtin_usage('wait')}",
                        2,
                    )
                if not rest:
                    i += 1
                    rest = parts[i]
                if ch == "p":
                    var = rest
                else:
                    machine = rest
                break
            else:
                return job_result(
                    cmd_str,
                    f"{shell_voice()}wait: -{ch}: invalid option\n"
                    f"{builtin_usage('wait')}",
                    2,
                )
            j += 1
        i += 1
    if var is not None:
        if IDENTIFIER_RE.fullmatch(var) is None:
            return job_result(
                cmd_str,
                identifier_line("wait", var) + "\n",
                1,
            )
        if view is not None and view.is_readonly(var):
            return job_result(
                cmd_str,
                f"{shell_voice()}wait: {var}: cannot unset: readonly variable\n",
                1,
            )
        if view is not None:
            await view.unset(var)
    errors: list[str] = []
    picked: list[JobHandle] = []
    await job_table.sync(sid)
    visible = job_table.list_jobs(sid)
    processes = job_table.processes
    marks = job_table.job_marks(sid)
    answered: int | None = None
    answered_pid = 0
    named: dict[int, int] = {}
    for spec in specs:
        answered = None
        job, refusal = await job_of_operand(
            processes, visible, spec, marks, machine
        )
        if job is not None:
            picked.append(job)
            if spec.isdigit():
                named[job.id] = int(spec)
            continue
        if spec.isdigit() and not refusal.endswith(AMBIGUOUS_SPEC):
            answered_pid = int(spec)
            if not next_job:
                await job_table.wait_substitution(sid, shell, answered_pid)
            answered, ambiguous = saved_on_machine(
                job_table.saved_statuses(sid, answered_pid), machine
            )
            if ambiguous:
                refusal = f"{spec}: {AMBIGUOUS_SPEC}"
        if answered is None:
            errors.append(f"{shell_voice()}wait: {refusal}")
            if said is not None:
                said.append(errors[-1] + "\n")
    err_text = ("\n".join(errors) + "\n") if errors else ""

    def on_selected_machine(job: JobHandle) -> bool:
        return (
            job.process is not None
            and job.process.record.is_program
            and on_machine(job.process.record, machine)
        )

    if next_job:
        candidates = picked if specs else visible
        if not candidates:
            # Nothing to wait for: the specs were all bad, or there are
            # no jobs. bash reports any bad spec and answers 127.
            code = NOT_FOUND_STATUS
            return (
                None,
                IOResult(exit_code=code, stderr=encode_text(err_text) or None),
                ExecutionNode(command=cmd_str, exit_code=code),
            )
        job = await scanning_while(
            processes,
            _wait_first(job_table, candidates),
            machine
            if specs and all(map(on_selected_machine, candidates))
            else None,
        )
        if var is not None and view is not None:
            await view.set(var, str(named.get(job.id, job.shown_pid)))
        told = _wait_reports(session, job_table)
        stdout, io, node = await _reaped(job_table, job, cmd_str)
        if err_text or told:
            io.stderr = encode_text(err_text) + told
        return stdout, io, node
    if not specs:
        began = job_table.clock.now()
        await scanning_while(processes, job_table.wait_all(sid))
        keep = _left_listed(session, visible, began)
        told = _wait_reports(session, job_table)
        await job_table.pop_completed(sid, keep)
        job_table.forget_statuses(sid)
        await job_table.wait_substitution(sid, shell)
        if visible:
            job_table.forget_statuses(sid)
        return (
            None,
            IOResult(stderr=told or None),
            ExecutionNode(command=cmd_str, exit_code=0),
        )
    if answered is not None and not picked:
        code = answered
        if var is not None and view is not None:
            await view.set(var, str(answered_pid))
        return (
            None,
            IOResult(exit_code=code, stderr=encode_text(err_text) or None),
            ExecutionNode(command=cmd_str, exit_code=code),
        )
    if not picked:
        # Every spec was refused: bash answers 127 for a job it cannot
        # find and 1 for a word that is not a spec at all, the last
        # refusal deciding.
        last = errors[-1]
        code = (
            1
            if last.endswith("not a pid or valid job spec")
            else NOT_FOUND_STATUS
        )
        return job_result(cmd_str, err_text, code)
    finished = [
        await scanning_while(
            processes,
            job_table.wait(job.id, sid),
            machine if on_selected_machine(job) else None,
        )
        for job in picked
    ]
    told = _wait_reports(session, job_table)
    last_code = 0
    last_job: JobHandle | None = None
    for job in finished:
        _, io, _ = await _reaped(job_table, job, cmd_str)
        last_code = io.exit_code
        last_job = job
    if answered is not None:
        last_code = answered
    # `wait id1 id2` answers with the last id's status, so `-p` names
    # that same job however many were waited for. Only the no-operand
    # form leaves the variable unset, since it reports no one job.
    if var is not None and view is not None and last_job is not None:
        pid = (
            answered_pid
            if answered is not None
            else named.get(last_job.id, last_job.shown_pid)
        )
        await view.set(var, str(pid))
    return (
        None,
        IOResult(
            exit_code=last_code, stderr=encode_text(err_text) + told or None
        ),
        ExecutionNode(command=cmd_str, exit_code=last_code),
    )


def _left_listed(
    session: SessionState | None, jobs: list[JobHandle], began: float
) -> int | None:
    """The job a bare ``wait`` leaves in the list for one ``jobs``: the
    one ``$!`` names, if it ended while another job still ran, or before
    the ``wait`` unless it is the only job and only just ended. A job
    the ``wait`` ended on goes.

    Args:
        session (SessionState | None): the shell session, if any.
        jobs (list[JobHandle]): the jobs as ``wait`` began.
        began (float): when ``wait`` began.
    """
    last = session.last_bg_job_id if session is not None else None
    job = next((j for j in jobs if j.last_pid == last), None)
    if job is None or job.ended_at is None:
        return None
    if any(other.ending > job.ending for other in jobs):
        return job.id
    if job.ended_at > began:
        return None
    if len(jobs) == 1 and began - job.ended_at < JUST_ENDED_SECONDS:
        return None
    return job.id


def _wait_reports(session: SessionState | None, job_table: JobTable) -> bytes:
    """What ``wait`` tells of the jobs a signal ended once it waited
    (``report_jobs``), before it reaps them.

    Args:
        session (SessionState | None): the shell, None for a bare table.
        job_table (JobTable): its jobs.
    """
    if session is None:
        return b""
    context = get_current_evaluation()
    if context is None or context.session is not session:
        context = EvaluationContext(session)
    return report_jobs(context, job_table)
