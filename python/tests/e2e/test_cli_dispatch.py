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

import os
from dataclasses import dataclass
from pathlib import Path

import pytest
from pydantic import BaseModel

from mirage import CLI, Context, Workspace
from mirage.accessor.base import NOOPAccessor
from mirage.commands.cli.specs import register_cli_spec, unregister_cli_spec
from mirage.commands.cli.types import CLIHandler
from mirage.commands.spec.types import Argument, CommandSpec, WordKind
from mirage.config import load_config
from mirage.io import IOResult
from mirage.io.types import Rows, materialize
from mirage.policy import Deny, Policy, RouteContext
from mirage.policy.match import Outcome
from mirage.runtime.js.quickjs import QUICKJS_HOME_ENV
from mirage.runtime.python.monty import MontyRuntime
from mirage.runtime.types import ScriptSource
from mirage.types import MountMode, PathSpec
from mirage.vfs.call import vfs_call
from mirage.vfs.ram import RAMVFS
from mirage.vfs.types import Effect


class TokenConfig(BaseModel):
    token: str


async def send(accessor: NOOPAccessor, paths, texts, ctx: Context):
    body = " ".join(texts)
    to = ctx.flags.get("to")
    token = accessor.config.token
    return f"sent[{token}] to={to}: {body}\n".encode(), IOResult()


def make_tree() -> CLI:
    return CLI(
        spec=CommandSpec(
            name="slackish",
            subcommands=(
                CommandSpec(
                    name="message",
                    subcommands=(
                        CommandSpec(
                            name="send",
                            arguments=(
                                Argument("-t", "--to", required=True),
                                Argument("texts", nargs="*", metavar=""),
                            ),
                        ),
                    ),
                ),
            ),
        ),
        handlers={"message send": CLIHandler(fn=send, write=True)},
        config_model=TokenConfig,
    )


@pytest.fixture
def ws():
    workspace = Workspace(
        {"/data": (RAMVFS(), MountMode.WRITE)},
        mode=MountMode.WRITE,
        machines=[MontyRuntime()],
    )
    yield workspace


async def run(ws, line):
    io = await ws.shell(line)
    out = await materialize(io.stdout) if io.stdout else b""
    err = await materialize(io.stderr) if io.stderr else b""
    return io.exit_code, out, err


@pytest.mark.asyncio
async def test_two_accounts_dispatch_by_installed_name(ws):
    tree = make_tree()
    ws.register_cli("slackish", tree, {"token": "eng"})
    ws.register_cli("slackish-sup", tree, {"token": "sup"})
    code, out, _ = await run(ws, "slackish message send -t '#e' hi")
    assert (code, out) == (0, b"sent[eng] to=#e: hi\n")
    code, out, _ = await run(ws, "slackish-sup message send -t '#s' yo")
    assert (code, out) == (0, b"sent[sup] to=#s: yo\n")


@pytest.mark.asyncio
async def test_renamed_install_attributes_to_its_own_head(ws):
    ws.register_cli("sl", make_tree(), {"token": "t"})
    code, _, err = await run(ws, "sl bogus")
    assert code == 1
    assert err == b"sl: 'bogus' is not a sl command. See 'sl --help'.\n"
    code, out, _ = await run(ws, "sl message send --help")
    assert code == 0
    assert out.startswith(b"usage: sl message send ")


