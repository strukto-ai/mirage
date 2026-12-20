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

from mirage.policy.profile import PathsBlock, SessionProfile
from mirage.runtime.python.monty import MontyRuntime
from mirage.types import MountMode, PathSpec
from mirage.vfs import RAMVFS
from mirage.workspace import Workspace
from mirage.workspace.executor.builtins.script import shebang_words


@pytest.fixture()
def ws() -> Workspace:
    return Workspace(
        mounts={
            "/": (RAMVFS(), MountMode.WRITE),
            "/work/": (RAMVFS(), MountMode.WRITE),
        },
        machines=[MontyRuntime()],
    )


def _run(ws: Workspace, line: str):
    return asyncio.run(ws.shell(line))


@pytest.mark.parametrize(
    "line,cleanup",
    [
        ("exec /work/binary", False),
        ("exec /work/missing", False),
        ("exec nosuch_zz", True),
    ],
)
def test_a_failed_exec_keeps_the_exit_action_only_for_a_name_it_finds_no_file_for(
    ws, line, cleanup
):
    # bash lets go of the shell's actions once it has a file to run, so an
    # exec it then refuses ends the shell without its EXIT action; a name
    # it finds no file for keeps it.
    asyncio.run(
        ws.dispatch(
            "write",
            PathSpec.from_str_path("/work/binary"),
            data=b"\x7fELF\x02\x01\x01\0binary",
        )
    )
    _run(ws, "chmod +x /work/binary")
    result = _run(ws, f"(trap 'echo CLEANUP' EXIT; {line}); echo rc=$?")
    assert (b"CLEANUP\n" in result.stdout) is cleanup


@pytest.mark.parametrize(
    "line,kept",
    [
        ("exec /work/binary", False),
        ("exec /work/missing", False),
        ("exec /work/plain", False),
        ("exec true", False),
        ("exec nosuch_zz", True),
    ],
)
def test_a_function_gives_back_its_callers_actions_only_if_its_exec_kept_them(
    ws, line, kept
):
    # A function holds its caller's ERR and RETURN actions while it runs;
    # an exec in it that let go of the shell's actions, whether its file
    # then ran or not, leaves none to give back, as one outside a function
    # leaves none, while a name it finds no file for keeps them.
    asyncio.run(
        ws.dispatch(
            "write",
            PathSpec.from_str_path("/work/binary"),
            data=b"\x7fELF\x02\x01\x01\0binary",
        )
    )
    _run(ws, "chmod +x /work/binary; printf 'echo hi\\n' > /work/plain")
    ran = _run(
        ws,
        "trap 'echo ERR' ERR; trap 'echo RETURN' RETURN; "
        f"f() {{ {line}; }}; f; echo AFTER",
    )
    assert ran.stdout == b""
    result = _run(ws, "trap -p")
    assert result.stdout == (
        b"trap -- 'echo ERR' ERR\ntrap -- 'echo RETURN' RETURN\n"
        if kept
        else b""
    )


def test_a_program_named_by_its_path_writes_as_it_runs(ws):
    # Mirage's own program under /usr/bin writes where the statement does,
    # so `yes` there ends once head has read its line.
    result = asyncio.run(
        asyncio.wait_for(
            ws.shell('/usr/bin/yes | head -n1; echo "${PIPESTATUS[*]}"'), 30
        )
    )
    assert result.stdout == b"y\n141 0\n"


def test_slash_head_word_runs_the_file(ws):
    _run(ws, "printf 'echo ran\\n' > /work/run.sh; chmod +x /work/run.sh")
    result = _run(ws, "/work/run.sh")
    assert result.exit_code == 0
    assert result.stdout == b"ran\n"


