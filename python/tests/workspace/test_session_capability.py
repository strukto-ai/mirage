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

from mirage.commands.cli.types import CLI, CLIHandler
from mirage.commands.registry import command
from mirage.commands.spec import SPECS, Argument, CommandSpec
from mirage.context import reset_caller
from mirage.errors.types import ReadOnlyError
from mirage.io.types import IOResult
from mirage.runtime.python.monty import MontyRuntime
from mirage.types import MountMode
from mirage.vfs.ram import RAMVFS
from mirage.workspace import Workspace
from mirage.workspace.session import set_current_session


def _seed(name: str, body: bytes) -> RAMVFS:
    r = RAMVFS()
    r._store.files[f"/{name}"] = body
    return r


def test_a_hidden_mount_reads_as_absent():
    # A profile narrows the mounts it names and never decides whether one
    # exists, so keeping a session away from a mount is a hide, and a
    # hide answers ENOENT: naming the mount in a refusal would confirm
    # to the agent exactly what it was not meant to know is there.
    a = _seed("x.txt", b"public")
    b = _seed("secret.txt", b"SECRET")
    ws = Workspace({"/a": a, "/b": b})
    ws.create_session("agent", profile={"paths": {"hide": ["/b"]}})

    async def run():
        ok = await ws.shell("cat /a/x.txt", session_id="agent")
        denied = await ws.shell("cat /b/secret.txt", session_id="agent")
        hidden_dir = await ws.shell("ls /b", session_id="agent")
        listed = await ws.shell("ls /", session_id="agent")
        return ok, denied, hidden_dir, listed

    ok, denied, hidden_dir, listed = asyncio.run(run())
    assert ok.exit_code == 0
    assert b"public" in (ok.stdout or b"")
    assert denied.exit_code != 0
    assert (denied.stderr or b"") == (
        b"cat: /b/secret.txt: No such file or directory\n"
    )
    assert hidden_dir.exit_code == 2
    assert (
        hidden_dir.stderr
        == b"ls: cannot access '/b': No such file or directory\n"
    )
    assert b"b" not in (listed.stdout or b"").split()


