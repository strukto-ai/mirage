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
from typing import Any

from mirage.commands.builtin.general.interpreter import run_output
from mirage.commands.builtin.utils.limit import guard_io, run_with_timeout
from mirage.commands.config import Context
from mirage.context import expire_caller
from mirage.io import IOResult
from mirage.io.types import ByteSource, materialize
from mirage.policy.builtin.output_cap import LINE_NAME
from mirage.policy.types import RouteContext
from mirage.runtime.base import Runtime
from mirage.runtime.mixin import LineExecutorMixin
from mirage.runtime.types import OutputFn, RunResult
from mirage.shell.console import Channel, JobConsole
from mirage.shell.parse.names import is_terminal_command
from mirage.shell.types import TSNodeLike
from mirage.types import Limit, PathSpec, Producer
from mirage.workspace.executor.background import pump
from mirage.workspace.mount import MountRegistry
from mirage.workspace.session import SessionState, env_snapshot
from mirage.workspace.workspace.utils import command_name


async def run_whole_line(
    runtime: LineExecutorMixin[Any],
    command: str,
    ast: TSNodeLike,
    stdin: ByteSource | None,
    session: SessionState,
    registry: MountRegistry,
    limit: Limit | None = None,
    route: RouteContext | None = None,
    sink: JobConsole | None = None,
    timeout: float | None = None,
    start: float | None = None,
) -> IOResult:
    """Hand the raw line to one runtime instead of walking its tree.

    A whole line is a command like any other, so its deadline answers 124
    and its limit caps the output. Its output is handed over as the
    runtime writes it (``run_output``): into ``sink`` as it comes, and
    back in the result without one.

    Args:
        runtime (LineExecutorMixin): the runtime that captured the
            whole line.
        command (str): the raw command line.
        ast (TSNodeLike): the line as parsed for admission.
        stdin (ByteSource | None): bytes piped into the line.
        session (SessionState): session supplying cwd and env.
        registry (MountRegistry): the workspace's mounts, every one of
            which the line may span (a whole-line runtime sees the full
            workspace).
        limit (Limit | None): what bounds its output as it writes it; None
            for no bound, or for one its policies judge whole first
            (``judge_line``), which that applies.
        route (RouteContext | None): what ``pre_execute`` saw of the line
            when its policies judge it, which names the command it ran;
            None when no policy reads ``post_execute``.
        sink (JobConsole | None): where the line writes; None returns
            its output in the result.
        timeout (float | None): the line's deadline in seconds; None for
            a line nested in one that holds it.
        start (float | None): the loop time the line's budget began.
    """
    assert isinstance(runtime, Runtime)
    if timeout is not None and start is None:
        start = asyncio.get_running_loop().time()
    ctx = Context(
        flags={"c": command},
        stdin=stdin,
        env=env_snapshot(session),
        cwd=PathSpec.from_str_path(session.cwd),
    )

    async def run(output: OutputFn, errors: OutputFn) -> RunResult:
        try:
            return await run_with_timeout(
                runtime.execute(
                    [], [], ctx, kind="line", output=output, errors=errors
                ),
                timeout,
                LINE_NAME,
                start,
                expire_caller,
            )
        finally:
            await registry.settle(runtime)

    admitted = (
        route.commands[0].command
        if route is not None
        and len(route.commands) == 1
        and is_terminal_command(ast)
        else None
    )
    producer = Producer(
        command=admitted or command_name(command),
        prefixes=tuple(m.prefix for m in registry.mounts()),
    )

    async def errors(chunk: bytes) -> None:
        assert sink is not None
        await sink.emit(Channel.STDERR, chunk)

    stdout, io = run_output(
        run, producer, errors if sink is not None else None, stdin
    )
    out = guard_io(stdout, io, limit)
    if sink is None:
        data = await materialize(out)
        return IOResult(exit_code=io.exit_code, stdout=data, stderr=io.stderr)
    await pump(sink, Channel.STDOUT, out)
    return IOResult(
        exit_code=io.exit_code, stderr=io.stderr, producer=producer
    )