@pytest.mark.asyncio
async def test_command_tiers_key_on_the_installed_name():
    # Two installs of one spec are two subjects: allow installs one head
    # word and not the other, deny and ask rules name one install and
    # leave its twin alone, and a grant runs the line under the granted
    # install's own config.
    ws = Workspace(
        {"/data": (RAMVFS(), MountMode.WRITE)},
        mode=MountMode.WRITE,
        profiles={
            "crew": {
                "commands": {
                    "*": "deny",
                    "h1": {
                        "*": "allow",
                        "message": {
                            "send": {
                                "decision": "ask",
                                "reason": "outbound needs a nod",
                            }
                        },
                    },
                    "h2": {
                        "*": "allow",
                        "message": {
                            "send": {
                                "decision": "deny",
                                "reason": "beta is read-only",
                            }
                        },
                    },
                    "type": "allow",
                }
            },
            "solo": {
                "commands": {"*": "deny", "h1": "allow", "type": "allow"}
            },
        },
    )
    tree = make_tree()
    ws.register_cli("h1", tree, {"token": "one"})
    ws.register_cli("h2", tree, {"token": "two"})
    ws.create_session("c", profile="crew")
    ws.create_session("s", profile="solo")
    try:
        io = await ws.shell("h2 message send -t x hi", session_id="c")
        err = await materialize(io.stderr) if io.stderr else b""
        assert io.exit_code == 126
        assert err == b"h2: Permission denied\n"
        assert io.decision is not None
        assert io.decision.reason == "beta is read-only"
        io = await ws.shell("h1 message send -t x hi", session_id="c")
        err = await materialize(io.stderr) if io.stderr else b""
        assert io.exit_code == 126
        assert err == b"h1: Permission denied\n"
        assert io.decision is not None and io.decision.kind == "pending"
        assert io.decision.reason.startswith("outbound needs a nod")
        (request,) = ws.decisions.pending()
        assert request.command == "h1"
        await ws.decisions.answer(request.id, Outcome.ALLOW)
        io = await ws.shell("h1 message send -t x hi", session_id="c")
        out = await materialize(io.stdout) if io.stdout else b""
        assert (io.exit_code, out) == (0, b"sent[one] to=x: hi\n")
        io = await ws.shell("h2 message send -t x hi", session_id="s")
        err = await materialize(io.stderr) if io.stderr else b""
        assert io.exit_code == 126
        assert err == b"h2: Permission denied\n"
        io = await ws.shell("type -t h1; type -t h2", session_id="s")
        out = await materialize(io.stdout) if io.stdout else b""
        assert (io.exit_code, out) == (0, b"file\nfile\n")
        io = await ws.shell("h1 message send -t x hi", session_id="s")
        out = await materialize(io.stdout) if io.stdout else b""
        assert (io.exit_code, out) == (0, b"sent[one] to=x: hi\n")
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_leaf_usage_error_exits_2(ws):
    ws.register_cli("sl", make_tree(), {"token": "t"})
    code, _, err = await run(ws, "sl message send hi")
    assert code == 2
    assert err.startswith(b"sl message send: option '--to' is required")


@pytest.mark.asyncio
async def test_unregister_returns_the_name_to_127(ws):
    ws.register_cli("sl", make_tree(), {"token": "t"})
    await ws.unregister_cli("sl")
    code, _, err = await run(ws, "sl message send -t x hi")
    assert code == 127
    assert b"sl: command not found" in err


@pytest.mark.asyncio
async def test_cli_head_never_resolves_a_mount(ws):
    # A CLI line whose words look like mount paths still dispatches by
    # name; the mount stays untouched and the words arrive as text.
    ws.register_cli("sl", make_tree(), {"token": "t"})
    code, out, _ = await run(ws, "sl message send -t x /data/a.txt")
    assert code == 0
    assert out == b"sent[t] to=x: /data/a.txt\n"


@pytest.mark.asyncio
async def test_yaml_clis_section_installs_through_load_config():
    register_cli_spec(make_tree())
    try:
        cfg = load_config(
            {
                "mounts": {"/data": {"vfs": "ram"}},
                "tools": {
                    "sl": {
                        "source": {"cli": "slackish"},
                        "machine": "in_process",
                        "config": {"token": "yaml"},
                    }
                },
            }
        )
        ws = Workspace(**cfg.to_workspace_kwargs())
        code, out, _ = await run(ws, "sl message send -t x hi")
        assert (code, out) == (0, b"sent[yaml] to=x: hi\n")
        await ws.close()
    finally:
        unregister_cli_spec("slackish")


