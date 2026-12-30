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
from mirage.types import MountMode
from mirage.vfs.ram import RAMVFS


@pytest.mark.asyncio
@pytest.mark.parametrize("operand", ["~/secret", "~agent/secret"])
async def test_a_tilde_names_the_users_home_when_the_line_is_judged(operand):
    # HOME is unset, so `~` is the user's home in the user database, as
    # the run expands it; the whole-line check reads the same path.
    agent = {
        "commands": {
            "*": "deny",
            "echo": "allow",
            "cat": [
                "allow",
                {
                    "decision": "deny",
                    "reason": "the secret is refused",
                    "paths": ["/home/agent/secret"],
                },
            ],
        },
    }
    ws = Workspace(
        {"/data/": RAMVFS(), "/home/": RAMVFS()},
        mode=MountMode.WRITE,
        profiles={"agent": agent},
    )
    try:
        await ws.shell("mkdir -p /home/agent")
        await ws.vfs.write("/home/agent/secret", b"s\n")
        ws.create_session("a", profile="agent")
        ran = await ws.shell(
            f"echo changed > /data/marker; cat {operand}", session_id="a"
        )
        assert ran.exit_code == 1
        assert "/data/marker" not in await ws.vfs.readdir("/data")
    finally:
        await ws.close()
