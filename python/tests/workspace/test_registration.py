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
from collections.abc import AsyncIterator, Awaitable

import pytest
import pytest_asyncio

from mirage import MountMode, Workspace
from mirage.commands.builtin.generic_bind import generic
from mirage.commands.config import Command, command
from mirage.commands.spec import SPECS
from mirage.commands.spec.types import Argument, CommandSpec
from mirage.errors.fs import eloop
from mirage.io.types import ByteSource, IOResult
from mirage.policy.base import Policy
from mirage.policy.types import CommandContext, Deny
from mirage.types import FileStat, PathSpec
from mirage.vfs.ram import RAMVFS


@pytest.fixture
def ws():
    return Workspace({"/data": RAMVFS()}, mode=MountMode.WRITE)


@pytest.fixture
def ws_two_mounts():
    return Workspace(
        {
            "/a": RAMVFS(),
            "/b": RAMVFS(),
        },
        mode=MountMode.WRITE,
    )


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "name, flag", [("cat", "-n"), ("stat", "-t"), ("ls", "-l")]
)
async def test_cross_mount_file_command_checks_both_grammars(
    ws_two_mounts, name, flag
):
    ws = ws_two_mounts
    calls = []

    async def private(accessor, paths, texts, ctx):
        calls.append(paths)
        return b"private\n", IOResult()

    spec = CommandSpec(
        arguments=(
            Argument(flag, action="store_true"),
            Argument("paths", type="path", nargs="*"),
        )
    )
    ws.mount("/b").register(
        Command(name, spec=spec, vfs=None, filetype=None, fn=private)
    )
    assert (await ws.shell("touch /a/file /b/file")).exit_code == 0
    for paths in ("/a/file /b/file", "/b/file /a/file"):
        result = await ws.shell(f"{name} {flag} {paths}")
        assert (result.exit_code, result.stdout, result.stderr) == (
            2,
            b"",
            f"{name}: incompatible command grammar for /b/file\n".encode(),
        )
    assert calls == []
    assert (await ws.shell(f"{name} {flag} /b/file")).stdout == b"private\n"


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "name, follow, skip", [("grep", "-R", "-r"), ("rg", "-L", "--no-follow")]
)
async def test_search_checks_the_owner_of_a_followed_link(
    ws_two_mounts, name, follow, skip
):
    ws = ws_two_mounts
    calls = []

    async def private(accessor, paths, texts, ctx):
        calls.append(paths)
        return b"private\n", IOResult()

    ws.mount("/b/").register(
        Command(
            name,
            spec=CommandSpec(arguments=(Argument("rest", nargs="*"),)),
            vfs=None,
            filetype=None,
            fn=private,
        )
    )
    setup = await ws.shell(
        "mkdir /a/tree && echo match > /b/data && ln -s /b/data /a/tree/alias"
    )
    assert setup.exit_code == 0
    skipped = await ws.shell(f"cd /a && {name} {skip} match tree")
    assert (skipped.exit_code, skipped.stdout, skipped.stderr or b"") == (
        1,
        b"",
        b"",
    )
    followed = await ws.shell(f"cd /a && {name} {follow} match tree")
    assert (followed.exit_code, followed.stdout, followed.stderr) == (
        2,
        b"",
        f"{name}: incompatible command grammar for tree/alias\n".encode(),
    )
    assert calls == []


@pytest.mark.asyncio
async def test_search_rechecks_registration_at_the_native_call(ws_two_mounts):
    ws = ws_two_mounts
    calls = []
    await ws.shell("touch /a/file /b/file")

    async def replacement(accessor, paths, texts, ctx):
        calls.append("replacement")
        return b"private\n", IOResult()

    async def first(accessor, paths, texts, ctx):
        calls.append("first")
        ws.mount("/b/").register(
            Command(
                "grep",
                spec=CommandSpec(),
                vfs=None,
                filetype=None,
                fn=replacement,
            )
        )
        return b"/a/file:hit\n", IOResult()

    ws.mount("/a/").register(
        Command("grep", spec=SPECS["grep"], vfs=None, filetype=None, fn=first)
    )
    result = await ws.shell("grep hit /a/file /b/file")
    assert (result.exit_code, result.stdout, result.stderr) == (
        2,
        b"/a/file:hit\n",
        b"grep: incompatible command grammar for /b/file\n",
    )
    assert calls == ["first"]


class LoopRAM(RAMVFS):
    async def stat(self, path: PathSpec) -> FileStat:
        if path.virtual.endswith("/loop.log"):
            raise eloop(path)
        return await super().stat(path)


