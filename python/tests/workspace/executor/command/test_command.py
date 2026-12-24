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

from functools import partial

import pytest

from mirage.accessor.base import NOOPAccessor
from mirage.cache.file.config import CacheConfig
from mirage.commands.cli.types import CLI, CLIHandler
from mirage.commands.config import command
from mirage.commands.spec import SPECS, Argument, CommandSpec
from mirage.io.types import IOResult, materialize
from mirage.runtime.types import RouteDecision
from mirage.runtime.workspace import WorkspaceRuntime
from mirage.types import MountMode, PathSpec
from mirage.vfs.ram import RAMVFS
from mirage.workspace import Workspace
from mirage.workspace.evaluation import EvaluationContext
from mirage.workspace.executor.command.command import handle_command
from mirage.workspace.executor.command.resolved import (
    MountTarget,
    ResolvedCommand,
)
from mirage.workspace.executor.deps import ExecuteNodeDeps
from mirage.workspace.expand.argv import Argv
from mirage.workspace.lookup.lookup import CliTarget
from mirage.workspace.lookup.types import Consumer, FunctionTarget
from mirage.workspace.node.execute_node import execute_node
from mirage.workspace.session import SessionState
from mirage.workspace.tools.types import CLIInstall


async def _handle_bound(command, session):
    ws = Workspace({"/": RAMVFS()})
    try:
        deps = ExecuteNodeDeps(
            ws.dispatch, ws.registry, ws.namespace, ws.job_table, ws.shell
        )
        stdout, io, node = await handle_command(
            deps,
            partial(execute_node, deps),
            command,
            EvaluationContext(session),
        )
        return await materialize(stdout), io.exit_code, node
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_empty_argv_has_an_empty_successful_record():
    command = ResolvedCommand(Argv("", (), ()), Consumer.UNKNOWN)
    out, status, node = await _handle_bound(command, SessionState("test"))
    assert (out, status, node.command, node.exit_code) == (b"", 0, "", 0)


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "starts, recorded, count",
    [
        (["/other"], ["/other"], 1),
        (["/base"], [], 2),
        (["/base", "/other"], ["/base", "/other"], 3),
    ],
)
async def test_find_record_settles_after_the_last_batch(
    starts, recorded, count
):
    ws = Workspace(
        {"/base": RAMVFS(), "/base/inner": RAMVFS(), "/other": RAMVFS()}
    )
    try:
        deps = ExecuteNodeDeps(
            ws.dispatch, ws.registry, ws.namespace, ws.job_table, ws.shell
        )
        context = EvaluationContext(SessionState("test"))
        context.frame.routing = RouteDecision(fallback=WorkspaceRuntime())
        paths = tuple(PathSpec.from_str_path(name) for name in starts)
        expr = ("-printf", r"\q", "-exec", "/base/missing", "{}", "+")
        argv = Argv("find", (*starts, *expr), (*paths, *expr))
        stdout, io, node = await handle_command(
            deps,
            partial(execute_node, deps),
            ResolvedCommand(argv, MountTarget()),
            context,
        )
        warning = b"find: warning: unrecognized escape `\\q'\n"
        assert (node.exit_code, node.stderr) == (0, warning)
        assert await materialize(stdout) == b"\\q" * count
        assert node.exit_code == io.exit_code == 1
        failure = b"find: '/base/missing': No such file or directory\n"
        assert node.stderr == io.stderr == warning + failure
        assert [p.virtual for p in node.paths] == recorded
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_function_executes_its_bound_body():
    session = SessionState("test")
    session.functions["f"] = "f() { echo later; }"
    command = ResolvedCommand(
        Argv("f", ("arg",), ("arg",)),
        FunctionTarget('f() { echo bound "$1"; }', None),
    )
    out, status, node = await _handle_bound(command, session)
    assert (out, status, node.exit_code) == (b"bound arg\n", 0, 0)


@pytest.mark.asyncio
async def test_cli_executes_its_bound_installation():
    async def run(accessor, paths, texts, ctx):
        return b"selected", IOResult()

    cli = CLI(
        spec=CommandSpec(name="tool", subcommands=(CommandSpec(name="run"),)),
        handlers={"run": CLIHandler(run)},
    )
    command = ResolvedCommand(
        Argv("tool", ("run",), ("run",)), CliTarget(CLIInstall("tool", cli))
    )
    out, status, node = await _handle_bound(command, SessionState("test"))
    assert (out, status, node.exit_code) == (b"selected", 0, 0)


