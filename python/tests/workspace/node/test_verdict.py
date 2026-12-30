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

from mirage import Workspace
from mirage.policy import CommandExplanation
from mirage.policy.match import Outcome
from mirage.types import MountMode
from mirage.vfs.ram import RAMVFS
from tests.fixtures.judged_lines import answering


@pytest.mark.asyncio
async def test_only_a_verdict_refuses_the_whole_line(ws):
    # A word the closed root refuses fails where it stands and the
    # rest of the line runs, so the line exits as its last command does
    # while its outcome is the refusal; a rule's refusal holds the whole
    # line, whatever failed before it.
    said = await ws.explain("gerp x; echo ok", "s")
    ran = await ws.shell("gerp x; echo ok", session_id="s")
    assert (ran.exit_code, said.outcome, said.exit_code) == (
        0,
        Outcome.DENY,
        0,
    )
    assert said.stderr == await ran.stderr_str()
    gerp, _ = said.node.children
    assert isinstance(gerp, CommandExplanation)
    assert (gerp.outcome, gerp.exit_code, gerp.stderr, gerp.source) == (
        Outcome.DENY,
        126,
        "gerp: Permission denied\n",
        "top",
    )
    line = "gerp x; rm /data/prod/x.txt"
    said = await ws.explain(line, "s")
    ran = await ws.shell(line, session_id="s")
    assert ran.decision is not None and said.decision is not None
    assert (said.exit_code, said.stderr, said.decision.reason) == (
        ran.exit_code,
        await ran.stderr_str(),
        ran.decision.reason,
    )


@pytest.mark.asyncio
@pytest.mark.parametrize("decision", ["deny", "ask"])
@pytest.mark.parametrize(
    "line",
    [
        "echo before; cat /data/f.txt",
        "cat /data/f.txt; echo after",
        "f(){ cat /data/f.txt; }; f; f(){ cat /data/f.txt; }; f",
    ],
)
async def test_a_folder_entrys_star_holds_the_whole_line(decision, line):
    ws = Workspace({"/data/": RAMVFS()}, mode=MountMode.WRITE)
    await ws.shell("echo kept > /data/f.txt")
    ws.create_session(
        "s",
        profile={
            "commands": {"*": "allow"},
            "mounts": {"/data": {"commands": {"*": decision}}},
        },
    )
    said = await ws.explain(line, "s")
    ran = await ws.shell(line, session_id="s")
    assert (ran.exit_code, ran.stdout) == (126, b"")
    assert ran.stderr == b"cat: Permission denied\n"
    assert (said.exit_code, said.stderr) == (126, "cat: Permission denied\n")
    await ws.close()


@pytest.mark.asyncio
async def test_a_folders_star_holds_the_line_when_the_top_level_root_ties():
    ws = Workspace({"/data/": RAMVFS()}, mode=MountMode.WRITE)
    await ws.shell("echo kept > /data/f.txt")
    ws.create_session(
        "s",
        profile={
            "commands": {"*": "deny", "echo": "allow"},
            "mounts": {"/data": {"commands": {"*": "deny"}}},
        },
    )
    ran = await ws.shell("echo before; cat /data/f.txt", session_id="s")
    assert (ran.exit_code, ran.stdout or b"") == (126, b"")
    await ws.close()


@pytest.mark.asyncio
async def test_a_folders_star_holds_a_walk_from_above_the_folder():
    ws = Workspace({"/srv/vault/": RAMVFS()}, mode=MountMode.WRITE)
    await ws.shell("echo keep > /srv/vault/f.txt")
    ws.create_session(
        "s",
        profile={
            "commands": {"*": "allow"},
            "mounts": {"/srv/vault": {"commands": {"*": "deny"}}},
        },
    )
    ran = await ws.shell("echo before; grep -r keep /srv", session_id="s")
    assert (ran.exit_code, ran.stdout or b"") == (126, b"")
    await ws.close()


@pytest.mark.asyncio
async def test_a_command_the_top_level_names_holds_a_line_a_folders_star_ties():
    ws = Workspace({"/data/": RAMVFS()}, mode=MountMode.WRITE)
    await ws.shell("echo kept > /data/f.txt")
    ws.create_session(
        "s",
        profile={
            "commands": {"*": "allow", "cat": "deny"},
            "mounts": {
                "/data": {
                    "commands": {"*": "deny", "printf": "allow", "cd": "allow"}
                }
            },
        },
    )
    await ws.shell("cd /data", session_id="s")
    line = "printf x > /marker; f() { cat f.txt; }; f"
    ran = await ws.shell(line, session_id="s")
    assert (ran.exit_code, ran.stdout, ran.stderr) == (
        126,
        b"",
        b"cat: Permission denied\n",
    )
    marker = await ws.shell("test -e /marker")
    assert marker.exit_code == 1
    await ws.close()