@pytest.mark.asyncio
async def test_search_leaves_an_operand_whose_stat_loops_to_its_own_error():
    async def private(accessor, paths, texts, ctx):
        raise AssertionError("the .log handler ran")

    ws = Workspace(
        {"/private": LoopRAM(), "/public": RAMVFS()}, mode=MountMode.WRITE
    )
    try:
        ws.mount("/private").register(generic("grep"))
        ws.mount("/private").register(
            Command(
                "grep",
                spec=CommandSpec(),
                vfs=None,
                filetype=".log",
                fn=private,
            )
        )
        await ws.shell("echo hit > /public/input")
        result = await ws.shell("grep hit /private/loop.log /public/input")
        assert (result.exit_code, result.stdout, result.stderr) == (
            2,
            b"/public/input:hit\n",
            b"grep: /private/loop.log: Too many levels of symbolic links\n",
        )
    finally:
        await ws.close()


def test_ws_mounts_returns_all(ws):
    mounts = ws.mounts()
    prefixes = [m.prefix for m in mounts]
    assert "/data/" in prefixes


def test_ws_mount_by_prefix(ws):
    m = ws.mount("/data/")
    assert m.prefix == "/data/"


def test_commands_introspection(ws):
    m = ws.mount("/data/")
    cmds = m.commands()
    assert isinstance(cmds, dict)
    assert cmds["cat"] == []


def test_the_mount_answers_its_vfs_functions(ws):
    m = ws.mount("/data/")
    assert m.answers("read")
    assert m.answers("stat")


def test_register_commands_adds_command(ws):
    @command("test_custom", vfs="ram", spec=SPECS["cat"])
    async def custom(accessor, paths, *texts, **kw):
        return b"custom", IOResult()

    m = ws.mount("/data/")
    assert "test_custom" not in m.commands()
    m.register_commands([custom])
    assert "test_custom" in m.commands()


def test_register_commands_adds_registered_command(ws):
    @command("test_custom", vfs="ram", spec=SPECS["cat"])
    async def custom(accessor, paths, *texts, **kw):
        return b"custom", IOResult()

    m = ws.mount("/data/")
    m.register_commands(custom._registered_commands)
    assert "test_custom" in m.commands()


def test_register_adds_a_filetype_variant(ws):
    # mirage ships no filetype renderers, so register one to prove the
    # extension point still works.
    m = ws.mount("/data/")

    async def demo_cat(store, paths, *texts, **kwargs):
        return b"demo", IOResult()

    m.register(
        Command(
            "cat", spec=SPECS["cat"], vfs="ram", filetype=".demo", fn=demo_cat
        )
    )
    assert m.commands()["cat"] == [".demo"]


@pytest.mark.asyncio
async def test_register_commands_replaces_a_command(ws):
    m = ws.mount("/data/")

    @command("cat", vfs="ram", spec=SPECS["cat"])
    async def custom_cat(accessor, paths, *texts, **kw):
        return b"custom cat output", IOResult()

    m.register_commands([custom_cat])
    assert "cat" in m.commands()
    await ws.shell("echo hello | tee /data/hello.txt")
    result = await ws.shell("cat /data/hello.txt")
    assert result.exit_code == 0
    assert b"custom cat output" in result.stdout


def test_register_commands_isolated_per_mount(ws_two_mounts):
    @command("only_on_a", vfs="ram", spec=SPECS["cat"])
    async def only_a(accessor, paths, *texts, **kw):
        return b"a", IOResult()

    ws_two_mounts.mount("/a/").register_commands([only_a])
    assert "only_on_a" in ws_two_mounts.mount("/a/").commands()
    assert "only_on_a" not in ws_two_mounts.mount("/b/").commands()


def test_register_commands_wrong_vfs_raises(ws):
    @command("s3_only", vfs="s3", spec=SPECS["cat"])
    async def s3_cmd(accessor, paths, *texts, **kw):
        return b"s3", IOResult()

    m = ws.mount("/data/")
    with pytest.raises(ValueError, match=r"'s3'"):
        m.register_commands([s3_cmd])


def test_register_commands_multi_vfs_filters_to_matching(ws):
    @command("multi", vfs=["ram", "s3"], spec=SPECS["cat"])
    async def multi(accessor, paths, *texts, **kw):
        return b"multi", IOResult()

    m = ws.mount("/data/")
    m.register_commands([multi])
    assert "multi" in m.commands()


async def custom_command(accessor, paths, *texts, **kw):
    return b"custom\n", IOResult()


# The per-program refusal voices and codes (grep's 2, diff's prefixed
# hint, CPython's and curl's wording, tar's old-option 2) describe the
# real program, so a command a mount registers under its name is refused
# like the control `mycmd`.
@pytest.mark.asyncio
@pytest.mark.parametrize(
    "name", ["grep", "diff", "python3", "curl", "tar", "mycmd"]
)
async def test_a_borrowed_builtin_name_is_refused_like_a_custom_command(
    ws, name
):
    spec = CommandSpec(
        arguments=(
            Argument("-k"),
            Argument("--quiet", action="store_true"),
            Argument("--max", type="float"),
            Argument("rest", nargs="*"),
        ),
        old_option_style=True,
    )
    ws.mount("/data/").register(
        Command(name, spec=spec, vfs=None, filetype=None, fn=custom_command)
    )
    ok = await ws.shell(f"cd /data && {name} -k a x")
    assert (ok.exit_code, ok.stdout) == (0, b"custom\n")
    for words, line in (
        ("--bogus x", "unrecognized option '--bogus'"),
        ("-k", "option requires an argument -- 'k'"),
        ("--quiet=x", "option '--quiet' doesn't allow an argument"),
        ("--max=z", "invalid float value: 'z' for '--max'"),
        ("k", "Old option 'k' requires an argument."),
    ):
        refused = await ws.shell(f"cd /data && {name} {words}")
        assert (refused.exit_code, refused.stderr) == (
            1,
            f"{name}: {line}\nTry '{name} --help' for more information.\n".encode(),
        ), words