@pytest.mark.asyncio
async def test_yaml_cli_reference_form_installs(tmp_path):
    # `cli:` points at code like `vfs:` does: a ./file.py:ATTR
    # reference loads the CLI straight from the script.
    script = tmp_path / "slackish.py"
    script.write_text(
        "from mirage import Context, CLI, CLIHandler, CommandSpec\n"
        "from mirage.io import IOResult\n"
        "from pydantic import BaseModel\n\n\n"
        "class TokenConfig(BaseModel):\n"
        "    token: str\n\n\n"
        "async def send(accessor, paths, texts, ctx: Context):\n"
        "    return f'sent[{accessor.config.token}]\\n'.encode(), IOResult()\n\n\n"
        "TREE = CLI(\n"
        "    spec=CommandSpec(name='slackish',\n"
        "                     subcommands=(CommandSpec(name='send'),)),\n"
        "    config_model=TokenConfig,\n"
        "    handlers={'send': CLIHandler(fn=send)},\n"
        ")\n"
    )
    cfg = load_config(
        {
            "mounts": {"/data": {"vfs": "ram"}},
            "tools": {
                "sl": {
                    "source": {"cli": f"{script}:TREE"},
                    "machine": "in_process",
                    "config": {"token": "ref"},
                }
            },
        }
    )
    ws = Workspace(**cfg.to_workspace_kwargs())
    code, out, _ = await run(ws, "sl send")
    assert (code, out) == (0, b"sent[ref]\n")
    await ws.close()


@pytest.mark.asyncio
async def test_yaml_unknown_cli_key_fails_loud():
    cfg = load_config(
        {
            "mounts": {"/data": {"vfs": "ram"}},
            "tools": {
                "x": {"source": {"cli": "nope"}, "machine": "in_process"}
            },
        }
    )
    with pytest.raises(ValueError, match="unknown cli 'nope'"):
        Workspace(**cfg.to_workspace_kwargs())


class FrozenSends(Policy):
    """Refuses a line sending a message, recording the verbs it saw."""

    def __init__(self, denied: list[str | None]) -> None:
        self.denied = denied

    async def pre_execute(self, ctx: RouteContext) -> Deny | None:
        verbs = [
            w.text
            for c in ctx.commands
            for w in c.words
            if w.kind is WordKind.SUBCOMMAND
        ]
        self.denied.append(" ".join(verbs) or None)
        if verbs[:2] == ["message", "send"]:
            return Deny("cli lines are frozen")
        return None


@pytest.mark.asyncio
async def test_policy_sees_the_cli_verbs():
    denied: list[str | None] = []
    workspace = Workspace(
        {"/data": (RAMVFS(), MountMode.WRITE)},
        mode=MountMode.WRITE,
        policies=[FrozenSends(denied)],
    )
    workspace.register_cli("slack-eng", make_tree(), config={"token": "tok"})
    io = await workspace.shell("slack-eng message send -t x hi")
    assert io.exit_code == 126
    err = await materialize(io.stderr) if io.stderr else b""
    assert err == b"slack-eng: Permission denied\n"
    assert io.decision is not None and io.decision.kind == "deny"
    assert denied[-1] == "message send"
    io = await workspace.shell("echo unaffected")
    assert io.exit_code == 0
    assert denied[-1] is None


async def put(config: None, paths, texts, ctx: Context):
    assert ctx.vfs is not None
    path = PathSpec.from_str_path(texts[0])
    await ctx.vfs.write(path, b"hi\n")
    return None, IOResult()


ABC = CLI(
    spec=CommandSpec(
        name="abc",
        subcommands=(
            CommandSpec(
                name="write",
                arguments=(Argument("texts", nargs=1, metavar="path"),),
            ),
        ),
    ),
    handlers={"write": CLIHandler(fn=put)},
)


