import asyncio
import dataclasses
import json
import logging
from typing import Any

import pytest

from mirage.commands.config import Context
from mirage.commands.spec.types import WordKind
from mirage.context import bind_caller, current_caller, reset_caller
from mirage.context.session_context import session_access
from mirage.policy.constants import (
    CTX_ENV,
    DEFAULT_ASK_REASON,
    DEFAULT_DENY_REASON,
    PROGRAM_MEMORY,
)
from mirage.policy.policies import Policies
from mirage.policy.script import (
    ScriptPolicy,
    check_program,
    program_source,
    script_action,
    script_context,
)
from mirage.policy.types import (
    VALIDITY,
    Ask,
    CommandContext,
    CommandResultContext,
    CommandWord,
    Deny,
    ExecuteResultContext,
    NetworkContext,
    NetworkResultContext,
    PolicyCaller,
    ProfileScript,
    Route,
    RouteContext,
    VfsContext,
    VfsResultContext,
    WorkspaceContext,
    policy_caller,
)
from mirage.runtime.binding import WorkspaceBinding
from mirage.runtime.language import LanguageRuntime
from mirage.runtime.python import MontyRuntime
from mirage.runtime.resolver import MountResolver, PrefixResolver
from mirage.runtime.types import (
    DispatchFn,
    Program,
    RunResult,
    ScriptSource,
)
from mirage.secrets.config import SecretRef
from mirage.shell.variable import ShellValue, VarAttr
from mirage.types import (
    CapacityResult,
    CapacityState,
    FileStat,
    FileType,
    JsonValue,
    MountMode,
    PathSpec,
    Visibility,
)
from mirage.utils.hidden import classify_paths
from mirage.view.types import SessionView
from mirage.workspace.dispatcher.constants import CALLS
from mirage.workspace.files import Files
from mirage.workspace.session import SessionState
from mirage.workspace.types import MountRow
from tests.fixtures.readers import readers


class FakeProgram(LanguageRuntime):
    """Stands in for a policy runtime, recording each run it was handed."""

    language = "python"
    name = "fake"
    built: list["FakeProgram"] = []

    def __init__(
        self,
        stdout: bytes = b"",
        exit_code: int = 0,
        stderr: bytes | None = None,
        delay: float = 0.0,
    ) -> None:
        super().__init__()
        self.stdout = stdout
        self.exit_code = exit_code
        self.stderr = stderr
        self.delay = delay
        self.requests: list[Context] = []
        self.attached: tuple[DispatchFn, MountResolver] | None = None
        self.closed = False
        FakeProgram.built.append(self)

    def bind(self, binding: WorkspaceBinding) -> None:
        super().bind(binding)
        self.attached = (binding.dispatch, binding.resolver)

    async def execute(
        self, paths, texts, ctx, *, kind="code", output, errors
    ) -> RunResult:
        assert kind == "code" and not paths and not texts
        self.requests.append(ctx)
        if self.delay:
            await asyncio.sleep(self.delay)
        await output(self.stdout)
        if self.stderr:
            await errors(self.stderr)
        return RunResult(exit_code=self.exit_code)

    async def interpret(
        self, engine, program: Program, ctx, output, errors
    ) -> RunResult:
        raise NotImplementedError

    async def close(self) -> None:
        self.closed = True


class Programs:
    """A sessions query holding the same programs for every session."""

    def __init__(self, scripts: dict[str, tuple[ProfileScript, ...]]) -> None:
        self.scripts = scripts

    def scripts_of(
        self, session_id: str
    ) -> dict[str, tuple[ProfileScript, ...]]:
        return self.scripts


class ProgramsBySession:
    """A sessions query holding programs per session."""

    def __init__(
        self, scripts: dict[str, dict[str, tuple[ProfileScript, ...]]]
    ) -> None:
        self.scripts = scripts

    def scripts_of(
        self, session_id: str
    ) -> dict[str, tuple[ProfileScript, ...]]:
        return self.scripts.get(session_id, {})


@pytest.fixture(autouse=True)
def _reset_built():
    FakeProgram.built = []


def _answer(**fields: str) -> bytes:
    return json.dumps(fields).encode()


# A program defining every method's function: the runner calls the one
# for its method, and a FakeProgram answers for it without running it.
SOURCE = "".join(
    f"def {method}(ctx):\n    return None\n" for method in VALIDITY
)


def _entry(
    runtime: str = "monty", source: str = SOURCE, config: dict | None = None
) -> ProfileScript:
    return ProfileScript(
        profile="release",
        script=ScriptSource(source),
        runtime=runtime,
        config=config or {},
    )


def _path(virtual: str) -> PathSpec:
    return PathSpec.from_str_path(virtual)


async def _refused(
    name: str,
    *args: ShellValue | VarAttr | bool | None,
    **kwargs: bool | frozenset[int | str] | str | None,
) -> None:
    raise PermissionError(f"{name}: read only")


def _session(cwd: str = "/data") -> SessionView:
    env = {"TEAM": "core", "HOME": "/home/agent"}
    return SessionView(
        get=env.get,
        snapshot=lambda: dict(env),
        set=_refused,
        unset=_refused,
        mark=_refused,
        is_readonly=lambda name, follow_ref=True: name == "HOME",
        profile=lambda: "reviewer",
        cwd=lambda: cwd,
        session_id="reviewer",
        access=lambda: session_access(None),
    )


async def _no_calls(name: str, path: PathSpec, /, **kwargs: Any):
    raise AssertionError(f"unexpected {name} {path.virtual}")


def _vfs() -> Files:
    rows = [
        MountRow(prefix=prefix, resource_type="ram", mode=MountMode.READ)
        for prefix in ("/", "/data/", "/vault/")
    ]
    vis = Visibility(paths=classify_paths(["/vault"]))
    return Files(_no_calls, readers(rows, visibility=vis))