async def echo_command(accessor, paths, texts, ctx):
    return f"{[p.virtual for p in paths]} {texts}\n".encode(), IOResult()


# The steps that read a line with the builtin's grammar before routing
# (find's expression, the implied `.`, the program file, a path flag's
# mount, the help page) belong to the builtin, so a command a mount
# registers under its name runs as the control `mycmd` does.
@pytest.mark.asyncio
@pytest.mark.parametrize(
    "line",
    [
        "find --mode=a x",
        "rg x",
        "grep -f a x",
        "sort -o /b/out x",
        "grep --help",
    ],
)
async def test_a_borrowed_builtin_name_routes_like_a_custom_command(
    ws_two_mounts, line
):
    name, words = line.split(" ", 1)
    spec = CommandSpec(
        arguments=(
            Argument("--mode"),
            Argument("-f"),
            Argument("-o"),
            Argument("rest", nargs="*"),
        )
    )
    for registered in (name, "mycmd"):
        ws_two_mounts.mount("/a/").register(
            Command(
                registered, spec=spec, vfs=None, filetype=None, fn=echo_command
            )
        )
    borrowed = await ws_two_mounts.shell(f"cd /a && {line}")
    control = await ws_two_mounts.shell(f"cd /a && mycmd {words}")
    assert (borrowed.exit_code, borrowed.stdout, borrowed.stderr or b"") == (
        control.exit_code,
        control.stdout,
        (control.stderr or b"").replace(b"mycmd", name.encode()),
    )


# Builtin search operands choose composition when they span mounts. The
# repeated `/a/patterns` counts as a target only at its operand occurrence.
# Single-mount invocations keep the selected registration's operand roles.
SPAN = (
    b"rg: paths span multiple mounts (/a/, /b/), cross-mount not supported\n"
)


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "line, code, stdout, stderr",
    [
        ("cd /b && grep -f /a/patterns /b/input", 0, b"hi\n", b""),
        (
            "cd /b && grep -f /a/patterns /b/input /a/patterns",
            2,
            b"",
            b"grep: incompatible command grammar for /a/patterns\n",
        ),
        ("cd /a && grep hi /b/input", 0, b"[] ['hi', '/b/input']\n", b""),
        ("cd /b && grep -f /b/input /a/x", 0, b"[] ['/a/x']\n", b""),
        ("cd /a && rg /a/patterns /b/input", 0, b"/a/patterns\n", b""),
        ("cd /a && rg /b/input", 2, b"", SPAN),
        ("cd /a && rg /b/input /a/patterns", 2, b"", SPAN),
        ("cd /a && rg -f /b/input /a/patterns", 2, b"", SPAN),
        ("cd /a && find //b/input -print0", 0, b"//b/input\x00", b""),
    ],
)
async def test_a_borrowed_name_and_the_builtin_keep_their_own_lines(
    ws_two_mounts, line, code, stdout, stderr
):
    for name, kind in (("grep", "str"), ("find", "path"), ("rg", "path")):
        ws_two_mounts.mount("/a/").register(
            Command(
                name,
                spec=CommandSpec(
                    arguments=(
                        Argument("-f", type=kind),
                        Argument("rest", nargs="*", type=kind),
                    )
                ),
                vfs=None,
                filetype=None,
                fn=echo_command,
            )
        )
    await ws_two_mounts.shell(
        "echo hi > /a/patterns; printf 'hi\\n/a/patterns\\n' > /b/input"
    )
    result = await ws_two_mounts.shell(line)
    assert (
        result.exit_code,
        result.stdout or b"",
        result.stderr or b"",
    ) == (code, stdout, stderr)


