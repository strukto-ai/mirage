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

from tests.fixtures.dispatched_ops import path_of, ruled, tree


@pytest.mark.asyncio
async def test_a_rename_only_asked_about_takes_no_open_file_along():
    # ``mv -b`` asks for the move, puts the old folder aside and moves.
    ws = await ruled({})
    try:
        moved = await ws.shell(
            "{ mv -b -T /r/box /r/full; echo after; } > /r/box/log; "
            "cat /r/full/log; ls /r/full~",
            session_id="s",
        )
        assert (moved.stdout, moved.stderr) == (b"after\nkey\n", None)
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_rename_only_asked_about_is_not_made_or_recorded():
    ws = await ruled({})
    try:
        before = await tree(ws)
        recorded = len(ws.vfs.records)
        await ws.vfs.dispatch(
            "rename", path_of("/r/box"), dst=path_of("/r/new"), admit_only=True
        )
        assert len(ws.vfs.records) == recorded
        assert await tree(ws) == before
    finally:
        await ws.close()