@pytest.mark.asyncio
async def test_fallback_tree_reads_and_help_do_not_select_a_write_target():
    calls = []

    async def peek(accessor, paths, texts, ctx):
        calls.append("peek")
        return b"peek\n", IOResult()

    async def stamp(accessor, paths, texts, ctx):
        calls.append("stamp")
        return b"stamp\n", IOResult()

    tree = CLI(
        spec=CommandSpec(
            name="tool",
            subcommands=(CommandSpec(name="peek"), CommandSpec(name="stamp")),
        ),
        handlers={
            "peek": CLIHandler(peek),
            "stamp": CLIHandler(stamp, write=True),
        },
    )
    ws = Workspace(
        {
            "/longer": (RAMVFS(), MountMode.WRITE),
            "/b": (RAMVFS(), MountMode.WRITE),
        }
    )
    for prefix in ("/longer", "/b"):
        ws.mount(prefix).register_commands([tree])
    read = await ws.shell("tool peek")
    assert (read.exit_code, read.stdout) == (0, b"peek\n")
    help_result = await ws.shell("tool stamp --help")
    assert help_result.exit_code == 0
    assert b"usage: tool stamp" in help_result.stdout
    write = await ws.shell("tool stamp")
    assert write.exit_code == 1
    assert b"ambiguous, registered on 2 writable mounts" in write.stderr
    assert calls == ["peek"]
    selected = await ws.shell("cd /b && tool stamp")
    assert (selected.exit_code, selected.stdout) == (0, b"stamp\n")
    assert calls == ["peek", "stamp"]


@pytest.mark.asyncio
@pytest.mark.parametrize("tree_first", [False, True])
async def test_fallback_executes_the_selected_registration_shape(tree_first):
    calls = []

    @command(
        "tool",
        vfs="ram",
        spec=CommandSpec(arguments=(Argument("args", nargs="*"),)),
        write=tree_first,
    )
    async def flat(accessor, paths, texts, ctx):
        calls.append("flat")
        return b"flat\n", IOResult()

    async def send(accessor, paths, texts, ctx):
        calls.append("tree")
        return b"tree\n", IOResult()

    tree = CLI(
        spec=CommandSpec(name="tool", subcommands=(CommandSpec(name="send"),)),
        handlers={"send": CLIHandler(send, write=not tree_first)},
    )
    ws = Workspace(
        {
            "/longer": (RAMVFS(), MountMode.WRITE),
            "/b": (RAMVFS(), MountMode.WRITE),
        }
    )
    ws.mount("/longer").register_commands([tree if tree_first else flat])
    ws.mount("/b").register_commands([flat if tree_first else tree])
    result = await ws.shell("tool send")
    expected = "flat" if tree_first else "tree"
    assert result.exit_code == 0
    assert result.stdout == f"{expected}\n".encode()
    assert calls == [expected]


@pytest.mark.asyncio
@pytest.mark.parametrize("write", [False, True])
async def test_fallback_selects_the_tree_that_recognizes_the_verb(write):
    calls = []

    async def peek(accessor, paths, texts, ctx):
        calls.append("peek")
        return b"peek\n", IOResult()

    async def send(accessor, paths, texts, ctx):
        calls.append("send")
        return b"send\n", IOResult()

    ws = Workspace({"/longer": RAMVFS(), "/b": RAMVFS()}, mode=MountMode.WRITE)
    try:
        for prefix, verb, handler in (
            ("/longer", "peek", peek),
            ("/b", "send", send),
        ):
            ws.mount(prefix).register_commands(
                [
                    CLI(
                        spec=CommandSpec(
                            name="tool", subcommands=(CommandSpec(name=verb),)
                        ),
                        handlers={verb: CLIHandler(handler, write=write)},
                    )
                ]
            )
        result = await ws.shell("tool send")
        assert (result.exit_code, result.stdout, result.stderr or b"") == (
            0,
            b"send\n",
            b"",
        )
        assert calls == ["send"]
    finally:
        await ws.close()


