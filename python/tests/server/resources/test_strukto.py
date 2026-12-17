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

from unittest.mock import AsyncMock

import pytest

from mirage.resources.errors import ResourceError
from mirage.resources.memory import (
    MemoryRecords,
    MemorySealer,
    memory_resource_store,
)
from mirage.resources.store import RecordResourceStore
from mirage.resources.types import EntryInput
from mirage.secrets.config import SecretRef
from mirage.server.resources.files import files_resource_store
from mirage.server.resources.strukto import (
    open_connections,
    open_entries,
    with_entries,
)


@pytest.mark.asyncio
async def test_a_plain_field_keeps_its_type_and_a_sealed_one_is_read():
    store = memory_resource_store()
    await store.create_entry(
        "vfs",
        EntryInput(
            name="db",
            type="postgres",
            fields={"schemas": ["public", "analytics"]},
            sealed={"password": "pw"},
        ),
    )
    schemas = {"from": "strukto", "ref": "db", "key": "schemas"}
    password = {"from": "strukto", "ref": "db", "key": "password"}
    written = {
        "mounts": {
            "/db": {
                "vfs": "postgres",
                "config": {"schemas": schemas, "password": password},
            }
        }
    }
    config = await with_entries(store, written, ["db"])
    mount = config.mounts["/db"].config
    assert mount["schemas"] == ["public", "analytics"]
    assert SecretRef.model_validate(mount["password"]).key == "password"
    assert config.secrets is not None
    opened = {"schemas": '["public","analytics"]', "password": "pw"}
    assert config.secrets["strukto"].config == {"entries": {"db": opened}}


@pytest.mark.asyncio
async def test_live_tools_only_resolve_exact_saved_names(tmp_path):
    store = files_resource_store(tmp_path)
    await store.create_entry(
        "tool",
        EntryInput(
            name="wiki",
            type="mcp",
            fields={"url": "https://example.org/mcp"},
            sealed={},
        ),
    )
    ref = {"from": "strukto", "key": "url", "ref": "wiki"}
    written = {"tools": {"docs": {"source": {"mcp": ref}}}}
    inlined, _ = await open_entries(store, written, ["wiki"])
    assert (
        inlined["tools"]["docs"]["source"]["mcp"] == "https://example.org/mcp"
    )
    ref["ref"] = "./wiki"
    with pytest.raises(ResourceError, match="is not saved"):
        await open_entries(store, written, [ref["ref"]])


@pytest.mark.asyncio
async def test_saved_tool_lookup_only_opens_its_own_credentials(monkeypatch):
    records, sealer = MemoryRecords(), MemorySealer()
    store = RecordResourceStore("t", records, sealer)
    await store.create_entry(
        "tool", EntryInput("release", "gh", {}, {"token": "tool-secret"})
    )
    await store.create_entry(
        "connection",
        EntryInput("work", "github", {}, {"token": "account-secret"}),
    )
    await store.create_entry(
        "vfs", EntryInput("repo", "github", {}, {"token": "repo-secret"})
    )
    read = AsyncMock(wraps=sealer.read)
    monkeypatch.setattr(sealer, "read", read)
    _, sources = await open_entries(store, {}, ["release"])
    assert sources["strukto"].config["entries"] == {
        "release": {"token": "tool-secret"}
    }
    with pytest.raises(ResourceError, match="is not saved"):
        await open_entries(store, {}, ["work"])
    with pytest.raises(ResourceError, match="unknown connection"):
        await open_connections(store, ["release"], {})
    read.assert_awaited_once_with("tool", "release")


@pytest.mark.asyncio
async def test_only_the_requested_record_can_block_a_field_lookup():
    records = MemoryRecords()
    store = RecordResourceStore("t", records, MemorySealer())
    await records.write("vfs", "bad", {"type": "github"})
    await store.create_entry("tool", EntryInput("valid", "gh", {}))
    await open_entries(store, {}, ["valid"])
    with pytest.raises(ResourceError, match="has no fields"):
        await open_entries(store, {}, ["bad"])
