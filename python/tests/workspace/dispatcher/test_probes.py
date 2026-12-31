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

from unittest.mock import patch

import pytest

from mirage.context import Caller
from mirage.policy import Policy, VfsContext
from mirage.types import HiddenPaths, MountMode, Visibility
from mirage.vfs.ram import RAMVFS
from mirage.workspace import Workspace
from mirage.workspace.dispatcher.probes import PathProbes
from mirage.workspace.session import SessionState


class _Listening(Policy):
    def __init__(self) -> None:
        self.asked: list[str] = []

    async def pre_vfs(self, ctx: VfsContext) -> None:
        self.asked.append(ctx.path.virtual)


@pytest.mark.asyncio
async def test_a_hidden_path_answers_as_absent_before_any_policy():
    # A probe reads on the caller's behalf: a path the caller cannot see
    # is absent to it, as the walk answers, and neither a policy nor the
    # backend hears of it.
    listening = _Listening()
    ram = RAMVFS()
    ws = Workspace({"/data": ram}, mode=MountMode.WRITE, policies=[listening])
    try:
        await ws.shell("mkdir /data/hid && echo k > /data/hid/x")
        caller = Caller(
            session=SessionState(
                session_id="agent",
                visibility=Visibility(paths=HiddenPaths(paths=("/data/hid",))),
            )
        )
        listening.asked.clear()
        with patch.object(RAMVFS, "stat") as stat:
            with pytest.raises(FileNotFoundError):
                await PathProbes(ws.namespace).entry_type(
                    "/data/hid/x", caller
                )
        assert listening.asked == []
        stat.assert_not_called()
    finally:
        await ws.close()