@pytest.mark.asyncio
async def test_hidden_mounts_never_run_custom_handlers_for_bound_paths_or_cwd():
    called = []
    spec = CommandSpec(arguments=(Argument("paths", type="path", nargs="*"),))

    @command("stamp", vfs="ram", spec=spec, write=True)
    async def stamp(client, paths, texts, ctx):
        called.append("stamp")
        return b"stamp\n", IOResult()

    async def get(client, paths, texts, ctx):
        called.append("remote get")
        return b"get\n", IOResult()

    tree = CLI(
        spec=CommandSpec(
            name="remote",
            subcommands=(CommandSpec(name="get", arguments=spec.arguments),),
        ),
        handlers={"get": CLIHandler(get)},
    )
    ws = Workspace(
        {"/visible": RAMVFS(), "/hidden": RAMVFS()}, mode=MountMode.WRITE
    )
    for prefix in ("/visible", "/hidden"):
        ws.mount(prefix).register_commands([stamp, tree])
    session = ws.create_session(
        "agent", profile={"paths": {"hide": ["/hidden"]}}
    )
    try:
        named = await ws.shell("stamp /hidden/file", session_id="agent")
        gone = await ws.shell("stamp /nowhere/file", session_id="agent")
        assert (named.exit_code, named.stderr) == (
            gone.exit_code,
            gone.stderr.replace(b"/nowhere/", b"/hidden/"),
        )
        session.cwd = "/hidden"
        for line, name in (
            ("stamp", "stamp"),
            ("remote get", "remote get"),
            ("remote get /hidden/file", "remote get"),
        ):
            result = await ws.shell(line, session_id="agent")
            assert result.exit_code == 127
            assert result.stderr == (
                f"bash: line 1: {name}: command not found\n".encode()
            )
        assert called == []
    finally:
        await ws.close()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "line",
    [
        "cat /b/f",
        "cat /b/f /a/f",
        "cat /a/f /b/f",
        "cat /b/f.log",
        "cat --help /b/f",
        "ls /b",
        "ls --bogus /b",
        "ls /b /a",
        "stat -c %n /b/f",
        "wc -l /b/f /a/f",
        "rm -f /b/f",
        "find /b /a",
        "cp /b/f /a/g",
        "meter /b/f",
        "meter read /b/f",
        "man meter",
        "xargs cat <<< /b/f",
    ],
)
async def test_a_hidden_mount_reads_the_same_whatever_it_registers(line):
    called = []
    files = Argument("paths", type="path", nargs="*")

    def own(name, filetype=None):
        @command(
            name,
            vfs="ram",
            spec=CommandSpec(arguments=(Argument("-n"), files)),
            filetype=filetype,
        )
        async def handler(client, paths, texts, ctx):
            called.append(name)
            return b"own\n", IOResult()

        return handler

    async def answer(*own_commands):
        ws = Workspace(
            {"/a": _seed("f", b"x\n"), "/b": _seed("f", b"x\n")},
            mode=MountMode.WRITE,
        )
        ws.mount("/b").register_commands(own_commands)
        ws.create_session("agent", profile={"paths": {"hide": ["/b"]}})
        try:
            io = await ws.shell(line, session_id="agent")
            return (
                io.exit_code,
                await io.stdout_str(),
                await io.stderr_str(),
            )
        finally:
            await ws.close()

    names = ("ls", "stat", "wc", "rm", "find", "cp", "meter", "meter read")
    # One of them answers for a file type alone.
    owned = [own(name) for name in names]
    for cat in (own("cat"), own("cat", ".log")):
        assert await answer(*owned, cat) == await answer()
    assert called == []


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("line", "answer"),
    [
        ("wc /own/h", (1, "", "wc: /own/h: No such file or directory\n")),
        (
            "wc /own/a /own/h",
            (1, "", "wc: /own/h: No such file or directory\n"),
        ),
        ("wc /own/k/x", (1, "", "wc: /own/k/x: No such file or directory\n")),
        ("wc /own/l", (1, "", "wc: /own/l: No such file or directory\n")),
        ("cd /own; meter h", (1, "", "meter: h: No such file or directory\n")),
        (
            "meter --from /own/h /own/a",
            (1, "", "meter: /own/h: No such file or directory\n"),
        ),
        (
            "meter -f /own/a -f /own/h",
            (1, "", "meter: /own/h: No such file or directory\n"),
        ),
        (
            "tool get /own/h",
            (1, "", "tool get: /own/h: No such file or directory\n"),
        ),
        (
            "tool get --from /own/h",
            (1, "", "tool get: /own/h: No such file or directory\n"),
        ),
        (
            "xargs wc <<< /own/h",
            (123, "", "wc: /own/h: No such file or directory\n"),
        ),
        (
            "cat /own/h /ram/a",
            (1, "x\n", "cat: /own/h: No such file or directory\n"),
        ),
    ],
)
async def test_a_hidden_file_is_not_handed_to_its_mounts_own_command(
    line, answer
):
    called = []
    options = (
        Argument("--from", type="path"),
        Argument("-f", type="path", action="append"),
        Argument("paths", type="path", nargs="*"),
    )

    async def handler(client, paths, texts, ctx):
        called.append(paths)
        return b"own\n", IOResult()

    own = _seed("h", b"hidden\n")
    own._store.files["/a"] = b"x\n"
    ws = Workspace(
        {"/own": own, "/ram": _seed("a", b"x\n")}, mode=MountMode.WRITE
    )
    tree = CLI(
        spec=CommandSpec(
            name="tool",
            subcommands=(CommandSpec(name="get", arguments=options),),
        ),
        handlers={"get": CLIHandler(handler)},
    )
    ws.mount("/own").register_commands(
        [
            *(
                command(name, vfs="ram", spec=CommandSpec(arguments=options))(
                    handler
                )
                for name in ("wc", "cat", "meter")
            ),
            tree,
        ]
    )
    ws.create_session(
        "agent", profile={"paths": {"hide": ["/own/h", "/own/k"]}}
    )
    try:
        await ws.shell("ln -s /own/h /own/l")
        io = await ws.shell(line, session_id="agent")
        assert (
            io.exit_code,
            await io.stdout_str(),
            await io.stderr_str(),
        ) == answer
        assert called == []
        for shown in ("wc /own/a", "tool get --from /own/a", "meter"):
            io = await ws.shell(shown, session_id="agent")
            assert (io.exit_code, io.stdout) == (0, b"own\n")
        assert len(called) == 3
        info = await ws.shell("meter --help /own/h", session_id="agent")
        assert info.exit_code == 0
        assert info.stdout == (await ws.shell("meter --help")).stdout
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_root_command_is_not_handed_a_path_of_a_hidden_mount():
    handed = []

    @command(
        "stamp",
        vfs="ram",
        spec=CommandSpec(
            arguments=(Argument("paths", type="path", nargs="*"),)
        ),
    )
    async def stamp(client, paths, texts, ctx):
        handed.append([path.virtual for path in paths])
        return b"stamp\n", IOResult()

    ws = Workspace(
        {"/": _seed("a", b"x\n"), "/secret": _seed("b", b"x\n")},
        mode=MountMode.WRITE,
    )
    ws.mount("/").register_commands([stamp])
    ws.create_session("agent", profile={"paths": {"hide": ["/secret"]}})
    try:
        for line in (
            "stamp /a /secret/b",
            "stamp /secret/b /a",
            "stamp /secret/b",
        ):
            io = await ws.shell(line, session_id="agent")
            assert (io.exit_code, io.stderr) == (
                1,
                b"stamp: /secret/b: No such file or directory\n",
            )
        assert handed == []
        assert (await ws.shell("stamp /a", session_id="agent")).exit_code == 0
        assert handed == [["/a"]]
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_hidden_file_answers_as_the_builtin_says_under_its_options():
    called = []

    async def handler(client, paths, texts, ctx):
        called.append([path.virtual for path in paths])
        return b"own\n", IOResult()

    own = _seed("h", b"hidden\n")
    own._store.files["/a"] = b"x\n"
    ws = Workspace({"/own": own}, mode=MountMode.WRITE)
    ws.mount("/own").register_commands(
        [
            command(name, vfs="ram", spec=SPECS[name])(handler)
            for name in ("rm", "ls")
        ]
    )
    ws.create_session("agent", profile={"paths": {"hide": ["/own/h"]}})
    try:
        for line, answer in (
            ("rm -f /own/h", (0, "")),
            (
                "rm /own/h",
                (1, "rm: cannot remove '/own/h': No such file or directory\n"),
            ),
            (
                "ls /own/h",
                (2, "ls: cannot access '/own/h': No such file or directory\n"),
            ),
        ):
            io = await ws.shell(line, session_id="agent")
            assert (io.exit_code, await io.stderr_str()) == answer
            assert io.stdout in (None, b"")
        assert called == []
        assert own._store.files["/h"] == b"hidden\n"
        await ws.shell("rm -f /own/a", session_id="agent")
        assert called == [["/own/a"]]
    finally:
        await ws.close()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("line", "answer"),
    [
        ("rm -f /own/h /own/a", (0, "own\n", "")),
        (
            "rm /own/a /own/h",
            (
                1,
                "own\n",
                "rm: cannot remove '/own/h': No such file or directory\n",
            ),
        ),
        (
            "md5sum /own/h /own/a",
            (1, "own\n", "md5sum: /own/h: No such file or directory\n"),
        ),
        (
            "cat /own/a /own/h",
            (1, "own\n", "cat: /own/h: No such file or directory\n"),
        ),
        (
            "grep x /own/a /own/h",
            (2, "own\n", "grep: /own/h: No such file or directory\n"),
        ),
    ],
)
async def test_a_mounts_own_command_takes_the_files_beside_a_hidden_one(
    line, answer
):
    called = []

    async def handler(client, paths, texts, ctx):
        called.append([path.virtual for path in paths])
        return b"own\n", IOResult()

    own = _seed("h", b"hidden\n")
    own._store.files["/a"] = b"x\n"
    ws = Workspace({"/own": own}, mode=MountMode.WRITE)
    name = line.split()[0]
    ws.mount("/own").register_commands(
        [command(name, vfs="ram", spec=SPECS[name])(handler)]
    )
    ws.create_session("agent", profile={"paths": {"hide": ["/own/h"]}})
    try:
        io = await ws.shell(line, session_id="agent")
        assert (
            io.exit_code,
            await io.stdout_str(),
            await io.stderr_str(),
        ) == answer
        assert called == [["/own/a"]]
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_dash_is_standard_input_only_where_the_command_reads_it():
    async def handler(client, paths, texts, ctx):
        return b"own\n", IOResult()

    own = _seed("a", b"x\n")
    own._store.files["/-"] = b"hidden\n"
    ws = Workspace(
        {"/": RAMVFS(), "/own": own, "/ram": RAMVFS()}, mode=MountMode.WRITE
    )
    files = Argument("paths", type="path", nargs="*")
    for name, argument in (
        ("grep", Argument("-f", type="path", action="append")),
        ("cp", Argument("-t", type="path")),
        ("cat", Argument("-n", action="store_true")),
    ):
        ws.mount("/own").register_commands(
            [
                command(
                    name,
                    vfs="ram",
                    spec=CommandSpec(arguments=(argument, files)),
                )(handler)
            ]
        )
    ws.create_session("agent", profile={"paths": {"hide": ["/own/-"]}})
    span = (
        "cp: paths span multiple mounts (/own/, /ram/), "
        "cross-mount not supported\n"
    )
    try:
        for line, answer in (
            ("echo x | grep -f - /own/a", (0, "")),
            ("cd /own; echo x | cat - a", (0, "")),
            ("cd /ram; cp -t - /own/a", (1, span)),
            ("cd /own; cp - a", (1, "cp: -: No such file or directory\n")),
        ):
            io = await ws.shell(line, session_id="agent")
            assert (io.exit_code, await io.stderr_str()) == answer
            assert (io.stdout or b"") == (b"" if answer[0] else b"own\n")
        tree = CLI(
            spec=CommandSpec(
                name="tool",
                subcommands=(CommandSpec(name="get", arguments=(files,)),),
            ),
            handlers={"get": CLIHandler(handler)},
        )
        ws.mount("/own").register_commands([tree])
        for line in ("cp -t - a", "tool get -"):
            io = await ws.shell(f"cd /own; {line}", session_id="agent")
            assert (io.exit_code, io.stdout or b"") == (1, b"")
    finally:
        await ws.close()


