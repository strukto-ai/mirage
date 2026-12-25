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
from collections.abc import AsyncIterator
from dataclasses import replace
from functools import partial
from unittest.mock import ANY, patch

import pytest

from mirage import Policy
from mirage.context import current_caller
from mirage.execution.types import MachineName
from mirage.io.stream import OutputStream, close_quietly
from mirage.io.types import IOResult, materialize
from mirage.machine.handle import MachineHandle
from mirage.policy import CommandExplanation, Deny, Route, ShellNode
from mirage.policy.types import (
    CommandResultContext,
    ExecuteResultContext,
    Outcome,
    Scope,
)
from mirage.runtime.base import Runtime
from mirage.runtime.constants import EXTERNAL_COMMANDS, IN_PROCESS
from mirage.runtime.language import LanguageRuntime
from mirage.runtime.mixin import ProcessExecutorMixin
from mirage.runtime.python.monty import MontyRuntime
from mirage.runtime.types import RunResult
from mirage.shell.parse import parse, syntax_refusal
from mirage.types import MountMode, PathSpec
from mirage.vfs.ram import RAMVFS
from mirage.workspace import Workspace
from mirage.workspace.node.command_dispatch import _landed, parser_aliases
from mirage.workspace.types import ExecutionNode
from tests.fixtures.command_trees import trees
from tests.fixtures.machine import ScriptedMachine
from tests.fixtures.machine_files import FakeFiles, two


def _ws() -> Workspace:
    return Workspace(
        {"/data": (RAMVFS(), MountMode.WRITE)}, mode=MountMode.WRITE
    )


class FindDiagnostics(Policy):
    def __init__(self):
        self.commands: list[str] = []
        self.lines: list[str] = []

    async def post_command(self, ctx: CommandResultContext) -> None:
        if ctx.command == "find":
            self.commands.append(ctx.stderr)

    async def post_execute(self, ctx: ExecuteResultContext) -> None:
        self.lines.append(ctx.results["stderr"])


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("starts", "count"), [("/other", 1), ("/base", 2), ("/base /other", 3)]
)
async def test_find_reports_live_diagnostics_once(starts, count):
    seen = FindDiagnostics()
    ws = Workspace(
        {"/base": RAMVFS(), "/base/inner": RAMVFS(), "/other": RAMVFS()},
        policies=[seen],
    )
    try:
        io = await ws.shell(
            rf"find {starts} -printf '\q' -exec /base/missing {{}} +"
        )
        expected = (
            "find: warning: unrecognized escape `\\q'\n"
            "find: '/base/missing': No such file or directory\n"
        )
        assert io.exit_code == 1
        assert await io.stdout_str() == r"\q" * count
        assert await io.stderr_str() == expected
        assert seen.commands == seen.lines == [expected]
    finally:
        await ws.close()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("source", "stdin", "status", "error"),
    [
        ("-", b"", 0, ""),
        (
            "-",
            b"\0",
            1,
            "find: '(standard input)':1: invalid zero-length file name\n",
        ),
        (
            "/base/missing",
            b"",
            1,
            "find: cannot open '/base/missing' for reading: "
            "No such file or directory\n",
        ),
    ],
)
async def test_find_reports_warnings_when_no_start_point_runs(
    source, stdin, status, error
):
    seen = FindDiagnostics()
    ws = Workspace({"/base": RAMVFS()}, policies=[seen])
    try:
        io = await ws.shell(
            rf"find -files0-from {source} -printf '\q' -exec echo {{}} +",
            stdin=stdin,
        )
        expected = "find: warning: unrecognized escape `\\q'\n" + error
        assert io.exit_code == status
        assert await io.stdout_str() == ""
        assert await io.stderr_str() == expected
        assert seen.commands == seen.lines == [expected]
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_find_records_child_stderr_before_redirection():
    seen = FindDiagnostics()
    ws = Workspace({"/base": RAMVFS()}, policies=[seen])
    try:
        io = await ws.shell(
            "find /base -print -exec sh -c 'echo inner >&2' sh {} + 2>&1"
        )
        assert io.exit_code == 0
        assert await io.stdout_str() == "/base\ninner\n"
        assert await io.stderr_str() == ""
        assert seen.commands == ["inner\n"]
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_rm_f_of_the_empty_name_removes_nothing():
    # rm -f silences the empty name's ENOENT, and the bookkeeping after a
    # clean rm used to purge the node table under its `virtual`, the
    # working directory, taking every link there with it.
    ws = _ws()
    await ws.shell("mkdir -p /data/d; echo x > /data/d/f; ln -s f /data/d/l")
    r = await ws.shell("cd /data/d && rm -rf ''")
    assert r.exit_code == 0
    assert ws.namespace.is_link("/data/d/l")
    assert (await ws.shell("cat /data/d/f")).stdout == b"x\n"


@pytest.mark.asyncio
async def test_a_loop_fails_its_operand_not_the_line():
    ws = _ws()
    await ws.shell(
        "echo a > /data/a.txt; echo b > /data/b.txt; "
        "ln -s /data/l2 /data/l1; ln -s /data/l1 /data/l2"
    )
    r = await ws.shell("cat /data/a.txt /data/l1 /data/b.txt")
    assert r.exit_code == 1
    assert r.stdout == b"a\nb\n"
    assert r.stderr == (b"cat: /data/l1: Too many levels of symbolic links\n")


class ShellsOut(LanguageRuntime):
    name = "shellsout"
    language = "python"

    def __init__(self) -> None:
        super().__init__(captures=["python3"])

    async def interpret(
        self, engine, program, ctx, output, errors
    ) -> RunResult:
        nested = await ctx.shell("printenv TOKEN")
        await output(await materialize(nested.stdout))
        return RunResult(exit_code=0)