def _ctx(
    command: str = "cat",
    session_id: str = "s",
    session: SessionView | None = None,
    vfs: Files | None = None,
    caller: PolicyCaller | None = None,
) -> CommandContext:
    return CommandContext(
        command=command,
        paths=(_path("/repo/sealed/k"),),
        argv=("/repo/sealed/k",),
        cwd="/repo",
        line=f"{command} /repo/sealed/k",
        words=(
            CommandWord(command, WordKind.NAME),
            CommandWord(
                "/repo/sealed/k",
                WordKind.OPERAND,
                path=_path("/repo/sealed/k"),
            ),
        ),
        session_id=session_id,
        tokens=(command, "/repo/sealed/k"),
        program=(command,),
        session=session,
        vfs=vfs,
        caller=caller,
    )


def _ops_ctx(
    op: str = "write", path: str = "/scratch/frozen/f", write: bool = True
) -> VfsContext:
    return VfsContext(
        call=CALLS[op],
        path=_path(path),
        write=write,
        prefix="/scratch",
        session_id="s",
    )


def _key(entry: ProfileScript) -> tuple[str, str]:
    """The engine a program runs on, as the policy keys it: its runtime
    and its settings with the default memory cap."""
    config = {"max_memory": PROGRAM_MEMORY.get(entry.runtime), **entry.config}
    return entry.runtime, json.dumps(config, sort_keys=True)


def _policy(
    method: str = "pre_command",
    *engines: FakeProgram,
    entries: tuple[ProfileScript, ...] | None = None,
) -> ScriptPolicy:
    programs = entries if entries is not None else (_entry(),) * len(engines)
    policy = ScriptPolicy(Programs({method: programs}))
    for entry, engine in zip(programs, engines, strict=False):
        policy._engines.setdefault(_key(entry), (engine, asyncio.Lock()))
    return policy


def test_nothing_printed_is_no_opinion():
    assert script_action(b"", "pre_command") is None
    assert script_action(b"  \n", "pre_command") is None
    assert script_action(b"null\n", "pre_command") is None


def test_a_deny_or_an_ask_is_read_with_its_reason():
    assert script_action(_answer(kind="deny", reason="no"), "pre_vfs") == Deny(
        "no"
    )
    assert script_action(_answer(kind="ask", reason="nod"), "pre_vfs") == Ask(
        "nod"
    )


def test_a_reason_left_out_is_the_documents_default():
    for printed in (_answer(kind="deny"), _answer(kind="deny", reason="")):
        assert script_action(printed, "pre_command") == Deny(
            DEFAULT_DENY_REASON
        )
    for printed in (_answer(kind="ask"), _answer(kind="ask", reason="")):
        assert script_action(printed, "pre_command") == Ask(DEFAULT_ASK_REASON)


def test_a_route_places_a_line_or_a_command_only():
    printed = _answer(kind="route", machine="docker")
    assert script_action(printed, "pre_execute") == Route("docker")
    assert script_action(printed, "pre_command") == Route("docker")
    with pytest.raises(ValueError, match="cannot answer route at pre_vfs"):
        script_action(printed, "pre_vfs")


def test_a_route_carries_the_reason_it_gives():
    printed = _answer(kind="route", machine="docker", reason="needs a GPU")
    assert script_action(printed, "pre_execute") == Route(
        "docker", "needs a GPU"
    )


@pytest.mark.parametrize(
    "printed",
    [
        b"deny",
        b'"deny"',
        b'{"deny": "x"}',
        b'{"kind": "allow"}',
        b'{"kind": "route"}',
        b'{"kind": "deny", "machine": "docker"}',
        b'{"kind": "route", "runtime": "docker"}',
        b'{"kind": "ask", "machine": "gpu"}',
        b'{"kind": "deny", "reason": "x", "policy": "Mine"}',
        b'{"kind": "deny"}\n{"kind": "ask"}',
    ],
)
def test_anything_else_is_refused(printed):
    with pytest.raises(ValueError, match="must return an answer"):
        script_action(printed, "pre_execute")


def test_a_context_reads_as_its_fields_with_the_session_as_data():
    data = script_context(_ctx(session=_session(), vfs=_vfs()))
    assert data["command"] == "cat"
    assert data["line"] == "cat /repo/sealed/k"
    assert data["paths"] == ["/repo/sealed/k"]
    assert data["words"] == [
        {"text": "cat", "kind": "name", "option": None, "path": None},
        {
            "text": "/repo/sealed/k",
            "kind": "operand",
            "option": None,
            "path": "/repo/sealed/k",
        },
    ]
    assert data["session_id"] == "s"
    assert data["write"] is False
    assert "agent_id" not in data
    assert data["cwd"] == "/data"
    assert data["env"] == {"TEAM": "core", "HOME": "/home/agent"}
    assert data["profile"] == "reviewer"
    assert data["mounts"] == ["/data"]
    assert not {"session", "ns", "vfs"} & set(data)
    json.dumps(data)


def test_a_caller_reads_as_its_sessions_id_and_working_directory():
    state = SessionState(session_id="s", cwd="/data")
    data = script_context(_ctx(caller=policy_caller(state)))
    assert data["caller"] == {
        "session": {"session_id": "s", "cwd": "/data"},
        "account": None,
    }
    assert script_context(_ctx(caller=PolicyCaller(account="acme")))[
        "caller"
    ] == {"session": None, "account": "acme"}
    assert script_context(_ctx())["caller"] is None
    json.dumps(data)


def test_a_workspace_config_reads_with_its_keys_as_written():
    config: dict[str, JsonValue] = {
        "mounts": {"/host": {"vfs": "disk", "config": {"root": "/"}}},
        "env": {"HOME_DIR": "/h", "camelCase": "x"},
    }
    ctx = WorkspaceContext(config, PolicyCaller(account="acme"))
    assert script_context(ctx) == {
        "config": config,
        "caller": {"session": None, "account": "acme"},
    }


def test_a_line_lists_each_command_as_pre_command_reads_it():
    line = RouteContext(
        line="cat /repo/sealed/k",
        commands=(_ctx(session=_session()),),
        session_id="s",
        session=_session(),
    )
    data = script_context(line)
    assert data["line"] == "cat /repo/sealed/k"
    assert [c["command"] for c in data["commands"]] == ["cat"]
    assert "session" not in data["commands"][0]
    assert data["commands"][0]["env"] == {
        "TEAM": "core",
        "HOME": "/home/agent",
    }
    assert data["cwd"] == "/data"


