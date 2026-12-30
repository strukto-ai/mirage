import re
from collections.abc import AsyncIterator, Callable
from dataclasses import dataclass, field

import pytest
import pytest_asyncio

from mirage import MountMode, Workspace
from mirage.commands.registry import command
from mirage.commands.spec import SPECS
from mirage.commands.spec.flag_view import FlagBag, FlagView
from mirage.commands.spec.types import Argument, CommandSpec, FlagValue
from mirage.commands.types import CommandFn, Context
from mirage.core.api.base import BackendClient
from mirage.io.types import IOResult, materialize
from mirage.types import PathSpec
from mirage.vfs.ram import RAMVFS
from mirage.workspace.executor.command.flags import parse_flags
from mirage.workspace.executor.command.grammar import read_alike, respelled


def _switches(*names: str) -> tuple[Argument, ...]:
    return tuple(Argument(name, action="store_true") for name in names)


FILES = Argument("paths", type="path", nargs="*")
PATTERN = Argument("pattern", nargs="?")
GREP = CommandSpec(arguments=(*_switches("-i", "-n", "-r"), PATTERN, FILES))
# -x is a switch to the builtin and takes a value here.
OTHER_GREP = CommandSpec(
    arguments=(Argument("-e"), Argument("-x"), PATTERN, FILES)
)
CAT = CommandSpec(arguments=(*_switches("-n"), FILES))
STAT = CommandSpec(arguments=(Argument("-c"), FILES))
# -c names a file here, and a text to the builtin.
OTHER_STAT = CommandSpec(arguments=(Argument("-c", type="path"), FILES))
LS = CommandSpec(arguments=(*_switches("-a", "-l", "-R", "-t"), FILES))


@dataclass
class _Own:
    """A mount's own commands, which note what each run was handed."""

    calls: list[tuple[str, dict[str, FlagValue], list[str], list[str]]] = (
        field(default_factory=list)
    )

    def command(
        self,
        name: str,
        spec: CommandSpec,
        prints: Callable[..., str],
        filetype: str | None = None,
    ) -> CommandFn:
        async def handler(
            client: BackendClient,
            paths: list[PathSpec],
            texts: list[str],
            ctx: Context,
        ) -> tuple[bytes, IOResult]:
            flags = {k: v for k, v in ctx.flags.items() if v}
            self.calls.append((name, flags, texts, [p.virtual for p in paths]))
            out = [prints(path.virtual, flags) for path in paths]
            return "".join(out).encode(), IOResult()

        return command(name, vfs="ram", spec=spec, filetype=filetype)(handler)


def _listing(path: str, flags: dict[str, FlagValue]) -> str:
    if re.search(r"/[ab]$", path):
        return f"{path}\n"
    return f"{path}:\na\nb\n" if flags.get("R") else "a\nb\n"