def test_a_mount_the_role_does_not_name_stays_reachable():
    # The other half of the same rule, and the behavior change worth
    # pinning: naming one mount is not an allowlist over the rest.
    a = _seed("x.txt", b"public")
    b = _seed("y.txt", b"also public")
    ws = Workspace({"/a": a, "/b": b})
    ws.create_session("agent", mounts={"/a": "read"})

    async def run():
        return await ws.shell("cat /b/y.txt", session_id="agent")

    io = asyncio.run(run())
    assert io.exit_code == 0
    assert b"also public" in (io.stdout or b"")


def test_default_session_unrestricted():
    a = _seed("x.txt", b"hi")
    ws = Workspace({"/a": a})

    async def run():
        return await ws.shell("cat /a/x.txt")

    io = asyncio.run(run())
    assert io.exit_code == 0
    assert b"hi" in (io.stdout or b"")


def test_a_named_mount_keeps_its_write_mode():
    a = _seed("x.txt", b"hi")
    ws = Workspace({"/a": (a, MountMode.WRITE)}, mode=MountMode.WRITE)
    ws.create_session("agent", mounts={"/a": "write"})

    async def run():
        return await ws.shell("echo new > /a/y.txt", session_id="agent")

    io = asyncio.run(run())
    assert io.exit_code == 0, f"unexpected denial: {io}"
    assert a._store.files.get("/y.txt") == b"new\n"