@pytest.mark.parametrize(
    "line,named",
    [
        ("/work/run.sh", "/work/run.sh"),
        ("cd /work && ./run.sh", "./run.sh"),
        ("command /work/run.sh", "/work/run.sh"),
        ("/work/binary", "/work/binary"),
        ("<(echo echo hi)", "/dev/fd/63"),
        ("<(yes)", "/dev/fd/63"),
    ],
)
def test_a_file_without_an_execute_bit_is_refused(ws, line, named):
    # The loader refuses a file with no execute bit before it looks at
    # what it holds, as a PATH search refuses one; chmod lets it run. A
    # process substitution's pipe is no regular file and never runs, and
    # is refused before it is read, so an endless producer ends too.
    _run(ws, "printf 'echo ran\\n' > /work/run.sh")
    asyncio.run(
        ws.dispatch(
            "write", PathSpec.from_str_path("/work/binary"), data=b"\x7fELF\0"
        )
    )
    result = _run(ws, line)
    assert result.exit_code == 126
    assert result.stdout == b""
    assert (
        result.stderr == f"bash: line 1: {named}: Permission denied\n".encode()
    )
    _run(ws, "chmod +x /work/run.sh")
    assert _run(ws, "/work/run.sh").stdout == b"ran\n"


def test_relative_path_resolves_against_cwd(ws):
    _run(ws, "printf 'echo rel\\n' > /work/run.sh; chmod +x /work/run.sh")
    result = _run(ws, "cd /work && ./run.sh")
    assert result.stdout == b"rel\n"


@pytest.mark.parametrize(
    "line,by_path",
    [
        ("bash /work/run.sh", False),
        ("sh /work/run.sh", False),
        ("/work/run.sh", True),
        ("cd /work && ./run.sh", True),
        ("source /work/run.sh", False),
        (". /work/run.sh", False),
    ],
)
def test_scripts_need_no_exec_mode(ws, line, by_path):
    # EXEC is the interpreters' grant: the shell runs a script itself
    # and checks each of its commands like a typed one, while a python3
    # shebang hands the file to python3, which checks. Only a run by
    # path needs the execute bit: bash, sh, source and `.` read the
    # file without one.
    _run(ws, "printf 'echo ran\\n' > /work/run.sh")
    _run(ws, "printf '#!/usr/bin/env python3\\nprint(1)\\n' > /work/run.py")
    _run(ws, "chmod +x /work/run.py")
    if by_path:
        _run(ws, "chmod +x /work/run.sh")
    assert _run(ws, "python3 /work/run.py").exit_code == 126
    assert _run(ws, "/work/run.py").exit_code == 126
    result = _run(ws, line)
    assert result.exit_code == 0
    assert result.stdout == b"ran\n"


def test_script_gets_dollar_zero_and_positionals(ws):
    # A line-final positional hits a pre-existing expansion bug that
    # `sh FILE` shows identically, so the line ends on a literal and
    # this pins only what path execution adds.
    _run(ws, "printf 'echo $0:$1:end\\n' > /work/args.sh")
    _run(ws, "chmod +x /work/args.sh")
    result = _run(ws, "/work/args.sh a b")
    assert result.stdout == b"/work/args.sh:a:end\n"


def test_shebang_interpreter_options_apply(ws):
    _run(ws, "printf '#!/bin/bash -x\\necho traced\\n' > /work/t.sh")
    _run(ws, "chmod +x /work/t.sh")
    result = _run(ws, "/work/t.sh")
    assert result.stdout == b"traced\n"
    assert result.stderr == b"+ echo traced\n"


def test_a_pipe_with_an_execute_bit_is_refused(ws):
    # Only a regular file runs: a process substitution's pipe given an
    # execute bit is still no program.
    result = _run(ws, 'f() { chmod 700 "$1"; "$1"; }; f <(echo echo hi)')
    assert result.exit_code == 126
    assert result.stdout == b""
    assert result.stderr == (
        b"environment: line 1: /dev/fd/63: Permission denied\n"
    )


def test_missing_file_is_127(ws):
    result = _run(ws, "/work/nope.sh")
    assert result.exit_code == 127
    assert result.stderr == (
        b"bash: line 1: /work/nope.sh: No such file or directory\n"
    )


