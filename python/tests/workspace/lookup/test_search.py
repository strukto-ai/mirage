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

import pytest

from mirage.types import MountMode
from mirage.vfs.ram import RAMVFS
from mirage.workspace import Workspace

# A script that may run in /data/bin, and one without an execute bit in
# /data/off, both named `tool`.
SETUP = (
    "mkdir -p /data/bin /data/off /data/dir/tool"
    " && printf 'echo \"tool:$0 $*\"\\n' > /data/bin/tool"
    " && chmod +x /data/bin/tool"
    " && printf 'echo off\\n' > /data/off/tool"
)


async def _ws() -> Workspace:
    ws = Workspace({"data": RAMVFS()}, mode=MountMode.EXEC)
    await ws.shell(SETUP)
    return ws


async def _run(ws: Workspace, cmd: str) -> tuple[str, str, int]:
    io = await ws.shell(cmd)
    return await io.stdout_str(), await io.stderr_str(), io.exit_code


# bash runs the file its search found as if its path were typed: $0 is the
# path, and the words are globbed as any program's are.
@pytest.mark.asyncio
async def test_a_file_on_path_runs_by_name_as_its_path():
    ws = await _ws()
    out = await _run(
        ws, "cd /data && touch a.x b.x && PATH=/data/bin:$PATH tool *.x"
    )
    assert out == ("tool:/data/bin/tool a.x b.x\n", "", 0)
    await ws.close()


# An executable file wins over an earlier one without an execute bit, and a
# directory of the name is passed over; with no executable one, the first
# found is refused as the loader refuses it.
@pytest.mark.asyncio
async def test_the_first_file_that_may_run_is_the_one_that_runs():
    ws = await _ws()
    assert await _run(ws, "PATH=/data/off:/data/dir:/data/bin tool") == (
        "tool:/data/bin/tool \n",
        "",
        0,
    )
    assert await _run(ws, "PATH=/data/off tool") == (
        "",
        "bash: line 1: /data/off/tool: Permission denied\n",
        126,
    )
    await ws.close()


# An empty entry, or PATH unset, is the working directory: the file runs as
# the bare name, and a name it does not hold is no such file.
@pytest.mark.asyncio
async def test_an_empty_or_unset_path_searches_the_working_directory():
    ws = await _ws()
    assert await _run(ws, "cd /data/bin && PATH= tool") == (
        "tool:tool \n",
        "",
        0,
    )
    assert await _run(ws, "(unset PATH; cd /data/bin; tool; nosuch)") == (
        "tool:tool \n",
        "bash: line 1: nosuch: No such file or directory\n",
        127,
    )
    await ws.close()


# Mirage's own programs live in /usr/bin, which PATH reaches as it reaches
# any directory: a PATH without it finds no grep.
@pytest.mark.asyncio
async def test_a_path_that_misses_usr_bin_finds_none_of_mirages_programs():
    ws = await _ws()
    assert await _run(ws, "PATH=/data/bin grep x /dev/null") == (
        "",
        "bash: line 1: grep: command not found\n",
        127,
    )
    await ws.close()


# The shell remembers where it found a name and counts each run there;
# any assignment to PATH, the same value included, forgets it all.
@pytest.mark.asyncio
async def test_the_shell_remembers_where_it_found_a_name_until_path_changes():
    ws = await _ws()
    out = await _run(
        ws,
        "PATH=/data/bin:$PATH; tool >/dev/null; tool >/dev/null; hash;"
        " type tool; PATH=$PATH; hash",
    )
    assert out == (
        "hits\tcommand\n   2\t/data/bin/tool\n"
        "tool is hashed (/data/bin/tool)\nhash: hash table empty\n",
        "",
        0,
    )
    await ws.close()


# A remembered file runs from where it was found, gone or not, and a prefix
# that sets PATH searches that PATH and remembers nothing.
@pytest.mark.asyncio
async def test_a_remembered_file_runs_from_there_and_a_prefix_is_not_kept():
    ws = await _ws()
    out = await _run(
        ws,
        "(PATH=/data/bin:$PATH; tool >/dev/null; rm /data/bin/tool; tool);"
        " PATH=/data/off:/data/dir/tool tool; hash",
    )
    assert out == (
        "hash: hash table empty\n",
        "bash: line 1: /data/bin/tool: No such file or directory\n"
        "bash: line 1: /data/off/tool: Permission denied\n",
        0,
    )
    await ws.close()


# A program that execs a name searches the PATH its environment exports,
# which a session's own PATH is not until `export PATH`.
@pytest.mark.asyncio
async def test_a_program_that_execs_searches_the_exported_path():
    ws = await _ws()
    assert await _run(
        ws, "PATH=/data/bin:$PATH; env tool a; export PATH; env tool b"
    ) == (
        "tool:/data/bin/tool b\n",
        "env: 'tool': No such file or directory\n",
        0,
    )
    await ws.close()


# A file found without an execute bit is each program's own refusal, in
# execvp's words, and 126.
@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("line", "said"),
    [
        ("echo a | PATH=/data/off:$PATH xargs tool", "xargs: tool: "),
        (
            "PATH=/data/off:$PATH timeout 5 tool",
            "timeout: failed to run command 'tool': ",
        ),
        ("PATH=/data/off:$PATH nice tool", "nice: 'tool': "),
        ("PATH=/data/off:$PATH env tool", "env: 'tool': "),
    ],
)
async def test_a_program_refuses_a_file_without_an_execute_bit(line, said):
    ws = await _ws()
    assert await _run(ws, line) == ("", f"{said}Permission denied\n", 126)
    await ws.close()


# exec runs the file the shell's search found by its path, and the loader's
# refusal of one without an execute bit is bash's two lines.
@pytest.mark.asyncio
async def test_exec_runs_the_file_found_and_refuses_one_without_x():
    ws = await _ws()
    assert await _run(ws, "(PATH=/data/bin:$PATH; exec tool e)") == (
        "tool:/data/bin/tool e\n",
        "",
        0,
    )
    assert await _run(ws, "(PATH=/data/off:$PATH; exec tool)") == (
        "",
        "bash: line 1: /data/off/tool: Permission denied\n"
        "bash: line 1: exec: /data/off/tool: cannot execute: "
        "Permission denied\n",
        126,
    )
    await ws.close()
