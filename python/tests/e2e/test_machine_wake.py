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

import json
from pathlib import Path
from typing import Any

import pytest

from mirage import MountMode, Workspace
from mirage.policy import Deny
from mirage.policy.base import Policy
from mirage.policy.profile import SessionProfile
from mirage.policy.types import CommandContext
from mirage.vfs.base import BaseVFS
from mirage.vfs.machine.config import MachineVFSConfig
from mirage.vfs.machine.machine import MachineVFS
from mirage.vfs.ram import RAMVFS
from tests.fixtures.machine_spy import SpyMachine, WakeCounts

CORPUS = json.loads(
    (
        Path(__file__).resolve().parents[3] / "integ/machine_wake.json"
    ).read_text()
)
MACHINE_FILES = {
    path: text.encode() for path, text in CORPUS["machine_files"].items()
}
CASES = [
    pytest.param(case, run, id=f"{case['id']}-{run['state']}")
    for case in CORPUS["cases"]
    for run in case["runs"]
]


class Refuse(Policy):
    """Refuse named commands during admission.

    Args:
        names (list[str]): the refused commands.
    """

    def __init__(self, names: list[str]) -> None:
        self.names = set(names)

    async def pre_command(self, ctx: CommandContext) -> Deny | None:
        if ctx.command in self.names:
            return Deny(reason="refused")
        return None


async def _assert_action(
    ws: Workspace,
    spy: SpyMachine,
    action: dict[str, Any],
    session_id: str | None,
) -> None:
    """Check the result of the measured action.

    Args:
        ws (Workspace): the configured workspace.
        spy (SpyMachine): the machine targeted by an inspection call.
        action (dict[str, Any]): the action and its expected result.
        session_id (str | None): the session running a shell action.
    """
    match action["kind"]:
        case "shell":
            io = await ws.shell(
                action["line"], session_id=session_id, cwd="/workspace"
            )
            assert io.exit_code == action.get("exit_code", 0)
            assert await io.stdout_str() == action["stdout"]
            assert await io.stderr_str() == action.get("stderr", "")
            if "ran" in action:
                assert spy.ran_lines == action["ran"]
        case "machines":
            machines = await ws.machines(spy.machine)
            assert [f"{m.name}: {m.state.value}" for m in machines] == action[
                "result"
            ]
        case "doctor":
            findings = await ws.doctor(spy.machine)
            assert [f"{f.check}: {f.state.value}" for f in findings] == action[
                "result"
            ]
        case "readdir":
            assert set(action["contains"]) <= set(
                await ws.readdir(action["path"])
            )
        case kind:
            pytest.fail(f"unknown machine wake action: {kind}")


@pytest.mark.asyncio
@pytest.mark.parametrize("case,run", CASES)
async def test_machine_wake(case: dict[str, Any], run: dict[str, Any]) -> None:
    layout = case.get("layout", "machine_root")
    names = ("a", "b") if layout == "two_machines" else ("dev",)
    spies = {
        name: SpyMachine(
            name,
            MACHINE_FILES,
            CORPUS["programs"],
            loops=case.get("loops"),
            captures=case.get("captures", ("@external",)),
        )
        for name in names
    }
    mounts: dict[str, BaseVFS] = {"/workspace": RAMVFS()}
    if layout != "ram_root":
        mounts["/"] = MachineVFS(MachineVFSConfig(root="/"))
    ws = Workspace(
        mounts,
        mode=MountMode.WRITE,
        policies=[Refuse(case["deny"])] if "deny" in case else [],
        machines=spies,
    )
    try:
        setup = await ws.shell(CORPUS["workspace"], cwd="/workspace")
        assert (setup.exit_code, await setup.stderr_str()) == (0, "")
        assert all(spy.counts() == WakeCounts() for spy in spies.values())
        state = run["state"]
        if state != "cold":
            for spy in spies.values():
                warm = await ws.shell(
                    CORPUS["warm_up"], cwd="/workspace", machine=spy.name
                )
                assert (
                    warm.exit_code,
                    await warm.stdout_str(),
                    await warm.stderr_str(),
                ) == (0, "ran\n", "")
                assert spy.counts() == WakeCounts(connects=1, execs=2)
        for spy in spies.values():
            if state == "paused":
                spy.pause_idle()
            if state == "recreated":
                spy.recreate("sbx-2")
            spy.zero()

        session_id = None
        if "commands" in case:
            session_id = "restricted"
            ws.create_session(
                session_id, profile=SessionProfile(commands=case["commands"])
            )
        await _assert_action(ws, spies[names[0]], case["action"], session_id)
        assert {name: spy.counts() for name, spy in spies.items()} == {
            name: WakeCounts(**counts)
            for name, counts in run["counts"].items()
        }
    finally:
        await ws.close()
