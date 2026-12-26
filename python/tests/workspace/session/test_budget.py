import asyncio
from collections.abc import AsyncIterator, Sequence

import pytest

from mirage.io.types import ByteSource, materialize
from mirage.policy import Deny, ExecuteResultContext, Policy
from mirage.shell.array import ShellArray
from mirage.shell.constants import (
    BASH_VERSINFO,
    BASH_VERSION,
    DEFAULT_PATH,
    SHLVL,
    VERSION_PARTS,
    VERSION_TEXT,
)
from mirage.types import Limit, MountMode, PathSpec
from mirage.vfs.ram import RAMVFS
from mirage.workspace import Workspace
from mirage.workspace.session.budget import args_bytes, entry_bytes
from mirage.workspace.session.constants import MAX_ENV

# The max_env these lines run under: 188 bytes for what each line grows,
# past the variables every shell starts with (``seed_shell``, and the
# PATH and HOME a session is made with).
LIMIT = (
    188
    + entry_bytes(BASH_VERSION, VERSION_TEXT)
    + entry_bytes(BASH_VERSINFO, ShellArray(dict(enumerate(VERSION_PARTS))))
    + entry_bytes(SHLVL, "1")
    + entry_bytes("PATH", DEFAULT_PATH)
    + entry_bytes("HOME", "/root")
)


def test_entries_count_their_utf8_bytes():
    assert entry_bytes("a", "é") == 3
    assert args_bytes(["ab", "c"]) == 5
    assert args_bytes([""]) == 1
    assert entry_bytes("a", ShellArray({0: "xy", 2: "z"})) == 6
    assert entry_bytes("m", {"k": "vv"}) == 5


async def run(
    line: str,
    max_env: int | str | None = LIMIT,
    policies: Sequence[Policy] = (),
) -> tuple[str, str, int]:
    ws = Workspace(
        {"/": RAMVFS()},
        mode=MountMode.WRITE,
        max_env=max_env,
        policies=policies,
    )
    try:
        io = await ws.shell(line)
        err = (await materialize(io.stderr)).decode()
        return await io.stdout_str(), err, io.exit_code
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_doubling_variable_stops_the_line_at_max_env():
    out, err, code = await run("x=a; while :; do x=$x$x; done; echo after")
    assert (out, code) == ("", 2)
    assert err == (
        f"bash: xmalloc: cannot allocate 257 bytes (past max_env of {LIMIT}"
        " bytes, a mirage workspace setting)\n"
    )


@pytest.mark.asyncio
async def test_functions_aliases_and_parameters_count_too():
    body = "x" * 300
    for line in (
        f"f() {{ echo {body}; }}",
        f"alias a='{body}'",
        f"set -- {body}",
    ):
        _, err, code = await run(f"{line}; echo after")
        assert code == 2 and f"past max_env of {LIMIT} bytes" in err


@pytest.mark.asyncio
async def test_a_subshell_dies_alone_and_the_variable_keeps_its_value():
    out, _, code = await run(
        "x=ab; (x=$(printf %0300d 0); echo no); echo sub=$? ${#x}"
    )
    assert (out, code) == ("sub=2 2\n", 0)


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "line",
    [
        "x=$(yes)",
        'x="a$(yes)"',
        "x=`yes`",
        "x=${y:-$(yes)}",
        'x="a${y-b${HOME:+$(yes)}}"',
        ": ${x:=$(yes)}",
        "echo ${x=$(yes)}",
    ],
)
async def test_a_substitution_ends_once_its_value_is_past_max_env(line):
    # `yes` writes until its reader goes.
    out, err, code = await run(f"{line}; echo after")
    assert (out, code) == ("", 2)
    assert err == (
        f"bash: xmalloc: cannot allocate {LIMIT + 1} bytes (past max_env of "
        f"{LIMIT} bytes, a mirage workspace setting)\n"
    )