def test_history_view_always_reachable():
    a = _seed("x.txt", b"hi")
    ws = Workspace({"/a": a})
    ws.create_session("agent", mounts={"/a": "read"})

    async def run():
        await ws.shell("ls /a", session_id="agent")
        return await ws.shell("history", session_id="agent")

    io = asyncio.run(run())
    assert io.exit_code == 0, (
        f"history view should always be reachable, got {io}"
    )


def test_ops_blocks_a_programmatic_read_of_a_hidden_mount():
    a = _seed("x.txt", b"public")
    b = _seed("secret.txt", b"SECRET")
    ws = Workspace({"/a": a, "/b": b})
    sess = ws.create_session("agent", profile={"paths": {"hide": ["/b"]}})

    async def run():
        token = set_current_session(sess)
        try:
            assert await ws.vfs.read("/a/x.txt") == b"public"
            with pytest.raises(FileNotFoundError):
                await ws.vfs.read("/b/secret.txt")
        finally:
            reset_caller(token)

    asyncio.run(run())


def _two_mounts_with_secret() -> Workspace:
    a = _seed("x.txt", b"public-A\n")
    a._store.files["/y.txt"] = b"public-B\n"
    b = _seed("secret.txt", b"SECRET-FROM-B\n")
    ws = Workspace(
        {"/a": (a, MountMode.WRITE), "/b": (b, MountMode.WRITE)},
        mode=MountMode.WRITE,
    )
    ws.create_session("agent", profile={"paths": {"hide": ["/b"]}})
    return ws