@pytest.mark.asyncio
@pytest.mark.parametrize("flat_write", [False, True])
async def test_named_tree_grammar_precedes_fallback_flat_path_inference(
    flat_write,
):
    calls = []

    @command(
        "tool",
        vfs="ram",
        spec=CommandSpec(
            arguments=(Argument("paths", type="path", nargs="*"),)
        ),
        write=flat_write,
    )
    async def flat(accessor, paths, texts, ctx):
        calls.append("flat")
        return b"flat\n", IOResult()

    async def send(accessor, paths, texts, ctx):
        calls.append("tree")
        return b"tree\n", IOResult()

    tree = CLI(
        spec=CommandSpec(
            name="tool",
            arguments=(Argument("--account"),),
            subcommands=(CommandSpec(name="send"),),
        ),
        handlers={"send": CLIHandler(send, write=True)},
    )
    ws = Workspace({"/longer": RAMVFS(), "/b": RAMVFS()}, mode=MountMode.WRITE)
    ws.mount("/longer").register_commands([flat])
    ws.mount("/b").register_commands([tree])
    try:
        for line in ("tool send", "tool --account /longer send"):
            result = await ws.shell(line)
            if flat_write:
                assert result.exit_code == 1
                assert result.stderr == (
                    b"tool: ambiguous, registered on 2 writable mounts:\n"
                    b"  /longer\n  /b\n"
                    b"cd into the target mount to disambiguate.\n"
                )
                assert calls == []
            else:
                assert (result.exit_code, result.stdout) == (0, b"tree\n")
        for line, output in (
            ("tool /longer/item", b"flat\n"),
            ("cd /longer && tool send", b"flat\n"),
        ):
            result = await ws.shell(line)
            assert (result.exit_code, result.stdout, result.stderr or b"") == (
                0,
                output,
                b"",
            )
        assert calls == (
            ["flat", "flat"] if flat_write else ["tree"] * 2 + ["flat"] * 2
        )
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_the_empty_name_routes_nowhere():
    # Its `virtual` is the working directory, here the root mount, which
    # used to make the line span mounts it never names.
    ws = Workspace(
        {"/data": (RAMVFS(), MountMode.WRITE)}, mode=MountMode.WRITE
    )
    await ws.shell("echo a > /data/a.txt")
    r = await ws.shell("cd / && cat '' /data/a.txt")
    assert r.exit_code == 1
    assert r.stdout == b"a\n"
    assert r.stderr == b"cat: '': No such file or directory\n"


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "line,err",
    [
        ("cmp -s", "cmp: missing operand after '-s'\n"),
        ("cmp -n 5 --", "cmp: missing operand after '--'\n"),
        ("diff -u", "diff: missing operand after '-u'\n"),
        ("cd /data && join a.txt -t ,", "join: missing operand after ','\n"),
    ],
)
async def test_a_handler_sees_the_words_the_line_spelled(line, err):
    # The words after the command name reach the handler as typed, which
    # is where GNU's `missing operand after '<word>'` reads its word.
    ws = Workspace(
        {"/data": (RAMVFS(), MountMode.WRITE)}, mode=MountMode.WRITE
    )
    await ws.shell("echo a > /data/a.txt")
    r = await ws.shell(line)
    assert (r.stderr or b"").decode().startswith(err)


# jq's --rawfile/--slurpfile are read and curl's -o/-D written through
# the dispatcher, so a file on another mount, or a process substitution
# under /dev, is no cross-mount line (DISPATCH_FLAG_KEYS). Positional
# operands still route.
@pytest.mark.asyncio
@pytest.mark.parametrize(
    "line,out",
    [
        (
            "jq -c -n --slurpfile t /work/t.json "
            "--slurpfile f <(echo '{\"x\":1}') '[$t, $f]'",
            b'[[{"a":1}],[{"x":1}]]\n',
        ),
        (
            "jq -c --slurpfile t /work/t.json '[., $t]' /data/d.json",
            b'[{"b":2},[{"a":1}]]\n',
        ),
        ("cd /work && jq -c -n --rawfile r /data/r.txt '$r'", b'"raw\\n"\n'),
    ],
)
async def test_dispatch_options_route_nothing(line, out):
    ws = Workspace(
        {
            "/data": (RAMVFS(), MountMode.WRITE),
            "/work": (RAMVFS(), MountMode.WRITE),
        },
        mode=MountMode.WRITE,
    )
    await ws.shell(
        "echo '{\"a\":1}' > /work/t.json; "
        "echo '{\"b\":2}' > /data/d.json; echo raw > /data/r.txt"
    )
    r = await ws.shell(line)
    assert (r.exit_code, r.stdout, r.stderr or b"") == (0, out, b"")


@pytest.mark.asyncio
async def test_a_cross_mount_sed_in_place_keeps_both_edited_files_cached():
    # The run_sed relay is its own write path, apart from run_dispatch: it
    # claims each -i file, and the line keeps the edited bytes on both
    # mounts, which then serve a cat after the backend changes.
    left, right = RAMVFS(), RAMVFS()
    left.caches_reads = right.caches_reads = True
    left.load_state({"files": {"/f": b"a1\n"}})
    right.load_state({"files": {"/g": b"a2\n"}})
    ws = Workspace(
        {"/a": left, "/b": right}, mode=MountMode.WRITE, cache=CacheConfig()
    )
    try:
        result = await ws.shell("sed -i s/a/b/ /a/f /b/g")
        assert result.exit_code == 0
        assert await ws.cache.get("/a/f") == b"b1\n"
        assert await ws.cache.get("/b/g") == b"b2\n"
        left.load_state({"files": {"/f": b"changed\n"}})
        again = await ws.shell("cat /a/f")
        assert await again.materialize_stdout() == b"b1\n"
    finally:
        await ws.close()