def test_an_op_reads_as_its_fields():
    op = script_context(_ops_ctx())
    assert op["call"]["name"] == "write"
    assert op["call"]["effect"] == "write"
    assert op["path"] == "/scratch/frozen/f"
    assert op["write"] is True
    assert op["cwd"] == "/" and op["env"] == {} and op["mounts"] == []


def test_what_a_backend_returned_keeps_its_keys():
    extra = {"reviewRequired": True, "session": "kept"}
    stat = FileStat(name="f", type=FileType.FILE, extra=extra)
    done = VfsResultContext(
        call=CALLS["stat"],
        path=_path("/scratch/f"),
        write=False,
        prefix="/scratch",
        session_id="s",
        result=stat,
    )
    data = script_context(done)
    assert data["result"]["extra"] == extra
    assert data["session_id"] == "s"
    capacity = CapacityResult(
        CapacityState.QUOTA, inodes_used=1, inodes_free=2
    )
    df = script_context(
        VfsResultContext(
            call=CALLS["stat"],
            path=_path("/scratch"),
            write=False,
            prefix="/scratch",
            session_id="s",
            result=("ram", capacity),
        )
    )
    assert df["result"][1]["inodes_used"] == 1
    assert df["result"][1]["inodes_free"] == 2


def _connection() -> NetworkContext:
    return NetworkContext(
        host="api.example.com",
        address="93.184.216.34",
        port=443,
        command="curl",
        program=("curl",),
        line="curl https://api.example.com/a",
        session_id="s",
    )


@pytest.mark.asyncio
async def test_a_program_judges_a_connection_and_sees_how_it_ended():
    refused = _policy("pre_network", FakeProgram(_answer(kind="deny")))
    answers = await refused.pre_network(_connection())
    assert answers is not None and isinstance(answers[0], Deny)
    asked = script_context(_connection())
    assert (
        asked["host"],
        asked["address"],
        asked["port"],
        asked["command"],
        asked["line"],
    ) == (
        "api.example.com",
        "93.184.216.34",
        443,
        "curl",
        "curl https://api.example.com/a",
    )
    seen = {
        name: getattr(_connection(), name)
        for name in ("host", "address", "port", "command", "session_id")
    }
    done = NetworkResultContext(
        **seen, bytes_sent=80, bytes_received=512, seconds=0.5
    )
    watched = FakeProgram()
    held = _policy("post_network", watched)
    assert await held.post_network(done) is None
    ended = script_context(done)
    assert (
        ended["bytes_sent"],
        ended["bytes_received"],
        ended["ended"],
    ) == (80, 512, "closed")


@pytest.mark.asyncio
async def test_a_method_without_a_program_runs_nothing():
    engine = FakeProgram(_answer(kind="deny"))
    policy = _policy("pre_command", engine)
    assert await policy.pre_vfs(_ops_ctx()) is None
    assert engine.requests == []


@pytest.mark.asyncio
async def test_a_program_runs_with_its_context_in_the_env_and_stdin():
    engine = FakeProgram(_answer(kind="deny", reason="sealed"))
    policy = _policy("pre_command", engine)
    ctx = _ctx(session=_session(cwd="/"), vfs=_vfs())
    assert await policy.pre_command(ctx) == (Deny("sealed"),)
    [request] = engine.requests
    assert request.flags["c"] == program_source(SOURCE, "pre_command")
    assert request.cwd.virtual == "/"
    payload = request.env[CTX_ENV]
    assert json.loads(payload) == script_context(ctx)
    assert request.stdin == payload.encode()
    assert request.env == {CTX_ENV: payload}
    assert json.loads(payload)["env"]["TEAM"] == "core"
    assert request.flags == {"c": program_source(SOURCE, "pre_command")}


def test_a_program_must_define_the_methods_function():
    for source in (
        "print('x')",
        "def pre_vfs(ctx):\n    return None\n",
        "class Guard:\n    def pre_command(self, ctx):\n        return None\n",
    ):
        with pytest.raises(ValueError, match=r"defines no pre_command\(ctx\)"):
            program_source(source, "pre_command")


@pytest.mark.asyncio
async def test_a_program_that_defines_each_function_and_parses_passes():
    await check_program(SOURCE, ["pre_command", "pre_vfs"])
    await check_program(SOURCE, [])


@pytest.mark.asyncio
async def test_a_program_checked_for_another_method_is_refused():
    with pytest.raises(ValueError, match=r"script defines no pre_vfs\(ctx\)"):
        await check_program(
            "def pre_command(ctx):\n    return None\n",
            ["pre_command", "pre_vfs"],
        )


@pytest.mark.asyncio
async def test_a_program_monty_cannot_parse_is_refused_at_its_line():
    with pytest.raises(
        ValueError,
        match="script has an error at line 2: Expected `:`, found newline",
    ):
        await check_program(
            'def pre_command(ctx):\n    if ctx["command"] == "rm"\n'
            "        return None\n",
            [],
        )
    with pytest.raises(
        ValueError,
        match="script has an error at line 1: Unexpected indentation",
    ):
        await check_program(
            "    def pre_command(ctx):\n        return None\n", ["pre_command"]
        )


def test_a_definition_in_a_string_or_a_comment_is_not_the_programs():
    shown = (
        '"""How to write one:\n\nasync def pre_command(ctx):\n    ...\n"""\n'
        "# def pre_command(ctx) in a comment\n"
        "def pre_command(ctx):\n    return None\n"
    )
    assert "await pre_command(" not in program_source(shown, "pre_command")
    with pytest.raises(ValueError, match=r"defines no pre_command\(ctx\)"):
        program_source(
            "'''\ndef pre_command(ctx):\n'''\n# def pre_command(ctx):\n",
            "pre_command",
        )


@pytest.mark.parametrize(
    "head",
    [
        'RULE = f"Rules: {"""no deletes"""}"\n',
        'W = 3\nRULE = f"{1:{W}}" + f"{{literal}}"\n',
        'if"x" in "xy":\n    pass\n',
        'RULE = f"{1:[>4}"\n',
        'RULE = f"{1:\'>4}"\n',
        'RULE = f"""{1 # [\n}"""\n',
        'RULE = f"{1!r:>4}" + f"{1 != 2}" + rf"\\{1}"\n',
    ],
)
def test_a_definition_after_an_f_string_is_still_found(head):
    source = head + "async def pre_command(ctx):\n    return None\n"
    compile(source, "guard.py", "exec")
    assert "await pre_command(" in program_source(source, "pre_command")