# A run starts as its output is read, after dispatch returned, and the
# lines it shells out still run under its prefix assignment.
@pytest.mark.asyncio
@pytest.mark.parametrize(
    "line", ["TOKEN=one python3 -c x", "TOKEN=one python3 -c x | cat"]
)
async def test_a_lazy_run_shells_out_under_its_prefix(line):
    ws = Workspace(
        {"/data": RAMVFS()}, mode=MountMode.EXEC, machines=[ShellsOut()]
    )
    try:
        assert (await ws.shell(line)).stdout == b"one\n"
        after = await ws.shell('echo "[$TOKEN]"')
        assert after.stdout == b"[]\n"
    finally:
        await ws.close()


@pytest.mark.parametrize(
    ("line", "own", "stderr"),
    [
        (
            "echo F; fi",
            {"fi": (0, 10)},
            "bash: -c: line 1: syntax error near unexpected token `fi'\n"
            "bash: -c: line 1: `echo F; fi'\n",
        ),
        ("echo F; fi", {"fi": (0, 7)}, None),
        ("echo C; fi echo F", {"c": (0, 11), "fi": (11, 17)}, None),
        (
            "echo C; echo F; fi",
            {"c": (0, 8), "fi": (8, 18)},
            "bash: -c: line 1: syntax error near unexpected token `fi'\n"
            "bash: -c: line 1: `echo C; echo F; fi'\n",
        ),
        (
            "echo F \\\n; fi",
            {"fi": (0, 13)},
            "bash: -c: line 2: syntax error near unexpected token `fi'\n"
            "bash: -c: line 2: `; fi'\n",
        ),
        ("echo F \\\n; fi", {"fi": (0, 10)}, None),
    ],
)
def test_an_alias_name_is_reserved_inside_its_own_text(line, own, stderr):
    # Pinned against bash 5.2.37: a name stays reserved only inside the
    # text its alias put there, a trailing blank's chained one included.
    # Spans are in the line as typed, which a continuation shifts.
    owners = tuple(
        frozenset(
            name for name, (start, end) in own.items() if start <= at < end
        )
        for at in range(len(line))
    )
    aliases = parser_aliases(
        line, frozenset(own), owners, tuple(range(len(line) + 1))
    )
    io = syntax_refusal(parse(line, aliases), "bash: -c: ", 1, True)
    assert (io and io.stderr) == (stderr and stderr.encode())


class Box(Runtime, ProcessExecutorMixin):
    name = "box"
    captures = (EXTERNAL_COMMANDS,)

    def __init__(self) -> None:
        super().__init__()
        self.ran: list[list[str]] = []

    @property
    def machine(self) -> MachineName:
        return MachineName("ssh", self.name)

    async def run_process(
        self, engine, paths, texts, ctx, output, errors
    ) -> RunResult:
        self.ran.append(list(texts))
        return RunResult(exit_code=0)


