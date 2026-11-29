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

from mirage.machine.types import MachineOwner, MachineStart
from mirage.workspace.session import SessionManager
from mirage.workspace.store.disk import DiskWorkspaceStateStore
from mirage.workspace.workspace.meta import WorkspaceMeta


def _meta(root: str) -> WorkspaceMeta:
    return WorkspaceMeta(
        "ws1",
        DiskWorkspaceStateStore(root),
        SessionManager("default"),
        "default",
        False,
    )


def _start(tag: str) -> MachineStart:
    return MachineStart(tag, MachineOwner("host:boot", 7, 100.0), 200.0)


@pytest.mark.asyncio
async def test_a_start_kept_first_holds_and_a_second_is_answered_with_it(
    tmp_path,
):
    meta = _meta(str(tmp_path))
    assert await meta.begin_start("box", _start("mine")) == _start("mine")
    assert await meta.begin_start("box", _start("theirs")) == _start("mine")
    assert await _meta(str(tmp_path)).start_of("box") == _start("mine")


@pytest.mark.asyncio
async def test_keeping_the_machine_a_start_made_ends_the_start(tmp_path):
    meta = _meta(str(tmp_path))
    await meta.begin_start("box", _start("mine"))
    await meta.remember("box", "sb-1")
    assert (await meta.recall("box"), await meta.start_of("box")) == (
        "sb-1",
        None,
    )


@pytest.mark.asyncio
async def test_ending_a_start_leaves_one_with_another_tag(tmp_path):
    meta = _meta(str(tmp_path))
    await meta.begin_start("box", _start("theirs"))
    await meta.end_start("box", "mine")
    assert await meta.start_of("box") == _start("theirs")
    await meta.end_start("box", "theirs")
    assert await meta.start_of("box") is None


@pytest.mark.asyncio
async def test_forgetting_a_machine_drops_its_start_and_spares_the_others(
    tmp_path,
):
    meta = _meta(str(tmp_path))
    await meta.remember("other", "sb-9")
    await meta.begin_start("box", _start("mine"))
    await meta.forget("box")
    assert await meta.start_of("box") is None
    assert await meta.remembered() == {"other": "sb-9"}