def test_a_program_defining_the_methods_function_is_called_after():
    source = "def pre_command(ctx):\n    return None"
    assert program_source(source, "pre_command") == (
        f"{source}\n"
        "import json as _mirage_json, os as _mirage_os\n"
        "print(_mirage_json.dumps(pre_command("
        f'_mirage_json.loads(_mirage_os.environ["{CTX_ENV}"]))))\n'
    )


def test_an_async_function_is_awaited():
    source = "async def pre_command(ctx):\n    return None\n"
    assert program_source(source, "pre_command").endswith(
        "print(_mirage_json.dumps(await pre_command("
        f'_mirage_json.loads(_mirage_os.environ["{CTX_ENV}"]))))\n'
    )


_RETURNS = """
def pre_command(ctx):
    if ctx["command"] == "rm":
        return {"kind": "deny", "reason": "deletes are disabled"}
"""


@pytest.mark.asyncio
async def test_a_monty_program_answers_with_what_its_function_returns():
    policy = ScriptPolicy(
        Programs({"pre_command": (_entry(source=_RETURNS),)})
    )
    try:
        assert await policy.pre_command(_ctx(command="rm")) == (
            Deny("deletes are disabled"),
        )
        assert await policy.pre_command(_ctx(command="cat")) is None
    finally:
        await policy.close()


@pytest.mark.asyncio
async def test_a_program_without_the_methods_function_fails_closed():
    policy = ScriptPolicy(
        Programs({"pre_command": (_entry(source="print('x')"),)})
    )
    assert await policy.pre_command(_ctx()) == (
        Deny("profile 'release' policy defines no pre_command(ctx)"),
    )


@pytest.mark.asyncio
async def test_a_wrong_return_value_fails_closed():
    source = "def pre_command(ctx):\n    return 'deny'\n"
    policy = ScriptPolicy(Programs({"pre_command": (_entry(source=source),)}))
    try:
        [action] = await policy.pre_command(_ctx()) or ()
    finally:
        await policy.close()
    assert isinstance(action, Deny)
    assert action.reason.startswith(
        "profile 'release' policy must return an answer"
    )


@pytest.mark.asyncio
async def test_a_program_on_wasi_keeps_the_sessions_directory_off_its_path():
    engine = FakeProgram()
    policy = _policy("pre_command", engine, entries=(_entry("wasi"),))
    await policy.pre_command(_ctx(session=_session(cwd="/data")))
    assert engine.requests[0].flags == {
        "c": program_source(SOURCE, "pre_command"),
        "P": True,
    }


def _programs(method: str, *printed: bytes) -> ScriptPolicy:
    """A policy whose programs at ``method`` print ``printed`` in order,
    each on its own runtime."""
    entries = tuple(
        _entry("monty", config={"n": str(i)}) for i in range(len(printed))
    )
    policy = ScriptPolicy(Programs({method: entries}))
    for entry, out in zip(entries, printed, strict=True):
        policy._engines[_key(entry)] = (FakeProgram(out), asyncio.Lock())
    return policy


def _line() -> RouteContext:
    return RouteContext(line="python3 job.py", commands=(), session_id="s")


def _done(ctx: CommandContext, exit_code: int = 0) -> CommandResultContext:
    facts = {f.name: getattr(ctx, f.name) for f in dataclasses.fields(ctx)}
    return CommandResultContext(**facts, exit_code=exit_code)


@pytest.mark.asyncio
async def test_a_program_answers_after_the_action_too():
    engine = FakeProgram(_answer(kind="deny", reason="after"))
    policy = _policy("post_command", engine)
    assert await policy.post_command(_done(_ctx(), exit_code=3)) == (
        Deny("after"),
    )
    assert json.loads(engine.requests[0].env[CTX_ENV])["exit_code"] == 3


@pytest.mark.asyncio
async def test_a_program_after_the_action_cannot_route():
    policy = _policy(
        "post_execute", FakeProgram(_answer(kind="route", machine="x"))
    )
    done = ExecuteResultContext(
        line="python3 job.py", commands=(), session_id="s", output=b"out"
    )
    assert await policy.post_execute(done) == (
        Deny("profile 'release' policy cannot answer route at post_execute"),
    )


@pytest.mark.asyncio
async def test_the_policys_own_read_is_not_judged_after_it_either():
    engine = FakeProgram(_answer(kind="deny", reason="frozen"))
    policy = _policy("post_vfs", engine)
    done = VfsResultContext(
        call=CALLS["read"],
        path=_path("/scratch/f"),
        write=False,
        prefix="/scratch",
        session_id="s",
        result=b"x",
    )
    token = bind_caller(
        dataclasses.replace(current_caller(), policy_read=True)
    )
    try:
        assert await policy.post_vfs(done) is None
    finally:
        reset_caller(token)
    assert engine.requests == []
    assert await policy.post_vfs(done) == (Deny("frozen"),)


@pytest.mark.asyncio
async def test_each_answer_is_returned_in_order_up_to_the_first_deny():
    policy = _programs(
        "pre_command",
        b"",
        _answer(kind="ask", reason="nod"),
        _answer(kind="deny", reason="no"),
        _answer(kind="ask", reason="late"),
    )
    assert await policy.pre_command(_ctx()) == (Ask("nod"), Deny("no"))
    counts = [len(e.requests) for e, _ in policy._engines.values()]
    assert counts == [1, 1, 1, 0]


@pytest.mark.asyncio
async def test_the_chain_reads_each_answer_as_its_own_policys():
    denies = _programs(
        "pre_command",
        _answer(kind="ask", reason="nod"),
        _answer(kind="deny", reason="no"),
    )
    action = await Policies([denies]).pre_command(_ctx())
    assert isinstance(action, Deny) and action.reason == "no"
    asks = _programs("pre_vfs", b"", _answer(kind="ask", reason="nod"))
    action = await Policies([asks]).pre_vfs(_ops_ctx())
    assert isinstance(action, Ask) and action.reason == "nod"