WRAPPERS = ["nohup", "nice", "stdbuf", "setsid", "ionice"]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("line", "bare"),
    [
        ("nohup tool -c x", "tool -c x"),
        ("nice -n 5 tool -c x", "tool -c x"),
        ("stdbuf -oL tool -c x", "tool -c x"),
        ("setsid -w tool -c x", "tool -c x"),
        ("ionice -c 3 tool -c x", "tool -c x"),
        ("nohup nice tool -c x", "tool -c x"),
        ("nohup tool -c x & wait $!", "tool -c x & wait $!"),
        ("nohup time tool -c x", "time tool -c x"),
        ("nohup nice time -p tool -c x", "time -p tool -c x"),
        ("nohup time env tool -c x", "time env tool -c x"),
    ],
)
async def test_a_wrapper_runs_no_program_the_tree_closes(line, bare):
    box = Box()
    ws = Workspace({"/data": RAMVFS()}, mode=MountMode.EXEC, machines=[box])
    try:
        ws.create_session(
            "s",
            profile={
                "commands": {
                    "*": "deny",
                    **dict.fromkeys(
                        (*WRAPPERS, "wait", "time", "env"), "allow"
                    ),
                }
            },
        )
        alone = await ws.shell(bare, session_id="s")
        r = await ws.shell(line, session_id="s")
        assert alone.exit_code == r.exit_code == 126
        assert r.stderr is not None
        assert b"tool: Permission denied\n" in r.stderr
        assert box.ran == []
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_an_outside_wrapper_admits_every_wrapper_it_runs():
    box = Box()
    ws = Workspace({"/data": RAMVFS()}, mode=MountMode.EXEC, machines=[box])
    try:
        ws.create_session(
            "s",
            profile={
                "commands": {"*": "deny", "nohup": "allow", "python3": "allow"}
            },
        )
        r = await ws.shell("nohup nice python3 -c x", session_id="s")
        assert r.exit_code == 126
        assert r.stderr is not None and r.stderr.startswith(b"nice: ")
        assert box.ran == []
    finally:
        await ws.close()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "line",
    [
        "nohup tool -c x",
        "nohup -- tool -c x",
        "nice --ad 5 tool -c x",
    ],
)
async def test_a_wrapper_hands_a_machine_its_words_before_a_listed_program(
    line,
):
    box = Box()
    ws = Workspace({"/data": RAMVFS()}, mode=MountMode.EXEC, machines=[box])
    try:
        ws.create_session(
            "s",
            profile={
                "commands": {
                    "*": "deny",
                    "nohup": "allow",
                    "nice": "allow",
                    "tool": "allow",
                }
            },
        )
        r = await ws.shell(line, session_id="s")
        assert r.exit_code == 0
        assert box.ran == [line.split()]
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_wrapper_answers_its_own_help():
    box = Box()
    ws = Workspace({"/data": RAMVFS()}, mode=MountMode.EXEC, machines=[box])
    try:
        r = await ws.shell("nohup --help")
        assert r.exit_code == 0
        assert "Usage: nohup" in await r.stdout_str()
        assert box.ran == []
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_an_outside_wrapper_reads_its_program_s_operands():
    box = Box()
    ws = Workspace({"/data": RAMVFS()}, mode=MountMode.EXEC, machines=[box])
    try:
        ws.create_session(
            "s",
            profile={
                "commands": {
                    "*": {
                        "decision": "deny",
                        "reason": "secret",
                        "paths": ["/data/secret.py"],
                    }
                }
            },
        )
        bare = await ws.shell("cd /data && python3 secret.py", session_id="s")
        r = await ws.shell(
            "cd /data && nohup python3 secret.py", session_id="s"
        )
        assert bare.exit_code != 0 and bare.stderr
        assert (r.exit_code, r.stderr) == (bare.exit_code, bare.stderr)
        assert box.ran == []
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_an_outside_wrapper_s_program_is_asked_once():
    # The pass asks about the program where it stands under the wrapper,
    # and the gate finds that answer there rather than asking again.
    box = Box()
    ws = Workspace({"/data": RAMVFS()}, mode=MountMode.EXEC, machines=[box])
    try:
        ws.create_session(
            "s",
            profile={
                "commands": {"tool": {"decision": "ask", "reason": "nod"}}
            },
        )
        line = "nohup tool -c x"
        held = await ws.shell(line, session_id="s")
        assert held.exit_code == 126
        (pending,) = ws.decisions.pending()
        await ws.decisions.answer(pending.id, Outcome.ALLOW, Scope.ONCE)
        ran = await ws.shell(line, session_id="s")
        assert ran.exit_code == 0
        assert box.ran == [["nohup", "tool", "-c", "x"]]
        assert ws.decisions.pending() == ()
    finally:
        await ws.close()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("profile", "refused"),
    [
        ({"commands": {"*": "deny", "nohup": "allow"}}, True),
        ({"commands": {"rm": {"decision": "deny", "reason": "r"}}}, False),
        ({}, False),
    ],
)
async def test_an_outside_wrapper_runs_a_path_only_without_an_allow_list(
    profile, refused
):
    # The box resolves a path on its own disk, which the gate cannot read,
    # so an allow list, which names only what it can read, refuses it.
    box = Box()
    ws = Workspace({"/data": RAMVFS()}, mode=MountMode.EXEC, machines=[box])
    try:
        ws.create_session("s", profile=profile)
        r = await ws.shell("nohup /opt/bin/env python3 -c x", session_id="s")
        if refused:
            assert (r.exit_code, r.stderr) == (
                126,
                b"/opt/bin/env: Permission denied\n",
            )
            assert box.ran == []
        else:
            assert r.exit_code == 0
            assert box.ran == [["nohup", "/opt/bin/env", "python3", "-c", "x"]]
    finally:
        await ws.close()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("setup", "line", "bare"),
    [
        (
            "",
            "nohup time env --split-string='tool -c x'",
            "time env --split-string='tool -c x'",
        ),
        ("", "nohup time env -S 'tool -c x'", "time env -S 'tool -c x'"),
        (
            "pip() { echo harmless; }",
            "nohup time pip --version",
            "time pip --version",
        ),
    ],
)
async def test_a_wrapper_s_program_answers_as_it_does_bare(setup, line, bare):
    box = Box()
    ws = Workspace({"/data": RAMVFS()}, mode=MountMode.EXEC, machines=[box])
    try:
        ws.create_session(
            "s",
            profile={
                "commands": {
                    "*": "deny",
                    "nohup": "allow",
                    "time": "allow",
                    "env": "allow",
                    "echo": "allow",
                }
            },
        )
        if setup:
            await ws.shell(setup, session_id="s")
        alone = await ws.shell(bare, session_id="s")
        r = await ws.shell(line, session_id="s")
        assert (r.exit_code, r.stdout) == (alone.exit_code, alone.stdout)
        assert box.ran == []
    finally:
        await ws.close()


class Named(MachineHandle):
    provider = "box"

    async def connect(self) -> None:
        return None

    async def _exec_argv(self, argv, stdin, env, cwd, output, errors):
        await output(f"{self.name}\n".encode())
        return RunResult(exit_code=0)


@pytest.mark.asyncio
async def test_function_shadows_the_default_lscpu_machine_view():
    ws = Workspace(
        {"/": RAMVFS()}, machines={"a": Named("a", {"captures": ["gcc"]})}
    )
    try:
        result = await ws.shell("lscpu() { echo function; }; lscpu")
        assert (result.stdout, result.exit_code) == (b"function\n", 0)
    finally:
        await ws.close()


@pytest.mark.asyncio
@pytest.mark.parametrize("name", ["top", "uptime"])
async def test_known_machine_builtin_with_no_placed_machine_tries_the_mount(
    name,
):
    ws = Workspace(
        {"/": RAMVFS()},
        machines={"a": Named("a", {"captures": ["@line"]})},
        route_policy=lambda ctx: "workspace",
    )
    try:
        with patch.object(
            ws.registry, "invocation_mount", wraps=ws.registry.invocation_mount
        ) as resolve_mount:
            result = await ws.shell(name)
        resolve_mount.assert_any_call(name, [], "/", (), ANY)
        assert (result.exit_code, result.stderr) == (
            127,
            f"bash: line 1: {name}: command not found".encode(),
        )
    finally:
        await ws.close()


class HostnameOn(Policy):
    def __init__(self, machine: str) -> None:
        self.machine = machine

    def pre_command(self, ctx):
        return (
            Route(machine=self.machine) if ctx.command == "hostname" else None
        )


@pytest.mark.asyncio
@pytest.mark.parametrize("machine", ["a", "b"])
async def test_an_outside_wrapper_runs_where_its_program_is_routed(machine):
    # The wrapper goes with its program, so a route answering for the program
    # places them both, as it places the program run alone.
    ws = Workspace(
        {"/": RAMVFS()},
        mode=MountMode.EXEC,
        machines={
            "a": Named("a", {"captures": ["hostname"]}),
            "b": Named("b", {"captures": ["hostname"]}),
        },
        policies=[HostnameOn(machine)],
    )
    try:
        out = f"{machine}\n".encode()
        assert (await ws.shell("hostname")).stdout == out
        r = await ws.shell("nohup hostname")
        assert (r.exit_code, r.stdout) == (0, out)
    finally:
        await ws.close()