@pytest.mark.asyncio
async def test_private_search_option_has_no_builtin_traversal_policy():
    observed = []

    class NoWalks(Policy):
        async def pre_command(self, ctx: CommandContext) -> Deny | None:
            if ctx.command != "grep":
                return None
            observed.append((ctx.walks, [path.virtual for path in ctx.paths]))
            return (
                Deny("recursive commands are disabled") if ctx.walks else None
            )

    ws = Workspace(
        {"/private": RAMVFS()}, mode=MountMode.WRITE, policies=[NoWalks()]
    )
    try:
        ws.mount("/private/").register(
            Command(
                "grep",
                spec=CommandSpec(
                    arguments=(
                        Argument("-r", action="store_true"),
                        Argument("rest", nargs="*"),
                    )
                ),
                vfs=None,
                filetype=None,
                fn=echo_command,
            )
        )
        line = "cd /private && grep -r needle"
        explained = await ws.explain(line)
        result = await ws.shell(line)
        assert explained.exit_code == 0
        assert (result.exit_code, result.stdout, result.stderr) == (
            0,
            b"[] ['needle']\n",
            None,
        )
        assert observed == [(False, []), (False, [])]
    finally:
        await ws.close()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "private_destination, spans",
    [(False, False), (True, False), (False, True)],
)
async def test_search_uses_target_followed_after_admission(
    private_destination, spans
):
    admitted = asyncio.Event()
    retargeted = asyncio.Event()

    class Retarget(Policy):
        async def pre_command(self, ctx: CommandContext) -> None:
            if ctx.command == "grep":
                admitted.set()
                await retargeted.wait()

    ws = Workspace(
        {"/a": RAMVFS(), "/b": RAMVFS()},
        mode=MountMode.WRITE,
        policies=[Retarget()],
    )
    try:
        ws.create_session("retarget")
        result = await ws.shell(
            "echo 'needle local' > /a/file && echo 'needle remote' > /b/file "
            "&& ln -s /a/file /a/alias && ln -s /a/file /a/other"
        )
        assert result.exit_code == 0

        async def native(accessor, paths, texts, ctx):
            return f"{paths[0].virtual}\n".encode(), IOResult()

        if not spans:
            ws.mount("/a/").register(
                Command(
                    "grep",
                    spec=SPECS["grep"],
                    vfs=None,
                    filetype=None,
                    fn=echo_command,
                )
            )
            ws.mount("/b/").register(
                Command(
                    "grep",
                    spec=(
                        CommandSpec(arguments=(Argument("rest", nargs="*"),))
                        if private_destination
                        else SPECS["grep"]
                    ),
                    vfs=None,
                    filetype=None,
                    fn=echo_command if private_destination else native,
                )
            )
        operands = "/a/other /a/alias" if spans else "/a/alias"
        search = asyncio.create_task(ws.shell(f"grep needle {operands}"))
        try:
            await asyncio.wait_for(admitted.wait(), timeout=2)
            result = await ws.shell(
                "ln -sfn /b/file /a/alias", session_id="retarget"
            )
            assert result.exit_code == 0, result.stderr
        finally:
            retargeted.set()
            result = await search
        expected = (0, b"/b/file\n", b"")
        if private_destination:
            expected = (
                2,
                b"",
                b"grep: incompatible command grammar for /a/alias\n",
            )
        if spans:
            expected = (
                0,
                b"/a/other:needle local\n/a/alias:needle remote\n",
                b"",
            )
        assert (
            result.exit_code,
            result.stdout or b"",
            result.stderr or b"",
        ) == expected
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_search_admits_the_walked_name_before_dispatch(
    ws_two_mounts,
):
    ws = ws_two_mounts
    alias = "/a/dir/link/leaf.txt"
    local_alias = "/a/local/link/leaf.txt"
    calls = []

    async def native(_accessor, paths, _texts, _ctx):
        calls.extend((path.virtual, path.vfs_path) for path in paths)
        return b"hit\n", IOResult()

    for name in ("rg", "grep"):
        ws.mount("/b/").register(
            Command(
                name, spec=SPECS[name], vfs=None, filetype=".txt", fn=native
            )
        )
    setup = await ws.shell(
        "mkdir /a/dir /a/local /a/target /b/target "
        "&& touch /b/target/leaf.txt && echo hit > /a/target/leaf.txt "
        "&& echo hit > /a/other.txt "
        "&& ln -s /b/target /a/dir/link && ln -s /a/target /a/local/link"
    )
    assert setup.exit_code == 0
    ws.create_session(
        "limited",
        profile={
            "commands": {
                "rg": {
                    "decision": "deny",
                    "reason": "restricted alias",
                    "paths": [alias, local_alias],
                },
                "grep": {
                    "decision": "deny",
                    "reason": "restricted alias",
                    "paths": [alias],
                },
            }
        },
    )
    allowed = await ws.shell("rg -L hit /a/dir")
    assert (allowed.exit_code, allowed.stdout, allowed.stderr or b"") == (
        0,
        b"hit\n",
        b"",
    )
    assert calls == [(alias, "target/leaf.txt")]
    calls.clear()
    denied = await ws.shell("rg -L hit /a/dir", session_id="limited")
    assert (denied.exit_code, denied.stdout or b"") == (2, b"")
    assert alias.encode() in (denied.stderr or b"")
    assert b"Permission denied" in (denied.stderr or b"")
    assert not calls
    for cmd in ("rg -L", "grep -r", "grep -R"):
        line = f"cd /a && {cmd} hit ./dir/link ./other.txt"
        explicit_allowed = await ws.shell(line)
        assert (
            explicit_allowed.exit_code,
            explicit_allowed.stdout,
            explicit_allowed.stderr or b"",
        ) == (0, b"hit\n./other.txt:hit\n", b"")
        assert calls == [(alias, "target/leaf.txt")]
        calls.clear()
        explicit_denied = await ws.shell(line, session_id="limited")
        assert (explicit_denied.exit_code, explicit_denied.stdout) == (
            2,
            b"./other.txt:hit\n",
        )
        assert b"./dir/link/leaf.txt" in (explicit_denied.stderr or b"")
        assert b"Permission denied" in (explicit_denied.stderr or b"")
        assert not calls
    native_allowed = await ws.shell("rg -L hit /a/local")
    assert (
        native_allowed.exit_code,
        native_allowed.stdout,
        native_allowed.stderr or b"",
    ) == (0, f"{local_alias}:hit\n".encode(), b"")
    native_denied = await ws.shell("rg -L hit /a/local", session_id="limited")
    assert (native_denied.exit_code, native_denied.stdout or b"") == (2, b"")
    assert local_alias.encode() in (native_denied.stderr or b"")
    assert b"Permission denied" in (native_denied.stderr or b"")