@pytest_asyncio.fixture
async def own() -> AsyncIterator[tuple[Workspace, _Own]]:
    ws = Workspace(
        {
            "/ram": (RAMVFS(), MountMode.WRITE),
            "/own": (RAMVFS(), MountMode.WRITE),
            "/own/in": (RAMVFS(), MountMode.WRITE),
            "/other": (RAMVFS(), MountMode.WRITE),
            "/last": (RAMVFS(), MountMode.WRITE),
        }
    )
    seeded = await ws.shell(
        "printf 'one\\nNEEDLE own\\n' | tee /own/a /own/b /other/a > /ram/a;"
        " printf 'needle in\\n' > /own/in/c"
    )
    assert seeded.exit_code == 0
    said = _Own()
    ws.mount("/own/").register_commands(
        [
            said.command("grep", GREP, lambda path, _: f"{path}:own\n"),
            said.command("cat", CAT, lambda path, _: "x\ny\n"),
            said.command("stat", STAT, lambda path, _: f"own {path}\n"),
            said.command("ls", LS, _listing),
        ]
    )
    ws.mount("/other/").register_commands(
        [
            said.command(
                "grep", OTHER_GREP, lambda path, _: f"{path}:other\n"
            ),
            said.command(
                "stat", OTHER_STAT, lambda path, _: f"{path}:other\n"
            ),
        ]
    )
    yield ws, said
    await ws.close()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "line,printed,calls",
    [
        (
            "grep -in needle /own/a /ram/a",
            "/own/a:own\n/ram/a:2:NEEDLE own\n",
            [("grep", {"i": True, "n": True}, ["needle"], ["/own/a"])],
        ),
        (
            "grep -i needle /ram/a /own/a /own/b",
            "/ram/a:NEEDLE own\n/own/a:own\n/own/b:own\n",
            [
                ("grep", {"i": True}, ["needle"], ["/own/a"]),
                ("grep", {"i": True}, ["needle"], ["/own/b"]),
            ],
        ),
        (
            "cat -n /own/a /ram/a",
            "     1\tx\n     2\ty\n     3\tone\n     4\tNEEDLE own\n",
            [("cat", {}, [], ["/own/a"])],
        ),
        (
            "cat /ram/a /own/a",
            "one\nNEEDLE own\nx\ny\n",
            [("cat", {}, [], ["/own/a"])],
        ),
        (
            "stat -c %n /own/a /ram/a",
            "own /own/a\n/ram/a\n",
            [("stat", {"c": "%n"}, [], ["/own/a"])],
        ),
        (
            "ls /ram /own/a",
            "/own/a\n\n/ram:\na\n",
            [("ls", {}, [], ["/own/a"])],
        ),
        (
            "ls /ram /own",
            "/own:\na\nb\n\n/ram:\na\n",
            [("ls", {}, [], ["/own"])],
        ),
        (
            "ls /own/b /ram/a /own/a",
            "/own/a\n/own/b\n/ram/a\n",
            [("ls", {}, [], ["/own/a", "/own/b"])],
        ),
    ],
    ids=[
        "own-first",
        "own-last",
        "numbered-once",
        "joined",
        "own-value",
        "names-first",
        "headed",
        "names-together",
    ],
)
async def test_a_line_over_mounts_runs_each_mounts_own_command(
    own, line, printed, calls
):
    ws, said = own
    result = await ws.shell(line)
    assert (await result.stdout_str(), result.exit_code) == (printed, 0)
    assert said.calls == calls


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "line,printed,calls",
    [
        (
            "grep -r needle /own",
            "/own:own\n/own/in/c:needle in\n",
            [("grep", {"r": True}, ["needle"], ["/own"])],
        ),
        (
            "cd /; grep -r needle own",
            "/own:own\nown/in/c:needle in\n",
            [("grep", {"r": True}, ["needle"], ["/own"])],
        ),
        (
            "ls -R /own",
            "/own:\na\nb\n\n/own/in:\nc\n",
            [("ls", {"R": True}, [], ["/own"])],
        ),
        (
            "ls -tR /own",
            "/own:\na\nb\n\n/own/in:\nc\n",
            [("ls", {"R": True, "t": True}, [], ["/own"])],
        ),
        (
            "cd /own; ls -R",
            "/own:\na\nb\n\n./in:\nc\n",
            [("ls", {"R": True}, [], ["/own"])],
        ),
        (
            "cd /own; grep -r needle",
            "in/c:needle in\n",
            [("grep", {"r": True}, ["needle"], [])],
        ),
        (
            "ln -s /own /ram/l; grep -r needle /ram/l",
            "/own:own\n/ram/l/in/c:needle in\n",
            [("grep", {"r": True}, ["needle"], ["/own"])],
        ),
    ],
    ids=[
        "search",
        "typed-spelling",
        "listing",
        "ordered-listing",
        "bare-listing",
        "bare-search",
        "through-a-link",
    ],
)
async def test_a_walk_goes_on_into_the_mounts_below(own, line, printed, calls):
    ws, said = own
    result = await ws.shell(line)
    assert (await result.stdout_str(), result.exit_code) == (printed, 0)
    assert said.calls == calls


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "line,found",
    [
        ("grep -r needle /top", [".dot/in", "skip/in"]),
        ("grep -r --exclude-dir=skip needle /top", [".dot/in"]),
        ("rg needle /top", ["skip/in"]),
        ("rg --hidden needle /top", [".dot/in", "skip/in"]),
    ],
    ids=["search", "left-out-folder", "dot-folder", "dot-folder-asked-for"],
)
async def test_a_search_goes_on_only_through_folders_it_enters(line, found):
    said = _Own()
    ws = Workspace(
        {
            root: (RAMVFS(), MountMode.WRITE)
            for root in ("/top", "/top/skip/in", "/top/.dot/in")
        }
    )
    try:
        await ws.shell(
            "echo needle | tee /top/a /top/.dot/in/c > /top/skip/in/c"
        )
        specs = {
            "grep": (*_switches("-r"), Argument("--exclude-dir")),
            "rg": _switches("--hidden"),
        }
        ws.mount("/top/").register_commands(
            [
                said.command(
                    name,
                    CommandSpec(arguments=(*options, PATTERN, FILES)),
                    lambda path, _: f"{path}:own\n",
                )
                for name, options in specs.items()
            ]
        )
        result = await ws.shell(line)
        assert await result.stdout_str() == "/top:own\n" + "".join(
            f"/top/{root}/c:needle\n" for root in found
        )
        assert (await result.stderr_str(), result.exit_code) == ("", 0)
        assert [paths for _, _, _, paths in said.calls] == [["/top"]]
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_an_option_a_mount_lacks_is_refused_in_its_own_words(own):
    ws, said = own
    alone = await ws.shell("grep -c needle /own/a")
    assert alone.exit_code != 0
    for line in (
        "grep -c needle /own/a /ram/a",
        "grep -c needle /ram/a /own/a",
    ):
        result = await ws.shell(line)
        assert await result.stdout_str() == ""
        assert await result.stderr_str() == await alone.stderr_str()
        assert result.exit_code == alone.exit_code
    assert said.calls == []