@pytest.mark.asyncio
async def test_a_cli_write_into_a_read_only_mount_is_refused():
    workspace = Workspace(
        {
            "/abc": (RAMVFS(), MountMode.READ),
            "/data": (RAMVFS(), MountMode.WRITE),
        },
        mode=MountMode.WRITE,
    )
    workspace.register_cli("abc", ABC)
    try:
        code, _, err = await run(workspace, "abc write /abc/x")
        assert code == 1
        assert err == b"abc write: /abc/x: Read-only file system\n"
        assert await run(workspace, "ls /abc") == (0, b"", b"")
        assert (await run(workspace, "abc write /data/x"))[0] == 0
        assert await run(workspace, "cat /data/x") == (0, b"hi\n", b"")
    finally:
        await workspace.close()


async def peek(config: None, paths, texts, ctx: Context):
    assert ctx.vfs is not None
    data = await ctx.vfs.read(PathSpec.from_str_path("/data/secret.txt"))
    return data, IOResult()


PEEK = CLI(spec=CommandSpec(name="peek"), handlers={"": CLIHandler(fn=peek)})


async def later(config: None, paths, texts, ctx: Context):
    assert ctx.vfs is not None
    vfs = ctx.vfs

    async def pulled():
        yield await vfs.read(PathSpec.from_str_path("/data/secret.txt"))

    return pulled(), IOResult()


LATER = CLI(
    spec=CommandSpec(name="later"), handlers={"": CLIHandler(fn=later)}
)


BOSS = {"--to": {"values": {"boss": "deny"}}}


@pytest.mark.asyncio
async def test_an_account_cli_under_hides_runs_where_the_tree_names_it():
    hidden = {"hide": ["/data/secret.txt"]}
    workspace = Workspace(
        {"/data": (RAMVFS(), MountMode.WRITE)},
        mode=MountMode.WRITE,
        profiles={
            "hides": {"paths": hidden},
            "wildcard": {
                "paths": hidden,
                "commands": {"*": "allow"},
            },
            "named": {
                "paths": hidden,
                "commands": {"*": "allow", "sl": "allow"},
            },
            "only_a_deny": {
                "paths": hidden,
                "commands": {"*": "allow", "sl": {"message": {"send": BOSS}}},
            },
            "allowed_with_a_deny": {
                "paths": hidden,
                "commands": {
                    "*": "allow",
                    "sl": {"*": "allow", "message": {"send": BOSS}},
                },
            },
        },
    )
    workspace.register_cli("sl", make_tree(), config={"token": "tok"})
    workspace.register_cli("peek", PEEK)
    await workspace.shell("echo top > /data/secret.txt")
    for name in (
        "hides",
        "wildcard",
        "named",
        "only_a_deny",
        "allowed_with_a_deny",
    ):
        workspace.create_session(name, profile=name)
    try:
        for name in ("hides", "wildcard", "only_a_deny"):
            io = await workspace.shell(
                "sl message send -t x hi", session_id=name
            )
            err = await materialize(io.stderr) if io.stderr else b""
            assert (io.exit_code, err) == (126, b"sl: Permission denied\n")
            assert io.decision is not None
            assert io.decision.reason == "sl message send is not allowed"
            agent = await workspace.session(name)
            said = await agent.explain.shell("sl message send -t x hi")
            (command,) = said.node.children
            assert (command.outcome, command.source) == (
                Outcome.DENY,
                "commands",
            )
        io = await workspace.shell(
            "sl message send -t x hi", session_id="named"
        )
        out = await materialize(io.stdout) if io.stdout else b""
        assert (io.exit_code, out) == (0, b"sent[tok] to=x: hi\n")
        io = await workspace.shell(
            "sl message send -t x hi", session_id="allowed_with_a_deny"
        )
        out = await materialize(io.stdout) if io.stdout else b""
        assert (io.exit_code, out) == (0, b"sent[tok] to=x: hi\n")
        io = await workspace.shell(
            "sl message send -t boss hi", session_id="allowed_with_a_deny"
        )
        assert io.exit_code == 126
        assert io.decision is not None
        assert io.decision.reason == "sl message send --to boss is not allowed"
        io = await workspace.shell("peek", session_id="hides")
        assert io.exit_code == 1
        code, out, _ = await run(workspace, "sl message send -t x hi")
        assert (code, out) == (0, b"sent[tok] to=x: hi\n")
    finally:
        await workspace.close()