class _JudgesOutput(Policy):
    """One that looks at a line's output, which is held whole for it."""

    def __init__(self) -> None:
        self.seen: list[bytes] = []

    async def post_execute(self, ctx: ExecuteResultContext) -> None:
        self.seen.append(ctx.output)


class _EndlessVFS(RAMVFS):
    """A store whose files go on for ever."""

    async def read(
        self, path: PathSpec, offset: int = 0, size: int | None = None
    ) -> ByteSource:
        async def chunks() -> AsyncIterator[bytes]:
            while True:
                await asyncio.sleep(0)
                yield b"x" * 1024

        return chunks()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "policies,code,said",
    [
        ((), 2, "bash: xmalloc: cannot allocate"),
        # One may cut the value to fit, so it goes on while memory lasts.
        ((_JudgesOutput(),), 1, "line: memory exhausted"),
    ],
)
@pytest.mark.parametrize(
    "line", ["x=$(<log)", "x=$(cat log)", "x=$(echo a; yes)"]
)
async def test_an_endless_value_stops_what_it_is_made_from(
    line, policies, code, said
):
    far = _EndlessVFS()
    far._store.files["/log"] = b"x"
    ws = Workspace(
        {"/far": far}, max_env=LIMIT, max_memory=1 << 20, policies=policies
    )
    try:
        io = await ws.shell(f"cd /far; {line}; echo after")
        assert (await io.stdout_str(), io.exit_code) == ("", code)
        assert said in await io.stderr_str()
    finally:
        await ws.close()


class _Answers(Policy):
    """One that answers for a line that prints more than max_env."""

    def __init__(self, answer: Deny | Limit | None) -> None:
        self.answer = answer

    async def post_execute(
        self, ctx: ExecuteResultContext
    ) -> Deny | Limit | None:
        return self.answer if len(ctx.output) > LIMIT else None


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "answer,shown,said",
    [
        (Limit(max_lines=2), "[y\ny] 0\n", "output truncated at limit (2 l"),
        (Deny(reason="too long"), "[] 126\n", "Permission denied"),
        (None, "", "bash: xmalloc: cannot allocate"),
    ],
)
@pytest.mark.parametrize(
    "line", ["x=$(</f)", "x=$(cat /f)", "x=$(yes | head -n 5000)"]
)
async def test_a_policy_judges_a_value_before_max_env_does(
    line, answer, shown, said
):
    out, err, _ = await run(
        f'yes | head -n 5000 > /f; {line}; echo "[$x] $?"',
        policies=[_Answers(answer)],
    )
    assert out == shown and said in err


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "line", ["x=$(echo a; echo b)", "printf 'a\nb\n' > /f; x=$(</f)"]
)
async def test_a_policy_sees_a_substitution_whole(line):
    judge = _JudgesOutput()
    out, _, _ = await run(f'{line}; echo "[$x]"', policies=[judge])
    assert out == "[a\nb]\n"
    assert judge.seen == [b"a\nb\n", b"[a\nb]\n"]


@pytest.mark.asyncio
@pytest.mark.parametrize("policies", [(), (_JudgesOutput(),)])
async def test_a_refused_substitution_shows_what_it_said_first(policies):
    _, err, code = await run(
        "x=$(echo why >&2; yes | head -n 5000); echo after",
        policies=policies,
    )
    assert code == 2 and err.startswith("why\nbash: xmalloc: ")


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "said",
    [
        "$(yes | head -c 2000000 >&2)",
        # With its value, and with what the substitutions before it said.
        "$(yes | head -c 600000 >&2; yes | head -c 600000)",
        "$(yes | head -c 600000 >&2)$(yes | head -c 600000 >&2)",
    ],
)
async def test_what_a_substitution_says_counts_against_max_memory(said):
    # It goes out as it is written, and the statement's record keeps it.
    ws = Workspace({"/": RAMVFS()}, max_memory=1 << 20)
    try:
        io = await ws.shell(f"{{ : {said}; }} 2>/dev/null; echo after")
        assert (await io.stdout_str(), io.exit_code) == ("", 1)
        assert await io.stderr_str() == "line: memory exhausted\n"
    finally:
        await ws.close()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "line,said",
    [
        # Neither the newlines it ends in nor its NUL bytes are its value.
        ("x=$(yes '' | head -n 5000); echo ${#x}", "0\n"),
        ("x=$(head -c 5000 /dev/zero 2>&1); echo ${#x}", "0\n"),
        # A word that is not a variable's value has no such limit.
        ('echo "$(yes | head -n 5000)" | wc -l', "5000\n"),
        ('echo "${y:-$(yes | head -n 5000)}" | wc -l', "5000\n"),
        ("x=${HOME#$(yes | head -n 5000)}; echo $x", "/root\n"),
    ],
)
async def test_only_a_variables_value_counts_toward_max_env(line, said):
    out, _, code = await run(line)
    assert (out, code) == (said, 0)