@pytest.mark.asyncio
@pytest.mark.parametrize("name", ["grep", "rg"])
async def test_pattern_file_contents_stay_with_the_builtin(own, name):
    ws, said = own
    spec = CommandSpec(
        arguments=(
            Argument("-e", action="append"),
            Argument("-f", type="path", action="append"),
            FILES,
        )
    )
    ws.mount("/own/in/").register_commands(
        [said.command(name, spec, lambda path, _: f"{path}:own\n")]
    )
    await ws.shell("echo NEEDLE > /own/in/rules")
    line = f"{name} -e absent -f /own/in/rules -e missing"
    result = await ws.shell(f"{line} /ram/a /own/in/c")
    assert (await result.stdout_str(), result.exit_code) == (
        "/ram/a:NEEDLE own\n/own/in/c:own\n",
        0,
    )
    [(verb, flags, texts, paths)] = said.calls
    assert (verb, texts, paths) == (name, [], ["/own/in/c"])
    assert flags["e"] == ["absent", "missing"]
    assert flags["f"] == [PathSpec.from_str_path("/own/in/rules", "rules")]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "name,options,key",
    [
        ("grep", "-f -", "f"),
        ("grep", "-f - -f -", "f"),
        ("rg", "-f -", "f"),
        ("grep", "--exclude-from - -e NEEDLE", "exclude_from"),
    ],
)
async def test_each_handler_can_read_the_stdin_patterns(
    own: tuple[Workspace, _Own], name: str, options: str, key: str
) -> None:
    ws, _ = own
    spec = CommandSpec(
        arguments=(
            Argument("-f", type="path", action="append"),
            Argument("--exclude-from", type="path", action="append"),
            Argument("-e", action="append"),
            FILES,
        )
    )
    inputs: list[tuple[str, list[PathSpec], bytes]] = []

    @command(name, vfs="ram", spec=spec)
    async def handler(
        client: BackendClient,
        paths: list[PathSpec],
        texts: list[str],
        ctx: Context,
    ) -> tuple[bytes, IOResult]:
        flags = FlagView(ctx.flags, spec=spec)
        inputs.append(
            (
                paths[0].virtual,
                flags.as_paths(key),
                await materialize(ctx.stdin),
            )
        )
        return b"", IOResult()

    await ws.shell("echo needle > /last/a")
    for prefix in ("/own/in/", "/last/"):
        ws.mount(prefix).register_commands([handler])
    result = await ws.shell(
        f"printf 'NEEDLE\\nmissing\\n' | {name} {options} /own/in/c /ram/a /last/a"
    )
    assert (
        await result.stdout_str(),
        await result.stderr_str(),
        result.exit_code,
    ) == (
        "/ram/a:NEEDLE own\n",
        "",
        0,
    )
    dash = [
        PathSpec.from_str_path("-", cwd="/" if key == "exclude_from" else None)
    ] * options.split().count("-")
    assert inputs == [
        (path, dash, b"NEEDLE\nmissing\n") for path in ("/own/in/c", "/last/a")
    ]


