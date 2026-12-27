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


import asyncio
from unittest.mock import AsyncMock

import pytest

from mirage.resources.errors import ResourceError
from mirage.resources.memory import MemoryRecords, MemorySealer
from mirage.resources.store import RecordResourceStore
from mirage.resources.types import EntryInput, Fields, Policy, TemplateInput

DATASET = EntryInput(
    "hf_datasets", "hf_datasets", {"repo_id": "x"}, {"token": "t1"}
)


class SlowRecords(MemoryRecords):
    def __init__(self) -> None:
        super().__init__()
        self.started = asyncio.Event()

    async def write(self, folder: str, name: str, record: Fields) -> None:
        self.started.set()
        await asyncio.sleep(0.05)
        await super().write(folder, name, record)


class SlowSealer(MemorySealer):
    def __init__(self) -> None:
        super().__init__()
        self.started = asyncio.Event()

    async def wipe(self, kind: str, name: str) -> None:
        self.started.set()
        await asyncio.sleep(0.05)
        await super().wipe(kind, name)


class FailingRecords(MemoryRecords):
    def __init__(self) -> None:
        super().__init__()
        self.fail = False

    async def write(self, folder: str, name: str, record: Fields) -> None:
        if self.fail:
            raise OSError("disk full")
        await super().write(folder, name, record)


@pytest.mark.asyncio
async def test_a_put_keeps_drops_and_replaces_sealed_fields():
    store = RecordResourceStore("t", MemoryRecords(), MemorySealer())
    await store.create_entry("vfs", DATASET)
    kept = await store.update_entry(
        "vfs", EntryInput("hf_datasets", "hf_datasets", {})
    )
    assert kept.sealed == ["token"]
    pointer = {"token": {"from": "aws", "ref": "r", "key": "k"}}
    moved = await store.update_entry(
        "vfs", EntryInput("hf_datasets", "hf_datasets", pointer)
    )
    assert moved.sealed == []
    await store.update_entry(
        "vfs",
        EntryInput(
            "hf_datasets", "hf_datasets", {}, {"token": "t2", "k": "v"}
        ),
    )
    dropped = await store.update_entry(
        "vfs", EntryInput("hf_datasets", "hf_datasets", {}, {"k": None})
    )
    assert dropped.sealed == ["token"]
    assert (await store.reveal_entry("vfs", "hf_datasets")).sealed == {
        "token": "t2"
    }


@pytest.mark.asyncio
async def test_policy_endpoints_never_read_the_sealer(monkeypatch):
    records = MemoryRecords()
    sealer = MemorySealer()
    store = RecordResourceStore("t", records, sealer)
    fields = {
        "spec": "https://service.example/spec",
        "base_url": "https://service.example",
    }
    await store.create_entry(
        "connection",
        EntryInput("orders", "openapi", fields, {"token": "hidden"}),
    )
    monkeypatch.setattr(sealer, "read", None)
    assert await store.connection_target("orders") == {
        "type": "openapi",
        **fields,
    }
    await records.write(
        "connection",
        "bad",
        {"type": "mcp", "fields": {"url": "http://unsafe"}},
    )
    with pytest.raises(ResourceError, match="HTTPS"):
        await store.connection_target("bad")


@pytest.mark.asyncio
async def test_store_guards_connection_credentials_even_without_http():
    records, sealer = MemoryRecords(), MemorySealer()
    store = RecordResourceStore("t", records, sealer)
    fields = {"url": "https://mcp.example.com"}
    sealed = {"token": "secret-x"}
    with pytest.raises(ResourceError, match="sealed connection fields"):
        await store.create_entry(
            "connection", EntryInput("work", "mcp", {**fields, **sealed})
        )
    await store.create_entry(
        "connection", EntryInput("work", "mcp", fields, sealed)
    )
    with pytest.raises(ResourceError, match="already exists"):
        await store.create_entry("store", EntryInput("work", "vault", {}))
    for edit in [
        EntryInput("work", "github", {}),
        EntryInput("work", "mcp", {"url": "https://elsewhere.example.com"}),
        EntryInput("work", "mcp", fields, {"token": None}),
    ]:
        with pytest.raises(ResourceError):
            await store.update_entry("connection", edit)
    assert await sealer.read("connection", "work") == sealed
    await store.delete_entry("connection", "work")
    assert await sealer.read("connection", "work") == {}
    await records.write(
        "connection", "work", {"type": "github", "fields": sealed}
    )
    with pytest.raises(ResourceError, match="sealed connection fields"):
        await store.list_entries("connection")


@pytest.mark.asyncio
async def test_failed_delete_allows_repair_without_revealing_a_broken_app(
    monkeypatch,
):
    records = MemoryRecords()
    store = RecordResourceStore("t", records, MemorySealer())
    fields: Fields = {"app.app_id": 7, "app.installation_id": 42}
    await store.create_entry(
        "connection",
        EntryInput("work", "github", fields, {"app.private_key": "old"}),
    )
    monkeypatch.setattr(
        records, "remove", AsyncMock(side_effect=OSError("disk error"))
    )
    with pytest.raises(OSError, match="disk error"):
        await store.delete_entry("connection", "work")
    current = await store.get_entry("connection", "work")
    assert current.fields == fields
    assert current.sealed == []
    with pytest.raises(ResourceError, match="GitHub App credentials"):
        await store.reveal_entry("connection", "work")
    with pytest.raises(ResourceError, match="GitHub App credentials"):
        await store.update_entry(
            "connection", EntryInput("work", "github", fields)
        )
    sealed: Fields = {"app.private_key": "new"}
    repair = EntryInput(
        "work", "github", fields, sealed, expected_revision=current.revision
    )
    await store.update_entry("connection", repair)
    with pytest.raises(ResourceError, match="changed during update"):
        await store.update_entry("connection", repair)
    assert (await store.reveal_entry("connection", "work")).sealed == sealed