@pytest.mark.asyncio
async def test_a_lifted_max_env_lets_the_state_grow():
    out, _, code = await run(
        "x=a; for i in 1 2 3 4 5 6 7 8 9 10; do x=$x$x; done; echo ${#x}",
        None,
    )
    assert (out, code) == ("1024\n", 0)
    assert MAX_ENV == 1 << 21


@pytest.mark.asyncio
async def test_fresh_names_count_with_no_value():
    names = [f"n{i}" for i in range(100)]
    for line in (
        "alias " + " ".join(f"{name}=" for name in names) + ";",
        "export " + " ".join(names) + ";",
    ):
        _, err, code = await run(f"{line} echo after")
        assert code == 2 and f"past max_env of {LIMIT} bytes" in err, line


@pytest.mark.asyncio
async def test_arguments_a_call_or_source_passes_count():
    for line in (
        'FUNCNEST=30; f() { f "$@" "$@"; }; f aaaaaaaa',
        'FUNCNEST=30; f() { f "$@" "$@"; }; f \'\'',
        'echo \'source /s "$@" "$@"\' > /s; source /s aaaaaaaa',
        "set -- aaaaaaaa; echo 'source /s' > /s; source /s",
    ):
        _, err, code = await run(line)
        assert code == 2 and f"past max_env of {LIMIT} bytes" in err, line


@pytest.mark.asyncio
async def test_a_nested_shell_s_arguments_count_and_it_dies_alone():
    refused = await run("bash -c 'set -- $(seq 1 100)'; echo rc=$?")
    assert refused == (
        "rc=2\n",
        f"bash: xmalloc: cannot allocate 292 bytes (past max_env of {LIMIT}"
        " bytes, a mirage workspace setting)\n",
        0,
    )
    assert await run("bash -c : _ $(seq 1 100); echo rc=$?") == refused
    out, _, code = await run(
        "set -- p q; bash -c : _ $(seq 1 100); echo rc=$? $# $1"
    )
    assert (out, code) == ("rc=2 2 p\n", 0)
    out, err, code = await run(
        "echo '[ $# -ge 100 ] && { echo reached; exit; };"
        ' bash /x.sh "$@" "$@"\' > /x.sh; bash /x.sh aaaaaaaa; echo rc=$?'
    )
    assert (out, code) == ("rc=2\n", 0)
    assert f"past max_env of {LIMIT} bytes" in err


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("line", "size"),
    [
        (
            "f() { [ ${#X} -ge 1000 ] && { echo reached; return; };"
            ' X="$X$X" f; }; X=aaaaaaaa f; echo after',
            65,
        ),
        ("X=$(seq 1 100) eval :; echo after", 292),
    ],
)
async def test_a_prefix_assignment_counts(line: str, size: int):
    assert await run(line) == (
        "",
        f"bash: xmalloc: cannot allocate {size} bytes (past max_env of {LIMIT}"
        " bytes, a mirage workspace setting)\n",
        2,
    )


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("line", "size"),
    [
        (
            "X=$(printf %0100d 0); X= eval 'Y=$(printf %0100d 0)'; echo after",
            101,
        ),
        (
            "X=$(printf %0100d 0); f() { Y=$(printf %0100d 0); }; X= f; echo after",
            101,
        ),
        ("X=$(printf %0100d 0); X=$(printf %099d 0) eval :; echo after", 100),
    ],
)
async def test_the_value_a_prefix_sets_aside_counts(line: str, size: int):
    assert await run(line) == (
        "",
        f"bash: xmalloc: cannot allocate {size} bytes (past max_env of {LIMIT}"
        " bytes, a mirage workspace setting)\n",
        2,
    )