@pytest.mark.asyncio
async def test_exclusion_file_globs_never_become_paths(own):
    ws, said = own
    spec = CommandSpec(
        arguments=(
            Argument("--exclude-from", type="path", action="append"),
            PATTERN,
            FILES,
        )
    )
    ws.mount("/own/in/").register_commands(
        [said.command("grep", spec, lambda path, _: f"{path}:own\n")]
    )
    await ws.shell("printf 'b\\n*.bak\\n' > /own/in/rules")
    result = await ws.shell(
        "grep --exclude-from /own/in/rules NEEDLE /own/in/c /ram/a"
    )
    assert (await result.stdout_str(), result.exit_code) == (
        "/own/in/c:own\n/ram/a:NEEDLE own\n",
        0,
    )
    [(_, flags, _, _)] = said.calls
    assert flags["exclude_from"] == [
        PathSpec.from_str_path("/own/in/rules", "rules")
    ]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "line",
    [
        "grep -e needle -x /ram/a /other/a",
        "grep -e needle -x /other/a /ram/a",
        "ls -t /own /ram",
        "stat -c secret /ram/a /other/a",
    ],
    ids=["value-last", "value-first", "ordered-together", "text-or-path"],
)
async def test_a_line_the_mounts_read_apart_runs_nothing(own, line):
    ws, said = own
    result = await ws.shell(line)
    assert await result.stdout_str() == ""
    assert result.exit_code == 2
    assert said.calls == []


@pytest.mark.asyncio
async def test_a_command_that_is_not_joined_runs_as_it_did(own):
    ws, said = own
    ws.mount("/own/").register_commands(
        [
            said.command("find", CAT, lambda path, _: f"{path}:own\n"),
            said.command("mkdir", CAT, lambda path, _: f"{path}:own\n"),
        ]
    )
    result = await ws.shell("find /ram /own -name a; mkdir -p /ram/q /own/q")
    assert await result.stderr_str() == ""
    assert result.exit_code == 0
    assert [(name, paths) for name, _, _, paths in said.calls] == [
        ("find", ["/own"]),
        ("mkdir", ["/own/q"]),
    ]


@pytest.mark.asyncio
async def test_a_hidden_mount_below_is_not_searched(own):
    ws, said = own
    ws.create_session("s", profile={"paths": {"hide": ["/own/in"]}})
    result = await ws.shell("grep -r needle /own; ls -R /own", session_id="s")
    assert await result.stdout_str() == "/own:own\n/own:\na\nb\n"
    assert await result.stderr_str() == ""


@pytest.mark.asyncio
async def test_a_hidden_mount_is_a_missing_path(own):
    ws, said = own
    ws.create_session("s", profile={"paths": {"hide": ["/own"]}})
    result = await ws.shell("ls -R /ram /own", session_id="s")
    assert await result.stdout_str() == "/ram:\na\n"
    assert await result.stderr_str() == (
        "ls: cannot access '/own': No such file or directory\n"
    )
    assert said.calls == []


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "line,printed,called",
    [
        ("cat /own/a /ram/a", "x\ny\n", ["/own/a"]),
        ("cat /ram/a /own/a", "x\ny\n", ["/own/a"]),
        ("grep needle /own/a /ram/a", "/own/a:own\n", ["/own/a"]),
    ],
    ids=["last", "first", "search"],
)
async def test_a_hidden_path_beside_an_own_command_is_a_missing_one(
    own, line, printed, called
):
    ws, said = own
    ws.create_session("s", profile={"paths": {"hide": ["/ram"]}})
    result = await ws.shell(line, session_id="s")
    assert await result.stdout_str() == printed
    assert await result.stderr_str() == (
        f"{line.split()[0]}: /ram/a: No such file or directory\n"
    )
    assert [paths for _, _, _, paths in said.calls] == [called]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "line,printed,error,status,expected",
    [
        (
            "stat -c %n /own/a /own/b",
            "own /own/a\n",
            "stat: cannot statx '/own/b'",
            1,
            [("stat", {"c": "%n"}, [], ["/own/a"])],
        ),
        (
            "ls /own/a /own/b",
            "/own/a\n",
            "ls: cannot access '/own/b'",
            2,
            [("ls", {}, [], ["/own/a"])],
        ),
        ("stat -c %n /own/b", "", "stat: cannot statx '/own/b'", 1, []),
        ("ls /own/b", "", "ls: cannot access '/own/b'", 2, []),
        ("ls -t /own/a /own/b", "", "ls: cannot access '/own/b'", 2, []),
        ("cat /own/b /own/b", "", "cat: /own/b", 1, []),
    ],
)
async def test_a_hidden_operand_on_the_same_mount(
    own: tuple[Workspace, _Own],
    line: str,
    printed: str,
    error: str,
    status: int,
    expected: list[tuple[str, dict[str, FlagValue], list[str], list[str]]],
) -> None:
    ws, said = own
    ws.create_session("s", profile={"paths": {"hide": ["/own/b"]}})
    result = await ws.shell(line, session_id="s")
    assert await result.stdout_str() == printed
    assert (
        await result.stderr_str()
        == f"{error}: No such file or directory\n" * line.count("/own/b")
    )
    assert result.exit_code == status
    assert said.calls == expected


