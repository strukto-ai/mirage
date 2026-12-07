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

from typing import Any

import pytest

from mirage import Workspace
from mirage.config import load_config, resolve_secrets
from mirage.machine.sync import (
    MountSyncConfig,
    check_mount_sync,
)
from mirage.vfs.ram.ram import RAMVFS
from mirage.vfs.sql import SqliteDriver, SqlVFS
from mirage.workspace.mount.spec import Mount


def _synced_mount(
    config: dict[str, Any] | None = None,
) -> dict[str, Any]:
    return {
        "vfs": "sql",
        "config": {"path": "workspace.db"} if config is None else config,
        "sync": "lifecycle",
    }


@pytest.mark.parametrize("mode", ["lifecycle", "command"])
def test_mount_sync_normalizes_shorthand_and_mapping(mode):
    assert check_mount_sync(mode) == MountSyncConfig(
        mode=mode, ignore=(), include=()
    )
    assert check_mount_sync(
        {
            "mode": mode,
            "ignore": ["data/raw/**", "*.safetensors"],
            "include": ["vendor/node_modules/**"],
        }
    ) == MountSyncConfig(
        mode=mode,
        ignore=("data/raw/**", "*.safetensors"),
        include=("vendor/node_modules/**",),
    )


@pytest.mark.parametrize(
    ("sync", "error"),
    [
        (None, "mode string or mapping"),
        (False, "use sync: never"),
        ({"mode": "never", "ignore": []}, "never does not accept"),
        ({"mode": "never", "include": []}, "never does not accept"),
        (True, "mode string or mapping"),
        ([], "mode string or mapping"),
        ({}, r"sync\.mode"),
        ("live", r"sync\.mode"),
        ({"mode": None}, r"sync\.mode"),
        ({"mode": "lifecycle", "ignored": []}, "unknown keys"),
        ({"mode": "lifecycle", "ignore": [1]}, r"sync\.ignore"),
        ({"mode": "lifecycle", "ignore": None}, r"sync\.ignore"),
        ({"mode": "command", "include": "vendor/**"}, r"sync\.include"),
        ({"mode": "command", "include": ["!vendor/**"]}, r"must not start"),
    ],
)
def test_config_refuses_invalid_sync(sync, error):
    mount = {**_synced_mount(), "sync": sync}
    with pytest.raises(ValueError, match=error):
        load_config({"mounts": {"/workspace": mount}})


def test_to_workspace_kwargs_keeps_sync_metadata():
    loaded = load_config(
        {
            "mounts": {
                "/workspace": {
                    **_synced_mount(),
                    "sync": {"mode": "command", "include": ["vendor/**"]},
                },
                "/tmp": {"vfs": "ram"},
            }
        }
    )
    mounts = loaded.to_workspace_kwargs()["mounts"]
    assert mounts["/workspace"].sync == MountSyncConfig(
        mode="command", ignore=(), include=("vendor/**",)
    )
    assert mounts["/tmp"].sync is None
    assert "sync" not in loaded.model_dump(mode="json")["mounts"]["/tmp"]


@pytest.mark.parametrize("vfs", ["ram", "s3", "gdrive", "machine"])
def test_config_refuses_sync_on_non_sql_mount(vfs):
    with pytest.raises(ValueError, match="sync requires vfs: sql"):
        load_config(
            {"mounts": {"/workspace": {"vfs": vfs, "sync": "command"}}}
        )


@pytest.mark.parametrize(
    "config",
    [
        {"path": None},
        {"path": False},
        {"path": ""},
        {"path": ":memory:"},
        {"path": "file::memory:?cache=shared"},
        {"path": "file:memdb?mode=memory&cache=shared"},
        {"driver": SqliteDriver()},
    ],
)
def test_config_refuses_in_memory_sqlite(config):
    with pytest.raises(
        ValueError, match="sync requires persistent SQL storage"
    ):
        load_config({"mounts": {"/workspace": _synced_mount(config)}})


def test_config_accepts_file_backed_sqlite_driver():
    cfg = load_config(
        {
            "mounts": {
                "/workspace": _synced_mount(
                    {"driver": SqliteDriver("tree.db")}
                )
            }
        }
    )
    assert (
        cfg.to_workspace_kwargs()["mounts"]["/workspace"].sync.mode
        == "lifecycle"
    )


@pytest.mark.asyncio
async def test_config_checks_sqlite_path_after_secret_resolution(monkeypatch):
    monkeypatch.setenv("SYNC_SQLITE_PATH", ":memory:")
    cfg = load_config(
        {
            "mounts": {
                "/workspace": _synced_mount(
                    {"path": {"from": "env", "key": "SYNC_SQLITE_PATH"}}
                )
            }
        }
    )
    cfg = await resolve_secrets(cfg)
    with pytest.raises(
        ValueError, match="sync requires persistent SQL storage"
    ):
        cfg.to_workspace_kwargs()


@pytest.mark.parametrize(
    ("first", "second"),
    [
        ("/workspace/", "workspace"),
        ("workspace", "/workspace/sub/"),
        ("/", "/tmp"),
    ],
)
def test_config_refuses_overlapping_synced_prefixes(first, second):
    with pytest.raises(ValueError, match="synced mounts .* overlap"):
        load_config(
            {"mounts": {first: _synced_mount(), second: _synced_mount()}}
        )


