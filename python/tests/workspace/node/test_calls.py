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
from mirage.policy.match import Outcome
from mirage.types import MountMode
from mirage.vfs.ram import RAMVFS
from tests.fixtures.judged_lines import answering


@pytest.mark.asyncio
@pytest.mark.parametrize("decision", ["deny", "ask"])
@pytest.mark.parametrize(
    ("line", "exit_code", "stdout", "stderr"),
    [
        ("f() { ls; }; f", 0, b"f.txt\n", b""),
        (
            "f() { cat /data/f.txt; }; f",
            126,
            b"",
            b"cat: Permission denied\n",
        ),
        ("f() { ls; }; f; cat f.txt", 126, b"", b"cat: Permission denied\n"),
        (
            "echo before; f() { ls; }; f",
            126,
            b"",
            b"echo: Permission denied\n",
        ),
        ("f; f() { ls; }", 126, b"", b"f: Permission denied\n"),
        ("f() { ls; }; g() { f; }; g", 0, b"f.txt\n", b""),
        ("g() { f; }; f() { ls; }; g", 0, b"f.txt\n", b""),
        ("(f() { ls; }); f", 126, b"", b"f: Permission denied\n"),
        ("{ f() { ls; }; }; f", 126, b"", b"f: Permission denied\n"),
        ("(f() { ls; }; f)", 126, b"", b"f: Permission denied\n"),
        ("f() { ls; }; (f)", 0, b"f.txt\n", b""),
        ("  f() { ls; }; f", 0, b"f.txt\n", b""),
        ("timeout() { ls; }; timeout 1 rm f.txt", 0, b"f.txt\n", b""),
        ("f() { ls; }; MODE=test f", 0, b"f.txt\n", b""),
        ("f() { ls; }; f /data/f.txt", 0, b"f.txt\n", b""),
        ("f() { ls; }; f > /out.txt", 0, b"", b""),
    ],
)
async def test_a_function_the_line_defines_is_not_held_by_a_folders_star(
    decision, line, exit_code, stdout, stderr
):
    ws = Workspace({"/data/": RAMVFS()}, mode=MountMode.WRITE)
    await ws.shell("echo kept > /data/f.txt")
    ws.create_session(
        "s",
        profile={
            "commands": {"*": "allow"},
            "mounts": {
                "/data": {
                    "commands": {"*": decision, "cd": "allow", "ls": "allow"}
                }
            },
        },
    )
    await ws.shell("cd /data", session_id="s")
    said = await ws.explain(line, "s")
    ran = await ws.shell(line, session_id="s")
    assert (ran.exit_code, ran.stdout, ran.stderr or b"") == (
        exit_code,
        stdout,
        stderr,
    )
    assert (said.exit_code, said.stderr) == (exit_code, stderr.decode())
    await ws.close()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("line", "held_on"),
    [
        ("printf x > /marker; false && f() { ls; }; f", "f"),
        ("printf x > /marker; true && f() { ls; }; f", "f"),
        ("f() { ls; }; unset -f f; printf x > /marker; f", "f"),
        ("printf x > /marker; f() { ls; }; unset f; f", "f"),
        ("printf x > /marker; f() { ls; }; unset -v x; f", "f"),
        ("printf x > /marker; f() { ls; }; un''set -f f; f", "f"),
        ("printf x > /marker; f() { ls; }; command unset -f f; f", "f"),
        ("printf x > /marker; (f() { ls; }); f", "f"),
        ("printf x > /marker; f() { ls; } | ls; f", "f"),
        ("printf x > /marker; f() { ls; } & f", "f"),
        ("printf x > /marker; cat() { :; }; command cat a", "cat"),
        ("printf x > /marker; cat() { ls; }; timeout 1 cat f.txt", "cat"),
        ('printf x > /marker; cat() { ls; }; sh -c "cat f.txt"', "cat"),
        ("printf x > /marker; trap : ERR; f() { ls; }; f", "f"),
        ("printf x > /marker; f() { cat /data/a; }; f", "cat"),
        ("printf x > /marker; timeout 1 cat f.txt", "cat"),
        ('printf x > /marker; sh -c "cat f.txt"', "cat"),
    ],
)
async def test_a_function_the_line_may_not_have_defined_leaves_the_line_held(
    line, held_on
):
    ws = Workspace({"/data/": RAMVFS()}, mode=MountMode.WRITE)
    await ws.shell("echo kept > /data/f.txt")
    allowed = ["cd", "ls", "printf", "false", "true", ":", "command"]
    allowed += ["unset", "trap", "timeout", "sh"]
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
    await ws.shell("cd /data", session_id="s")
    said = await ws.explain(line, "s")
    ran = await ws.shell(line, session_id="s")
    stderr = f"{held_on}: Permission denied\n"
    assert (ran.exit_code, ran.stdout, ran.stderr) == (
        126,
        b"",
        stderr.encode(),
    )
    assert (said.exit_code, said.stderr) == (126, stderr)
    marker = await ws.shell("test -e /marker")
    assert marker.exit_code == 1
    await ws.close()