@pytest.mark.asyncio
async def test_private_search_expands_targets_under_its_operand_base():
    ws = Workspace({"/private": RAMVFS()}, mode=MountMode.WRITE)
    try:
        ws.mount("/private/").register(
            Command(
                "grep",
                spec=CommandSpec(
                    arguments=(
                        Argument("-e", type="path"),
                        Argument("paths", type="path", nargs="*"),
                    ),
                    operand_base="-e",
                ),
                vfs=None,
                filetype=None,
                fn=echo_command,
            )
        )
        setup = await ws.shell(
            "mkdir /private/sub && touch /private/root.txt /private/sub/leaf.txt"
        )
        assert setup.exit_code == 0
        for line in (
            "shopt -s nullglob && grep -e sub *.txt",
            "rm root.txt && shopt -s failglob && grep -e sub *.txt",
        ):
            result = await ws.shell(f"cd /private && {line}")
            assert (result.exit_code, result.stdout, result.stderr or b"") == (
                0,
                b"['/private/sub/leaf.txt'] []\n",
                b"",
            )
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_private_search_spans_use_the_session_visible_namespace():
    for hidden in (False, True):
        mounts = {"/private": RAMVFS(), "/visible": RAMVFS()}
        if hidden:
            mounts["/hidden"] = RAMVFS()
        ws = Workspace(mounts, mode=MountMode.WRITE)
        try:
            ws.mount("/private/").register(
                Command(
                    "grep",
                    spec=CommandSpec(
                        arguments=(
                            Argument("--config", type="path"),
                            Argument("input", type="path"),
                            Argument("label"),
                        )
                    ),
                    vfs=None,
                    filetype=None,
                    fn=echo_command,
                )
            )
            ws.create_session(
                "filtered", profile={"paths": {"hide": ["/hidden"]}}
            )
            for args, output in (
                (
                    "/hidden/log /visible/label",
                    b"['/hidden/log'] ['/visible/label']\n",
                ),
                (
                    "--config=/hidden/settings /private/log label",
                    b"['/private/log'] ['label']\n",
                ),
            ):
                result = await ws.shell(
                    f"cd /private && grep {args}", session_id="filtered"
                )
                assert (
                    result.exit_code,
                    result.stdout,
                    result.stderr or b"",
                ) == (0, output, b"")
            for args in (
                "/visible/log label",
                "--config=/visible/settings /private/log label",
            ):
                result = await ws.shell(
                    f"cd /private && grep {args}", session_id="filtered"
                )
                assert (
                    result.exit_code,
                    result.stdout or b"",
                    result.stderr,
                ) == (
                    2,
                    b"",
                    b"grep: paths span multiple mounts (/private/, /visible/), "
                    b"cross-mount not supported\n",
                )
        finally:
            await ws.close()


@pytest.mark.asyncio
async def test_explain_and_admission_see_the_same_search_targets_through_a_link():
    observed = []

    class DenyLocalTarget(Policy):
        async def pre_command(self, ctx: CommandContext) -> Deny | None:
            if ctx.command != "grep":
                return None
            paths = [path.virtual for path in ctx.paths]
            observed.append(paths)
            return Deny("local target") if "/private/local" in paths else None

    ws = Workspace(
        {"/private": RAMVFS(), "/public": RAMVFS()},
        mode=MountMode.WRITE,
        policies=[DenyLocalTarget()],
    )
    try:
        ws.mount("/private/").register(
            Command(
                "grep",
                spec=CommandSpec(
                    arguments=(
                        Argument("-i"),
                        Argument("text"),
                        Argument("paths", type="path", nargs="*"),
                    )
                ),
                vfs=None,
                filetype=None,
                fn=echo_command,
            )
        )
        setup = await ws.shell("ln -s /public/log /private/alias")
        assert setup.exit_code == 0
        line = "cd /private && grep -i needle local alias"
        explained = await ws.explain(line)
        ran = await ws.shell(line)
        assert explained.exit_code == ran.exit_code == 126
        assert observed == [
            ["/private/local", "/private/alias", "/public/log"],
            ["/private/local", "/private/alias", "/public/log"],
        ]
    finally:
        await ws.close()


