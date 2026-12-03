import pytest

from mirage.io.stream import materialize
from mirage.types import MountMode
from mirage.vfs.ram import RAMVFS
from mirage.workspace import Workspace
from mirage.workspace.executor.builtins.script import handle_source
from mirage.workspace.session.session import SessionState
from tests.fixtures.fault_ram import FaultRAM


@pytest.mark.asyncio
async def test_source_without_a_filename_is_a_usage_error():
    ws = Workspace(
        {"/data": (RAMVFS(), MountMode.WRITE)}, mode=MountMode.WRITE
    )
    r = await ws.shell("source")
    assert r.exit_code == 2
    assert b"filename argument required" in r.stderr


@pytest.mark.asyncio
async def test_source_of_the_empty_name_is_a_missing_file():
    # bash opens the empty name and fails ENOENT, where no argument at all
    # is the usage error.
    out, io, node = await handle_source(
        None, None, "", SessionState(session_id="s1")
    )
    assert out is None
    assert io.exit_code == 1
    assert (
        await materialize(io.stderr)
    ) == b"bash: : No such file or directory\n"
    assert node.command == "source "


@pytest.mark.asyncio
async def test_source_runs_the_file_in_the_calling_shell():
    ws = Workspace(
        {"/data": (RAMVFS(), MountMode.WRITE)}, mode=MountMode.WRITE
    )
    await ws.shell("printf 'X=from_file\\necho arg1=$1\\n' > /data/s.sh")
    r = await ws.shell("source /data/s.sh one; echo X=$X")
    assert r.exit_code == 0
    assert r.stdout == b"arg1=one\nX=from_file\n"


@pytest.mark.asyncio
async def test_source_reports_a_missing_file():
    ws = Workspace(
        {"/data": (RAMVFS(), MountMode.WRITE)}, mode=MountMode.WRITE
    )
    r = await ws.shell("source /data/nope.sh")
    assert r.exit_code == 1
    assert b"No such file or directory" in r.stderr


@pytest.mark.asyncio
async def test_source_and_bash_read_a_script_from_dev_stdin():
    # bash reads the script from its own input when the operand names it
    # (/dev/stdin, /dev/fd/0), a here-string or a pipe alike; a bare name
    # is looked up on PATH first, so `. stdin` in /dev reads a PATH file
    # of that name and the input only where PATH holds none.
    ws = Workspace(
        {"/data": (RAMVFS(), MountMode.WRITE)}, mode=MountMode.WRITE
    )
    await ws.shell(
        "mkdir /data/scripts && echo 'echo from-scripts' > /data/scripts/stdin"
    )
    r = await ws.shell(
        ". /dev/stdin S1 <<< 'echo \"s=$1 $#\"'; . /dev/fd/0 <<< 'echo fd';"
        " echo 'echo piped' | . /dev/stdin; echo 'echo b' | bash /dev/stdin;"
        " cd /dev && echo 'echo from-input' | (PATH=/data/scripts; . stdin);"
        " echo 'echo from-input' | (PATH=/nowhere; . stdin)"
    )
    assert (r.exit_code, r.stdout, r.stderr or b"") == (
        0,
        b"s=S1 1\nfd\npiped\nb\nfrom-scripts\nfrom-input\n",
        b"",
    )


GNU_SOURCE_REFUSALS = [
    (
        [
            ("read", "/f", "EACCES"),
        ],
        "printf 'a\\n' > f; source f; echo rc=$?",
        "rc=1\n",
        "bash: line 1: f: Permission denied\n",
        0,
    ),
]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("faults", "line", "stdout", "stderr", "status"), GNU_SOURCE_REFUSALS
)
async def test_source_refusals_answer_as_gnu_does(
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