@pytest.mark.parametrize("word", ["-", "./-", "/-"])
def test_a_dash_cannot_turn_text_into_an_admitted_path(word: str) -> None:
    parts: list[str | PathSpec] = [
        "grep",
        "-f",
        word,
        PathSpec.from_str_path("/ram/a"),
    ]
    parsed = parse_flags(parts[1:], SPECS["grep"], "grep", "/")
    assert not read_alike("grep", parts, parsed, [], "/")


@pytest.mark.asyncio
async def test_a_handler_for_one_file_type_does_not_speak_for_the_mount(own):
    ws, said = own
    ws.mount("/own/").register_commands(
        [
            said.command("grep", GREP, lambda path, _: f"{path}:own\n"),
            said.command("cat", CAT, lambda path, _: "log\n", ".log"),
        ]
    )
    mount = ws.mount("/own/")
    assert mount.own_grammar("grep") is not None
    assert mount.own_grammar("cat") is not None
    ws.mount("/ram/").register_commands(
        [said.command("cat", CAT, lambda path, _: "log\n", ".log")]
    )
    assert ws.mount("/ram/").own_grammar("cat") is None
    assert ws.mount("/ram/").own_grammar("no-such-builtin") is None


@pytest.mark.parametrize(
    "spec,flags,typed,expected",
    [
        (GREP, {"ignore_case": True}, ["ignore_case"], {"i": True}),
        (GREP, {"ignore_case": False}, [], {}),
        (GREP, {"with_filename": True}, [], {}),
        (GREP, {"with_filename": True}, ["with_filename"], None),
        (OTHER_GREP, {"line_regexp": True}, ["line_regexp"], None),
        (
            CommandSpec(
                arguments=(Argument("-m", type="int"), PATTERN, FILES)
            ),
            {"max_count": "3"},
            ["max_count"],
            {"m": "3"},
        ),
    ],
    ids=[
        "renamed",
        "off",
        "untyped-and-undeclared",
        "typed-and-undeclared",
        "takes-a-value",
        "value",
    ],
)
def test_respelled(spec, flags, typed, expected):
    bag = FlagBag(flags)
    bag.occurrences = [(name, flags[name]) for name in typed]
    path = PathSpec.from_str_path("/own/a")
    said = respelled("grep", spec, bag, ["needle"], [path], "/")
    found = (
        None
        if said is None
        else {k: v for k, v in said.flag_kwargs.items() if v}
    )
    assert found == expected
    if said is not None:
        assert (said.texts, said.paths) == (["needle"], [path])


def test_respelled_reads_as_the_line_does_on_the_mount_alone():
    path = PathSpec.from_str_path("/own/a")
    parts = ["-in", "needle", path]
    shared = parse_flags(parts, SPECS["grep"], "grep", "/")
    own = parse_flags(parts, GREP, "grep", "/")
    said = respelled(
        "grep", GREP, shared.flag_kwargs, shared.texts, shared.paths, "/"
    )
    assert said is not None
    assert said.flag_kwargs == own.flag_kwargs


def test_respelled_keeps_interleaved_occurrences_and_path_spelling():
    spec = CommandSpec(
        arguments=(
            Argument("-e", action="append"),
            Argument("-f", type="path", action="append"),
            FILES,
        )
    )
    rules = PathSpec.from_str_path("/own/rules")
    extra = PathSpec.from_str_path("/own/extra")
    parts = ["-e", "one", "-f", rules, "-e", "two", "-f", extra]
    shared = parse_flags(parts, SPECS["grep"], "grep", "/")
    own = parse_flags(parts, spec, "grep", "/")
    said = respelled("grep", spec, shared.flag_kwargs, [], [], "/")
    assert said is not None
    assert isinstance(said.flag_kwargs, FlagBag)
    assert isinstance(own.flag_kwargs, FlagBag)
    assert said.flag_kwargs.occurrences == own.flag_kwargs.occurrences
    first, second = said.flag_kwargs["f"]
    assert first is rules and second is extra