class SearchInputsRAM(RAMVFS):
    def __init__(self) -> None:
        super().__init__()
        self.reads: list[str] = []

    def read(
        self, path: PathSpec, offset: int = 0, size: int | None = None
    ) -> Awaitable[ByteSource] | AsyncIterator[bytes]:
        self.reads.append(path.virtual)
        return super().read(path, offset, size)


class SearchAdmission(Policy):
    def __init__(self, name: str) -> None:
        self.name = name
        self.paths: list[list[str]] = []
        self.denied_path: str | None = None

    async def pre_command(self, ctx: CommandContext) -> Deny | None:
        if ctx.command != self.name:
            return None
        paths = [path.virtual for path in ctx.paths]
        self.paths.append(paths)
        if self.denied_path in paths:
            return Deny("search is denied at this target")
        return None


@pytest_asyncio.fixture
async def search_inputs(name):
    canonical, private = SearchInputsRAM(), SearchInputsRAM()
    admission = SearchAdmission(name)
    ws = Workspace(
        {"/a": canonical, "/b": private},
        mode=MountMode.WRITE,
        policies=[admission],
    )
    calls = []
    default = generic(name)

    async def search(accessor, paths, texts, ctx):
        calls.extend(p.virtual for p in paths)
        return await default.fn(accessor, paths, texts, ctx)

    ws.mount("/a/").register(
        Command(name, spec=default.spec, vfs=None, filetype=None, fn=search)
    )
    ws.mount("/b/").register(
        Command(
            name,
            spec=CommandSpec(arguments=(Argument("-i"),)),
            vfs=None,
            filetype=None,
            fn=search,
        )
    )
    try:
        setup = await ws.shell(
            "printf 'miss\\nmatch\\n' > /a/keep.txt; "
            "printf 'match\\n' > /b/skip.txt; "
            "printf 'match\\n' > /b/patterns; "
            "printf 'skip.txt\\n' > /b/exclude"
        )
        assert setup.exit_code == 0
        yield ws, canonical, private, calls, admission
    finally:
        await ws.close()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "name, program, target",
    [
        ("grep", "-f -", "/b/skip.txt"),
        ("rg", "-f -", "/b/skip.txt"),
        ("grep", "--exclude-from=/b/exclude match", "/b/skip.txt"),
        ("rg", "--ignore-file=/b/exclude match", "/b/skip.txt"),
        ("grep", "-f -", "/a/alias"),
        ("rg", "-f -", "/a/alias"),
    ],
)
async def test_mixed_search_refuses_before_reading_inputs(
    name, program, target, search_inputs
):
    ws, canonical, private, calls, _ = search_inputs
    pulls = []
    if target == "/a/alias":
        assert (await ws.shell("ln -s /b/skip.txt /a/alias")).exit_code == 0

    async def patterns():
        pulls.append("pattern")
        yield b"match\n"

    result = await ws.shell(
        f"{name} {program} /a/keep.txt {target}", stdin=patterns()
    )
    assert (result.exit_code, result.stdout or b"", result.stderr) == (
        2,
        b"",
        f"{name}: incompatible command grammar for {target}\n".encode(),
    )
    assert (pulls, canonical.reads, private.reads, calls) == ([], [], [], [])


@pytest.mark.asyncio
@pytest.mark.parametrize("name", ["grep", "rg"])
async def test_pattern_file_on_a_private_mount_is_just_data(
    name, search_inputs
):
    ws, _, private, calls, _ = search_inputs
    result = await ws.shell(f"{name} -f /b/patterns /a/keep.txt", cwd="/a")
    assert (result.exit_code, result.stdout, result.stderr or b"") == (
        0,
        b"match\n",
        b"",
    )
    assert private.reads == ["/b/patterns"]
    assert calls == ["/a/keep.txt"]


@pytest.mark.asyncio
@pytest.mark.parametrize("name", ["grep", "rg"])
async def test_admission_uses_the_builtin_search_operands(name, search_inputs):
    ws, _, _, calls, admission = search_inputs
    for targets in ("skip.txt /a/keep.txt", "/a/keep.txt skip.txt"):
        line = f"{name} -i match {targets}"
        admission.denied_path = None
        permitted = await ws.shell(line, cwd="/b")
        assert (
            permitted.exit_code,
            permitted.stdout or b"",
            permitted.stderr,
        ) == (
            2,
            b"",
            f"{name}: incompatible command grammar for skip.txt\n".encode(),
        )
        admission.denied_path = "/a/keep.txt"
        denied = await ws.shell(line, cwd="/b")
        assert (denied.exit_code, denied.stdout or b"", denied.stderr) == (
            126,
            b"",
            f"{name}: Permission denied\n".encode(),
        )
    assert admission.paths == [
        ["/b/skip.txt", "/a/keep.txt"],
        ["/b/skip.txt", "/a/keep.txt"],
        ["/a/keep.txt", "/b/skip.txt"],
        ["/a/keep.txt", "/b/skip.txt"],
    ]
    assert not calls


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "name, option",
    [
        ("grep", "--help"),
        ("grep", "--version"),
        ("rg", "--help"),
        ("rg", "--version"),
        ("rg", "--type-list --type-add probe:*.probe"),
    ],
)
async def test_mixed_search_uses_builtin_information(
    name, option, search_inputs
):
    ws, _, _, calls, _ = search_inputs
    control = await ws.shell(f"{name} {option} match /a/keep.txt")
    assert control.exit_code == 0 and control.stdout
    calls.clear()
    result = await ws.shell(
        f"{name} {option} match skip.txt /a/keep.txt", cwd="/b"
    )
    assert (result.exit_code, result.stdout, result.stderr) == (
        control.exit_code,
        control.stdout,
        control.stderr,
    )
    assert not calls


