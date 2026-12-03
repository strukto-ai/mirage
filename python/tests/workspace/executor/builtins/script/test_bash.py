import pytest

from mirage import MountMode, Workspace
from mirage.vfs.ram import RAMVFS
from mirage.workspace.executor.builtins.script import parse_bash_args
from tests.fixtures.fault_ram import FaultRAM


def test_parse_bash_args_file_operand_ends_option_parsing():
    parsed = parse_bash_args(["run.sh", "-x", "a"])
    assert parsed.path == "run.sh"
    assert parsed.argv == ["-x", "a"]
    assert parsed.settings == ()


def test_parse_bash_args_double_dash_protects_a_flag_shaped_file():
    parsed = parse_bash_args(["--", "-weird.sh", "a"])
    assert parsed.path == "-weird.sh"
    assert parsed.argv == ["a"]


def test_parse_bash_args_single_dash_ends_option_parsing():
    parsed = parse_bash_args(["-", "run.sh"])
    assert parsed.path == "run.sh"


def test_parse_bash_args_clustered_c_keeps_set_options():
    parsed = parse_bash_args(["-xc", "echo hi", "name", "a"])
    assert parsed.script == "echo hi"
    assert parsed.argv == ["name", "a"]
    assert parsed.settings == (("xtrace", True),)


def test_parse_bash_args_maps_set_flags_to_options():
    parsed = parse_bash_args(["-eux", "run.sh"])
    assert parsed.path == "run.sh"
    assert parsed.settings == (
        ("errexit", True),
        ("nounset", True),
        ("xtrace", True),
    )


def test_parse_bash_args_last_sign_wins_within_one_invocation():
    parsed = parse_bash_args(["-e", "+e", "run.sh"])
    assert parsed.path == "run.sh"
    assert parsed.settings == (("errexit", True), ("errexit", False))


def test_parse_bash_args_dash_s_keeps_operands_positional():
    parsed = parse_bash_args(["-s", "A", "B"])
    assert parsed.path is None and parsed.script is None
    assert parsed.argv == ["A", "B"]


def test_parse_bash_args_applies_o_and_its_value():
    parsed = parse_bash_args(["-o", "pipefail", "run.sh"])
    assert parsed.path == "run.sh"
    assert parsed.settings == (("pipefail", True),)


@pytest.mark.parametrize("option", ["--rcfile", "--init-file"])
@pytest.mark.parametrize("value", ["rc", "", "--version", "--help"])
def test_parse_bash_args_long_option_consumes_its_value(option, value):
    parsed = parse_bash_args([option, value, "run.sh"])
    assert parsed.path == "run.sh"
    assert not parsed.help and not parsed.version


def test_parse_bash_args_unsupported_short_option():
    assert parse_bash_args(["-Z"]).invalid == "-Z"


def test_parse_bash_args_unsupported_long_option():
    assert parse_bash_args(["--nosuch", "run.sh"]).invalid == "--nosuch"


def test_parse_bash_args_dash_c_needs_a_value():
    assert parse_bash_args(["-c"]).needs_value == "-c"


@pytest.mark.parametrize(
    "args,settings",
    [
        (["-c", "-x", "echo hi", "A", "B"], (("xtrace", True),)),
        (
            ["-c", "-e", "+x", "echo hi", "A", "B"],
            (("errexit", True), ("xtrace", False)),
        ),
        (["-c", "-o", "pipefail", "echo hi", "A", "B"], (("pipefail", True),)),
        (["-c", "-l", "echo hi", "A", "B"], ()),
        (["-c", "--", "echo hi", "A", "B"], ()),
        (["-c", "-", "echo hi", "A", "B"], ()),
        (["-c", "-x", "--", "echo hi", "A", "B"], (("xtrace", True),)),
        (
            ["-cx", "-e", "echo hi", "A", "B"],
            (("xtrace", True), ("errexit", True)),
        ),
    ],
)
def test_parse_bash_args_dash_c_reads_options_before_its_program(
    args, settings
):
    parsed = parse_bash_args(args)
    assert parsed.script == "echo hi"
    assert parsed.argv == ["A", "B"]
    assert parsed.settings == settings


@pytest.mark.parametrize("args", [["-c", "--", "-x"], ["-c", "-", "-x"]])
def test_parse_bash_args_dash_c_takes_a_dash_program_after_end_of_options(
    args,
):
    parsed = parse_bash_args(args)
    assert parsed.script == "-x"
    assert parsed.argv == []