class Routes(Policy):
    def __init__(self, routes: dict[str, Route]) -> None:
        self.routes = routes

    def pre_command(self, ctx):
        return self.routes.get(ctx.command)


TWO_TOOLS = r"nohup find / -maxdepth 0 -exec tool_a {} \; -exec tool_b {} \;"


def _routed(routes: dict[str, Route]) -> Workspace:
    return Workspace(
        {"/": RAMVFS()},
        mode=MountMode.EXEC,
        machines={
            "a": Named("a", {"captures": ["find", "hostname"]}),
            "b": Named("b", {"captures": ["find", "hostname"]}),
        },
        policies=[Routes(routes)],
    )


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("routes", "line", "out"),
    [
        (
            {"tool_a": Route(machine="a"), "tool_b": Route(machine="b")},
            TWO_TOOLS,
            b"a\n",
        ),
        (
            {"tool_a": Route(machine="b"), "tool_b": Route(machine="b")},
            TWO_TOOLS,
            b"a\n",
        ),
        (
            {"nohup": Route(machine="a"), "hostname": Route(machine="b")},
            "nohup hostname",
            b"b\n",
        ),
        ({"nice": Route(machine="b")}, "nohup nice hostname", b"b\n"),
        ({"nohup": Route(machine="b")}, "nohup hostname", b"b\n"),
        ({}, "nohup hostname", b"a\n"),
    ],
)
async def test_a_wrapper_s_program_runs_where_its_routes_place_it(
    routes, line, out
):
    # Mirage runs the wrapper and hands its route to what it runs, where the
    # program's own route wins; a machine's find runs the -exec programs
    # itself, so their routes move nothing.
    ws = _routed(routes)
    try:
        r = await ws.shell(line)
        assert (r.exit_code, r.stdout) == (0, out)
    finally:
        await ws.close()


class NoPython(Policy):
    def pre_command(self, ctx):
        return Deny("no python") if ctx.command == "python3" else None


class NoWriter(Policy):
    def pre_command(self, ctx):
        return Deny("writes") if ctx.write else None


SPELLED = [
    "nice /usr/bin/python3 -c 1",
    "nohup /usr/bin/python3 -c 1",
    "setsid /usr/bin/python3 -c 1",
    "nice nohup /usr/bin/python3 -c 1",
    "cd /usr/bin && nice ./python3 -c 1",
    "nohup /usr/bin/env python3 -c 1",
    "ln -s /usr/bin/python3 /py && nice /py -c 1",
]

NO_PYTHON_PROFILES = {
    "default": {"commands": {"python3": {"decision": "deny", "reason": "no"}}}
}


def _explained(
    node: ShellNode | CommandExplanation,
) -> list[tuple[str, int, str]]:
    own = (
        [(node.command, node.exit_code, node.machine)]
        if isinstance(node, CommandExplanation)
        else []
    )
    return own + [e for child in node.children for e in _explained(child)]


def _spelled(**kwargs) -> Workspace:
    return Workspace(
        {"/": RAMVFS()},
        mode=MountMode.EXEC,
        machines={
            "m": {"provider": "in_process", "runtime": "monty"},
            "c": Named("c", {"captures": ["python3"]}),
            "b": Named("b", {"captures": [EXTERNAL_COMMANDS]}),
        },
        **kwargs,
    )


@pytest.mark.asyncio
@pytest.mark.parametrize("line", SPELLED)
@pytest.mark.parametrize(
    "denies", [{"policies": [NoPython()]}, {"profiles": NO_PYTHON_PROFILES}]
)
async def test_a_wrapper_refuses_a_program_spelled_by_its_path(line, denies):
    # The plain path runs /usr/bin/python3 as python3, so a deny on the
    # name holds under a wrapper however the program is spelled.
    ws = _spelled(**denies)
    try:
        bare = await ws.shell("python3 -c 1")
        r = await ws.shell(line)
        assert bare.exit_code == 126
        assert (r.exit_code, r.stderr) == (126, bare.stderr)
    finally:
        await ws.close()


@pytest.mark.asyncio
@pytest.mark.parametrize("line", SPELLED)
async def test_a_wrapper_goes_where_a_path_spelled_program_is_routed(line):
    ws = _spelled(policies=[Routes({"python3": Route(machine="c")})])
    try:
        assert (await ws.shell("/usr/bin/python3 -c 1")).stdout == b"c\n"
        r = await ws.shell(line)
        said = await ws.explain(line)
        assert (r.exit_code, r.stdout) == (0, b"c\n")
        assert "b" not in [m for _, _, m in _explained(said.node)]
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_wrapper_s_route_yields_to_its_path_spelled_program_s():
    ws = Workspace(
        {"/": RAMVFS()},
        mode=MountMode.EXEC,
        machines={
            "c": Named("c", {"captures": ["python3"]}),
            "b": Named("b", {"captures": [EXTERNAL_COMMANDS]}),
        },
        policies=[
            Routes({"nice": Route(machine="b"), "python3": Route(machine="c")})
        ],
    )
    try:
        bare = await ws.explain("nice python3 -c 1")
        said = await ws.explain("nice /usr/bin/python3 -c 1")
        ran = await ws.shell("nice /usr/bin/python3 -c 1")
        assert (ran.exit_code, ran.stdout) == (0, b"c\n")
        assert _explained(said.node)[-1] == _explained(bare.node)[-1]
        assert _explained(said.node)[-1][2] == "c"
    finally:
        await ws.close()


class NoSuch(Policy):
    def pre_command(self, ctx):
        return Deny("no") if ctx.command == "nosuch" else None