@pytest.mark.asyncio
async def test_a_global_declaration_past_a_prefix_counts_the_record_once():
    out, _, code = await run(
        "X=$(printf %0100d 0); f() { declare -g X=$(printf %0150d 0); };"
        " X= f; echo ${#X}",
        LIMIT + 100,
    )
    assert (out, code) == ("150\n", 0)


@pytest.mark.asyncio
async def test_a_global_declaration_counts_the_prefix_value_it_holds_aside():
    out, err, code = await run(
        "f() { declare -g X=1 Y=$(printf %0100d 0); };"
        " X=$(printf %0100d 0) f; echo after"
    )
    assert (out, code) == ("", 2)
    assert f"past max_env of {LIMIT} bytes" in err


@pytest.mark.asyncio
async def test_arithmetic_a_global_declaration_runs_counts_the_global():
    out, err, code = await run(
        "X=$(printf %0100d 0); Y=11;"
        " f() { declare -gi Y='Z=1234567890123456789,0' X; }; X= f; echo after"
    )
    assert (out, code) == ("", 2)
    assert f"past max_env of {LIMIT} bytes" in err


@pytest.mark.asyncio
async def test_a_prefix_s_set_aside_value_stops_counting_once_restored():
    out, _, code = await run(
        "X=$(printf %0100d 0); X= eval :; Y=$(printf %040d 0); echo ok"
    )
    assert (out, code) == ("ok\n", 0)


@pytest.mark.asyncio
async def test_a_nested_shell_and_a_prefix_under_max_env_run():
    out, _, code = await run(
        "set -- p q; bash -c 'echo $# $1' _ a b c; echo $# $1;"
        " f() { bash -c 'echo $#' _ a b; echo $#; }; f x y z;"
        " X=ab bash -c 'echo $X'; X=cd eval 'echo $X'; echo ${X-unset}"
    )
    assert (out, code) == ("3 a\n2 p\n2\n3\nab\ncd\nunset\n", 0)


@pytest.mark.asyncio
async def test_a_refused_prefix_leaves_no_value_behind():
    ws = Workspace({"/": RAMVFS()}, mode=MountMode.WRITE, max_env=200)
    try:
        await ws.shell("A=1 B=$(seq 1 100) eval :")
        io = await ws.shell("echo ${A-unset} ${B-unset}")
        assert await io.stdout_str() == "unset unset\n"
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_function_s_own_parameters_count():
    out, _, code = await run(
        "(f() { set -- a; while :; do set -- $1$1; done; }; f); echo rc=$?"
    )
    assert (out, code) == ("rc=2\n", 0)


@pytest.mark.asyncio
async def test_a_session_cannot_start_past_max_env():
    with pytest.raises(ValueError, match="past max_env of 200 bytes"):
        Workspace({"/": RAMVFS()}, env={"X": "x" * 300}, max_env=200)
    ws = Workspace(
        {"/": RAMVFS()},
        max_env=200,
        profiles={"big": {"env": {"X": "x" * 300}}},
    )
    try:
        with pytest.raises(ValueError, match="past max_env of 200 bytes"):
            ws.create_session("agent", profile="big")
        assert "agent" not in [s.session_id for s in ws.list_sessions()]
    finally:
        await ws.close()