# A session that may run egrep runs it, though egrep runs grep.
@pytest.mark.asyncio
async def test_an_allowed_wrapper_runs_without_the_program_it_names():
    ws = Workspace(
        {"/data": (RAMVFS(), MountMode.WRITE)}, mode=MountMode.WRITE
    )
    await ws.shell("printf 'a|b\\nx\\n' > /data/e.txt")
    ws.create_session(
        "narrow", profile={"commands": {"*": "deny", "egrep": "allow"}}
    )
    io = await ws.shell("egrep 'a|x' /data/e.txt", session_id="narrow")
    assert (io.exit_code, io.stdout) == (0, b"a|b\nx\n")
    io = await ws.shell("grep x /data/e.txt", session_id="narrow")
    assert (io.exit_code, io.stderr) == (126, b"grep: Permission denied\n")


@command("egrep", vfs="ram", spec=SPECS["grep"])
async def _own_egrep(accessor=NOOPAccessor(), paths=None, *texts, **_extra):
    return b"own egrep\n", IOResult()


# A mount that registers its own egrep runs it; the wrapper is only the
# fallback for a name no mount registers.
@pytest.mark.asyncio
async def test_a_mounts_own_egrep_runs_ahead_of_the_wrapper():
    ws = Workspace(
        {"/data": (RAMVFS(), MountMode.WRITE)}, mode=MountMode.WRITE
    )
    try:
        ws.mount("/data").register_commands([_own_egrep])
        await ws.shell("echo x > /data/e.txt")
        io = await ws.shell("egrep x /data/e.txt")
        assert (io.exit_code, io.stdout) == (0, b"own egrep\n")
        io = await ws.shell("fgrep x /data/e.txt")
        assert (io.exit_code, io.stdout) == (0, b"x\n")
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_fgrep_composes_recursive_targets_on_visible_mounts():
    ws = Workspace(
        {"/scratch": RAMVFS(), "/vault": RAMVFS()}, mode=MountMode.WRITE
    )
    try:
        await ws.shell(
            "printf 'x.y\\n' > /scratch/secret.txt; "
            "printf 'xay\\n' > /scratch/wild.txt; "
            "printf 'x.y\\n' > /vault/match.txt"
        )
        ws.create_session(
            "filtered", profile={"paths": {"hide": ["/scratch/secret.txt"]}}
        )
        result = await ws.shell(
            "fgrep -rl x.y /scratch /vault", session_id="filtered"
        )
        assert (result.exit_code, result.stdout, result.stderr or b"") == (
            0,
            b"/vault/match.txt\n",
            b"",
        )
    finally:
        await ws.close()


# egrep -r walks as grep -r does, so a child mount's rule on egrep speaks
# on the ancestor operand.
@pytest.mark.asyncio
async def test_a_recursive_wrapper_meets_a_child_mounts_rule():
    ws = Workspace(
        {
            "/scratch/": (RAMVFS(), MountMode.WRITE),
            "/scratch/child/": (RAMVFS(), MountMode.WRITE),
        },
        mode=MountMode.WRITE,
        profiles={
            "default": {
                "mounts": {
                    "/scratch/child": {
                        "commands": {
                            "egrep": {"decision": "deny", "reason": "boxed"}
                        }
                    }
                }
            }
        },
    )
    try:
        await ws.shell("echo x > /scratch/a && echo x > /scratch/child/c")
        io = await ws.shell("egrep -r x /scratch")
        assert (io.exit_code, io.stdout, io.stderr) == (
            126,
            b"",
            b"egrep: Permission denied\n",
        )
    finally:
        await ws.close()


# The whole-line gate reads fgrep's words with grep's spec, so its pattern
# is no path, while a file operand still is.
@pytest.mark.asyncio
async def test_a_wrappers_pattern_is_no_path_to_a_path_rule():
    ws = Workspace(
        {
            "/private/": (RAMVFS(), MountMode.WRITE),
            "/public/": (RAMVFS(), MountMode.WRITE),
        },
        mode=MountMode.WRITE,
        profiles={
            "default": {
                "commands": {
                    "fgrep": {
                        "decision": "deny",
                        "reason": "sealed",
                        "paths": ["/private/*"],
                    }
                }
            }
        },
    )
    try:
        await ws.shell(
            "echo /private/token > /public/log && echo s > /private/token"
        )
        io = await ws.shell("fgrep '/private/token' /public/log; echo done")
        assert (io.exit_code, io.stdout) == (0, b"/private/token\ndone\n")
        io = await ws.shell("fgrep s /private/token; echo done")
        assert (io.exit_code, io.stdout, io.stderr) == (
            1,
            b"",
            b"fgrep: /private/token: Permission denied\n",
        )
    finally:
        await ws.close()