UNLISTED = [
    "/usr/bin/nosuch -c 1",
    "/bin/nosuch -c 1",
    "nice /usr/bin/nosuch -c 1",
    "timeout 1 nice -n 3 /usr/bin/nosuch -c 1",
]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "denies",
    [
        {"policies": [NoSuch()]},
        {"profiles": {"default": {"commands": {"nosuch": "deny"}}}},
    ],
)
async def test_a_path_the_view_does_not_list_is_judged_by_its_name_too(denies):
    # The machine execs a path Mirage does not list, so a deny of the
    # program's name, in code or as a rule, refuses the path under any
    # wrapper, and explain says of it what it says of the name.
    ws = _spelled(**denies)
    try:
        assert (await ws.shell("/usr/bin/other -c 1")).stdout == b"b\n"
        for line in UNLISTED:
            r = await ws.shell(line)
            assert (r.exit_code, r.stdout) == (126, b""), line
            named = line.replace("/usr/bin/", "").replace("/bin/", "")
            said = await ws.explain(line)
            assert said.exit_code == (await ws.explain(named)).exit_code
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_path_the_view_does_not_list_is_asked_by_its_name():
    ask = {"nosuch": {"decision": "ask", "reason": "nod"}}
    ws = _spelled(profiles={"default": {"commands": ask}})
    try:
        held = await ws.shell("/usr/bin/nosuch -c 1")
        assert held.exit_code == 126
        (pending,) = ws.decisions.pending()
        await ws.decisions.answer(pending.id, Outcome.ALLOW, Scope.ONCE)
        ran = await ws.shell("/usr/bin/nosuch -c 1")
        assert (ran.exit_code, ran.stdout) == (0, b"b\n")
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_path_s_name_reads_the_program_s_own_paths():
    # A bare operand is a path only by the program's grammar, so the name
    # pass reads `secret.txt` as the file `cat` opens.
    deny = {
        "cat": {"decision": "deny", "reason": "r", "paths": ["/secret.txt"]}
    }
    ws = _spelled(profiles={"default": {"commands": deny}})
    try:
        r = await ws.shell("/opt/cat secret.txt")
        assert r.exit_code != 0
        assert r.stdout == b""
        assert (await ws.shell("/opt/cat other.txt")).stdout == b"b\n"
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_path_s_name_reads_the_folder_its_program_lists_by_default():
    # `ls` with no operand lists the cwd, so the name pass judges that
    # folder as `ls` alone would.
    deny = {"ls": {"decision": "deny", "reason": "r", "paths": ["/secret"]}}
    ws = _spelled(profiles={"default": {"commands": deny}})
    try:
        await ws.shell("mkdir /secret")
        r = await ws.shell("cd /secret && /opt/ls")
        assert (r.exit_code != 0, r.stdout) == (True, b"")
        assert (await ws.shell("/opt/ls")).stdout == b"b\n"
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_path_s_name_reaches_the_tree_its_program_removes():
    # `rm -r` reaches every file under its operand, so the name pass
    # judges what lies below it as `rm` alone would.
    deny = {"rm": {"decision": "deny", "reason": "r", "paths": ["/d/k/*"]}}
    ws = _spelled(profiles={"default": {"commands": deny}})
    try:
        await ws.shell("mkdir -p /d/k && echo x > /d/k/f")
        r = await ws.shell("/opt/rm -rf /d")
        assert (r.exit_code != 0, r.stdout) == (True, b"")
        assert (await ws.shell("/opt/rm -rf /e")).stdout == b"b\n"
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_path_s_name_judges_the_target_of_a_link_it_is_handed():
    # Mirage's chmod resolves a link itself, later; the machine's never
    # reaches that, so the name pass judges the link's target.
    deny = {"chmod": {"decision": "deny", "reason": "r", "paths": ["/d/s"]}}
    ws = _spelled(profiles={"default": {"commands": deny}})
    try:
        await ws.shell("mkdir /d && echo x > /d/s && ln -s /d/s /d/l")
        r = await ws.shell("/opt/chmod 600 /d/l")
        assert (r.exit_code != 0, r.stdout) == (True, b"")
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_path_s_name_writes_as_its_program_does():
    # A coded policy sees the name pass's context as `rm` alone gives it.
    ws = _spelled(policies=[NoWriter()])
    try:
        assert (await ws.shell("/opt/rm /z")).exit_code == 126
        assert (await ws.shell("/opt/echo z")).stdout == b"b\n"
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_route_of_a_path_s_name_does_not_move_the_path():
    # The path runs where its own words place it: a route of its file's
    # name places that name, not the path.
    ws = Workspace(
        {"/": RAMVFS()},
        mode=MountMode.EXEC,
        machines={
            "a": Named("a", {"captures": [EXTERNAL_COMMANDS]}),
            "c": Named("c", {"captures": [EXTERNAL_COMMANDS]}),
        },
        policies=[Routes({"nosuch": Route(machine="c")})],
    )
    try:
        assert (await ws.shell("nosuch -c 1")).stdout == b"c\n"
        assert (await ws.shell("/opt/nosuch -c 1")).stdout == b"a\n"
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_path_s_name_grants_nothing_a_closed_tree_withholds():
    # Only a named entry speaks for a path's name: a closed tree's root
    # does not refuse a script Mirage runs line by line, and naming `ls`
    # does not admit a path that ends in it.
    closed = {"commands": {"*": "deny", "echo": "allow", "ls": "allow"}}
    ws = _spelled(profiles={"default": closed})
    try:
        await ws.shell("echo 'echo hi' > /s.sh")
        await ws.dispatch(
            "setattr", PathSpec.from_str_path("/s.sh"), mode=0o755
        )
        ran = await ws.shell("/s.sh")
        assert (ran.exit_code, ran.stdout) == (0, b"hi\n")
        assert (await ws.shell("/opt/ls")).exit_code == 126
    finally:
        await ws.close()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "line", ["/usr/bin/python3 -c 1", "nohup /usr/bin/python3 -c 1"]
)
async def test_a_path_spelled_program_is_asked_once(line):
    ws = _spelled(
        profiles={
            "default": {
                "commands": {"python3": {"decision": "ask", "reason": "nod"}}
            }
        }
    )
    try:
        held = await ws.shell(line)
        assert held.exit_code == 126
        (pending,) = ws.decisions.pending()
        await ws.decisions.answer(pending.id, Outcome.ALLOW, Scope.ONCE)
        ran = await ws.shell(line)
        assert ran.exit_code == 0
        assert ws.decisions.pending() == ()
    finally:
        await ws.close()