@pytest.mark.asyncio
@pytest.mark.parametrize("decision", ["deny", "ask"])
@pytest.mark.parametrize(
    "line",
    [
        "printf x > /marker; f() { echo hi; }; f > /data/f.txt",
        "printf x > /marker; f() { cat; }; f < /data/f.txt",
    ],
)
async def test_a_redirect_into_the_folder_holds_a_function_the_line_defines(
    decision, line
):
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
    assert (ran.exit_code, ran.stdout, ran.stderr) == (
        126,
        b"",
        b"f: Permission denied\n",
    )
    assert (said.exit_code, said.stderr) == (126, "f: Permission denied\n")
    marker = await ws.shell("test -e /marker")
    assert marker.exit_code == 1
    kept = await ws.shell("cat /data/f.txt")
    assert kept.stdout == b"kept\n"
    await ws.close()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("define", "call", "stdout"),
    [
        ("f() { cat; }", "f < /data/f.txt", b""),
        ("f() { echo hi; }", "f > /data/f.txt", b""),
    ],
)
async def test_a_stored_function_redirect_meets_the_folders_star(
    define, call, stdout
):
    ws = Workspace({"/data/": RAMVFS()}, mode=MountMode.WRITE)
    await ws.shell("echo kept > /data/f.txt")
    ws.create_session(
        "s",
        profile={
            "commands": {"*": "allow"},
            "mounts": {"/data": {"commands": {"*": "deny"}}},
        },
    )
    await ws.shell(define, session_id="s")
    ran = await ws.shell(call, session_id="s")
    assert (ran.exit_code, ran.stdout or b"", ran.stderr) == (
        1,
        stdout,
        b"bash: line 1: /data/f.txt: Permission denied\n",
    )
    kept = await ws.shell("cat /data/f.txt")
    assert kept.stdout == b"kept\n"
    await ws.close()


@pytest.mark.asyncio
async def test_a_redirect_through_a_link_holds_a_function_the_line_defines():
    ws = Workspace(
        {"/data/": RAMVFS(), "/tmp/": RAMVFS()}, mode=MountMode.WRITE
    )
    await ws.shell("echo kept > /data/f.txt; ln -s /data/f.txt /tmp/l")
    ws.create_session(
        "s",
        profile={
            "commands": {"*": "allow"},
            "mounts": {"/data": {"commands": {"*": "deny"}}},
        },
    )
    line = "printf x > /tmp/m; f() { echo hi; }; f > /tmp/l"
    ran = await ws.shell(line, session_id="s")
    assert (ran.exit_code, ran.stderr) == (126, b"f: Permission denied\n")
    assert (await ws.shell("test -e /tmp/m")).exit_code == 1
    assert (await ws.shell("cat /data/f.txt")).stdout == b"kept\n"
    await ws.close()


@pytest.mark.asyncio
async def test_a_function_body_reading_through_a_link_holds_a_folders_line():
    ws = Workspace(
        {"/data/": RAMVFS(), "/tmp/": RAMVFS()}, mode=MountMode.WRITE
    )
    await ws.shell("echo kept > /data/f.txt; ln -s /data/f.txt /tmp/l")
    ws.create_session(
        "s",
        profile={
            "commands": {"*": "allow"},
            "mounts": {"/data": {"commands": {"*": "deny"}}},
        },
    )
    ran = await ws.shell(
        "printf x > /tmp/m; f() { cat /tmp/l; }; f", session_id="s"
    )
    assert (ran.exit_code, ran.stdout or b"") == (126, b"")
    assert (await ws.shell("test -e /tmp/m")).exit_code == 1
    await ws.close()


@pytest.mark.asyncio
async def test_a_function_defined_with_redirects_is_not_held_by_a_folders_star():
    ws = Workspace(
        {"/data/": RAMVFS(), "/out/": RAMVFS()}, mode=MountMode.WRITE
    )
    await ws.shell("echo kept > /data/f.txt")
    ws.create_session(
        "s",
        profile={
            "commands": {"*": "allow"},
            "mounts": {
                "/data": {
                    "commands": {"*": "deny", "ls": "allow", "cd": "allow"}
                }
            },
        },
    )
    await ws.shell("cd /data", session_id="s")
    ran = await ws.shell("f(){ ls; } >/out/o 2>&1; f", session_id="s")
    assert ran.exit_code == 0
    listed = await ws.shell("cat /out/o")
    assert listed.stdout == b"f.txt\n"
    await ws.close()