def test_directory_is_126(ws):
    # The loader refuses a directory as EACCES: the shell names it a
    # directory, a program that execs it says the loader's words.
    _run(ws, "mkdir -p /work/adir")
    result = _run(ws, "/work/adir")
    assert result.exit_code == 126
    assert result.stderr == b"bash: line 1: /work/adir: Is a directory\n"
    result = _run(ws, "env /work/adir; echo $?; timeout 5 /work/adir")
    assert result.exit_code == 126
    assert result.stdout == b"126\n"
    assert result.stderr == (
        b"env: '/work/adir': Permission denied\n"
        b"timeout: failed to run command '/work/adir': Permission denied\n"
    )


def test_unknown_interpreter_reports_command_not_found(ws):
    _run(ws, "printf '#!/usr/bin/env ruby\\nputs 1\\n' > /work/r.rb")
    _run(ws, "chmod +x /work/r.rb")
    result = _run(ws, "/work/r.rb")
    assert result.exit_code == 127
    assert result.stderr == b"bash: line 1: ruby: command not found\n"


def test_child_shell_state_does_not_leak(ws):
    _run(ws, "printf 'cd /work\\nexit 3\\n' > /child.sh; chmod +x /child.sh")
    result = _run(ws, '/child.sh; echo "$?:$(pwd)"')
    assert result.stdout == b"3:/\n"


def test_shebang_words_resolves_env_and_basenames():
    assert shebang_words("#!/bin/sh\necho hi\n") == ["sh"]
    assert shebang_words("#!/usr/bin/env bash\n") == ["bash"]
    assert shebang_words("#!/bin/bash -x\n") == ["bash", "-x"]
    assert shebang_words("#!/usr/bin/env python3\n") == ["python3"]
    assert shebang_words("echo no shebang\n") == []


def test_shebang_words_consumes_env_split_string():
    # GNU env's -S is how a shebang passes interpreter options; the
    # option must never read as the interpreter itself.
    assert shebang_words("#!/usr/bin/env -S bash -x\n") == ["bash", "-x"]
    assert shebang_words("#!/usr/bin/env -Sbash -x\n") == ["bash", "-x"]
    assert shebang_words("#!/usr/bin/env --split-string=bash -x\n") == [
        "bash",
        "-x",
    ]
    assert shebang_words("#!/usr/bin/env -S /bin/bash -x\n") == ["bash", "-x"]


def test_a_hide_sees_the_executed_file():
    # The executed file lives in argv[0], not the operands, so a hide
    # must reach it there or direct execution would run a hidden script.
    # The script is seeded through a workspace without the hide, sharing
    # the same VFS.
    prod = RAMVFS()
    seed = Workspace(mounts={"/data/": (prod, MountMode.WRITE)})
    _run(seed, "mkdir -p /data/prod")
    asyncio.run(seed.vfs.write("/data/prod/run.sh", b"echo leaked\n"))
    asyncio.run(seed.vfs.write("/data/ok.sh", b"echo fine\n"))
    ws = Workspace(
        mounts={
            "/": (RAMVFS(), MountMode.WRITE),
            "/data/": (prod, MountMode.WRITE),
        },
        profiles={
            "default": SessionProfile(
                paths=PathsBlock(hide=("/data/prod/run.sh",))
            )
        },
    )
    for line in ("/data/prod/run.sh", "cd /data/prod && ./run.sh"):
        result = _run(ws, line)
        assert result.exit_code == 127, line
        assert b"No such file or directory" in result.stderr, line
        assert result.stdout == b"", line
    _run(ws, "chmod +x /data/ok.sh")
    outside = _run(ws, "/data/ok.sh")
    assert outside.exit_code == 0
    assert outside.stdout == b"fine\n"


def test_env_split_string_shebang_runs_with_options(ws):
    _run(ws, "printf '#!/usr/bin/env -S bash -x\\necho ok\\n' > /work/s.sh")
    _run(ws, "chmod +x /work/s.sh")
    result = _run(ws, "/work/s.sh")
    assert result.stdout == b"ok\n"
    assert result.stderr == b"+ echo ok\n"