def test_pipe_across_mounts_blocks_forbidden_read():
    ws = _two_mounts_with_secret()

    async def run():
        return await ws.shell("cat /b/secret.txt | wc -l", session_id="agent")

    io = asyncio.run(run())
    # Bash convention: a downstream success masks an upstream failure
    # (no `pipefail`). Security guarantee: no leak + audit on stderr.
    assert b"SECRET" not in (io.stdout or b""), (
        f"forbidden read must not reach the pipe, got stdout={io.stdout!r}"
    )
    assert b"No such file or directory" in (io.stderr or b"")
    assert b"/b" in (io.stderr or b"")


def test_pipe_within_a_visible_mount_succeeds():
    ws = _two_mounts_with_secret()

    async def run():
        return await ws.shell("cat /a/x.txt | wc -c", session_id="agent")

    io = asyncio.run(run())
    assert io.exit_code == 0, f"in-allowlist pipe must succeed, got {io}"


def test_command_substitution_into_forbidden_mount_is_denied():
    ws = _two_mounts_with_secret()

    async def run():
        return await ws.shell("echo $(cat /b/secret.txt)", session_id="agent")

    io = asyncio.run(run())
    assert io.exit_code != 0 or b"SECRET" not in (io.stdout or b""), (
        f"command substitution must not leak forbidden read, got {io}"
    )


def test_subshell_inherits_session_capability():
    ws = _two_mounts_with_secret()

    async def run():
        return await ws.shell("(cat /b/secret.txt)", session_id="agent")

    io = asyncio.run(run())
    assert io.exit_code != 0
    assert b"No such file or directory" in (io.stderr or b"")