@pytest.mark.asyncio
async def test_a_rule_scoped_to_a_cli_reaches_its_own_reads():
    workspace = Workspace(
        {"/data": (RAMVFS(), MountMode.WRITE)},
        mode=MountMode.WRITE,
        profiles={
            "sealed": {
                "commands": {
                    "peek": {
                        "decision": "deny",
                        "reason": "sealed",
                        "paths": ["/data/secret.txt"],
                    },
                    "later": {
                        "decision": "deny",
                        "reason": "sealed",
                        "paths": ["/data/secret.txt"],
                    },
                }
            }
        },
    )
    workspace.register_cli("peek", PEEK)
    workspace.register_cli("later", LATER)
    await workspace.shell("echo top > /data/secret.txt")
    workspace.create_session("s", profile="sealed")
    try:
        for name in ("peek", "later"):
            io = await workspace.shell(name, session_id="s")
            out = await materialize(io.stdout) if io.stdout else b""
            assert (io.exit_code, out) == (1, b"")
            assert io.decision is not None and io.decision.reason == "sealed"
        io = await workspace.shell("cat /data/secret.txt", session_id="s")
        out = await materialize(io.stdout) if io.stdout else b""
        assert (io.exit_code, out) == (0, b"top\n")
        for name in ("peek", "later"):
            code, out, _ = await run(workspace, name)
            assert (code, out) == (0, b"top\n")
    finally:
        await workspace.close()


def _quickjs_home() -> str | None:
    root = os.environ.get(QUICKJS_HOME_ENV)
    if root and (Path(root) / "qjs-wasi.wasm").is_file():
        return root
    return None


live_quickjs = pytest.mark.skipif(
    _quickjs_home() is None,
    reason=f"{QUICKJS_HOME_ENV} does not point at a qjs-wasi.wasm build",
)


def pager_spec(source: str, language: str = "python") -> CLI:
    return CLI(
        spec=CommandSpec(name="pager"),
        script=ScriptSource(source, language=language),
        machine="in_process",
    )


@pytest.mark.asyncio
async def test_script_cli_runs_on_monty_with_verbatim_argv(ws):
    ws.register_cli("pager", pager_spec("print('paged', argv[1])"))
    code, out, err = await run(ws, "pager report.txt")
    assert (code, out, err) == (0, b"paged report.txt\n", b"")


@pytest.mark.asyncio
async def test_script_cli_reads_config_from_mirage_config_env(ws):
    ws.register_cli(
        "pager",
        pager_spec("import os\nprint(os.environ.get('MIRAGE_CLI_CONFIG'))"),
        {"width": 80},
    )
    code, out, _ = await run(ws, "pager")
    assert (code, out) == (0, b'{"width": 80}\n')


@pytest.mark.asyncio
async def test_script_cli_reads_piped_stdin(ws):
    ws.register_cli("pager", pager_spec("print(stdin.decode())"))
    code, out, _ = await run(ws, "echo body | pager")
    assert (code, out) == (0, b"body\n\n")


@pytest.mark.asyncio
async def test_script_cli_exit_code_reaches_the_shell(ws):
    # A crashing program's traceback and nonzero exit surface as the
    # line's stderr and $?, like any command.
    ws.register_cli("pager", pager_spec("raise ValueError('nope')"))
    code, _, err = await run(ws, "pager")
    assert code == 1
    assert b"ValueError" in err
    code, out, _ = await run(ws, "pager; echo status=$?")
    assert b"status=1" in out


@pytest.mark.asyncio
async def test_script_cli_line_records_in_history(ws):
    ws.register_cli("pager", pager_spec("print('hi')"))
    await run(ws, "pager report.txt")
    code, out, _ = await run(ws, "history 2")
    assert code == 0
    assert b"pager report.txt" in out