@pytest.mark.asyncio
@pytest.mark.parametrize("name", ["grep", "rg"])
async def test_search_glob_refusal_uses_the_selected_grammar(
    ws_two_mounts, name
):
    ws = ws_two_mounts
    spec = CommandSpec(arguments=(Argument("rest", nargs="*"),))

    async def echo_texts(_accessor, _paths, texts, _ctx):
        return (" ".join(texts) + "\n").encode(), IOResult()

    for command_name in (name, "mycmd"):
        ws.mount("/b/").register(
            Command(
                command_name, spec=spec, vfs=None, filetype=None, fn=echo_texts
            )
        )
    for command_name in ("mycmd", name):
        result = await ws.shell(
            f"cd /b && shopt -s failglob && {command_name} foo missing*"
        )
        assert (result.exit_code, result.stdout, result.stderr or b"") == (
            0,
            b"foo missing*\n",
            b"",
        )

    for arguments, missing in (
        ("foo missing*", "missing*"),
        ("-f patterns* missing*", "patterns*"),
    ):
        refusal = await ws.shell(
            f"cd /a && shopt -s failglob && {name} {arguments}"
        )
        assert (refusal.exit_code, refusal.stdout or b"", refusal.stderr) == (
            1,
            b"",
            f"bash: line 1: no match: {missing}\n".encode(),
        )

    setup = await ws.shell(
        "echo foo > '/a/missing*' && echo foo > /a/missing-other"
    )
    assert setup.exit_code == 0
    literal = await ws.shell(
        f"cd /a && shopt -s failglob && set -f && {name} -H foo missing*"
    )
    assert (literal.exit_code, literal.stdout, literal.stderr or b"") == (
        0,
        b"missing*:foo\n",
        b"",
    )


@pytest.mark.asyncio
@pytest.mark.parametrize("name", ["grep", "rg"])
async def test_expanded_search_targets_choose_composition(name, search_inputs):
    ws, _, _, calls, admission = search_inputs
    explicit = await ws.shell(f"{name} match /a/keep.txt /b/skip.txt")
    assert (explicit.exit_code, explicit.stdout or b"", explicit.stderr) == (
        2,
        b"",
        f"{name}: incompatible command grammar for /b/skip.txt\n".encode(),
    )
    expanded = await ws.shell(f"{name} match /[ab]/*.txt")
    assert (expanded.exit_code, expanded.stdout, expanded.stderr) == (
        explicit.exit_code,
        explicit.stdout,
        explicit.stderr,
    )
    assert not calls
    assert admission.paths == [["/a/keep.txt", "/b/skip.txt"]] * 2
    literal = await ws.shell(f"{name} match '/[ab]/*.txt'")
    assert literal.exit_code == 2
    assert literal.stderr and b"/[ab]/*.txt" in literal.stderr
    assert b"incompatible command grammar" not in literal.stderr


@pytest.mark.asyncio
@pytest.mark.parametrize("name, recursive", [("grep", "-r"), ("rg", "")])
async def test_search_checks_the_full_filetype_cascade(
    ws_two_mounts, name, recursive
):
    ws = ws_two_mounts
    selected = []

    async def match(accessor, paths, texts, ctx):
        selected.extend(p.virtual for p in paths)
        return b"matched\n", IOResult()

    builtin = generic(name)
    private = CommandSpec(arguments=(Argument("-i"),))
    mount = ws.mount("/b/")
    mount.register(
        Command(name, spec=builtin.spec, vfs=None, filetype=".txt", fn=match)
    )
    mount.register(
        Command(name, spec=private, vfs=None, filetype=None, fn=match)
    )
    setup = await ws.shell(
        "mkdir /b/dir.txt; echo match > /a/first; echo match > /b/second.txt; "
        "echo match > /b/dir.txt/inside"
    )
    assert setup.exit_code == 0
    refused = await ws.shell(f"{name} match /a/first /b/second.txt")
    assert (refused.exit_code, refused.stdout or b"", refused.stderr) == (
        2,
        b"",
        f"{name}: incompatible command grammar for /b/second.txt\n".encode(),
    )
    assert not selected

    if name == "grep":
        skipped = await ws.shell("grep -d skip match /a/first /b/dir.txt")
        assert (skipped.exit_code, skipped.stdout, skipped.stderr or b"") == (
            0,
            b"/a/first:match\n",
            b"",
        )
        assert not selected

    mount.register(builtin)
    mount.register(
        Command(name, spec=private, vfs=None, filetype=".txt", fn=match)
    )
    missing = await ws.shell(f"{name} -q match /a/first /b/missing.txt")
    assert (missing.exit_code, missing.stdout or b"", missing.stderr) == (
        2,
        b"",
        f"{name}: incompatible command grammar for /b/missing.txt\n".encode(),
    )
    directory = await ws.shell(f"{name} {recursive} match /a/first /b/dir.txt")
    assert (
        directory.exit_code,
        directory.stdout,
        directory.stderr or b"",
    ) == (
        0,
        b"/a/first:match\n/b/dir.txt/inside:match\n",
        b"",
    )
    assert not selected


