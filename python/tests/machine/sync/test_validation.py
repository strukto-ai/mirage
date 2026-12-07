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

import pytest

from mirage import Workspace
from mirage.machine.sync import check_mount_sync
from mirage.vfs.ram.ram import RAMVFS
from mirage.vfs.sql import SqlVFS
from mirage.workspace.mount.spec import Mount


@pytest.mark.asyncio
async def test_workspace_constructor_and_profile_update_validate_sync(
    tmp_path,
):
    sync = check_mount_sync("never")
    private = {"paths": {"hide": ["/work/private"]}}
    with pytest.raises(ValueError, match="sync requires vfs: sql"):
        Workspace({"/work": Mount(RAMVFS(), sync=sync)})
    with pytest.raises(
        ValueError, match="sync requires persistent SQL storage"
    ):
        Workspace({"/work": Mount(SqlVFS(), sync=sync)})
    mount = Mount(SqlVFS(path=str(tmp_path / "files.db")), sync=sync)
    try:
        with pytest.raises(
            ValueError, match="live mount .* overlaps synced mount"
        ):
            Workspace({"/work": mount, "/work/child": RAMVFS()})
        with pytest.raises(
            ValueError, match="sync: never requires mount_type mirage or both"
        ):
            Workspace(
                {"/work": mount},
                machines={
                    "box": {
                        "provider": "ssh",
                        "host": "remote",
                        "mount_type": "ssh",
                    }
                },
            )
        with pytest.raises(
            ValueError, match="hide is incompatible with synced mount"
        ):
            Workspace({"/work": mount}, profiles={"guard": private})
        ws = Workspace({"/work": mount}, profiles={"guard": {}})
        try:
            with pytest.raises(
                ValueError, match="hide is incompatible with synced mount"
            ):
                ws.set_profile("guard", private)
            assert ws.profiles["guard"].paths is None
        finally:
            await ws.close()
    finally:
        await mount.vfs.close()