@pytest.mark.asyncio
async def test_an_ask_and_a_route_both_stand():
    policy = _programs(
        "pre_execute",
        _answer(kind="ask", reason="nod"),
        _answer(kind="route", machine="docker"),
    )
    said, route = await Policies([policy]).pre_execute(_line())
    assert isinstance(said, Ask) and said.reason == "nod"
    assert route is not None and route.machine == "docker"


@pytest.mark.asyncio
async def test_routes_must_agree():
    agree = _programs(
        "pre_execute",
        _answer(kind="route", machine="docker"),
        _answer(kind="route", machine="docker"),
    )
    said, route = await Policies([agree]).pre_execute(_line())
    assert said is None
    assert route is not None and route.machine == "docker"
    differ = _programs(
        "pre_execute",
        _answer(kind="route", machine="docker"),
        _answer(kind="route", machine="monty"),
    )
    said, route = await Policies([differ]).pre_execute(_line())
    assert route is None
    assert isinstance(said, Deny)
    assert said.reason == (
        "policies place the line on different machines: "
        "ScriptPolicy on docker, ScriptPolicy on monty"
    )


@pytest.mark.asyncio
async def test_a_program_that_exits_non_zero_fails_closed():
    policy = _policy("pre_command", FakeProgram(b"", 3, b"Traceback"))
    assert await policy.pre_command(_ctx()) == (
        Deny("profile 'release' policy exited 3"),
    )


# Where an uncaught error was raised, as CPython and monty write it.
_RAISED = (
    "Traceback (most recent call last):\n"
    '  File "<string>", line 5, in <module>\n'
    '  File "<string>", line 2, in pre_command\n'
)


# SECRET is what the program was judging. A traceback can quote it in the
# error's message and in the text of a SyntaxError; what the program wrote of
# its own accord is its own.
@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("stderr", "logged"),
    [
        ("no traceback here\n", "no traceback here\n"),
        (f"{_RAISED}MemoryError\n", f"{_RAISED}MemoryError"),
        (
            "judging 7 bytes\n"
            "Traceback (most recent call last):\n"
            '  File "<string>", line 5, in <module>\n'
            "    pre_command(ctx)\n"
            "    ~~~~~~~~~~~^^^^^\n"
            '  File "<string>", line 2, in pre_command\n'
            "    int(ctx['line'])\n"
            "ValueError: invalid literal for int(): 'SECRET'\n",
            f"judging 7 bytes\n{_RAISED}ValueError",
        ),
        (
            f"{_RAISED}__main__.Odd: SECRET\nTraceback (most recent call "
            'last):\n  File "SECRET", line 1, in SECRET\nKeyError: SECRET\n',
            f"{_RAISED}__main__.Odd",
        ),
        (
            f'{_RAISED}  File "<unknown>", line 1\n'
            "    SECRET oops\n"
            "           ^^^^\n"
            "SyntaxError: invalid syntax\n",
            f'{_RAISED}  File "<unknown>", line 1\nSyntaxError',
        ),
        (
            f"{_RAISED}KeyError: 'SECRET'\n\nDuring handling of the above "
            "exception, another exception occurred:\n\n"
            f"{_RAISED}RuntimeError: SECRET\n",
            f"{_RAISED}KeyError, then another error",
        ),
        (
            "  + Exception Group Traceback (most recent call last):\n"
            '  |   File "<string>", line 2, in pre_command\n'
            "  | ExceptionGroup: SECRET (1 sub-exception)\n"
            "  +-+---------------- 1 ----------------\n"
            "    | ValueError: SECRET\n"
            "    +------------------------------------\n",
            "  + Exception Group Traceback (most recent call last):\n"
            '  File "<string>", line 2, in pre_command\n'
            "ExceptionGroup",
        ),
        # Longer than what the log keeps of it.
        (f"{_RAISED}ValueError: {'SECRET ' * 400}\n", f"{_RAISED}ValueError"),
    ],
)
async def test_the_log_quotes_nothing_a_failed_program_was_judging(
    stderr, logged, caplog
):
    caplog.set_level(logging.DEBUG)
    policy = _policy("pre_command", FakeProgram(b"", 1, stderr.encode()))
    await policy.pre_command(_ctx())
    assert caplog.record_tuples == [
        (
            "mirage.policy.script",
            logging.ERROR,
            f"policy program on monty exited 1\n{logged}",
        ),
        (
            "mirage.policy.script",
            logging.ERROR,
            "profile 'release' policy exited 1",
        ),
    ]


@pytest.mark.asyncio
async def test_the_log_says_where_a_monty_program_raised(caplog):
    caplog.set_level(logging.DEBUG)
    source = 'def pre_command(ctx):\n    int(ctx["command"])\n'
    policy = ScriptPolicy(Programs({"pre_command": (_entry(source=source),)}))
    try:
        assert await policy.pre_command(_ctx(command="SECRET")) == (
            Deny("profile 'release' policy exited 1"),
        )
    finally:
        await policy.close()
    assert caplog.records[0].getMessage() == (
        "policy program on monty exited 1\n"
        "Traceback (most recent call last):\n"
        '  File "<python-input-0>", line 5, in <module>\n'
        '  File "<python-input-0>", line 2, in pre_command\n'
        "ValueError"
    )
    assert "SECRET" not in caplog.text


@pytest.mark.asyncio
async def test_a_program_that_timed_out_fails_closed(monkeypatch):
    monkeypatch.setattr("mirage.policy.script.SCRIPT_EVAL_TIMEOUT", 0.01)
    policy = _policy("pre_command", FakeProgram(delay=1.0))
    assert await policy.pre_command(_ctx()) == (
        Deny("profile 'release' policy timed out after 0.01s"),
    )


@pytest.mark.asyncio
async def test_a_wrong_answer_fails_closed():
    policy = _policy("pre_command", FakeProgram(b'{"deny": "x"}'))
    [action] = await policy.pre_command(_ctx()) or ()
    assert isinstance(action, Deny)
    assert action.reason.startswith(
        "profile 'release' policy must return an answer at pre_command"
    )