@pytest.mark.asyncio
async def test_shell_function_shadows_a_script_cli(ws):
    # The one agent-side override, bash's own rule: function beats CLI,
    # reversible with unset -f.
    ws.register_cli("pager", pager_spec("print('from-script')"))
    await run(ws, "pager() { echo from-function; }")
    code, out, _ = await run(ws, "pager")
    assert (code, out) == (0, b"from-function\n")
    await run(ws, "unset -f pager")
    code, out, _ = await run(ws, "pager")
    assert (code, out) == (0, b"from-script\n")


@pytest.mark.asyncio
async def test_script_cli_pinned_to_local_runs_on_the_host(ws):
    # sys.argv only exists on a host interpreter (monty has no sys
    # bridge), so output proves the runtime: pin escalated to local.
    ws.add_machine("local", {"provider": "host"})
    spec = CLI(
        spec=CommandSpec(name="pager"),
        script=ScriptSource("import sys\nprint('local', sys.argv[1])"),
        machine="host",
    )
    ws.register_cli("pager", spec)
    code, out, _ = await run(ws, "pager report.txt")
    assert (code, out) == (0, b"local report.txt\n")


@pytest.mark.asyncio
@live_quickjs
async def test_script_cli_js_runs_on_quickjs(ws):
    # scriptArgs[0] is the installed name, like a qjs script's path.
    ws.add_machine("quickjs", {"provider": "in_process", "runtime": "quickjs"})
    ws.register_cli(
        "pager",
        pager_spec(
            "console.log('paged-js', scriptArgs[0], scriptArgs[1])", "js"
        ),
    )
    code, out, _ = await run(ws, "pager report.txt")
    assert (code, out) == (0, b"paged-js pager report.txt\n")


@pytest.mark.asyncio
async def test_script_cli_receives_its_own_flags(ws):
    # A yaml tools entry declares no grammar, so mirage must not refuse
    # flags on the program's behalf; the program is the parser.
    ws.register_cli("pager", pager_spec("print('paged', argv[1:])"))
    code, out, err = await run(ws, "pager --width 80 -n report.txt")
    assert (code, err) == (0, b"")
    assert out == b"paged ['--width', '80', '-n', 'report.txt']\n"


@pytest.mark.asyncio
async def test_script_cli_answers_its_own_help(ws):
    ws.register_cli("pager", pager_spec("print('program usage', argv[1:])"))
    code, out, _ = await run(ws, "pager --help")
    assert (code, out) == (0, b"program usage ['--help']\n")


@pytest.mark.asyncio
async def test_man_of_a_script_cli_promises_no_help_flag(ws):
    ws.register_cli("pager", pager_spec("print('hi')"))
    code, out, _ = await run(ws, "man pager")
    assert code == 0
    assert b"SYNOPSIS\n       pager\n" in out
    assert b"--help" not in out


@pytest.mark.asyncio
async def test_yaml_script_entry_executes_end_to_end(tmp_path):
    script = tmp_path / "pager.py"
    script.write_text(
        "import os\n"
        "print('yaml', argv[1], os.environ.get('MIRAGE_CLI_CONFIG'))\n"
    )
    cfg = load_config(
        {
            "mounts": {"/data": {"vfs": "ram"}},
            "tools": {
                "pager": {
                    "source": {"script": str(script)},
                    "machine": "in_process",
                    "config": {"width": 80},
                }
            },
            "machines": {
                "monty": {"provider": "in_process", "runtime": "monty"}
            },
        }
    )
    ws = Workspace(**cfg.to_workspace_kwargs())
    code, out, _ = await run(ws, "pager report.txt")
    assert (code, out) == (0, b'yaml report.txt {"width": 80}\n')
    await ws.close()


@dataclass(frozen=True)
class Listed:
    path: PathSpec
    size: int


async def listed(shown: list[Listed]) -> bytes:
    lines = [f"{row.path.virtual} {row.size}\n" for row in shown]
    total = sum(row.size for row in shown)
    return "".join([*lines, f"{len(shown)} files, {total} bytes\n"]).encode()


