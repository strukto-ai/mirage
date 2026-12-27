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

import pytest

from mirage.commands.builtin.general import COMMANDS as GENERAL_COMMANDS
from mirage.commands.builtin.generic_bind.factory import GENERIC_COMMANDS
from mirage.observe.observer import Observer
from mirage.vfs.history import HistoryViewVFS
from mirage.vfs.registry import REGISTRY, build_vfs
from mirage.workspace.mount.registry import MountRegistry
from tests.fixtures.vfs_io import DISPATCH_OPS, served

FIXTURE = Path(__file__).parents[3] / "integ/fixtures/vfs/operations.json"
CASES = [
    (name, config, set(group["ops"]))
    for group in json.loads(FIXTURE.read_text())
    for name, config in group["mounts"].items()
]


def test_inventory_matches_the_registry():
    assert sorted(name for name, _, _ in CASES) == sorted(REGISTRY)


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "name,config,expected", CASES, ids=[name for name, _, _ in CASES]
)
async def test_registered_mount(name, config, expected):
    vfs = build_vfs(name, config)
    try:
        assert type(vfs).name == vfs.name == name
        mount = MountRegistry().mount("/data/", vfs)
        assert {op for op in DISPATCH_OPS if mount.answers(op)} == expected
        assert mount.commands() == {
            cmd.name: [] for cmd in (*GENERIC_COMMANDS, *GENERAL_COMMANDS)
        }
    finally:
        await vfs.close()


def test_history_serves_reads_only():
    assert served(HistoryViewVFS(Observer())) == {"read", "readdir", "stat"}