def test_config_accepts_disjoint_sync_and_live_mounts_with_both():
    loaded = load_config(
        {
            "machines": {"box": {"provider": "ssh", "mount_type": "both"}},
            "mounts": {
                "/": "@box",
                "/workspace": _synced_mount(),
                "/workspace2": _synced_mount(),
                "/data": {"vfs": "s3"},
                "/gdrive": {"vfs": "gdrive"},
            },
            "profiles": {
                "operator": {
                    "paths": {
                        "hide": ["/data/raw"],
                        "show": ["/workspace/shared"],
                    },
                    "mounts": {
                        "/data": {"mode": "r", "paths": {"hide": ["*.pem"]}}
                    },
                    "policy": {
                        "pre_command": [{"script": "guard.py"}],
                        "pre_vfs": [],
                    },
                },
            },
        }
    )
    assert loaded.mounts["/workspace"].sync.mode == "lifecycle"
    assert loaded.mounts["/data"].sync is None
    assert loaded.machines["box"]["mount_type"] == "both"


def test_config_refuses_own_with_synced_mount():
    with pytest.raises(ValueError, match="mount_type own is incompatible"):
        load_config(
            {
                "machines": {"box": {"provider": "ssh", "mount_type": "own"}},
                "mounts": {"/workspace": _synced_mount()},
            }
        )
    loaded = load_config(
        {
            "machines": {"box": {"provider": "ssh", "mount_type": "own"}},
            "mounts": {"/workspace": {"vfs": "ram"}},
        }
    )
    assert loaded.machines["box"]["mount_type"] == "own"


@pytest.mark.asyncio
async def test_config_checks_mount_type_after_secret_resolution(monkeypatch):
    monkeypatch.setenv("SYNC_MOUNT_TYPE", "own")
    cfg = load_config(
        {
            "machines": {
                "box": {
                    "provider": "ssh",
                    "mount_type": {"from": "env", "key": "SYNC_MOUNT_TYPE"},
                }
            },
            "mounts": {"/workspace": _synced_mount()},
        }
    )
    cfg = await resolve_secrets(cfg)
    with pytest.raises(ValueError, match="mount_type own is incompatible"):
        cfg.to_workspace_kwargs()


@pytest.mark.parametrize(
    ("profile", "refusal"),
    [
        ({"mounts": {"workspace/": "r"}}, "mode cap"),
        ({"mounts": {"/workspace": {"paths": {"hide": ["*.pem"]}}}}, "hide"),
        ({"paths": {"hide": ["/workspace/private"]}}, "hide"),
        ({"paths": {"hide": ["/workspace/private/**"]}}, "hide"),
        ({"paths": {"hide": ["*.pem"]}}, "hide"),
        ({"paths": {"show": {"/workspace/public": "r"}}}, "mode cap"),
        ({"policy": {"pre_vfs": [{"script": "guard.py"}]}}, "pre_vfs"),
        ({"policy": {"post_vfs": [{"script": "guard.py"}]}}, "post_vfs"),
    ],
)
def test_config_refuses_profile_restrictions_on_synced_mount(profile, refusal):
    with pytest.raises(ValueError, match=rf"profile 'guarded': {refusal}"):
        load_config(
            {
                "mounts": {"/workspace": _synced_mount()},
                "profiles": {"guarded": profile},
            }
        )


def test_omitted_sql_storage_is_validated_after_assembly():
    cfg = load_config({"mounts": {"/work": {"vfs": "sql", "sync": "command"}}})
    with pytest.raises(
        ValueError, match="sync requires persistent SQL storage"
    ):
        cfg.to_workspace_kwargs()


@pytest.mark.parametrize("mount_type", ["mirage", "both", "ssh", "own", None])
def test_config_never_requires_mirage_fuse(mount_type):
    source = {
        "mounts": {
            "/": "@e2b",
            "/work": {**_synced_mount(), "sync": {"mode": "never"}},
        },
        "machines": {"e2b": {"provider": "e2b", "mount_type": mount_type}},
    }
    if mount_type in ("mirage", "both"):
        cfg = load_config(source)
        assert cfg.mounts["/work"].sync == check_mount_sync("never")
        assert (
            load_config(cfg.model_dump(mode="json")).mounts["/work"].sync
            == cfg.mounts["/work"].sync
        )
    else:
        with pytest.raises(
            ValueError, match="sync: never requires mount_type mirage or both"
        ):
            load_config(source)


@pytest.mark.parametrize("prefix", ["/work/child", "work//child", "/parent"])
@pytest.mark.parametrize("native", [False, True])
def test_refuses_live_mounts_nested_around_sync(prefix, native):
    root = "/parent/work" if prefix == "/parent" else "/work"
    mounts = {
        root: _synced_mount(),
        prefix: "@e2b" if native else {"vfs": "ram"},
    }
    with pytest.raises(
        ValueError, match="live mount .* overlaps synced mount"
    ):
        load_config(
            {"mounts": mounts, "machines": {"e2b": {"provider": "e2b"}}}
        )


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