class GccBox(Box):
    captures = ("gcc",)


@pytest.mark.asyncio
async def test_a_wrapper_hands_its_runtime_the_program_a_path_names():
    # The plain path runs a /usr/bin program by its name, so a wrapper hands
    # its runtime the name too: a workspace link means nothing to the host.
    box = GccBox()
    ws = Workspace({"/data": RAMVFS()}, mode=MountMode.EXEC, machines=[box])
    try:
        await ws.shell("ln -s /usr/bin/gcc /data/tool")
        await ws.shell("/data/tool x.c")
        r = await ws.shell("nice /data/tool x.c")
        assert r.exit_code == 0
        assert box.ran == [["gcc", "x.c"], ["nice", "gcc", "x.c"]]
    finally:
        await ws.close()


class InProcessBox(Box):
    @property
    def machine(self) -> MachineName:
        return MachineName(IN_PROCESS, self.name)


class InProcessGccBox(InProcessBox):
    captures = ("gcc",)


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "line",
    [
        "nice gcc x.c",
        "nohup gcc x.c",
        "setsid gcc x.c",
        "nice -n 5 nohup gcc x.c",
        "nice /usr/bin/gcc x.c",
    ],
)
async def test_a_wrapper_over_an_in_process_machines_program_is_dropped(line):
    box = InProcessGccBox()
    ws = Workspace({"/data": RAMVFS()}, mode=MountMode.EXEC, machines=[box])
    try:
        r = await ws.shell(line)
        assert r.exit_code == 0
        assert box.ran == [["gcc", "x.c"]]
    finally:
        await ws.close()


class RemoteGccBox(Box):
    name = "remote"
    captures = ("gcc",)


@pytest.mark.asyncio
async def test_a_wrapper_goes_with_its_program_routed_off_an_in_process_machine():
    near, far = InProcessGccBox(), RemoteGccBox()
    ws = Workspace(
        {"/data": RAMVFS()},
        mode=MountMode.EXEC,
        machines=[near, far],
        policies=[Routes({"gcc": Route(machine="remote")})],
    )
    try:
        r = await ws.shell("nohup gcc x.c")
        assert r.exit_code == 0
        assert (near.ran, far.ran) == ([], [["nohup", "gcc", "x.c"]])
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_wrapper_over_an_in_process_external_program_is_dropped():
    box = InProcessBox()
    ws = Workspace({"/data": RAMVFS()}, mode=MountMode.EXEC, machines=[box])
    try:
        r = await ws.shell("nohup native-tool a")
        assert r.exit_code == 0
        assert box.ran == [["native-tool", "a"]]
    finally:
        await ws.close()


class DashBox(Box):
    captures = ("--help",)


@pytest.mark.asyncio
async def test_a_wrapper_keeps_the_path_of_a_program_named_like_an_option():
    box = DashBox()
    ws = Workspace({"/data": RAMVFS()}, mode=MountMode.EXEC, machines=[box])
    try:
        r = await ws.shell("nice /usr/bin/--help")
        assert r.exit_code == 0
        assert box.ran == [["nice", "--", "--help"]]
    finally:
        await ws.close()


class OtherBox(Box):
    name = "other"
    captures = ("hostname",)


class HostnameTo(Policy):
    def __init__(self, runtime: str) -> None:
        self.runtime = runtime

    def pre_command(self, ctx):
        return Route(self.runtime) if ctx.command == "hostname" else None


@pytest.mark.asyncio
async def test_a_routed_wrapper_reaches_the_runtime_with_its_words():
    box, other = Box(), OtherBox()
    ws = Workspace(
        {"/data": RAMVFS()},
        mode=MountMode.EXEC,
        machines=[box, other],
        policies=[HostnameTo("other")],
    )
    try:
        r = await ws.shell("nohup nice -n 5 hostname -s")
        assert r.exit_code == 0
        assert other.ran == [["nohup", "nice", "-n", "5", "hostname", "-s"]]
        assert box.ran == []
    finally:
        await ws.close()


class PythonOnMonty(Policy):
    def pre_command(self, ctx):
        return Route("monty") if ctx.command == "python3" else None


