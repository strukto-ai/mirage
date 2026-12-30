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
from mirage.policy import Policy, Route
from mirage.policy.match import Outcome
from mirage.types import MountMode
from mirage.vfs.ram import RAMVFS
from tests.fixtures.judged_lines import LineBox, commands


class _PythonOnC(Policy):
    def pre_command(self, ctx):
        return Route(machine="c") if ctx.command == "python3" else None


PATH_SPELLED = [
    "/usr/bin/python3 -c 1",
    "nice /usr/bin/python3 -c 1",
    "nohup /usr/bin/python3 -c 1",
]


@pytest.mark.asyncio
@pytest.mark.parametrize("line", PATH_SPELLED)
async def test_explain_refuses_a_usr_bin_path_as_its_program(line):
    # The run runs /usr/bin/python3 as python3, so a rule on the name
    # refuses the line in explain as it does when run.
    ws = Workspace(
        {"/": RAMVFS()},
        mode=MountMode.EXEC,
        machines={"m": {"provider": "in_process", "runtime": "monty"}},
        profiles={
            "default": {
                "commands": {"python3": {"decision": "deny", "reason": "no"}}
            }
        },
    )
    try:
        said = await ws.explain(line)
        ran = await ws.shell(line)
        assert (said.outcome, ran.exit_code) == (Outcome.DENY, 126)
    finally:
        await ws.close()


@pytest.mark.asyncio
@pytest.mark.parametrize("line", PATH_SPELLED)
async def test_explain_places_a_usr_bin_path_as_its_program(line):
    ws = Workspace(
        {"/": RAMVFS()},
        mode=MountMode.EXEC,
        machines={
            "m": {"provider": "in_process", "runtime": "monty"},
            "c": {
                "provider": "in_process",
                "runtime": "monty",
                "captures": ["python3"],
            },
        },
        policies=[_PythonOnC()],
    )
    try:
        said = await ws.explain(line)
        placed = [(c.command, c.machine) for c in commands(said.node)]
        assert placed[-1] == ("python3", "c")
        assert all(machine == "" for _, machine in placed[:-1])
    finally:
        await ws.close()


@pytest.mark.asyncio
@pytest.mark.parametrize("line", ["/data/l1 x", "nice /data/l1 x"])
async def test_a_link_loop_command_names_no_program(line):
    # A loop resolves to no file, so the run reports it and explain allows
    # the line, as for a path the /usr/bin view does not hold.
    ws = Workspace({"/data": RAMVFS()}, mode=MountMode.EXEC)
    try:
        await ws.shell("ln -s /data/l2 /data/l1; ln -s /data/l1 /data/l2")
        said = await ws.explain(line)
        ran = await ws.shell(line)
        assert (said.outcome, ran.exit_code) == (Outcome.ALLOW, 126)
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_usr_bin_path_is_judged_past_a_function_of_its_name():
    # The path runs the program, never a function of the same name, so an
    # closed root holds over it on a line the box runs whole.
    box = LineBox()
    ws = Workspace(
        {"/data/": RAMVFS()},
        mode=MountMode.EXEC,
        machines=[box],
        route_policy=lambda ctx: "workspace" if "grep()" in ctx.line else None,
    )
    try:
        ws.create_session(
            "s", profile={"commands": {"*": "deny", "echo": "allow"}}
        )
        await ws.shell("grep() { echo hi; }", session_id="s")
        r = await ws.shell("/usr/bin/grep x /data", session_id="s")
        assert (r.exit_code, r.stderr) == (126, b"grep: Permission denied\n")
        assert box.lines == []
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_usr_bin_path_keeps_the_operands_xargs_appends_unread():
    box = LineBox()
    ws = Workspace({"/data/": RAMVFS()}, mode=MountMode.EXEC, machines=[box])
    try:
        ws.create_session(
            "s",
            profile={
                "commands": {
                    "echo": {
                        "operands": {
                            "forbidden": {"decision": "deny", "reason": "no"}
                        }
                    }
                }
            },
        )
        bare = await ws.shell("cat /data/f | xargs echo", session_id="s")
        r = await ws.shell("cat /data/f | xargs /usr/bin/echo", session_id="s")
        assert (r.exit_code, r.stderr) == (bare.exit_code, bare.stderr)
        assert bare.exit_code == 126
        assert box.lines == []
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_relative_path_after_a_cd_the_pass_lost_is_the_gate_s():
    # Read against the directory the pass last knew, ./python3 named the
    # /usr/bin program, which a closed tree refuses, and refused a harmless
    # script in /data.
    ws = Workspace(
        {"/data/": RAMVFS()},
        mode=MountMode.EXEC,
        machines={"m": {"provider": "in_process", "runtime": "monty"}},
    )
    try:
        ws.create_session(
            "s",
            profile={
                "commands": {
                    "*": "deny",
                    "cd": "allow",
                    "echo": "allow",
                    "printf": "allow",
                }
            },
        )
        await ws.shell(
            "printf 'echo harmless\\n' > /data/python3; cd /usr/bin",
            session_id="s",
        )
        await ws.shell("chmod +x /data/python3")
        r = await ws.shell('cd "$(echo /data)" && ./python3', session_id="s")
        assert (r.exit_code, r.stdout) == (0, b"harmless\n")
    finally:
        await ws.close()
