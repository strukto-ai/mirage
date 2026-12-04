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

from dataclasses import replace

import pytest

from mirage.policy import Deny
from mirage.policy.base import Policy
from mirage.runtime.types import RunAnswer
from mirage.types import FileStat, FileType, MountMode, PathSpec, WritePolicy
from mirage.vfs.machine.config import MachineVFSConfig
from mirage.vfs.machine.machine import MachineVFS
from mirage.vfs.ram import RAMVFS
from mirage.workspace import Workspace
from mirage.workspace.lookup.search import search_path
from mirage.workspace.mount import Mount
from mirage.workspace.session import SessionState
from tests.fixtures.machine import ScriptedMachine, on
from tests.fixtures.machine_files import FakeFiles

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


# A PATH empty or unset searches the working directory: the file runs as
# the bare name, remembered nowhere and named in full by type, and a name it
# does not hold is no such file. An empty entry in a longer PATH is the
# working directory too, spelled `./tool` and remembered so.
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
    assert await _run(ws, "(cd /data/bin; PATH=; tool; hash; type tool)") == (
        "tool:tool \nhash: hash table empty\ntool is /data/bin/tool\n",
        "",
        0,
    )
    assert await _run(
        ws, "(cd /data/bin; PATH=:/usr/bin; tool; hash -t tool)"
    ) == (
        "tool:./tool \n./tool\n",
        "",
        0,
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


# A program named by its path runs as itself: PATH is not searched for it
# again, so neither a PATH without /usr/bin nor a script of its name on PATH
# stands in, and `exec -c` empties the environment the same way.
@pytest.mark.asyncio
async def test_a_program_named_by_its_path_is_not_searched_for_again():
    ws = await _ws()
    await _run(
        ws,
        "mkdir -p /data/fake && printf 'echo fake\\n' > /data/fake/grep"
        " && chmod +x /data/fake/grep",
    )
    assert await _run(
        ws, "(export PATH=/nowhere; /usr/bin/grep -c x /dev/null)"
    ) == ("0\n", "", 1)
    assert await _run(
        ws, "(export PATH=/data/fake:/usr/bin; /usr/bin/grep -c x /dev/null)"
    ) == ("0\n", "", 1)
    assert await _run(
        ws, "(export PATH=/data/off; exec -c /data/bin/tool c)"
    ) == ("tool:/data/bin/tool c\n", "", 0)
    await ws.close()


# `command -p` searches the standard PATH alone: a tool only the session's
# PATH holds is not found.
@pytest.mark.asyncio
async def test_command_p_does_not_fall_back_to_the_sessions_path():
    ws = await _ws()
    assert await _run(ws, "(PATH=/data/bin:/usr/bin; command -p tool)") == (
        "",
        "bash: line 1: tool: command not found\n",
        127,
    )
    await ws.close()


# A name remembered at another name's program runs that program, and the
# shell's `exec` reads the table as a command does.
@pytest.mark.asyncio
async def test_a_remembered_program_or_file_runs_under_its_name():
    ws = await _ws()
    assert await _run(ws, "(hash -p /usr/bin/printf p; p '%s\\n' ok)") == (
        "ok\n",
        "",
        0,
    )
    assert await _run(ws, "(hash -p /data/bin/tool saved; exec saved a)") == (
        "tool:/data/bin/tool a\n",
        "",
        0,
    )
    await ws.close()


# A file found past an entry for the working directory gives way to one the
# working directory holds, each look-up counted; one found through such an
# entry (`./tool`) is read from there each time, and once gone the name is
# searched for and remembered afresh.
@pytest.mark.asyncio
async def test_entries_for_the_working_directory_are_looked_at_again():
    ws = await _ws()
    await _run(
        ws,
        "mkdir -p /data/here && printf 'echo here:$0\\n' > /data/here/tool"
        " && chmod +x /data/here/tool",
    )
    assert await _run(
        ws,
        "(PATH=.:/data/bin:/usr/bin; cd /data; tool; cd /data/here; tool;"
        " type tool; hash)",
    ) == (
        "tool:/data/bin/tool \nhere:./tool\ntool is hashed (./tool)\n"
        "hits\tcommand\n   3\t/data/bin/tool\n",
        "",
        0,
    )
    assert await _run(
        ws,
        "(PATH=.:/data/bin:/usr/bin; cd /data/here; tool; cd /data; tool;"
        " hash)",
    ) == (
        "here:./tool\ntool:/data/bin/tool \nhits\tcommand\n"
        "   1\t/data/bin/tool\n",
        "",
        0,
    )
    await ws.close()


# A name remembered at a relative path runs from the working directory while
# one runs there, else as remembered.
@pytest.mark.asyncio
async def test_a_name_remembered_at_a_relative_path():
    ws = await _ws()
    assert await _run(ws, "(cd /data; hash -p bin/tool t; t; cd /; t)") == (
        "tool:./bin/tool \n",
        "bash: line 1: bin/tool: No such file or directory\n",
        127,
    )
    await ws.close()


# A script PATH finds gets its words as typed, never the handoff (`--`) an
# interpreter of its name would get.
@pytest.mark.asyncio
async def test_a_script_under_an_interpreters_name_gets_its_words():
    ws = await _ws()
    await _run(
        ws,
        "printf 'echo \"py:$*\"\\n' > /data/bin/python3"
        " && chmod +x /data/bin/python3",
    )
    assert await _run(ws, "PATH=/data/bin:$PATH python3 -c code arg") == (
        "py:-c code arg\n",
        "",
        0,
    )
    await ws.close()


# Under `set +h` the shell remembers nothing and `hash` refuses every use,
# a bad option included; `set -h` turns it back on.
@pytest.mark.asyncio
async def test_set_plus_h_turns_hashing_off():
    ws = await _ws()
    assert await _run(
        ws,
        "(PATH=/data/bin:/usr/bin; set +h; tool >/dev/null; type tool; hash;"
        " echo rc=$?; hash -q; echo rc=$?; set -h; hash)",
    ) == (
        "tool is /data/bin/tool\nrc=1\nrc=1\nhash: hash table empty\n",
        "bash: line 1: hash: hashing disabled\n" * 2,
        0,
    )
    await ws.close()


# `type -at` says `file` once for each file PATH holds.
@pytest.mark.asyncio
async def test_type_at_says_file_for_each_one():
    ws = await _ws()
    await _run(
        ws,
        "mkdir -p /data/b2 && printf 'echo two\\n' > /data/b2/tool"
        " && chmod +x /data/b2/tool",
    )
    assert await _run(
        ws, "(PATH=/data/bin:/data/b2:/usr/bin; type -at tool; type -t tool)"
    ) == ("file\nfile\nfile\n", "", 0)
    await ws.close()


# Every program that execs a name follows the session's links on PATH, as a
# command does: a link at /apps reaches the mounted /data/bin.
@pytest.mark.asyncio
async def test_programs_that_exec_follow_links_on_path():
    ws = await _ws()
    await _run(ws, "ln -s /data/bin /apps")
    assert await _run(
        ws,
        "(export PATH=/apps:/usr/bin; echo x | xargs tool; timeout 5 tool t;"
        " nice tool n; find /data/bin -name tool -exec tool f \\;;"
        " exec tool z)",
    ) == (
        "tool:/apps/tool x\ntool:/apps/tool t\ntool:/apps/tool n\n"
        "tool:/apps/tool f\ntool:/apps/tool z\n",
        "",
        0,
    )
    await ws.close()


# GNU find refuses -execdir while the PATH it hands its commands holds the
# working directory or a relative entry, before it walks, and exits 1.
@pytest.mark.asyncio
async def test_find_execdir_refuses_a_path_with_a_relative_entry():
    ws = await _ws()
    insecure = (
        " is included in the PATH environment variable, which is insecure"
        " in combination with the -execdir action of find.  Please remove"
    )
    assert await _run(
        ws, "(export PATH=bin:/usr/bin; find /data/bin -execdir echo {} \\;)"
    ) == (
        "",
        f"find: The relative path 'bin'{insecure} that entry from $PATH\n",
        1,
    )
    assert await _run(
        ws, "(export PATH=/usr/bin:; find /data/bin -execdir echo {} \\;)"
    ) == (
        "",
        f"find: The current directory{insecure} the current directory"
        ' from your $PATH (that is, remove ".", doubled colons, or leading'
        " or trailing colons)\n",
        1,
    )
    await ws.close()


# The refusal comes before any walk, so a find that crosses into a mount
# below its start point (each mount's own find, under -prune) is refused
# the same way.
@pytest.mark.asyncio
async def test_find_execdir_across_mounts_refuses_a_relative_entry():
    ws = Workspace(
        {"data": RAMVFS(), "data/inner": RAMVFS()}, mode=MountMode.EXEC
    )
    await ws.shell("touch /data/a /data/inner/b")
    out = await _run(
        ws,
        "(export PATH=bin:/usr/bin; find /data -path /data/x -prune -o"
        " -execdir echo {} \\;)",
    )
    assert out[0] == "" and out[2] == 1
    assert out[1].startswith("find: The relative path 'bin' is included")
    await ws.close()


def executable(files: FakeFiles):
    """An answer from ``files`` that stats each file as executable.

    Args:
        files (FakeFiles): the machine's files.
    """

    def answer(line: str, data: bytes | None) -> RunAnswer:
        done = files.answer(line, data)
        return replace(done, stdout=done.stdout.replace(b"f 644", b"f 755"))

    return answer


class Spy(ScriptedMachine):
    """A machine that counts its connects and records each argv.

    Args:
        files (FakeFiles): the machine's files.
    """

    def __init__(self, files: FakeFiles) -> None:
        super().__init__("dev", executable(files))
        self.connects = 0
        self.argvs: list[tuple[str, ...]] = []

    async def connect(self) -> None:
        self.connects += 1

    async def _exec_argv(self, argv, stdin, env, cwd, output, errors):
        self.argvs.append(argv)
        return await super()._exec_argv(argv, stdin, env, cwd, output, errors)


class NoCatOrPytest(Policy):
    async def pre_command(self, ctx):
        if ctx.command in ("cat", "pytest"):
            return Deny(reason="refused")
        return None


async def _on_machine(
    policies=(), files=None, captures=None
) -> tuple[Workspace, Spy]:
    """A workspace whose root is a machine holding its own grep and
    pytest in /usr/local/bin, and ``files``, with a store at /workspace
    the machine never saw.

    Args:
        policies (Sequence[Policy]): the workspace's policies.
        files (dict[str, bytes] | None): more files the machine holds.
        captures (list[str] | None): what the machine's runtime
            captures; None for its default.
    """
    dev = Spy(
        FakeFiles(
            {
                "/usr/local/bin/grep": b"x",
                "/usr/local/bin/pytest": b"x",
                **(files or {}),
            }
        )
    )
    if captures is not None:
        dev.captures = captures
    ws = Workspace(
        {"/": MachineVFS(MachineVFSConfig(root="/")), "/workspace": RAMVFS()},
        mode=MountMode.WRITE,
        policies=list(policies),
        **on(dev),
    )
    await ws.shell(
        "cd /workspace && echo hi > setup.py && echo foo > file"
        " && mkdir bin && printf 'echo mine\\n' > bin/grep"
        " && chmod +x bin/grep"
    )
    return ws, dev


def _stats(dev: Spy) -> list[tuple[str, ...]]:
    """The stats the machine was sent, one remote ``find`` each.

    Args:
        dev (Spy): the machine.
    """
    return [argv for argv in dev.argvs if "-maxdepth 0" in " ".join(argv)]


async def _run_in(ws: Workspace, cmd: str) -> tuple[str, str, int]:
    """Stdout, stderr and exit code of a line run from /workspace.

    Args:
        ws (Workspace): the workspace.
        cmd (str): the line.
    """
    io = await ws.shell(cmd, cwd="/workspace")
    return await io.stdout_str(), await io.stderr_str(), io.exit_code


# A bare name never looks on a machine's mount for its file: the machine
# searches its own PATH for what it runs, and Mirage's own programs live in
# /usr/bin, so the commands Mirage runs, and the builtins that look them up,
# leave the machine asleep, a grep of the machine's own in /usr/local/bin
# notwithstanding.
@pytest.mark.asyncio
@pytest.mark.parametrize(
    "cmd,out",
    [
        ("cat setup.py", "hi\n"),
        ("grep foo file", "foo\n"),
        ("which cat", "/usr/bin/cat\n"),
        ("type cat", "cat is /usr/bin/cat\n"),
        ("type echo", "echo is a shell builtin\n"),
        ("command -v cat", "/usr/bin/cat\n"),
        ("command -p cat setup.py", "hi\n"),
        ("hash cat", ""),
        ("env cat setup.py", "hi\n"),
        ("echo setup.py | xargs cat", "hi\n"),
        ("timeout 5 cat setup.py", "hi\n"),
        ("find . -name setup.py -exec cat {} \\;", "hi\n"),
        ("nice cat setup.py", "hi\n"),
    ],
)
async def test_a_mirage_command_never_wakes_the_machine_on_path(cmd, out):
    ws, dev = await _on_machine()
    assert await _run_in(ws, cmd) == (out, "", 0)
    assert (dev.connects, dev.argvs) == (0, [])
    await ws.close()


@pytest.mark.asyncio
@pytest.mark.parametrize("cmd", ["cat setup.py", "pytest tests/"])
async def test_a_refused_command_never_wakes_the_machine(cmd):
    ws, dev = await _on_machine([NoCatOrPytest()])
    out, err, code = await _run_in(ws, cmd)
    assert (out, code) == ("", 126)
    assert err.endswith("Permission denied\n")
    assert (dev.connects, dev.argvs) == (0, [])
    await ws.close()


# A program only the machine runs is left to the machine's own search: it
# connects to run it, and stats nothing on the way.
@pytest.mark.asyncio
@pytest.mark.parametrize("cmd", ["pytest tests/", "pip list", "make"])
async def test_a_machine_program_runs_without_a_search_of_the_machine(cmd):
    ws, dev = await _on_machine()
    assert await _run_in(ws, cmd) == ("ran\n", "", 0)
    assert dev.connects == 1
    assert _stats(dev) == []
    assert dev.argvs[-1][-len(cmd.split()) :] == tuple(cmd.split())
    await ws.close()


@pytest.mark.asyncio
async def test_a_workspace_program_on_path_still_runs_beside_a_machine():
    ws, dev = await _on_machine()
    assert await _run_in(ws, "PATH=/workspace/bin:$PATH grep foo file") == (
        "mine\n",
        "",
        0,
    )
    assert await _run_in(ws, "PATH=/empty grep foo file") == (
        "",
        "bash: line 1: grep: command not found\n",
        127,
    )
    assert (dev.connects, dev.argvs) == (0, [])
    await ws.close()


# A program named by its path is the machine's to run, as before.
@pytest.mark.asyncio
async def test_a_machine_program_named_by_its_path_runs_on_the_machine():
    ws, dev = await _on_machine()
    assert await _run_in(ws, "/usr/local/bin/grep foo file") == (
        "ran\n",
        "",
        0,
    )
    assert dev.argvs[-1][-3:] == ("/usr/local/bin/grep", "foo", "file")
    await ws.close()


# A file on PATH that may not run does not stop the machine that takes
# the name: the machine runs it, searching its own PATH.
@pytest.mark.asyncio
async def test_a_file_that_may_not_run_leaves_the_name_to_the_machine():
    ws, dev = await _on_machine()
    await _run_in(ws, "mkdir off && echo x > off/pytest")
    assert await _run_in(ws, "PATH=/workspace/off:$PATH pytest -q") == (
        "ran\n",
        "",
        0,
    )
    assert dev.argvs[-1][-2:] == ("pytest", "-q")
    await ws.close()


# A name a machine takes by name is the machine's to search for on its
# own PATH: a PATH without /usr/bin, where Mirage's python3 is not, still
# runs it there.
@pytest.mark.asyncio
async def test_a_name_a_machine_takes_is_its_own_to_find_on_path():
    ws, dev = await _on_machine(
        files={"/tmp/venv/bin/python3": b"x"},
        captures=["@python", "@external"],
    )
    assert await _run_in(ws, "PATH=/tmp/venv/bin python3 -V") == (
        "ran\n",
        "",
        0,
    )
    assert dev.argvs[-1][-2:] == ("python3", "-V")
    assert _stats(dev) == []
    await ws.close()


# A folder under /usr/bin that the view leaves to the machine's disk is
# the machine's own: it is not searched, and Mirage's grep runs.
@pytest.mark.asyncio
async def test_a_machine_folder_under_usr_bin_never_wakes_the_machine():
    ws, dev = await _on_machine(files={"/usr/bin/vendor/grep": b"x"})
    assert await _run_in(
        ws, "PATH=/usr/bin/vendor:/usr/bin grep foo file"
    ) == (
        "foo\n",
        "",
        0,
    )
    assert (dev.connects, dev.argvs) == (0, [])
    await ws.close()


# A relative file the user puts in the shell's table is read where it
# lies, on a machine too.
@pytest.mark.asyncio
async def test_a_relative_file_hash_names_on_a_machine_is_kept():
    ws, dev = await _on_machine(files={"/tmp/d/tool": b"x"})
    io = await ws.shell("hash -p ./tool t; hash -t t; t", cwd="/tmp/d")
    assert (await io.stdout_str(), io.exit_code) == ("./tool\nran\n", 0)
    await ws.close()


# A link of Mirage's own on PATH to a file on the machine is the user's
# pick: the file it leads to runs, as on main.
@pytest.mark.asyncio
async def test_a_link_on_path_to_a_machine_file_still_runs_it():
    ws, dev = await _on_machine(files={"/opt/tools/hello.sh": b"x"})
    await _run_in(ws, "ln -s /opt/tools/hello.sh bin/hello")
    assert await _run_in(ws, "PATH=/workspace/bin:$PATH hello") == (
        "ran\n",
        "",
        0,
    )
    assert dev.argvs[-1][-1:] == ("x",)
    await ws.close()


# RAM says at once which of PATH's directories hold nothing under a name, but
# not for a mount whose commands stage what they write.
@pytest.mark.asyncio
@pytest.mark.parametrize(
    "write,asked",
    [
        (WritePolicy.UNCONDITIONAL, ["/data/bin/tool"]),
        (WritePolicy.STAGED, ["/data/none/tool", "/data/bin/tool"]),
    ],
)
async def test_a_ram_directory_without_the_name_is_asked_nothing(write, asked):
    ws = Workspace({"data": Mount(RAMVFS(), write=write)}, mode=MountMode.EXEC)
    await ws.shell(SETUP)
    stats: list[str | PathSpec] = []

    async def stat(path: str | PathSpec) -> FileStat | None:
        stats.append(path)
        if path != "/data/bin/tool":
            return None
        return FileStat(name="tool", type=FileType.FILE, mode=0o755)

    found = await search_path(
        "tool",
        SessionState(session_id="s"),
        ws._registry,
        stat,
        None,
        "/data/none:/data/bin",
    )

    assert [file.path for file in found] == ["/data/bin/tool"]
    assert stats == asked
    await ws.close()