@pytest.mark.asyncio
async def test_a_runtime_policies_do_not_run_on_fails_closed():
    policy = ScriptPolicy(Programs({"pre_command": (_entry("quickjs"),)}))
    assert await policy.pre_command(_ctx()) == (
        Deny(
            "profile 'release' policy names runtime 'quickjs'; a policy "
            "program runs on monty or wasi"
        ),
    )


def _no_engine(script, runtime, config):
    raise ValueError(f"script names runtime {runtime!r}: nope")


@pytest.mark.asyncio
async def test_a_runtime_it_cannot_build_fails_closed(monkeypatch):
    monkeypatch.setattr("mirage.policy.script.script_engine", _no_engine)
    policy = ScriptPolicy(Programs({"pre_command": (_entry("wasi"),)}))
    assert await policy.pre_command(_ctx()) == (
        Deny("profile 'release' policy names runtime 'wasi': nope"),
    )


def _fresh_engine(script, runtime, config):
    return FakeProgram()


@pytest.mark.asyncio
async def test_a_program_gets_its_runtimes_memory_cap_unless_it_names_one(
    monkeypatch,
):
    settings: list[dict] = []

    def recording(script, runtime, config):
        settings.append(dict(config))
        return FakeProgram()

    monkeypatch.setattr("mirage.policy.script.script_engine", recording)
    entries = (
        _entry("monty"),
        _entry("wasi", config={"home": "/a"}),
        _entry("wasi", config={"home": "/a", "max_memory": "1G"}),
        _entry("monty", config={"max_memory": None}),
    )
    policy = ScriptPolicy(Programs({"pre_command": entries}))
    await policy.pre_command(_ctx())
    assert settings == [
        {"max_memory": "10M"},
        {"max_memory": "128M", "home": "/a"},
        {"max_memory": "1G", "home": "/a"},
        {"max_memory": None},
    ]


@pytest.mark.asyncio
async def test_run_answers_one_program_and_raises_what_went_wrong():
    policy = _policy(
        "pre_execute", FakeProgram(_answer(kind="route", machine="x"))
    )
    assert await policy.run(_entry(), "pre_execute", _line()) == Route("x")
    failing = _policy("pre_execute", FakeProgram(b"", 3, b"Traceback"))
    with pytest.raises(ValueError, match="^exited 3$"):
        await failing.run(_entry(), "pre_execute", _line())


@pytest.mark.asyncio
async def test_a_runtime_is_built_once_per_name_and_settings(monkeypatch):
    monkeypatch.setattr("mirage.policy.script.script_engine", _fresh_engine)
    entries = (
        _entry("wasi", config={"home": "/a"}),
        _entry("wasi", config={"home": "/a"}),
        _entry("wasi", config={"home": "/b"}),
    )
    policy = ScriptPolicy(Programs({"pre_command": entries}))
    await policy.pre_command(_ctx())
    await policy.pre_command(_ctx())
    assert len(FakeProgram.built) == 2
    assert [len(e.requests) for e in FakeProgram.built] == [4, 2]
    await policy.close()
    assert all(e.closed for e in FakeProgram.built)


class Waiting(FakeProgram):
    """A run that waits until a run on another runtime has started."""

    def __init__(self, started: asyncio.Event) -> None:
        super().__init__()
        self.started = started

    async def execute(
        self, paths, texts, ctx, *, kind="code", output, errors
    ) -> RunResult:
        self.requests.append(ctx)
        await asyncio.wait_for(self.started.wait(), 5)
        return RunResult(exit_code=0)


class Starting(FakeProgram):
    """A run that says it started."""

    def __init__(self, started: asyncio.Event) -> None:
        super().__init__()
        self.started = started

    async def execute(
        self, paths, texts, ctx, *, kind="code", output, errors
    ) -> RunResult:
        self.requests.append(ctx)
        self.started.set()
        return RunResult(exit_code=0)


class Overlapping(FakeProgram):
    """Records the most runs it was handed at once."""

    def __init__(self) -> None:
        super().__init__()
        self.running = 0
        self.most = 0

    async def execute(
        self, paths, texts, ctx, *, kind="code", output, errors
    ) -> RunResult:
        self.requests.append(ctx)
        self.running += 1
        self.most = max(self.most, self.running)
        await asyncio.sleep(0.01)
        self.running -= 1
        return RunResult(exit_code=0)


@pytest.mark.asyncio
async def test_runs_on_two_runtimes_go_at_once(monkeypatch):
    started = asyncio.Event()
    engines = {"monty": Waiting(started), "wasi": Starting(started)}
    monkeypatch.setattr(
        "mirage.policy.script.script_engine",
        lambda script, runtime, config: engines[runtime],
    )
    policy = ScriptPolicy(
        ProgramsBySession(
            {
                "s": {"pre_command": (_entry("monty"),)},
                "t": {"pre_command": (_entry("wasi"),)},
            }
        )
    )
    answers = await asyncio.gather(
        policy.pre_command(_ctx(session_id="s")),
        policy.pre_command(_ctx(session_id="t")),
    )
    assert answers == [None, None]


@pytest.mark.asyncio
async def test_runs_on_one_runtime_never_overlap(monkeypatch):
    engine = Overlapping()
    monkeypatch.setattr(
        "mirage.policy.script.script_engine",
        lambda script, runtime, config: engine,
    )
    policy = ScriptPolicy(Programs({"pre_command": (_entry(),)}))
    await asyncio.gather(*(policy.pre_command(_ctx()) for _ in range(3)))
    assert (len(engine.requests), engine.most) == (3, 1)


@pytest.mark.asyncio
async def test_a_wired_policy_attaches_the_entry_points_to_its_runtime(
    monkeypatch,
):
    engine = FakeProgram()
    monkeypatch.setattr(
        "mirage.policy.script.script_engine",
        lambda script, runtime, config: engine,
    )
    resolver = PrefixResolver(lambda: ["/repo/"])
    marked: list[bool] = []

    async def backend(op, path, **kwargs):
        marked.append(current_caller().policy_read)
        return None, None

    policy = ScriptPolicy(
        Programs({"pre_command": (_entry(),)}),
        dispatch=backend,
        resolver=resolver,
    )
    assert await policy.pre_command(_ctx()) is None
    assert engine.attached is not None
    dispatch, attached = engine.attached
    assert attached is resolver
    await dispatch("read", _path("/repo/sealed/k"))
    assert marked == [True]
    assert current_caller().policy_read is False