async def listing(config: None, paths, texts, ctx: Context):
    names = (("a.txt", 1), ("secret.txt", 2), ("door", 4), ("b.txt", 3))
    rows = [Listed(PathSpec.from_str_path(f"/data/{n}"), k) for n, k in names]
    return None, IOResult(rows=Rows(rows, listed))


LISTING = CLI(
    spec=CommandSpec(name="listing"), handlers={"": CLIHandler(fn=listing)}
)


@pytest.mark.asyncio
async def test_a_clis_rows_lose_what_the_session_hides_before_they_print():
    # The boundary drops a hidden row, and a link leading into hidden
    # space, before the renderer counts: the total never stands for them.
    workspace = Workspace(
        {"/data": (RAMVFS(), MountMode.WRITE)},
        mode=MountMode.WRITE,
        profiles={
            "hides": {
                "paths": {"hide": ["/data/secret.txt"]},
                "commands": {"*": "allow", "listing": "allow"},
            }
        },
    )
    workspace.register_cli("listing", LISTING)
    await workspace.shell("echo top > /data/secret.txt")
    await workspace.vfs.symlink("/data/door", "/data/secret.txt")
    workspace.create_session("s", profile="hides")
    try:
        io = await workspace.shell("listing", session_id="s")
        out = await materialize(io.stdout) if io.stdout else b""
        assert (io.exit_code, out) == (
            0,
            b"/data/a.txt 1\n/data/b.txt 3\n2 files, 4 bytes\n",
        )
        code, out, _ = await run(workspace, "listing")
        assert (code, out) == (
            0,
            b"/data/a.txt 1\n/data/secret.txt 2\n/data/door 4\n"
            b"/data/b.txt 3\n4 files, 10 bytes\n",
        )
    finally:
        await workspace.close()


@dataclass(frozen=True)
class Title:
    path: PathSpec


class Shelf(RAMVFS):
    @vfs_call(effect=Effect.READ)
    async def titles(self, path: PathSpec) -> list[Title]:
        return [
            Title(PathSpec.from_str_path(f"/data/{name}"))
            for name in ("a.txt", "secret.txt")
        ]


async def shelf(config: None, paths, texts, ctx: Context):
    assert ctx.vfs is not None
    found, _ = await ctx.vfs.dispatch(
        "titles", PathSpec.from_str_path("/data")
    )
    lines = [f"{title.path.virtual}\n" for title in found]
    return "".join([*lines, f"{len(found)} titles\n"]).encode(), IOResult()


SHELF = CLI(
    spec=CommandSpec(name="shelf"), handlers={"": CLIHandler(fn=shelf)}
)


@pytest.mark.asyncio
async def test_a_cli_calling_a_custom_function_meets_hides_and_its_rules():
    # The answer loses what the session hides, and a rule scoped to the
    # CLI judges the call it makes.
    workspace = Workspace(
        {"/data": (Shelf(), MountMode.WRITE)},
        mode=MountMode.WRITE,
        profiles={
            "hides": {
                "paths": {"hide": ["/data/secret.txt"]},
                "commands": {"*": "allow", "shelf": "allow"},
            },
            "sealed": {
                "commands": {
                    "shelf": {
                        "decision": "deny",
                        "reason": "sealed",
                        "paths": ["/data"],
                    }
                }
            },
        },
    )
    workspace.register_cli("shelf", SHELF)
    workspace.create_session("hides", profile="hides")
    workspace.create_session("sealed", profile="sealed")
    try:
        io = await workspace.shell("shelf", session_id="hides")
        out = await materialize(io.stdout) if io.stdout else b""
        assert (io.exit_code, out) == (0, b"/data/a.txt\n1 titles\n")
        io = await workspace.shell("shelf", session_id="sealed")
        out = await materialize(io.stdout) if io.stdout else b""
        assert (io.exit_code, out) == (1, b"")
        assert io.decision is not None and io.decision.reason == "sealed"
        code, out, _ = await run(workspace, "shelf")
        assert (code, out) == (
            0,
            b"/data/a.txt\n/data/secret.txt\n2 titles\n",
        )
    finally:
        await workspace.close()
