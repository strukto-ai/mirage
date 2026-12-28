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

import pytest

from mirage.execution.job import JobTable
from mirage.io import IOResult
from mirage.io.types import materialize
from mirage.policy import Action, ExecuteResultContext, Policy
from mirage.policy.types import RouteContext
from mirage.shell.parse import parse
from mirage.types import Limit, MountMode, OnExceed, Producer
from mirage.vfs.ram import RAMVFS
from mirage.workspace.evaluation import EvaluationContext
from mirage.workspace.executor.deps import ExecuteNodeDeps
from mirage.workspace.mount import MountRegistry
from mirage.workspace.mount.namespace import Namespace
from mirage.workspace.node.run_tree import judge_line
from mirage.workspace.node.run_tree import (
    run_command_tree as _run_command_tree,
)
from mirage.workspace.session import SessionState
from mirage.workspace.types import ExecutionNode
from mirage.workspace.workspace import Workspace


def run_command_tree(
    dispatch, registry, job_table, execute_fn, ast, context, stdin, cancel
):
    deps = ExecuteNodeDeps(
        dispatch,
        registry,
        Namespace(registry),
        job_table,
        execute_fn,
        cancel=cancel,
    )
    return _run_command_tree(deps, ast, context, stdin)


@pytest.fixture
def registry():
    """Minimal registry with a RAM mount at root."""
    reg = MountRegistry()
    res = RAMVFS()
    reg.mount("/", res, MountMode.WRITE)
    return reg


async def _dispatch_noop(op, path, **kwargs):
    return None, IOResult()


async def _noop_execute(command, **kwargs):
    return IOResult()


def _session():
    return SessionState(session_id="test", cwd="/")


@pytest.mark.asyncio
async def test_run_command_tree_materializes_stdout(registry):
    ast = parse("echo hello")
    io, exec_node = await run_command_tree(
        _dispatch_noop,
        registry,
        JobTable(),
        _noop_execute,
        ast,
        EvaluationContext(_session()),
        None,
        None,
    )
    assert io.exit_code == 0
    assert b"hello" in await materialize(io.stdout)
    assert exec_node is not None


@pytest.mark.asyncio
async def test_run_command_tree_propagates_exit_code(registry):
    ast = parse("false")
    io, _ = await run_command_tree(
        _dispatch_noop,
        registry,
        JobTable(),
        _noop_execute,
        ast,
        EvaluationContext(_session()),
        None,
        None,
    )
    assert io.exit_code != 0


async def _cross_node(cmd: str):
    # A real two-mount workspace wires dispatch/cache; run_command_tree is the
    # seam returning the recorded ExecutionNode (Workspace.shell drops it).
    ws = Workspace({"/a": RAMVFS(), "/b": RAMVFS()}, mode=MountMode.WRITE)
    await ws.shell("mkdir -p /a/dir")
    await ws.shell("printf 'x\\n' > /a/f.txt")
    io, exec_node = await run_command_tree(
        ws.dispatch,
        ws._registry,
        ws.job_table,
        _noop_execute,
        parse(cmd),
        EvaluationContext(SessionState(session_id="t", cwd="/")),
        None,
        None,
    )
    return io, exec_node


@pytest.mark.asyncio
async def test_cross_mount_exec_node_records_stderr():
    # cp of a directory without -r across mounts: the cross-mount branch builds
    # the node via _exec_node, so its stderr/exit_code must match io.
    io, exec_node = await _cross_node("cp /a/dir /b/x")
    assert io.exit_code == 1
    assert b"omitting directory" in await materialize(io.stderr)
    assert exec_node.exit_code == 1
    assert b"omitting directory" in (exec_node.stderr or b"")


@pytest.mark.asyncio
async def test_cross_mount_exec_node_success_has_no_stderr():
    io, exec_node = await _cross_node("cp /a/f.txt /b/f.txt")
    assert exec_node.exit_code == 0
    assert not (exec_node.stderr or b"")


@pytest.mark.asyncio
async def test_post_execute_receives_long_short_circuit_tree() -> None:
    seen = []

    class Capture(Policy):
        async def post_execute(self, ctx: ExecuteResultContext) -> None:
            seen.append(ctx.results)

    ws = Workspace({}, policies=[Capture()])
    try:
        result = await ws.shell("true" + " || false" * 4096 + " && echo last")
        assert result.exit_code == 0
        assert await result.stdout_str() == "last\n"
        (tree,) = seen
        assert tree["op"] == "&&"
        left, right = tree["children"]
        assert right["command"] == "echo"
        for _ in range(4096):
            assert left["op"] == "||"
            (left,) = left["children"]
        assert left["command"] == "true"
    finally:
        await ws.close()


class _Answers(Policy):
    def __init__(
        self, answer: Action | None, wrote: tuple[bytes, bytes]
    ) -> None:
        self.answer = answer
        self.wrote = wrote

    async def post_execute(self, ctx: ExecuteResultContext) -> Action | None:
        assert (ctx.output, ctx.stderr) == self.wrote
        return self.answer


_CUT = (
    b"output truncated at limit (4 bytes); narrow the selection or raise "
    b"command_limits for this command\n"
)


_LONG = (b"longer\n", b"longer\n")
_ERRORS = Limit(max_bytes=4, on_exceed=OnExceed.ERROR)


# A bound cuts the stream that is past it. One that errors leaves the line no
# output when either stream is, and a stderr within it says why.
@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("answer", "limit", "wrote", "expect"),
    [
        (None, None, _LONG, (b"longer\n", b"longer\n", 0)),
        (Limit(max_bytes=4), None, _LONG, (b"long", b"long" + _CUT, 0)),
        (Limit(max_bytes=9), None, _LONG, (b"longer\n", b"longer\n", 0)),
        (_ERRORS, None, _LONG, (b"", _CUT, 1)),
        (_ERRORS, None, (b"ok\n", b"longer\n"), (b"", _CUT, 1)),
        (_ERRORS, None, (b"longer\n", b"no\n"), (b"", b"no\n" + _CUT, 1)),
        (_ERRORS, None, (b"ok\n", b"no\n"), (b"ok\n", b"no\n", 0)),
        # One besides the policies' is for what the line prints.
        (None, Limit(max_bytes=4), _LONG, (b"long", b"longer\n" + _CUT, 0)),
        (None, _ERRORS, (b"ok\n", b"longer\n"), (b"ok\n", b"longer\n", 0)),
    ],
)
async def test_judge_line_bounds_each_stream(
    registry, answer, limit, wrote, expect
):
    registry.policies.add(_Answers(answer, wrote))
    made = Producer(command="rg", prefixes=("/",))
    io = await judge_line(
        registry,
        RouteContext(line="bash -c 'rg x'", commands=(), session_id="test"),
        IOResult(stdout=wrote[0], stderr=wrote[1], producer=made),
        ExecutionNode(),
        limit=limit,
    )
    assert isinstance(io, IOResult)
    assert io.producer == made
    assert (
        await io.materialize_stdout(),
        await io.materialize_stderr(),
        io.exit_code,
    ) == expect