def test_and_chain_short_circuits_on_denial():
    ws = _two_mounts_with_secret()

    async def run():
        return await ws.shell(
            "cat /b/secret.txt && cat /a/x.txt", session_id="agent"
        )

    io = asyncio.run(run())
    assert io.exit_code != 0
    assert b"public-A" not in (io.stdout or b""), (
        "denied left side should short-circuit the && chain"
    )


def test_or_chain_falls_through_to_allowed():
    ws = _two_mounts_with_secret()

    async def run():
        return await ws.shell(
            "cat /b/secret.txt || cat /a/x.txt", session_id="agent"
        )

    io = asyncio.run(run())
    assert b"public-A" in (io.stdout or b""), (
        f"|| should fall through to the allowed branch, got {io}"
    )


def test_redirect_to_forbidden_mount_is_denied():
    ws = _two_mounts_with_secret()

    async def run():
        return await ws.shell(
            "echo leaked > /b/leaked.txt", session_id="agent"
        )

    io = asyncio.run(run())
    assert io.exit_code != 0
    # A refused redirect target is shell-attributed like GNU
    # ("bash: line 1: /b/leaked.txt: No such file or directory"). The
    # hidden mount does not exist for the session, so a create under it
    # answers as every read does, rather than an EACCES that would let
    # the session map the hide by probing writes.
    assert (
        io.stderr or b""
    ) == b"bash: line 1: /b/leaked.txt: No such file or directory\n"


def test_append_to_forbidden_mount_is_shell_attributed():
    # `>>` pre-reads the existing content before writing, and that read
    # hits the mount guard first. The pre-read must swallow the denial so
    # the write reports it as the same shell-attributed line `>` gets,
    # instead of unwinding to the workspace-level OSError handler (which
    # kills the rest of the line and stamps the line's first word).
    ws = _two_mounts_with_secret()

    async def run():
        return await ws.shell(
            "echo leaked >> /b/leaked.txt; echo next", session_id="agent"
        )

    io = asyncio.run(run())
    assert io.exit_code == 0
    assert (io.stdout or b"") == b"next\n"
    assert (
        io.stderr or b""
    ) == b"bash: line 1: /b/leaked.txt: No such file or directory\n"


def test_cross_mount_copy_into_forbidden_mount_is_denied():
    ws = _two_mounts_with_secret()

    async def run():
        return await ws.shell("cp /a/x.txt /b/leaked.txt", session_id="agent")

    io = asyncio.run(run())
    assert io.exit_code != 0
    # cp stats the destination's parent before writing, and a hidden
    # parent is absent, so the copy never reaches the create that would
    # have answered EACCES.
    assert (io.stderr or b"") == (
        b"cp: cannot create regular file '/b/leaked.txt': "
        b"No such file or directory\n"
    )


def test_concurrent_sessions_isolated():
    a = _seed("x.txt", b"A-only\n")
    b = _seed("y.txt", b"B-only\n")
    ws = Workspace({"/a": a, "/b": b})
    ws.create_session("agent_a", profile={"paths": {"hide": ["/b"]}})
    ws.create_session("agent_b", profile={"paths": {"hide": ["/a"]}})

    async def run():
        results = await asyncio.gather(
            ws.shell("cat /a/x.txt", session_id="agent_a"),
            ws.shell("cat /b/y.txt", session_id="agent_b"),
            ws.shell("cat /b/y.txt", session_id="agent_a"),
            ws.shell("cat /a/x.txt", session_id="agent_b"),
        )
        return results

    a_ok, b_ok, a_denied, b_denied = asyncio.run(run())
    assert a_ok.exit_code == 0 and b"A-only" in (a_ok.stdout or b"")
    assert b_ok.exit_code == 0 and b"B-only" in (b_ok.stdout or b"")
    assert a_denied.exit_code != 0
    assert b_denied.exit_code != 0