@pytest.mark.asyncio
async def test_a_bare_policy_attaches_nothing(monkeypatch):
    engine = FakeProgram()
    monkeypatch.setattr(
        "mirage.policy.script.script_engine",
        lambda script, runtime, config: engine,
    )
    policy = ScriptPolicy(Programs({"pre_command": (_entry(),)}))
    assert await policy.pre_command(_ctx()) is None
    assert engine.attached is None


async def _no_dispatch(op, path, **kwargs):
    return None, None


def test_dispatch_and_resolver_travel_together():
    with pytest.raises(ValueError, match="travel together"):
        ScriptPolicy(Programs({}), dispatch=_no_dispatch)
    with pytest.raises(ValueError, match="travel together"):
        ScriptPolicy(Programs({}), resolver=PrefixResolver(lambda: []))


@pytest.mark.asyncio
async def test_the_policys_own_read_is_not_judged_by_its_vfs_program():
    engine = FakeProgram(_answer(kind="deny", reason="frozen"))
    policy = _policy("pre_vfs", engine)
    token = bind_caller(
        dataclasses.replace(current_caller(), policy_read=True)
    )
    try:
        assert await policy.pre_vfs(_ops_ctx("read", write=False)) is None
    finally:
        reset_caller(token)
    assert engine.requests == []
    assert await policy.pre_vfs(_ops_ctx("read", write=False)) == (
        Deny("frozen"),
    )


@pytest.mark.asyncio
async def test_wants_for_says_which_sessions_a_method_speaks_for():
    policy = ScriptPolicy(
        ProgramsBySession({"s": {"pre_command": (_entry(),)}, "t": {}})
    )
    assert await policy.wants_for("pre_command", "s") is True
    assert await policy.wants_for("pre_vfs", "s") is False
    assert await policy.wants_for("pre_command", "t") is False
    assert await policy.wants_for("pre_command", "unknown") is False


@pytest.mark.asyncio
async def test_a_program_starts_in_the_sessions_directory():
    engine = FakeProgram()
    policy = _policy("pre_command", engine)
    await policy.pre_command(_ctx(session=_session(cwd="/data")))
    assert engine.requests[0].cwd.virtual == "/data"


@pytest.mark.asyncio
async def test_a_program_runs_with_its_entrys_env_beside_the_context():
    engine = FakeProgram()
    entry = dataclasses.replace(_entry(), env={"LLM_URL": "https://llm/v1"})
    policy = _policy("pre_command", engine, entries=(entry,))
    await policy.pre_command(_ctx(session=_session()))
    [request] = engine.requests
    assert request.env == {
        "LLM_URL": "https://llm/v1",
        CTX_ENV: request.env[CTX_ENV],
    }


@pytest.mark.asyncio
async def test_an_env_pointer_is_read_on_the_first_run_and_kept(monkeypatch):
    monkeypatch.setenv("POLICY_TOKEN", "first")
    engine = FakeProgram()
    entry = dataclasses.replace(
        _entry(),
        env={"TOKEN": SecretRef(provider="env", key="POLICY_TOKEN")},
    )
    policy = _policy("pre_command", engine, entries=(entry,))
    await policy.pre_command(_ctx())
    monkeypatch.setenv("POLICY_TOKEN", "second")
    await policy.pre_command(_ctx())
    assert [r.env["TOKEN"] for r in engine.requests] == ["first", "first"]


@pytest.mark.asyncio
async def test_an_env_pointer_that_cannot_be_read_fails_closed_until_it_can(
    monkeypatch,
):
    monkeypatch.delenv("POLICY_TOKEN", raising=False)
    engine = FakeProgram()
    entry = dataclasses.replace(
        _entry(),
        env={"TOKEN": SecretRef(provider="env", key="POLICY_TOKEN")},
    )
    policy = _policy("pre_command", engine, entries=(entry,))
    [refusal] = await policy.pre_command(_ctx())
    assert isinstance(refusal, Deny)
    assert refusal.reason.startswith("profile 'release' policy env.TOKEN: ")
    assert engine.requests == []
    monkeypatch.setenv("POLICY_TOKEN", "late")
    assert await policy.pre_command(_ctx()) is None
    assert engine.requests[0].env["TOKEN"] == "late"


@pytest.mark.asyncio
async def test_an_env_pointer_reads_the_workspaces_declared_sources(
    monkeypatch,
):
    asked: list[str] = []

    async def sources():
        asked.append("sources")
        return {}

    monkeypatch.setenv("POLICY_TOKEN", "t")
    engine = FakeProgram()
    entry = dataclasses.replace(
        _entry(),
        env={"TOKEN": SecretRef(provider="env", key="POLICY_TOKEN")},
    )
    policy = ScriptPolicy(
        Programs({"pre_command": (entry,)}), secret_sources=sources
    )
    policy._engines[_key(entry)] = (engine, asyncio.Lock())
    await policy.pre_command(_ctx())
    assert asked == ["sources"]
    assert engine.requests[0].env["TOKEN"] == "t"


_CALLS_LOOKUP = """
import os

async def pre_command(ctx):
    user = await lookup_user(os.environ["WHO"])
    if user["admin"]:
        return {"kind": "deny", "reason": "admin may not " + ctx["command"]}
"""


async def _lookup_user(name):
    return {"admin": name == "root"}


async def _directory_down(name):
    raise ValueError("directory down")


@pytest.mark.asyncio
async def test_a_monty_program_calls_the_hosts_functions():
    entry = dataclasses.replace(
        _entry(source=_CALLS_LOOKUP), env={"WHO": "root"}
    )
    policy = ScriptPolicy(
        Programs({"pre_command": (entry,)}),
        external_lookup={"lookup_user": _lookup_user},
    )
    try:
        assert await policy.pre_command(_ctx(command="rm")) == (
            Deny("admin may not rm"),
        )
    finally:
        await policy.close()


async def _describe(value):
    return json.dumps(value, separators=(",", ":"))