@pytest.mark.parametrize(
    "args", [["-c", "-x"], ["-c", "--"], ["-c", "-e", "-"]]
)
def test_parse_bash_args_dash_c_with_only_options_needs_a_value(args):
    assert parse_bash_args(args).needs_value == "-c"


@pytest.mark.parametrize(
    "args,invalid",
    [
        (["-c", "--norc", "echo hi"], "--"),
        (["-c", "-q", "echo hi"], "-q"),
        (["-c", "-O", "extglob", "echo hi"], "-O"),
    ],
)
def test_parse_bash_args_dash_c_refuses_options_bash_refuses(args, invalid):
    assert parse_bash_args(args).invalid == invalid


@pytest.mark.parametrize(
    "args,name",
    [
        (["-o", "nosuch", "-c", "echo hi"], "nosuch"),
        (["+o", "nosuch", "-c", "echo hi"], "nosuch"),
        (["-c", "-o", "nosuch"], "nosuch"),
        (["-o", "nosuch", "-q", "-c", ":"], "nosuch"),
        (["-o", "pipefail", "-o", "NOUNSET", "-c", ":"], "NOUNSET"),
        (["-o", "nosuch"], "nosuch"),
    ],
)
def test_parse_bash_args_refuses_an_unknown_option_name(args, name):
    assert parse_bash_args(args).invalid_name == name


def test_parse_bash_args_refuses_an_earlier_bad_option_first():
    parsed = parse_bash_args(["-q", "-o", "nosuch", "-c", ":"])
    assert (parsed.invalid, parsed.invalid_name) == ("-q", None)


@pytest.mark.parametrize(
    "args,field,expected",
    [
        (["--version", "--help"], "help", True),
        (
            ["--posix", "--verbose", "-c", ":"],
            "settings",
            (("posix", True), ("verbose", True)),
        ),
    ],
)
def test_parse_bash_args_reads_long_options_first(args, field, expected):
    """bash 5.2.37 on debian:stable-slim: long options lead, then short."""
    assert getattr(parse_bash_args(args), field) == expected


@pytest.mark.asyncio
async def test_a_script_shells_exit_keeps_its_redirect_for_the_exit_action():
    # bash's reader of a file or its input runs the EXIT action where
    # `exit` stands, its redirection still in place, where `-c`, `eval`,
    # a substitution and a trap action undo the redirection first (bash
    # 5.2.37 on debian:stable-slim).
    ws = Workspace({"/data": RAMVFS()}, mode=MountMode.WRITE)
    io = await ws.shell(
        "printf 'trap \"echo file\" EXIT\\nexit 6 > /data/o\\n' | bash;"
        ' echo "rc=$? [$(cat /data/o)]";'
        ' bash -c \'trap "echo c" EXIT; exit 4 > /data/o\'; echo "[$(cat /data/o)]";'
        ' printf \'trap "echo cleanup" EXIT\\ntrap "exit 5 > /data/q" ERR'
        '\\nfalse\\necho after\\n\' | bash; echo "rc=$? [$(cat /data/q)]"'
    )
    assert (await io.stdout_str(), io.exit_code) == (
        "rc=6 [file]\nc\n[]\ncleanup\nrc=5 []\n",
        0,
    )
    await ws.close()


async def _read_script(script: str, line: str) -> tuple[str, str, int]:
    ws = Workspace({"/data": RAMVFS()}, mode=MountMode.WRITE)
    await ws.shell(f"cat > /data/s <<'EOF'\n{script}EOF")
    io = await ws.shell(line)
    result = (await io.stdout_str(), await io.stderr_str(), io.exit_code)
    await ws.close()
    return result


@pytest.mark.asyncio
async def test_a_script_on_stdin_shares_its_input_with_what_it_runs():
    # bash's reader takes a command at a time off its input, so `read`
    # and `cat` in the script take the lines after them, from a file or a
    # pipe alike (bash 5.2.37 on debian:stable-slim).
    script = 'read x\nhello\necho "got $x"\ncat\nrest one\nrest two\n'
    line = 'bash < /data/s; echo "rc=$?"; cat /data/s | bash; echo "rc=$?"'
    assert await _read_script(script, line) == (
        "got hello\nrest one\nrest two\nrc=0\n" * 2,
        "",
        0,
    )