@pytest.mark.asyncio
async def test_a_redirect_into_another_entry_holds_a_function_the_line_defines():
    ws = Workspace(
        {"/data/": RAMVFS(), "/vault/": RAMVFS()}, mode=MountMode.WRITE
    )
    await ws.shell("echo kept > /vault/f.txt")
    ws.create_session(
        "s",
        profile={
            "commands": {"*": "allow"},
            "mounts": {
                "/data": {"commands": {"*": "deny", "cd": "allow"}},
                "/vault": {"commands": {"*": "deny"}},
            },
        },
    )
    await ws.shell("cd /data", session_id="s")
    line = "f() { echo hi; }; f > /vault/f.txt"
    said = await ws.explain(line, "s")
    ran = await ws.shell(line, session_id="s")
    assert (ran.exit_code, ran.stderr) == (126, b"f: Permission denied\n")
    assert said.exit_code == 126
    kept = await ws.shell("cat /vault/f.txt")
    assert kept.stdout == b"kept\n"
    await ws.close()


@pytest.mark.asyncio
async def test_a_stored_functions_redirects_are_each_asked_once():
    asked: list[str] = []
    ws = Workspace(
        {"/data/": RAMVFS()},
        mode=MountMode.WRITE,
        on_ask=answering(asked, Outcome.ALLOW),
    )
    ws.create_session(
        "s",
        profile={
            "commands": {"*": "allow"},
            "mounts": {"/data": {"commands": {"*": "ask"}}},
        },
    )
    await ws.shell("f() { :; }", session_id="s")
    said = await ws.explain("f > /data/a > /out", "s")
    assert (said.outcome, said.exit_code) == (Outcome.ASK, 1)
    ran = await ws.shell("f > /data/a > /out", session_id="s")
    assert (ran.exit_code, ran.stderr or b"", len(asked)) == (0, b"", 1)
    await ws.close()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("rules", "cwd", "line"),
    [
        (
            {"*": "deny", "ls": "allow"},
            "/",
            "ls() { :; }; unset -f ls; ls > /data/out",
        ),
        ({"*": "deny", "cd": "allow"}, "/data", "f() { g > out; }; cd /; f"),
    ],
)
async def test_explain_leaves_an_unsure_function_redirect_to_the_run(
    rules, cwd, line
):
    ws = Workspace({"/data/": RAMVFS()}, mode=MountMode.WRITE)
    ws.create_session(
        "s",
        profile={
            "commands": {"*": "allow"},
            "mounts": {"/data": {"commands": rules}},
        },
    )
    await ws.shell("g() { :; }", session_id="s")
    await ws.shell(f"cd {cwd}", session_id="s")
    said = await ws.explain(line, "s")
    ran = await ws.shell(line, session_id="s")
    assert (said.outcome, said.exit_code) == (Outcome.ALLOW, 0)
    assert ran.exit_code == 0
    await ws.close()


@pytest.mark.asyncio
async def test_explain_reports_a_stored_functions_refused_redirect():
    ws = Workspace({"/data/": RAMVFS()}, mode=MountMode.WRITE)
    ws.create_session(
        "s",
        profile={
            "commands": {"*": "allow"},
            "mounts": {"/data": {"commands": {"*": "deny"}}},
        },
    )
    await ws.shell("g() { echo hi; }", session_id="s")
    said = await ws.explain("g > /data/f.txt", "s")
    ran = await ws.shell("g > /data/f.txt", session_id="s")
    refused = "bash: line 1: /data/f.txt: Permission denied\n"
    assert (said.outcome, said.exit_code, said.stderr) == (
        Outcome.DENY,
        1,
        refused,
    )
    assert (ran.exit_code, ran.stderr) == (1, refused.encode())
    await ws.close()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "line",
    [
        "printf x > /marker; cat f.txt; (cat() { :; })",
        "printf x > /marker; cat f.txt; cat() { :; }",
        "printf x > /marker; cat f.txt; v=$(cat() { :; })",
        "printf x > /marker; cat f.txt; cat() { :; } | :",
        "printf x > /marker; cat f.txt; { cat() { :; }; }",
        "f() { printf x > /marker; cat /data/f.txt; }; f; (cat() { :; })",
    ],
)
async def test_a_definition_where_the_word_cannot_see_it_leaves_the_line_held(
    line,
):
    ws = Workspace({"/data/": RAMVFS()}, mode=MountMode.WRITE)
    await ws.shell("echo kept > /data/f.txt")
    ws.create_session(
        "s",
        profile={
            "commands": {"*": "allow"},
            "mounts": {
                "/data": {
                    "commands": {
                        "*": "deny",
                        "cd": "allow",
                        "printf": "allow",
                        ":": "allow",
                    }
                }
            },
        },
    )
    await ws.shell("cd /data", session_id="s")
    said = await ws.explain(line, "s")
    ran = await ws.shell(line, session_id="s")
    assert (ran.exit_code, ran.stdout, ran.stderr) == (
        126,
        b"",
        b"cat: Permission denied\n",
    )
    assert (said.exit_code, said.stderr) == (126, "cat: Permission denied\n")
    marker = await ws.shell("test -e /marker")
    assert marker.exit_code == 1
    await ws.close()
