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

from collections.abc import Sequence
from pathlib import Path

import pytest

from mirage import MountMode, Workspace
from mirage.machine.sync import check_mount_sync
from mirage.machine.sync.validation import (
    activate_sync_driver,
    validate_mounted_sync,
    validate_sync_backings,
    validate_sync_profile,
    validate_sync_storage,
)
from mirage.policy.profile import SessionProfile
from mirage.vfs.ram.ram import RAMVFS
from mirage.vfs.sql import PostgresSqlDriver, SqliteDriver, SqlVFS
from mirage.vfs.sql.types import SqlDialect, SqlRow, SqlStatement, SqlValue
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


def test_sync_validation_rejects_subroots_and_postgres(
    tmp_path: Path,
) -> None:
    with pytest.raises(
        ValueError, match="sync requires SQL storage rooted at '/'"
    ):
        validate_sync_storage("/work", {"path": "work.db", "root": "/sub"})
    validate_sync_storage("/work", {"path": "work.db", "root": "/"})
    validate_sync_storage(
        "/work", {"path": "work.db", "root": {"from": "env", "ref": "ROOT"}}
    )

    subroot = SqlVFS(path=str(tmp_path / "sub.db"), root="/nested")
    try:
        with pytest.raises(
            ValueError, match="sync requires SQL storage rooted at '/'"
        ):
            validate_mounted_sync("/work", subroot)
    finally:
        subroot.accessor.driver.close()

    pg = PostgresSqlDriver("postgresql://127.0.0.1:5432/app")
    with pytest.raises(ValueError, match="sync requires SQLite storage"):
        validate_sync_storage("/work", {"driver": pg})
    with pytest.raises(ValueError, match="sync requires SQLite storage"):
        validate_mounted_sync("/work", SqlVFS(driver=pg))


@pytest.mark.asyncio
async def test_activate_sync_driver_and_validate_backings(
    tmp_path: Path,
) -> None:
    class BaseFakeDriver:
        location = str(tmp_path / "fake.db")
        dialect = SqlDialect.SQLITE
        exclusive = True

        def query(
            self, sql: str, params: Sequence[SqlValue] = ()
        ) -> list[SqlRow]:
            return []

        def batch(self, statements: Sequence[SqlStatement]) -> None:
            return None

        def close(self) -> None:
            return None

    class MissingDialectDriver:
        location = str(tmp_path / "fake.db")
        exclusive = True

        def query(
            self, sql: str, params: Sequence[SqlValue] = ()
        ) -> list[SqlRow]:
            return []

        def batch(self, statements: Sequence[SqlStatement]) -> None:
            return None

        def sync(self) -> None:
            return None

        def close(self) -> None:
            return None

    class AsyncSyncDriver(BaseFakeDriver):
        async def sync(self) -> None:
            return None

    class BadReturnSyncDriver(BaseFakeDriver):
        def sync(self) -> object:
            return "not-none"

    class NonExclusiveDriver(BaseFakeDriver):
        exclusive = False

        def sync(self) -> None:
            return None

    with pytest.raises(ValueError, match="sync requires SQLite storage"):
        await activate_sync_driver("/work", MissingDialectDriver())
    with pytest.raises(ValueError, match="synchronous driver sync\\(\\)"):
        await activate_sync_driver("/work", BaseFakeDriver())
    with pytest.raises(ValueError, match="synchronous driver sync\\(\\)"):
        await activate_sync_driver("/work", AsyncSyncDriver())
    with pytest.raises(
        ValueError, match="driver sync\\(\\) confirmation must return None"
    ):
        await activate_sync_driver("/work", BadReturnSyncDriver())
    with pytest.raises(ValueError, match="exclusive SQLite driver"):
        await activate_sync_driver("/work", NonExclusiveDriver())
    with pytest.raises(ValueError, match="persistent SQL storage"):
        await activate_sync_driver("/work", SqliteDriver())

    plain = SqliteDriver(str(tmp_path / "plain.db"))
    try:
        with pytest.raises(
            RuntimeError, match="requires exclusive owner mode"
        ):
            await activate_sync_driver("/work", plain)
    finally:
        plain.close()

    owner = SqliteDriver(str(tmp_path / "ok.db"), owner=True)
    try:
        assert await activate_sync_driver("/work", owner) is owner
        assert owner.exclusive is True
    finally:
        owner.close()
    with pytest.raises(RuntimeError, match="closed"):
        await activate_sync_driver("/work", owner)

    shared_path = str(tmp_path / "shared.db")
    other_path = str(tmp_path / "other.db")
    shared_vfs = SqlVFS(path=shared_path)
    alias_vfs = SqlVFS(path=shared_path, root="/sub")
    other_vfs = SqlVFS(path=other_path)
    lifecycle = check_mount_sync("lifecycle")
    try:
        validate_sync_backings(
            {"/work": shared_vfs, "/data": other_vfs},
            {"/work": lifecycle},
        )
        with pytest.raises(
            ValueError, match="share a synced SQL database backing"
        ):
            validate_sync_backings(
                {"/a": shared_vfs, "/b": alias_vfs},
                {"/a": lifecycle, "/b": lifecycle},
            )
        with pytest.raises(
            ValueError,
            match="shares a SQL database backing with synced mount '/work'",
        ):
            validate_sync_backings(
                {"/work": shared_vfs, "/alias": alias_vfs},
                {"/work": lifecycle},
            )

        # A wrapper exposing the same location without backing_id still collides.
        class ForwardingWrapper(BaseFakeDriver):
            location = shared_vfs.accessor.driver.location

        with pytest.raises(
            ValueError,
            match="shares a SQL database backing with synced mount '/work'",
        ):
            validate_sync_backings(
                {
                    "/work": shared_vfs,
                    "/wrapper": SqlVFS(driver=ForwardingWrapper()),
                },
                {"/work": lifecycle},
            )

        # Distinct databases with different backing_ids sharing one location pass.
        class DistinctBackingDriver(BaseFakeDriver):
            location = shared_vfs.accessor.driver.location
            backing_id = "inode:999:999"

        validate_sync_backings(
            {
                "/work": shared_vfs,
                "/other": SqlVFS(driver=DistinctBackingDriver()),
            },
            {"/work": lifecycle, "/other": lifecycle},
        )
    finally:
        await shared_vfs.close()
        await alias_vfs.close()
        await other_vfs.close()