@pytest.mark.asyncio
async def test_a_function_gets_the_dicts_a_program_passes_as_dicts():
    source = """
async def pre_command(ctx):
    said = await describe({"user": {"name": "root"}, "tags": [{"a": 1}]})
    return {"kind": "deny", "reason": said}
"""
    policy = ScriptPolicy(
        Programs({"pre_command": (_entry(source=source),)}),
        external_lookup={"describe": _describe},
    )
    try:
        assert await policy.pre_command(_ctx()) == (
            Deny('{"user":{"name":"root"},"tags":[{"a":1}]}'),
        )
    finally:
        await policy.close()


@pytest.mark.asyncio
async def test_a_monty_program_without_the_function_fails_closed():
    entry = dataclasses.replace(
        _entry(source=_CALLS_LOOKUP), env={"WHO": "root"}
    )
    policy = ScriptPolicy(Programs({"pre_command": (entry,)}))
    try:
        assert await policy.pre_command(_ctx(command="rm")) == (
            Deny("profile 'release' policy exited 1"),
        )
    finally:
        await policy.close()


@pytest.mark.asyncio
async def test_a_function_that_raises_raises_in_the_program():
    source = """
async def pre_command(ctx):
    try:
        await lookup_user("root")
    except ValueError as exc:
        return {"kind": "ask", "reason": str(exc)}
"""
    policy = ScriptPolicy(
        Programs({"pre_command": (_entry(source=source),)}),
        external_lookup={"lookup_user": _directory_down},
    )
    try:
        assert await policy.pre_command(_ctx()) == (Ask("directory down"),)
    finally:
        await policy.close()


@pytest.mark.asyncio
async def test_monty_runs_handed_the_functions_go_at_once():
    entered = 0
    both = asyncio.Event()

    async def lookup_user(name):
        nonlocal entered
        entered += 1
        if entered == 2:
            both.set()
        await both.wait()
        return {"admin": False}

    entry = dataclasses.replace(
        _entry(source=_CALLS_LOOKUP), env={"WHO": "root"}
    )
    policy = ScriptPolicy(
        Programs({"pre_command": (entry,)}),
        external_lookup={"lookup_user": lookup_user},
    )
    try:
        answers = await asyncio.wait_for(
            asyncio.gather(
                policy.pre_command(_ctx()), policy.pre_command(_ctx())
            ),
            timeout=30,
        )
        [(engine, lock)] = policy._engines.values()
    finally:
        await policy.close()
    assert answers == [None, None]
    assert isinstance(engine, MontyRuntime) and lock is None


@pytest.mark.asyncio
async def test_a_monty_runtime_keeps_a_pool_of_its_own():
    policy = ScriptPolicy(Programs({"pre_command": (_entry(),)}))
    try:
        engine, _ = policy._engine(_entry())
    finally:
        await policy.close()
    assert isinstance(engine, MontyRuntime) and engine.shared is False


@pytest.mark.asyncio
async def test_only_a_monty_runtime_is_handed_the_functions(monkeypatch):
    engine = FakeProgram()
    monkeypatch.setattr(
        "mirage.policy.script.script_engine",
        lambda script, runtime, config: engine,
    )
    policy = ScriptPolicy(
        Programs({"pre_command": (_entry("wasi"),)}),
        external_lookup={"lookup_user": lambda name: {}},
    )
    await policy.pre_command(_ctx())
    [(built, lock)] = policy._engines.values()
    assert built is engine and isinstance(lock, asyncio.Lock)
    assert not hasattr(engine, "external_lookup")


@pytest.mark.asyncio
async def test_an_env_read_that_stalls_times_out_and_is_tried_again(
    monkeypatch,
):
    monkeypatch.setattr("mirage.policy.script.SCRIPT_EVAL_TIMEOUT", 0.05)

    monkeypatch.setenv("POLICY_TOKEN", "t")
    calls = 0

    async def stalls_once():
        nonlocal calls
        calls += 1
        if calls == 1:
            await asyncio.Event().wait()
        return {}

    engine = FakeProgram()
    entry = dataclasses.replace(
        _entry(), env={"TOKEN": SecretRef(provider="env", key="POLICY_TOKEN")}
    )
    policy = ScriptPolicy(
        Programs({"pre_command": (entry,)}), secret_sources=stalls_once
    )
    policy._engines[_key(entry)] = (engine, asyncio.Lock())
    assert await policy.pre_command(_ctx()) == (
        Deny("profile 'release' policy timed out after 0.05s"),
    )
    assert engine.requests == []
    assert await policy.pre_command(_ctx()) is None
    assert engine.requests[0].env["TOKEN"] == "t"


@pytest.mark.asyncio
async def test_first_runs_together_share_one_env_read(monkeypatch):
    monkeypatch.setenv("POLICY_TOKEN", "t")
    reads = 0

    async def sources():
        nonlocal reads
        reads += 1
        await asyncio.sleep(0.01)
        return {}

    engine = FakeProgram()
    entry = dataclasses.replace(
        _entry(), env={"TOKEN": SecretRef(provider="env", key="POLICY_TOKEN")}
    )
    policy = ScriptPolicy(
        Programs({"pre_command": (entry,)}), secret_sources=sources
    )
    policy._engines[_key(entry)] = (engine, asyncio.Lock())
    await asyncio.gather(*(policy.pre_command(_ctx()) for _ in range(3)))
    assert reads == 1
    assert [r.env["TOKEN"] for r in engine.requests] == ["t", "t", "t"]


@pytest.mark.asyncio
async def test_two_programs_with_one_pointer_read_it_apart(monkeypatch):
    monkeypatch.setenv("POLICY_TOKEN", "first")
    pointer = {"TOKEN": SecretRef(provider="env", key="POLICY_TOKEN")}
    one = dataclasses.replace(_entry(source=SOURCE + "# one"), env=pointer)
    two = dataclasses.replace(_entry(source=SOURCE + "# two"), env=pointer)
    engine = FakeProgram()
    policy = ScriptPolicy(Programs({"pre_command": (one,)}))
    policy._engines[_key(one)] = (engine, asyncio.Lock())
    await policy.pre_command(_ctx())
    monkeypatch.setenv("POLICY_TOKEN", "second")
    policy._sessions = Programs({"pre_command": (two,)})
    await policy.pre_command(_ctx())
    assert [r.env["TOKEN"] for r in engine.requests] == ["first", "second"]