@pytest.mark.asyncio
async def test_a_script_on_stdin_runs_up_to_the_line_it_cannot_parse():
    # The commands before a syntax error run, then the refusal ends the
    # shell with 2 and its EXIT action runs; on stdin the diagnostic is
    # the shell's own (`bash: line 3:`), from a file the file's (bash
    # 5.2.37 on debian:stable-slim).
    script = "trap 'echo bye $?' EXIT\necho a\nfi\necho b\n"
    line = (
        'cat /data/s | bash; echo "rc=$?"; bash /data/s; echo "rc=$?";'
        " printf 'echo a\\nif true; then\\n' | bash; echo \"rc=$?\""
    )
    assert await _read_script(script, line) == (
        "a\nbye 2\nrc=2\na\nbye 2\nrc=2\na\nrc=2\n",
        "bash: line 3: syntax error near unexpected token `fi'\n"
        "bash: line 3: `fi'\n"
        "/data/s: line 3: syntax error near unexpected token `fi'\n"
        "/data/s: line 3: `fi'\n"
        "bash: line 3: syntax error: unexpected end of file\n",
        0,
    )


@pytest.mark.asyncio
async def test_a_script_on_stdin_stops_reading_once_it_exits():
    # `set -e` and an `exit` in a function end the reader there: the
    # lines after are never read (bash 5.2.37 on debian:stable-slim).
    script = "trap 'echo bye $?' EXIT\nset -e\nfalse\necho b\n"
    line = (
        'cat /data/s | bash; echo "rc=$?";'
        " printf 'f() { exit 5; }\\nf\\necho b\\n' | bash; echo \"rc=$?\""
    )
    assert await _read_script(script, line) == ("bye 1\nrc=1\nrc=5\n", "", 0)


@pytest.mark.asyncio
async def test_a_blank_or_comment_line_on_stdin_keeps_the_status():
    # bash 5.2.37 on debian:stable-slim: a line with no command leaves $?.
    line = (
        "printf 'false\\n\\n' | bash; echo \"rc=$?\";"
        " printf 'false\\n# c\\necho $?\\n' | bash; echo \"rc=$?\""
    )
    assert await _read_script("", line) == ("rc=1\n1\nrc=0\n", "", 0)


@pytest.mark.asyncio
async def test_a_script_on_stdin_numbers_its_lines_and_reads_heredocs_on():
    # Each command keeps its row in the script; an alias defined on one
    # line expands on the next, and a heredoc a substitution closes on
    # still reads its body from the lines after it (bash 5.2.37 on
    # debian:stable-slim).
    script = (
        'shopt -s expand_aliases\nalias say=echo\nsay "line $LINENO"\n'
        'x=$(cat <<END)\nbody\nEND\nsay "x=$x"\n'
        'f() {\n  echo "in $LINENO"\n}\nf\n'
    )
    assert await _read_script(script, 'bash < /data/s; echo "rc=$?"') == (
        "line 3\nx=body\nin 9\nrc=0\n",
        "bash: line 4: warning: command substitution: 1 unterminated"
        " here-document\n",
        0,
    )


@pytest.mark.asyncio
async def test_a_script_on_stdin_reads_a_long_heredoc_body_to_its_end():
    # Inside a body only a line that could end it is parsed again: a
    # 3000-line `<<-` body still ends at its tab-led delimiter, a
    # delimiter a line continuation splits (`EN\` then `D`) ends an
    # unquoted body, and the `read` after takes the line after that (bash
    # 5.2.37 on debian:stable-slim).
    body = "\tline\n" * 3000
    script = (
        f"cat <<-E | wc -l\n{body}\tE\n"
        "cat <<END\nbody\nEN\\\nD\n"
        'read y\nnext\necho "y=$y"\n'
    )
    assert await _read_script(script, 'bash < /data/s; echo "rc=$?"') == (
        "3000\nbody\ny=next\nrc=0\n",
        "",
        0,
    )


GNU_BASH_REFUSALS = [
    (
        [
            ("read", "/f", "EACCES"),
        ],
        "printf 'a\\n' > f; bash f; echo rc=$?",
        "rc=126\n",
        "bash: f: Permission denied\n",
        0,
    ),
]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("faults", "line", "stdout", "stderr", "status"), GNU_BASH_REFUSALS
)
async def test_bash_refusals_answer_as_gnu_does(
    faults, line, stdout, stderr, status
):
    # Outputs from GNU bash 5.2 (debian:stable-slim) run as an unprivileged
    # user, each line in a fresh directory after a chmod that makes its
    # refusals; here the mount refuses the same calls instead.
    ws = Workspace({"/data": FaultRAM(faults)}, mode=MountMode.WRITE)
    try:
        await ws.shell("cd /data")
        io = await ws.shell(line)
        assert (
            await io.stdout_str(),
            await io.stderr_str(),
            io.exit_code,
        ) == (stdout, stderr, status)
    finally:
        await ws.close()