@pytest.mark.asyncio
async def test_a_deleted_entry_comes_back_without_its_secret():
    store = RecordResourceStore("t", MemoryRecords(), MemorySealer())
    await store.create_entry("vfs", DATASET)
    await store.delete_entry("vfs", "hf_datasets")
    with pytest.raises(ResourceError) as gone:
        await store.reveal_entry("vfs", "hf_datasets")
    assert gone.value.code == "not_found"
    again = await store.create_entry(
        "vfs", EntryInput("hf_datasets", "hf_datasets", {})
    )
    assert again.sealed == []


@pytest.mark.asyncio
async def test_a_failed_record_write_keeps_the_old_secret():
    records = FailingRecords()
    store = RecordResourceStore("t", records, MemorySealer())
    await store.create_entry("vfs", DATASET)
    records.fail = True
    with pytest.raises(OSError):
        await store.update_entry(
            "vfs",
            EntryInput(
                "hf_datasets", "hf_datasets", {"token": {"from": "aws"}}
            ),
        )
    assert (await store.reveal_entry("vfs", "hf_datasets")).sealed == {
        "token": "t1"
    }


@pytest.mark.asyncio
async def test_an_entry_name_is_one_across_kinds():
    store = RecordResourceStore("t", MemoryRecords(), MemorySealer())
    await store.create_entry("vfs", DATASET)
    with pytest.raises(ResourceError) as taken:
        await store.create_entry("tool", EntryInput("hf_datasets", "gh", {}))
    assert taken.value.code == "conflict"


@pytest.mark.asyncio
async def test_a_create_refuses_a_taken_name_and_an_update_a_missing_one():
    store = RecordResourceStore("t", MemoryRecords(), MemorySealer())
    await store.create_entry("vfs", DATASET)
    await store.create_policy(Policy(name="guard.py", source="pass"))
    for create in (
        store.create_entry("vfs", DATASET),
        store.create_policy(Policy(name="guard.py", source="x")),
    ):
        with pytest.raises(ResourceError) as taken:
            await create
        assert taken.value.code == "conflict"
    for update in (
        store.update_entry("vfs", EntryInput("nope", "hf_datasets", {})),
        store.update_policy(Policy(name="nope.py", source="x")),
    ):
        with pytest.raises(ResourceError) as missing:
            await update
        assert missing.value.code == "not_found"
    assert (await store.get_policy("guard.py")).source == "pass"


@pytest.mark.asyncio
async def test_an_entry_a_template_names_is_deleted_and_the_template_kept():
    store = RecordResourceStore("t", MemoryRecords(), MemorySealer())
    await store.create_entry("vfs", DATASET)
    ref = {"token": {"from": "strukto", "ref": "hf_datasets", "key": "token"}}
    config = {"mounts": {"/data": {"vfs": "hf_datasets", "config": ref}}}
    await store.create_template(TemplateInput(name="agent", config=config))
    await store.delete_entry("vfs", "hf_datasets")
    assert await store.list_entries("vfs") == []
    assert (await store.get_template("agent")).config == config


@pytest.mark.parametrize("name", ["../x", "Upper", "", "a" * 64])
@pytest.mark.asyncio
async def test_every_call_refuses_a_name_outside_the_rule(name):
    store = RecordResourceStore("t", MemoryRecords(), MemorySealer())
    for call in (
        store.get_entry("vfs", name),
        store.delete_entry("vfs", name),
        store.delete_policy(name),
        store.delete_template(name),
    ):
        with pytest.raises(ResourceError) as refused:
            await call
        assert refused.value.code == "invalid"


@pytest.mark.asyncio
async def test_a_cancelled_put_saves_record_and_secret_together():
    records = SlowRecords()
    store = RecordResourceStore("t", records, MemorySealer())
    put = asyncio.ensure_future(store.create_entry("vfs", DATASET))
    await records.started.wait()
    put.cancel()
    with pytest.raises(asyncio.CancelledError):
        await put
    saved = await store.reveal_entry("vfs", "hf_datasets")
    assert (saved.fields, saved.sealed) == ({"repo_id": "x"}, {"token": "t1"})


@pytest.mark.asyncio
async def test_a_cancelled_delete_removes_record_and_secret_together():
    sealer = SlowSealer()
    store = RecordResourceStore("t", MemoryRecords(), sealer)
    await store.create_entry("vfs", DATASET)
    delete = asyncio.ensure_future(store.delete_entry("vfs", "hf_datasets"))
    await sealer.started.wait()
    delete.cancel()
    with pytest.raises(asyncio.CancelledError):
        await delete
    assert await store.list_entries("vfs") == []


@pytest.mark.asyncio
async def test_two_creates_of_one_template_save_one():
    store = RecordResourceStore("t", MemoryRecords(), MemorySealer())
    results = await asyncio.gather(
        store.create_template(TemplateInput(name="t", config={"a": 1})),
        store.create_template(TemplateInput(name="t", config={"a": 2})),
        return_exceptions=True,
    )
    refused = [r for r in results if isinstance(r, ResourceError)]
    assert [r.code for r in refused] == ["conflict"]
    assert (await store.get_template("t")).config == {"a": 1}
