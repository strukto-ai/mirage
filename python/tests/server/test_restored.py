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

from typing import Any

import pytest

from mirage import Workspace
from mirage.server.restored import restored_config
from mirage.vfs.ram import RAMVFS
from mirage.workspace.snapshot.keys import StateKey
from mirage.workspace.snapshot.state import to_state_dict

# What a snapshot saves that sets nothing up: what ran, what was read, and
# where the agent was.
RECORDS = {
    StateKey.MIRAGE_VERSION,
    StateKey.DEFAULT_SESSION_ID,
    StateKey.HISTORY,
    StateKey.JOBS,
    StateKey.LINES,
    StateKey.PROCESS_RECORDS,
    StateKey.FINGERPRINTS,
    StateKey.LIVE_ONLY_MOUNTS,
    StateKey.NODES,
}


def _unseen(state: dict[str, Any], key: str) -> bool:
    """Whether a load shows the same config whatever ``key`` holds.

    Args:
        state (dict[str, Any]): the snapshot state.
        key (str): the state key to change.
    """
    shown = restored_config(state, None)
    for other in (2**60, None):
        try:
            if restored_config({**state, key: other}, None) != shown:
                return False
        except (AttributeError, TypeError, ValueError):
            # It reads the key, and takes no such value there.
            return False
    return True


@pytest.mark.asyncio
async def test_policy_sees_every_setting_a_snapshot_saves():
    ws = Workspace({"/data": RAMVFS()})
    try:
        state = await to_state_dict(ws)
    finally:
        await ws.close()
    assert {key for key in state if _unseen(state, key)} == RECORDS


@pytest.mark.asyncio
async def test_a_setting_an_older_snapshot_never_saved_is_not_shown():
    ws = Workspace({"/data": RAMVFS()}, code_mode_limits={"max_calls": 8})
    try:
        state = await to_state_dict(ws)
    finally:
        await ws.close()
    shown = restored_config(state, None)
    assert shown["code_mode_limits"]["max_calls"] == 8
    del state[StateKey.CODE_MODE_LIMITS]
    assert "code_mode_limits" not in restored_config(state, None)