@pytest.mark.asyncio
async def test_a_route_into_mirage_runs_the_wrapper_s_program_there():
    box = Box()
    ws = Workspace(
        {"/data": RAMVFS()},
        mode=MountMode.EXEC,
        machines=[box, MontyRuntime()],
        policies=[PythonOnMonty()],
    )
    try:
        r = await ws.shell("nohup python3 -c 'print(1)'")
        assert (r.exit_code, r.stdout) == (0, b"1\n")
        assert box.ran == []
    finally:
        await ws.close()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("profile", "refused"),
    [
        ({"commands": {"*": "deny", "echo": "allow"}}, True),
        ({"commands": {"rm": {"decision": "deny", "reason": "r"}}}, False),
        ({}, False),
    ],
)
async def test_an_absent_path_goes_to_the_external_runtime(profile, refused):
    box = Box()
    ws = Workspace({"/data": RAMVFS()}, mode=MountMode.EXEC, machines=[box])
    try:
        ws.create_session("s", profile=profile)
        r = await ws.shell("/opt/tool a", session_id="s")
        if refused:
            assert (r.exit_code, r.stderr) == (
                126,
                b"/opt/tool: Permission denied\n",
            )
            assert box.ran == []
        else:
            assert r.exit_code == 0
            assert box.ran == [["/opt/tool", "a"]]
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_path_mirage_holds_runs_in_mirage():
    box = Box()
    ws = Workspace({"/data": RAMVFS()}, mode=MountMode.EXEC, machines=[box])
    try:
        await ws.shell("echo 'echo hi' > /data/s.sh; chmod +x /data/s.sh")
        r = await ws.shell("/data/s.sh")
        assert (r.exit_code, r.stdout) == (0, b"hi\n")
        assert box.ran == []
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_relative_path_stays_the_shell_s_to_answer():
    box = Box()
    ws = Workspace({"/data": RAMVFS()}, mode=MountMode.EXEC, machines=[box])
    try:
        r = await ws.shell("./tool a")
        assert r.exit_code == 127
        assert box.ran == []
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_an_absent_path_is_the_shell_s_without_an_external_runtime():
    ws = Workspace({"/data": RAMVFS()}, mode=MountMode.EXEC, machines=[])
    try:
        r = await ws.shell("/opt/tool a")
        assert r.exit_code == 127
        assert b"No such file or directory" in r.stderr
    finally:
        await ws.close()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "line, stdout",
    [
        ("timeout() { echo fn; }; timeout 1 echo x", b"fn\n"),
        ("env() { echo fn; }; env true", b"fn\n"),
        ("sleep() { echo fn; }; sleep 5", b"fn\n"),
        ("echo() { builtin echo fn:$1; }; echo hi", b"fn:hi\n"),
        ("ps() { echo fn; }; ps", b"fn\n"),
        ("ln() { echo fn; }; ln -s a b", b"fn\n"),
        ("chmod() { echo fn; }; chmod 644 x", b"fn\n"),
        ("timeout() { echo fn; }; timeout --help", b"fn\n"),
        ("timeout() { echo fn; }; command timeout 1 echo x", b"x\n"),
        ("sleep() { echo fn; }; timeout 1 sleep 0", b""),
        (
            "echo x > /data/f; chmod() { echo fn; }; "
            "timeout 1 chmod 600 /data/f; stat -c %a /data/f",
            b"600\n",
        ),
        (
            "echo x > /data/f; cat() { echo fn; }; xargs cat <<< /data/f",
            b"x\n",
        ),
        ("cd() { echo fn; }; cd /data; pwd", b"/data\n"),
    ],
)
async def test_a_function_shadows_a_builtin_that_is_a_program(line, stdout):
    r = await _ws().shell(line)
    assert (await materialize(r.stdout), r.exit_code) == (stdout, 0)


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "function, line",
    [
        ("timeout", "timeout 1 rm /data/f"),
        ("env", "env rm /data/f"),
        ("xargs", "echo /data/f | xargs rm"),
        ("sh", "sh -c 'rm /data/f'"),
    ],
)
async def test_a_function_runs_no_words_the_builtin_would_have_run(
    function, line
):
    ws = _ws()
    ws.create_session("s")
    await ws.shell(f"echo x > /data/f; {function}() {{ :; }}", session_id="s")
    ws.get_session("s").commands = trees(
        {"rm": {"decision": "deny", "reason": "no rm"}}
    )
    r = await ws.shell(line, session_id="s")
    assert r.exit_code == 0
    refused = await ws.shell("command timeout 1 rm /data/f", session_id="s")
    assert refused.exit_code == 126


@pytest.mark.asyncio
async def test_a_program_reads_no_pipe_a_program_on_another_machine_writes():
    a = FakeFiles(programs=("gen",))
    b = FakeFiles(programs=("sink",))
    ws = two(a, b)
    done = await ws.shell("gen | sink")
    assert done.exit_code == 126
    assert await done.stderr_str() == "sink: Permission denied\n"
    assert done.decision is not None
    assert done.decision.reason == (
        "machine a's bytes do not go to machine b: copy them through a store"
    )
    assert b.ran == []
    assert (await ws.shell("gen | wc -l")).exit_code == 0
    await ws.close()


@pytest.mark.asyncio
async def test_a_pipe_between_programs_the_config_pins_to_two_machines_streams():
    a = FakeFiles(programs=("gen",))
    b = FakeFiles(programs=("sink",))
    first = ScriptedMachine("a", a.answer)
    first.config = replace(first.config, captures=("gen",))
    second = ScriptedMachine("b", b.answer)
    second.config = replace(second.config, captures=("sink",))
    ws = Workspace(
        {}, mode=MountMode.WRITE, machines={"a": first, "b": second}
    )
    done = await ws.shell("gen | sink")
    assert done.exit_code == 0
    assert await done.stdout_str() == "ran\n"
    assert (a.ran, b.ran) == (["gen"], ["sink"])
    await ws.close()


class RoutesSink(Policy):
    """Routes ``sink`` to machine ``b``."""

    def pre_command(self, ctx):
        return Route(machine="b") if ctx.command == "sink" else None


@pytest.mark.asyncio
async def test_the_pipe_check_judges_the_input_and_machine_a_reader_ends_with():
    a = FakeFiles(programs=("gen", "both"))
    b = FakeFiles({"/srv/b/sink": b"#!/bin/sh\n"}, programs=("sink", "both"))
    ws = two(
        a,
        b,
        mounts={"/srv/b": "@b", "/ram": RAMVFS()},
        policies=[RoutesSink()],
    )
    assert (await ws.shell("echo in > /ram/input")).exit_code == 0
    assert (await ws.shell("gen | sink < /ram/input")).exit_code == 0
    path = await ws.shell("gen | /srv/b/sink")
    assert path.exit_code == 126
    assert await path.stderr_str() == "/srv/b/sink: Permission denied\n"
    routed = await ws.shell("gen | sink")
    assert routed.exit_code == 126
    assert await routed.stderr_str() == "sink: Permission denied\n"
    assert b.ran == ["sink"]
    await ws.close()


