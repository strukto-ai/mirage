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

from mirage import MountMode, Workspace
from mirage.machine.sync import check_mount_sync
from mirage.machine.sync.validation import validate_sync_profile
from mirage.policy.profile import SessionProfile
from mirage.vfs.ram.ram import RAMVFS
from mirage.vfs.sql import SqlVFS
from mirage.workspace.mount.spec import Mount
from mirage.workspace.snapshot.state import to_state_dict


@pytest.mark.parametrize(
    ("kind", "path", "mode", "blocked"),
    [
        ("mounts", "/", "read", False),
        ("mounts", "/work/child", "write", False),
        ("mounts", "/other[1]", "read", False),
        ("mounts", "/work/", "read", True),
        ("mounts", "/work", "exec", False),
        ("show", "/", "read", True),
        ("show", "/work/child", "write", True),
        ("show", "/work-sibling", "read", False),
        ("show", "/work", "exec", False),
    ],
)
def test_sync_profile_respects_mode_cap_scope(kind, path, mode, blocked):
    doc = {path: mode}
    profile = SessionProfile.model_validate(
        {"mounts": doc} if kind == "mounts" else {"paths": {"show": doc}}
    )
    if blocked:
        with pytest.raises(
            ValueError, match="mode cap is incompatible with synced mount"
        ):
            validate_sync_profile("cap", profile, ["/work"])
    else:
        validate_sync_profile("cap", profile, ["/work"])


@pytest.mark.asyncio
async def test_workspace_constructor_and_profile_update_validate_sync(
    tmp_path,
):
    sync = "never"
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


@pytest.mark.asyncio
async def test_add_mount_rejects_nested_mounts_by_canonical_prefix(tmp_path):
    ws = Workspace(
        {
            "/work/nested": Mount(
                SqlVFS(path=str(tmp_path / "work.db")), sync="never"
            )
        }
    )
    try:
        for prefix in ("/work", "/work//nested/child"):
            with pytest.raises(ValueError, match="overlaps synced mount"):
                ws.add_mount(prefix, RAMVFS())
        ws.add_mount("/work/nested-sibling", RAMVFS())
        assert ws.mount("/work/nested-sibling").sync is None
    finally:
        await ws.close()


@pytest.mark.asyncio
@pytest.mark.parametrize("mode", ["lifecycle", "command", "never"])
async def test_public_snapshot_restore_requires_persistent_sql_override(
    tmp_path, mode
):
    src = Workspace(
        {"/work": Mount(SqlVFS(path=str(tmp_path / "source.db")), sync=mode)},
        mode=MountMode.WRITE,
    )
    try:
        assert (await src.shell("printf data > /work/file")).exit_code == 0
        state = await to_state_dict(src)
    finally:
        await src.close()

    with pytest.raises(ValueError, match="mounts= must include overrides"):
        await Workspace.from_state(state)
    with pytest.raises(
        ValueError, match="sync requires persistent SQL storage"
    ):
        await Workspace.from_state(state, mounts={"/work": SqlVFS()})

    vfs = SqlVFS(path=str(tmp_path / "restore.db"))
    override = Mount(vfs, sync=mode) if mode == "command" else vfs
    restored = await Workspace.from_state(state, mounts={"/work": override})
    try:
        assert restored.mount("/work").sync == check_mount_sync(mode)
        result = await restored.shell("cat /work/file")
        assert await result.stdout_str() == "data"
    finally:
        await restored.close()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("saved", "asked"),
    [
        (None, "command"),
        ("lifecycle", "command"),
        (
            {"mode": "command", "ignore": ["one", "two"]},
            {"mode": "command", "ignore": ["two", "one"]},
        ),
        (
            {"mode": "command", "include": ["one"]},
            {"mode": "command", "include": ["one", "two"]},
        ),
    ],
)
async def test_public_snapshot_restore_refuses_conflicting_sync(
    tmp_path, saved, asked
):
    src = Workspace(
        {"/work": Mount(SqlVFS(path=str(tmp_path / "source.db")), sync=saved)}
    )
    try:
        state = await to_state_dict(src)
    finally:
        await src.close()

    vfs = SqlVFS(path=str(tmp_path / "restore.db"))
    try:
        with pytest.raises(
            ValueError,
            match="override sync settings differ from the saved snapshot",
        ):
            await Workspace.from_state(
                state, mounts={"/work": Mount(vfs, sync=asked)}
            )
    finally:
        await vfs.close()
