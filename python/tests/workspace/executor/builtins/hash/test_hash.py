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

from mirage.runtime.types import RunAnswer
from mirage.types import MountMode
from mirage.vfs.machine.config import MachineVFSConfig
from mirage.vfs.machine.machine import MachineVFS
from mirage.vfs.ram import RAMVFS
from mirage.workspace import Workspace
from tests.fixtures.machine import ScriptedMachine, failed, ok


async def _run(cmd: str) -> tuple[str, str, int]:
    ws = Workspace({"data": RAMVFS()}, mode=MountMode.EXEC)
    io = await ws.shell(
        "mkdir -p /data/bin && printf 'echo t\\n' > /data/bin/t"
        " && chmod +x /data/bin/t && hash -r && PATH=/data/bin:$PATH && " + cmd
    )
    out = (await io.stdout_str(), await io.stderr_str(), io.exit_code)
    await ws.close()
    return out


# `hash NAME` searches and remembers with no hits yet, and a fresh `hash`
# of a remembered name starts its count again; a name nothing on PATH
# runs is refused, while a builtin or function is passed over quietly.
@pytest.mark.asyncio
async def test_hash_names_remember_them_with_no_hits_yet():
    assert await _run("t >/dev/null; hash t; hash nosuch; hash cd; hash") == (
        "hits\tcommand\n   0\t/data/bin/t\n",
        "bash: line 1: hash: nosuch: not found\n",
        0,
    )


# With nothing remembered the table says so on stdout; `-r` forgets
# everything and prints nothing, `-l` prints nothing for an empty table.
@pytest.mark.asyncio
async def test_an_empty_table_and_forgetting_it():
    assert await _run("hash; t >/dev/null; hash -r; hash -l; hash") == (
        "hash: hash table empty\nhash: hash table empty\n",
        "",
        0,
    )


# `-t` prints where each name is remembered (with the name, for several),
# counting a hit, and refuses one not remembered; `-d` forgets.
@pytest.mark.asyncio
async def test_t_prints_and_d_forgets():
    assert await _run(
        "hash t grep; hash -t t; hash -t t grep nosuch; hash -d t; hash -t t"
    ) == (
        "/data/bin/t\nt\t/data/bin/t\ngrep\t/usr/bin/grep\n",
        "bash: line 1: hash: nosuch: not found\n"
        "bash: line 1: hash: t: not found\n",
        1,
    )


# `-p` remembers a name at any pathname but a directory, unchecked
# otherwise, and `-l` lists the table as commands that rebuild it.
@pytest.mark.asyncio
async def test_p_remembers_a_pathname_and_l_rebuilds_the_table():
    assert await _run(
        "hash -p /x/y zz; hash -p /data/bin dd; hash -l; type zz; zz"
    ) == (
        "builtin hash -p /x/y zz\nzz is hashed (/x/y)\n",
        "bash: line 1: hash: /data/bin: Is a directory\n"
        "bash: line 1: /x/y: No such file or directory\n",
        127,
    )


# `-l` quotes a pathname or name the shell would split or expand, so each
# line reads back as the entry it lists, and a fresh `hash NAME` that finds
# nothing forgets the entry it held.
@pytest.mark.asyncio
async def test_l_quotes_its_words_and_a_failed_rehash_forgets():
    assert await _run(
        "hash -p '/x y/$z' 'c$d'; hash -l; hash -p /data/bin/t zz; hash zz;"
        " hash -t zz"
    ) == (
        "builtin hash -p '/x y/$z' 'c$d'\n",
        "bash: line 1: hash: zz: not found\n" * 2,
        1,
    )


# A bad option and a missing argument are refused with bash's usage line
# (exit 2); -t and -d with no name are refused without it (exit 1).
@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("line", "said", "code"),
    [
        (
            "hash -x",
            "bash: line 1: hash: -x: invalid option\n"
            "hash: usage: hash [-lr] [-p pathname] [-dt] [name ...]\n",
            2,
        ),
        (
            "hash -p",
            "bash: line 1: hash: -p: option requires an argument\n"
            "hash: usage: hash [-lr] [-p pathname] [-dt] [name ...]\n",
            2,
        ),
        (
            "hash -t",
            "bash: line 1: hash: -t: option requires an argument\n",
            1,
        ),
    ],
)
async def test_refusals(line, said, code):
    assert await _run(line) == ("", said, code)


async def _on(ws: Workspace, cmd: str) -> tuple[str, str, int]:
    io = await ws.shell(cmd)
    return await io.stdout_str(), await io.stderr_str(), io.exit_code


def _finds_tool(line: str, data: bytes | None) -> RunAnswer:
    if "command -v tool" in line:
        return ok(b"/usr/local/bin/tool\n")
    return failed(b"", 1)


# A program only a machine runs is the machine's to find on its own PATH:
# hash asks that machine, leaves the name out of its table, and refuses one
# the machine lacks. Mirage's own names never reach the machine.
@pytest.mark.asyncio
async def test_hash_finds_a_machine_program_where_the_machine_does():
    dev = ScriptedMachine("dev", _finds_tool)
    ws = Workspace(
        {"/": MachineVFS(MachineVFSConfig(root="/")), "/data": RAMVFS()},
        mode=MountMode.WRITE,
        machines={"dev": dev},
    )
    assert await _on(ws, "hash cat; hash") == (
        "hits\tcommand\n   0\t/usr/bin/cat\n",
        "",
        0,
    )
    assert dev.lines == []
    assert await _on(ws, "hash -r; hash tool; hash") == (
        "hash: hash table empty\n",
        "",
        0,
    )
    assert await _on(ws, "hash nosuch") == (
        "",
        "bash: line 1: hash: nosuch: not found\n",
        1,
    )
    assert [line for line in dev.lines if "find" in line] == []
    await ws.close()