def test_background_job_inherits_the_sessions_view():
    ws = _two_mounts_with_secret()

    async def run():
        # Background a forbidden read; the job runs in a Task that
        # snapshots the contextvar. wait reaps it; jobs reports state.
        return await ws.shell(
            "cat /b/secret.txt & wait",
            session_id="agent",
        )

    io = asyncio.run(run())
    out = (io.stdout or b"") + (io.stderr or b"")
    assert b"SECRET" not in out, (
        f"background job must not leak forbidden read, got {io}"
    )


def test_read_grant_blocks_command_write():
    a = _seed("x.txt", b"hi")
    ws = Workspace({"/a": (a, MountMode.WRITE)}, mode=MountMode.WRITE)
    ws.create_session("agent", mounts={"/a": "read"})

    async def run():
        ok = await ws.shell("cat /a/x.txt", session_id="agent")
        denied = await ws.shell("rm /a/x.txt", session_id="agent")
        return ok, denied

    ok, denied = asyncio.run(run())
    assert ok.exit_code == 0 and b"hi" in (ok.stdout or b"")
    assert denied.exit_code != 0
    assert denied.stderr == (
        b"rm: cannot remove '/a/x.txt': Read-only file system\n"
    )
    assert a._store.files.get("/x.txt") == b"hi"


def test_read_grant_blocks_redirect_write():
    a = _seed("x.txt", b"hi")
    ws = Workspace({"/a": (a, MountMode.WRITE)}, mode=MountMode.WRITE)
    ws.create_session("agent", mounts={"/a": "read"})

    async def run():
        return await ws.shell("echo leaked > /a/y.txt", session_id="agent")

    io = asyncio.run(run())
    assert io.exit_code != 0
    assert io.stderr == b"bash: line 1: /a/y.txt: Read-only file system\n"
    assert "/y.txt" not in a._store.files


def test_write_grant_allows_write():
    a = _seed("x.txt", b"hi")
    ws = Workspace({"/a": (a, MountMode.WRITE)}, mode=MountMode.WRITE)
    ws.create_session("agent", mounts={"/a": MountMode.WRITE})

    async def run():
        return await ws.shell("echo new > /a/y.txt", session_id="agent")

    io = asyncio.run(run())
    assert io.exit_code == 0
    assert a._store.files.get("/y.txt") == b"new\n"


def test_grant_cannot_widen_read_mount():
    a = _seed("x.txt", b"hi")
    ws = Workspace({"/a": (a, MountMode.READ)})
    ws.create_session("agent", mounts={"/a": "write"})

    async def run():
        return await ws.shell("echo up > /a/y.txt", session_id="agent")

    io = asyncio.run(run())
    assert io.exit_code != 0
    assert io.stderr == b"bash: line 1: /a/y.txt: Read-only file system\n"


def test_the_user_root_mount_is_governed_like_any_other():
    root = _seed("root.txt", b"top\n")
    a = _seed("x.txt", b"hi")
    ws = Workspace(
        {"/": (root, MountMode.WRITE), "/a": (a, MountMode.WRITE)},
        mode=MountMode.WRITE,
    )
    ws.create_session(
        "no_root",
        profile={"mounts": {"/a": "write"}, "paths": {"hide": ["/root.txt"]}},
    )
    ws.create_session("root_ro", mounts={"/a": "write", "/": "read"})

    async def run():
        denied = await ws.shell("cat /root.txt", session_id="no_root")
        read_ok = await ws.shell("cat /root.txt", session_id="root_ro")
        write_denied = await ws.shell(
            "echo x > /root.txt", session_id="root_ro"
        )
        return denied, read_ok, write_denied

    denied, read_ok, write_denied = asyncio.run(run())
    assert denied.exit_code != 0
    assert b"No such file or directory" in (denied.stderr or b"")
    assert read_ok.exit_code == 0 and b"top" in (read_ok.stdout or b"")
    assert write_denied.exit_code != 0
    assert (
        write_denied.stderr
        == b"bash: line 1: /root.txt: Read-only file system\n"
    )