@pytest.mark.asyncio
async def test_virtual_program_needs_only_its_own_permission(ws):
    await ws.shell("ln -s /usr/bin/echo /work/say")
    ws.create_session(
        "narrow", profile={"commands": {"*": "deny", "echo": "allow"}}
    )
    for path in ("/usr/bin/echo", "/usr/bin/../bin/echo", "/work/say"):
        io = await ws.shell(f"{path} 'two words'", session_id="narrow")
        assert io.exit_code == 0
        assert io.stdout == b"two words\n"
    io = await ws.shell("/usr/bin/cat /work/say", session_id="narrow")
    assert io.exit_code == 126


@pytest.mark.asyncio
async def test_virtual_program_still_checks_target_policy(ws):
    ws.create_session(
        "narrow",
        profile={
            "commands": {
                "*": "deny",
                "echo": {"*": "allow", "operands": {"blocked": "deny"}},
            }
        },
    )
    io = await ws.shell("/usr/bin/echo blocked", session_id="narrow")
    assert io.exit_code == 126
    assert io.stdout in (None, b"")


@pytest.mark.asyncio
async def test_virtual_program_skips_functions_and_preserves_caller(ws):
    await ws.shell(
        "cat() { echo shadow; }; alias cat='echo alias'; "
        "shopt -s expand_aliases"
    )
    io = await ws.shell("/usr/bin/cat /usr/bin/echo")
    assert io.exit_code == 0
    assert b"command echo" in io.stdout
    io = await ws.shell("cat")
    assert io.stdout == b"alias\n"


@pytest.mark.parametrize(
    "data",
    [
        b"\x7fELFbinary",
        b"\x7fELF\x02\x01\x01\0binary",
        b"echo BAD\0data\n",
        b"MZ\0exe",
        b"\xcf\xfa\xed\xfe\0mach",
    ],
)
@pytest.mark.parametrize(
    "command",
    [
        "/work/binary",
        "command /work/binary",
        "env /work/binary",
        "exec /work/binary",
        "exec -c /work/binary",
        "bash /work/binary",
        "sh /work/binary",
    ],
)
def test_binary_execution_refused_before_parsing(ws, data, command):
    asyncio.run(
        ws.dispatch("write", PathSpec.from_str_path("/work/binary"), data=data)
    )
    _run(ws, "chmod +x /work/binary")
    result = _run(ws, command)
    assert result.exit_code == 126
    assert not result.stdout
    message = (
        "/work/binary: /work/binary: cannot execute binary file\n"
        if command.startswith(("bash ", "sh "))
        else "/work/binary: cannot execute binary file: Exec format error\n"
    )
    if command.startswith("exec "):
        # bash's exec says it twice, the second time with the errno it is
        # left with, which only -c leaves as the loader's.
        left = "Exec format error" if " -c " in command else "Success"
        message = (
            f"bash: line 1: {message}bash: line 1: /work/binary: {left}\n"
        )
    elif not command.startswith(("bash ", "sh ", "env ")):
        message = f"bash: line 1: {message}"
    assert result.stderr.decode() == message
    assert _run(ws, "echo alive").stdout == b"alive\n"


@pytest.mark.parametrize(
    "data,command,expected",
    [
        (b"echo caf\xe9\n", "/work/text", b"caf\xe9\n"),
        (
            b"echo BEFORE\necho AFTER\0junk\n",
            "/work/text",
            b"BEFORE\nAFTER\0junk\n",
        ),
        (b"echo BEFORE\0junk\n", "source /work/text", b"BEFORE\0junk\n"),
    ],
)
def test_binary_probe_preserves_shell_text_rules(ws, data, command, expected):
    asyncio.run(
        ws.dispatch("write", PathSpec.from_str_path("/work/text"), data=data)
    )
    _run(ws, "chmod +x /work/text")
    result = _run(ws, command)
    assert result.exit_code == 0
    assert result.stdout == expected
