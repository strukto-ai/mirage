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

from mirage.workspace.mount.namespace.disk import DiskNamespaceStore
from mirage.workspace.mount.namespace.namespace import Namespace
from mirage.workspace.record.disk import DiskRecordClient


@pytest.mark.asyncio
async def test_nodes_roundtrip_with_quoted_paths(tmp_path):
    store = DiskNamespaceStore(str(tmp_path))
    await store.set("/link.txt", {"target": "/m/a.txt"})
    await store.set("/sub/deep.txt", {"mtime": 123})
    entries = await store.load()
    assert entries["/link.txt"] == {"target": "/m/a.txt"}
    assert entries["/sub/deep.txt"] == {"mtime": 123}
    assert (tmp_path / "namespace.json").is_file()
    await store.close()


@pytest.mark.asyncio
async def test_delete_and_replace_all(tmp_path):
    store = DiskNamespaceStore(str(tmp_path))
    await store.set("/a", {"mode": 1})
    await store.set("/b", {"mode": 2})
    await store.delete(["/a", "/missing"])
    assert set(await store.load()) == {"/b"}
    await store.replace_all({"/c": {"mode": 3}})
    assert set(await store.load()) == {"/c"}
    await store.close()


@pytest.mark.asyncio
async def test_clear_empties_the_table(tmp_path):
    store = DiskNamespaceStore(str(tmp_path))
    await store.set("/a", {"mode": 1})
    await store.clear()
    assert await store.load() == {}
    await store.close()


@pytest.mark.asyncio
async def test_cas_set_checks_the_record_generation(tmp_path):
    store = DiskNamespaceStore(str(tmp_path))
    await store.set("/legacy", {"mode": 1})
    assert await store.cas_set("/legacy", {"mode": 2, "generation": 1}, 0)
    assert not await store.cas_set("/legacy", {"mode": 3, "generation": 1}, 0)
    assert await store.cas_set("/legacy", {"mode": 3, "generation": 2}, 1)
    assert (await store.load())["/legacy"] == {"mode": 3, "generation": 2}
    assert not list(tmp_path.glob("*.lock"))
    await store.close()


@pytest.mark.asyncio
async def test_rename_under_writes_destinations_under_one_lock(
    tmp_path, registry
):
    store = DiskNamespaceStore(str(tmp_path))
    namespace = Namespace(registry, store=store)
    await namespace.symlink("/data/old/a", "/a", 1.0)
    await namespace.symlink("/data/old/b", "/b", 1.0)
    with (
        patch.object(
            DiskRecordClient,
            "lock",
            autospec=True,
            side_effect=DiskRecordClient.lock,
        ) as lock,
        patch.object(
            DiskRecordClient,
            "put",
            autospec=True,
            side_effect=DiskRecordClient.put,
        ) as put,
    ):
        assert await namespace.rename_under("/data/old", "/data/new") == 2
    assert lock.await_count == 2
    assert [set(call.args[2]["nodes"]) for call in put.await_args_list] == [
        {"/data/old/a", "/data/old/b", "/data/new/a", "/data/new/b"},
        {"/data/new/a", "/data/new/b"},
    ]
    assert set(await store.load()) == {"/data/new/a", "/data/new/b"}
    await store.close()