@pytest.mark.asyncio
async def test_a_handed_reader_s_redirect_lands_on_its_writer_s_machine():
    a = FakeFiles(programs=("uname",))
    b = FakeFiles(programs=("gen", "uname"))
    b.dirs.add("/srv/b")
    ws = two(a, b, mounts={"/srv/b": "@b"})
    done = await ws.shell("gen | uname -s > /srv/b/out")
    assert (done.exit_code, await done.stderr_str()) == (0, "")
    assert (a.ran, b.ran) == ([], ["gen", "uname -s"])
    assert b.files["/srv/b/out"] == b"ran\n"
    await ws.close()


def _staged_landings(ws: Workspace) -> list[tuple[list[str], bool]]:
    """Each landing of a command's stage, as the files it held and
    whether the store already had any of them when it began."""
    landings: list[tuple[list[str], bool]] = []
    write_out = ws._registry.write_out

    async def noted(stage, caller):  # type: ignore[no-untyped-def]
        held = [f.path.virtual for f in stage.files()]
        early = [await ws.vfs.exists(virtual) for virtual in held]
        landings.append((held, any(early)))
        await write_out(stage, caller)

    ws._registry.write_out = noted  # type: ignore[method-assign]
    return landings


@pytest.mark.asyncio
async def test_a_command_on_a_staged_mount_lands_its_writes_once_it_ends():
    ws = Workspace({"/data": RAMVFS()}, mode=MountMode.WRITE, write="staged")
    landings = _staged_landings(ws)
    try:
        await ws.shell("mkdir /data/src && touch /data/src/a /data/src/b")
        landings.clear()
        done = await ws.shell("cp -r /data/src /data/dst")
        assert done.exit_code == 0
        held = [h for h, _ in landings if h]
        assert held == [["/data/dst/a", "/data/dst/b"]]
        assert not any(early for _, early in landings)
        assert sorted(await ws.vfs.readdir("/data/dst")) == [
            "/data/dst/a",
            "/data/dst/b",
        ]
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_command_reads_back_what_it_holds_while_it_runs():
    # One Monty script is one command: it reads and lists its own write
    # before the write lands, and the store first has the file when the
    # command's one landing begins.
    ws = Workspace(
        {"/data": RAMVFS()},
        mode=MountMode.EXEC,
        write="staged",
        machines=[MontyRuntime()],
    )
    landings = _staged_landings(ws)
    script = (
        "import os\n"
        "open('/data/n.txt', 'w').write('mine')\n"
        "print(open('/data/n.txt').read(), os.listdir('/data'))\n"
    )
    try:
        await ws.vfs.write("/data/gen.py", script.encode())
        done = await ws.shell("python3 /data/gen.py")
        assert (done.exit_code, await done.stdout_str()) == (
            0,
            "mine ['gen.py', 'n.txt']\n",
        )
        assert [(h, early) for h, early in landings if h] == [
            (["/data/n.txt"], False)
        ]
        assert await ws.vfs.read("/data/n.txt") == b"mine"
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_each_command_in_a_loop_is_a_unit_of_its_own():
    ws = Workspace({"/data": RAMVFS()}, mode=MountMode.WRITE, write="staged")
    landings = _staged_landings(ws)
    try:
        done = await ws.shell(
            "for i in 1 2; do printf $i | tee /data/$i > /dev/null; done"
        )
        assert done.exit_code == 0
        assert [h for h, _ in landings if h] == [["/data/1"], ["/data/2"]]
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_command_s_redirects_are_held_with_it():
    # The redirect is part of its command: the file it writes lands when
    # the command does, in the same landing as the command's own writes.
    ws = Workspace({"/data": RAMVFS()}, mode=MountMode.WRITE, write="staged")
    landings = _staged_landings(ws)
    try:
        done = await ws.shell("echo hi | tee /data/t > /data/r")
        assert done.exit_code == 0
        assert [sorted(h) for h, _ in landings if h] == [
            ["/data/r", "/data/t"]
        ]
        assert not any(early for _, early in landings)
        assert await ws.vfs.read("/data/r") == b"hi\n"
    finally:
        await ws.close()


async def _output() -> AsyncIterator[bytes]:
    yield b"a"
    yield b"b"


@pytest.mark.asyncio
@pytest.mark.parametrize("steady", [False, True], ids=["plain", "steady"])
@pytest.mark.parametrize("cancelled", [True, False], ids=["cancel", "stop"])
async def test_a_reader_cancelled_while_output_waits_lands_nothing(
    cancelled, steady
):
    # A reader that stops early lands what the command held; one cancelled
    # while the output waits closes it too, and lands nothing, also when a
    # steady stream's close runs in a task of its own.
    ws = Workspace({"/data": RAMVFS()}, mode=MountMode.WRITE, write="staged")
    stage = ws._registry.open_stage()
    assert stage is not None
    unit = current_caller().changed({"stage": stage})
    try:
        await ws._dispatcher.dispatch(
            "write", PathSpec.from_str_path("/data/a"), caller=unit, data=b"x"
        )
        made = _output()
        output = OutputStream(
            made, partial(close_quietly, made), steady=steady
        )
        drained, _, _ = await _landed(
            ws._registry,
            stage,
            unit,
            (output, IOResult(), ExecutionNode(command="x")),
        )

        async def reader() -> None:
            assert await anext(drained) == b"a"
            try:
                if cancelled:
                    await asyncio.Event().wait()
            finally:
                await drained.aclose()

        task = asyncio.ensure_future(reader())
        await asyncio.sleep(0)
        if cancelled:
            task.cancel()
            with pytest.raises(asyncio.CancelledError):
                await task
        else:
            await task
        assert await ws.vfs.exists("/data/a") is not cancelled
        assert not stage
    finally:
        await ws.close()