def test_implicit_root_keeps_pathless_commands_working():
    a = _seed("x.txt", b"hi")
    ws = Workspace({"/a": a})
    ws.create_session("agent", mounts={"/a": "read"})

    async def run():
        return await ws.shell("echo hi | wc -l", session_id="agent")

    io = asyncio.run(run())
    assert io.exit_code == 0
    assert (io.stdout or b"").strip() == b"1"


def test_exec_gate_is_per_session():
    a = _seed("x.txt", b"hi")
    ws = Workspace({"/e": (a, MountMode.EXEC)}, machines=[MontyRuntime()])
    ws.create_session("no_exec", mounts={"/e": "write"})
    ws.create_session("with_exec", mounts={"/e": "exec"})

    async def run():
        denied = await ws.shell("python -c 'print(1)'", session_id="no_exec")
        ok = await ws.shell("python -c 'print(1)'", session_id="with_exec")
        return denied, ok

    denied, ok = asyncio.run(run())
    assert denied.exit_code != 0
    assert ok.exit_code == 0 and b"1" in (ok.stdout or b"")


def test_ops_facade_respects_read_grant():
    a = _seed("x.txt", b"hi")
    ws = Workspace({"/a": (a, MountMode.WRITE)}, mode=MountMode.WRITE)
    sess = ws.create_session("agent", mounts={"/a": "read"})

    async def run():
        token = set_current_session(sess)
        try:
            assert await ws.vfs.read("/a/x.txt") == b"hi"
            with pytest.raises(ReadOnlyError, match="Read-only"):
                await ws.vfs.write("/a/y.txt", b"leaked")
            with pytest.raises(ReadOnlyError, match="Read-only"):
                await ws.vfs.rename("/a/x.txt", "/a/z.txt")
        finally:
            reset_caller(token)

    asyncio.run(run())


def test_invalid_role_rejected():
    a = _seed("x.txt", b"hi")
    ws = Workspace({"/a": a})
    with pytest.raises(ValueError):
        ws.create_session("agent", mounts={"/a": "admin"})


def test_filesystem_alias_roles():
    a = _seed("x.txt", b"hi")
    ws = Workspace({"/a": a})
    sess = ws.create_session("agent", mounts={"/a": "rw"})
    assert sess.mount_modes is not None
    assert sess.mount_modes["/a"] == MountMode.WRITE
    with pytest.raises(ValueError):
        ws.create_session("bits", mounts={"/a": "w"})


def test_tree_does_not_disclose_a_hidden_nested_mount():
    """`tree` crosses a mount boundary from the mount table alone.

    A crossing entry's row is synthesized as a directory without asking
    any backend, so the dispatcher never sees it and cannot refuse it:
    before the session filter, `tree /base` drew `private` and counted
    it, while `ls`, `find` and `du` on the same tree all hid it.
    """
    base = _seed("top.txt", b"public\n")
    private = _seed("secret.txt", b"SECRET\n")
    ws = Workspace({"/base": base, "/base/private": private})
    ws.create_session("agent", profile={"paths": {"hide": ["/base/private"]}})

    async def run():
        return await ws.shell("tree /base", session_id="agent")

    io = asyncio.run(run())
    assert io.exit_code == 0
    out = (io.stdout or b"").decode()
    assert "private" not in out
    assert out == "/base\n`-- top.txt\n\n1 directory, 1 file\n"


def test_tree_still_crosses_a_visible_nested_mount():
    """The filter must not cost a session the mounts it can see."""
    base = _seed("top.txt", b"public\n")
    inner = _seed("leaf.txt", b"deep\n")
    ws = Workspace({"/base": base, "/base/inner": inner})
    ws.create_session("agent", mounts={"/base": "read"})

    async def run():
        return await ws.shell("tree /base", session_id="agent")

    io = asyncio.run(run())
    assert io.exit_code == 0
    assert (io.stdout or b"").decode() == (
        "/base\n|-- inner\n|   `-- leaf.txt\n`-- top.txt\n\n"
        "2 directories, 2 files\n"
    )