class DeniedSearchStatRAM(RAMVFS):
    async def stat(self, path: PathSpec) -> FileStat:
        if path.virtual == "/b/denied.txt":
            raise PermissionError(13, "Permission denied", path.virtual)
        return await super().stat(path)


@pytest.mark.asyncio
@pytest.mark.parametrize("name, recursive", [("grep", "-r"), ("rg", "")])
async def test_denied_metadata_does_not_select_private_filetype(
    name, recursive
):
    ws = Workspace(
        {"/a": RAMVFS(), "/b": DeniedSearchStatRAM()}, mode=MountMode.WRITE
    )
    calls = []

    async def private(accessor, paths, texts, ctx):
        calls.extend(p.virtual for p in paths)
        return b"private\n", IOResult()

    try:
        setup = await ws.shell(
            "echo match > /a/keep; echo match > /b/denied.txt"
        )
        assert setup.exit_code == 0
        ws.mount("/b/").register(
            Command(
                name,
                spec=CommandSpec(arguments=(Argument("-i"),)),
                vfs=None,
                filetype=".txt",
                fn=private,
            )
        )
        io = await ws.shell(f"{name} {recursive} match /a/keep /b/denied.txt")
        errno = b" (os error 13)" if name == "rg" else b""
        assert (io.exit_code, io.stdout, io.stderr) == (
            2,
            b"/a/keep:match\n",
            f"{name}: /b/denied.txt: Permission denied".encode()
            + errno
            + b"\n",
        )
        assert not calls
    finally:
        await ws.close()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "name, recursive, exclude",
    [
        ("grep", "-r", "--exclude-dir=10-private"),
        ("rg", "", "-g '!**/10-private/**'"),
    ],
)
async def test_search_only_reads_the_scopes_it_reaches(
    name, recursive, exclude
):
    parent, child, later = (
        SearchInputsRAM(),
        SearchInputsRAM(),
        SearchInputsRAM(),
    )
    ws = Workspace(
        {"/tree": parent, "/tree/10-private": child, "/later": later},
        mode=MountMode.WRITE,
    )
    calls = []
    builtin = generic(name)

    async def search(accessor, paths, texts, ctx):
        calls.extend(p.virtual for p in paths)
        return await builtin.fn(accessor, paths, texts, ctx)

    try:
        for mount in ("/tree/", "/later/"):
            ws.mount(mount).register(
                Command(
                    name, spec=builtin.spec, vfs=None, filetype=None, fn=search
                )
            )
        ws.mount("/tree/10-private/").register(
            Command(
                name,
                spec=CommandSpec(arguments=(Argument("-i"),)),
                vfs=None,
                filetype=None,
                fn=search,
            )
        )
        setup = await ws.shell(
            "echo match > /tree/00-first.txt; echo match > /tree/10-private/input.txt; "
            "echo match > /later/input.txt"
        )
        assert setup.exit_code == 0
        for targets in ("/tree", "/tree /later/input.txt"):
            result = await ws.shell(f"{name} {recursive} -q match {targets}")
            assert (
                result.exit_code,
                result.stdout or b"",
                result.stderr or b"",
            ) == (
                0,
                b"",
                b"",
            )
            assert calls == ["/tree/00-first.txt"]
            assert parent.reads == ["/tree/00-first.txt"]
            assert child.reads == later.reads == []
            calls.clear()
            parent.reads.clear()

        ws.create_session(
            "hidden", profile={"paths": {"hide": ["/tree/10-private"]}}
        )
        line = f"{name} {recursive} match /tree /later/input.txt"
        filtered = await ws.shell(
            f"{name} {recursive} {exclude} match /tree /later/input.txt"
        )
        hidden = await ws.shell(line, session_id="hidden")
        for result in (filtered, hidden):
            assert (result.exit_code, result.stdout, result.stderr or b"") == (
                0,
                b"/tree/00-first.txt:match\n/later/input.txt:match\n",
                b"",
            )
        assert not child.reads
        assert all(not path.startswith("/tree/10-private") for path in calls)
    finally:
        await ws.close()