@pytest.mark.asyncio
async def test_a_move_into_a_root_above_the_folder_is_not_held_by_its_star():
    ws = Workspace({"/data/": RAMVFS()}, mode=MountMode.WRITE)
    await ws.shell("mkdir /t && echo x > /t/m.txt")
    ws.create_session(
        "s",
        profile={
            "commands": {"*": "allow"},
            "mounts": {"/data": {"commands": {"*": "deny", "cd": "allow"}}},
        },
    )
    await ws.shell("cd /data", session_id="s")
    ran = await ws.shell("f() { mv /t/m.txt /; }; cd /; f", session_id="s")
    assert (ran.exit_code, ran.stderr or b"") == (0, b"")
    moved = await ws.shell("cat /m.txt")
    assert moved.stdout == b"x\n"
    await ws.close()


@pytest.mark.asyncio
async def test_a_redirect_another_entry_asks_about_is_its_own_question():
    asked: list[str] = []
    ws = Workspace(
        {"/data/": RAMVFS(), "/vault/": RAMVFS()},
        mode=MountMode.WRITE,
        on_ask=answering(asked, Outcome.ALLOW),
    )
    await ws.shell("echo kept > /data/f.txt")
    ws.create_session(
        "s",
        profile={
            "commands": {"*": "allow"},
            "mounts": {
                "/data": {
                    "commands": {"*": "deny", "ls": "allow", "cd": "allow"}
                },
                "/vault": {"commands": {"*": "ask"}},
            },
        },
    )
    await ws.shell("cd /data", session_id="s")
    said = await ws.explain("f() { ls; }; f > /vault/out", "s")
    assert (said.outcome, said.exit_code, said.stderr) == (
        Outcome.ASK,
        1,
        "bash: line 1: /vault/out: Permission denied\n",
    )
    ran = await ws.shell("f() { ls; }; f > /vault/out", session_id="s")
    assert (ran.exit_code, ran.stderr or b"", len(asked)) == (0, b"", 1)
    listed = await ws.shell("cat /vault/out")
    assert listed.stdout == b"f.txt\n"
    await ws.close()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("cwd", "line", "exit_code", "stdout", "stderr"),
    [
        ("/", "cd /data; cd -; echo hi", 0, b"/\nhi\n", b""),
        ("/", "cd /data; D=/; cd $D; echo hi", 0, b"hi\n", b""),
        (
            "/",
            "cd /data/nope; echo hi",
            0,
            b"hi\n",
            b"bash: line 1: cd: /data/nope: No such file or directory\n",
        ),
        ("/data", "eval 'f() { ls; }'; f", 0, b"f.txt\n", b""),
        (
            "/data",
            "report() { echo hi; }; cd /; report",
            0,
            b"hi\n",
            b"",
        ),
        (
            "/data",
            "f() { cat f.txt; }; f",
            126,
            b"",
            b"cat: Permission denied\n",
        ),
    ],
)
async def test_a_folders_star_leaves_a_command_the_walk_cannot_place_to_the_gate(
    cwd, line, exit_code, stdout, stderr
):
    ws = Workspace({"/data/": RAMVFS()}, mode=MountMode.WRITE)
    await ws.shell("echo kept > /data/f.txt")
    allowed = ["cd", "ls", "eval"]
    ws.create_session(
        "s",
        profile={
            "commands": {"*": "allow"},
            "mounts": {
                "/data": {
                    "commands": {
                        "*": "deny",
                        **dict.fromkeys(allowed, "allow"),
                    }
                }
            },
        },
    )
    await ws.shell(f"cd {cwd}", session_id="s")
    ran = await ws.shell(line, session_id="s")
    assert (ran.exit_code, ran.stdout, ran.stderr or b"") == (
        exit_code,
        stdout,
        stderr,
    )
    await ws.close()


@pytest.mark.asyncio
async def test_a_question_the_gate_asks_where_it_runs_holds_no_line():
    # find -exec hands cat words the runtime completes, so the run
    # leaves cat's question to the gate where it runs and holds nothing;
    # explain says the same rather than a hold the run never makes.
    ws = Workspace({"/data/": RAMVFS()}, mode=MountMode.WRITE)
    await ws.vfs.write("/data/a.txt", b"a\n")
    await ws.vfs.write("/data/secret.txt", b"s\n")
    ws.create_session(
        "s",
        profile={
            "commands": {
                "*": {
                    "decision": "ask",
                    "reason": "nod",
                    "paths": ["/data/secret.txt"],
                }
            }
        },
    )
    line = "find /data -name a.txt -exec cat /data/secret.txt \\;"
    said = await ws.explain(line, "s")
    ran = await ws.shell(line, session_id="s")
    assert (said.exit_code, said.outcome) == (0, Outcome.ASK)
    assert (ran.exit_code, ran.stderr) == (0, b"cat: Permission denied\n")
    assert len(ws.decisions.pending()) == 1
    await ws.close()
