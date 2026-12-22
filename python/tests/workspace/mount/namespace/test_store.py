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
import json
import os
import sys
from collections.abc import Iterable
from unittest.mock import patch

import pytest
import pytest_asyncio
from fakeredis import FakeAsyncRedis

from mirage.vfs.s3.config import S3Config
from mirage.workspace.mount.namespace.namespace import Namespace
from mirage.workspace.mount.namespace.redis import RedisNamespaceStore
from mirage.workspace.mount.namespace.store import RecordNamespaceStore
from mirage.workspace.record.disk import DiskRecordClient
from mirage.workspace.record.s3 import S3RecordClient
from mirage.workspace.record.types import RecordFields
from tests.workspace.s3_fake import FakeConditionalS3Client, patch_record_s3

BUCKET = "state-bucket"

S3_PREFIX = "mirage/ws1/sessions/"

CHILD_SCRIPT = """
import asyncio
import sys

from mirage.workspace.mount.namespace.store import RecordNamespaceStore
from mirage.workspace.record.disk import DiskRecordClient


async def main(root, worker):
    store = RecordNamespaceStore(DiskRecordClient(root, "sessions/"))
    for _ in range(5):
        for _ in range(500):
            record = (await store.load()).get("hot", {
                "session_id": "hot",
                "env": {},
            })
            env = dict(record.get("env", {}))
            env[worker] = str(int(env.get(worker, "0")) + 1)
            expected = int(record.get("generation", 0))
            fields = dict(record)
            fields["env"] = env
            fields["generation"] = expected + 1
            if await store.cas_set("hot", fields, expected):
                break
            await asyncio.sleep(0.001)
        else:
            raise SystemExit(2)
    await store.close()


asyncio.run(main(sys.argv[1], sys.argv[2]))
"""


def _s3_config() -> S3Config:
    return S3Config(
        bucket=BUCKET,
        region="us-east-1",
        aws_access_key_id="fake",
        aws_secret_access_key="fake",
    )


def _disk_store(root) -> RecordNamespaceStore:
    return RecordNamespaceStore(DiskRecordClient(str(root), "sessions/"))


@pytest_asyncio.fixture(params=["disk", "s3"])
async def store(request, tmp_path):
    if request.param == "disk":
        s = _disk_store(tmp_path)
        yield s
        await s.close()
        return
    with patch_record_s3(FakeConditionalS3Client()):
        s = RecordNamespaceStore(S3RecordClient(_s3_config(), S3_PREFIX))
        yield s
        await s.close()


async def cas_increment(
    store: RecordNamespaceStore, worker: str, rounds: int
) -> None:
    """Read-modify-CAS one counter, retrying until each round lands."""
    for _ in range(rounds):
        for _ in range(200):
            record = (await store.load()).get(
                "hot", {"session_id": "hot", "env": {}}
            )
            env = dict(record.get("env", {}))
            env[worker] = str(int(env.get(worker, "0")) + 1)
            expected = int(record.get("generation", 0))
            fields = dict(record)
            fields["env"] = env
            fields["generation"] = expected + 1
            if await store.cas_set("hot", fields, expected):
                break
            await asyncio.sleep(0)
        else:
            raise AssertionError("cas retry budget exhausted")


@pytest.mark.asyncio
async def test_set_load_roundtrip(store):
    await store.set("s1", {"session_id": "s1", "cwd": "/a", "env": {}})
    await store.set(
        "s2",
        {
            "session_id": "s2",
            "cwd": "/",
            "env": {"K": "v"},
            "mount_modes": {"/data": "read"},
        },
    )
    entries = await store.load()
    assert entries["s1"]["cwd"] == "/a"
    assert entries["s2"]["mount_modes"] == {"/data": "read"}


@pytest.mark.asyncio
async def test_delete_and_replace_all(store):
    await store.set("a", {"session_id": "a"})
    await store.set("b", {"session_id": "b"})
    await store.delete(["a", "missing"])
    assert set(await store.load()) == {"b"}
    await store.replace_all({"c": {"session_id": "c"}})
    assert set(await store.load()) == {"c"}
    await store.clear()
    assert await store.load() == {}


class MinimalRecordClient:
    def __init__(self):
        self.entries: dict[str, RecordFields] = {"stale": {"mode": 1}}

    async def get(self, name: str) -> tuple[RecordFields | None, str]:
        return self.entries.get(name), ""

    async def put(self, name: str, fields: RecordFields) -> None:
        self.entries[name] = fields

    async def cas_put(
        self, name: str, fields: RecordFields, expected_generation: int
    ) -> bool:
        return False

    async def list_names(self) -> list[str]:
        return list(self.entries)

    async def delete(self, names: Iterable[str]) -> None:
        for name in names:
            self.entries.pop(name, None)

    async def clear(self) -> None:
        self.entries.clear()

    async def close(self) -> None:
        pass


@pytest.mark.asyncio
async def test_record_store_uses_single_record_methods_when_bulk_is_absent():
    client = MinimalRecordClient()
    store = RecordNamespaceStore(client)
    assert await store.load() == {"stale": {"mode": 1}}
    await store.replace_all({"a": {"mode": 2}, "b": {"mode": 3}})
    await store.set_many({"b": {"mode": 4}, "c": {"mode": 5}})
    assert await store.load() == {
        "a": {"mode": 2},
        "b": {"mode": 4},
        "c": {"mode": 5},
    }


@pytest.mark.asyncio
async def test_single_record_load_and_restore_bound_in_flight_requests():
    entries = {str(i): {"mode": i} for i in range(100)}
    active = peak = 0

    async def request() -> None:
        nonlocal active, peak
        active += 1
        peak = max(peak, active)
        await asyncio.sleep(0)
        active -= 1

    class Client(MinimalRecordClient):
        async def put(self, name, fields):
            await request()
            await super().put(name, fields)

        async def get(self, name):
            await request()
            return await super().get(name)

    store = RecordNamespaceStore(Client())
    await store.replace_all(entries)
    assert 1 < peak <= 16
    peak = 0
    assert await store.load() == entries
    assert 1 < peak <= 16


@pytest.mark.asyncio
async def test_record_store_stops_single_record_writes_after_failure():
    client = MinimalRecordClient()
    store = RecordNamespaceStore(client)
    put = client.put

    async def fail_on_b(name: str, fields: RecordFields) -> None:
        if name == "b":
            raise OSError("cannot write b")
        await put(name, fields)

    with patch.object(client, "put", side_effect=fail_on_b) as writes:
        with pytest.raises(OSError, match="cannot write b"):
            await store.set_many({"a": {"mode": 2}, "b": {}, "c": {}})
    assert [call.args[0] for call in writes.await_args_list] == ["a", "b"]
    assert await store.load() == {"stale": {"mode": 1}, "a": {"mode": 2}}


@pytest.mark.asyncio
@pytest.mark.parametrize("cancel", [False, True], ids=["failure", "cancel"])
async def test_record_store_drains_parallel_restore_writes(cancel: bool):
    client = MinimalRecordClient()
    store = RecordNamespaceStore(client)
    put = client.put
    started = asyncio.Event()
    resume = asyncio.Event()
    finished = asyncio.Event()

    async def put_during_restore(name: str, fields: RecordFields) -> None:
        if name == "a" and not cancel:
            await started.wait()
            raise OSError("cannot write a")
        if name == "b":
            started.set()
            try:
                await resume.wait()
                await put(name, fields)
            finally:
                finished.set()
            return
        await put(name, fields)

    with patch.object(client, "put", side_effect=put_during_restore):
        restore = asyncio.create_task(
            store.replace_all({"a": {}, "b": {"mode": 2}})
        )
        try:
            await asyncio.wait_for(started.wait(), 1)
            if cancel:
                restore.cancel()
            done, _ = await asyncio.wait([restore], timeout=0.01)
            assert not done
        finally:
            started.set()
            resume.set()
            if cancel:
                with pytest.raises(asyncio.CancelledError):
                    await restore
            else:
                with pytest.raises(OSError, match="cannot write a"):
                    await restore
            await asyncio.wait_for(finished.wait(), 1)

    assert (await store.load())["b"] == {"mode": 2}


@pytest.mark.asyncio
async def test_redis_rename_under_sends_one_hset_before_hdel(registry):
    client = FakeAsyncRedis()
    with patch(
        "mirage.workspace.mount.namespace.redis.aioredis.from_url",
        return_value=client,
    ):
        store = RedisNamespaceStore()
    try:
        namespace = Namespace(registry, store=store)
        await namespace.symlink("/data/old/a", "/a", 1.0)
        await namespace.symlink("/data/old/b", "/b", 1.0)
        with patch.object(
            client, "execute_command", wraps=client.execute_command
        ) as execute:
            assert await namespace.rename_under("/data/old", "/data/new") == 2
        assert [call.args[0] for call in execute.await_args_list] == [
            "HSET",
            "HDEL",
        ]
        assert set(await store.load()) == {"/data/new/a", "/data/new/b"}
    finally:
        await store.close()


@pytest.mark.asyncio
async def test_cas_create_only_once(store):
    first = {"session_id": "s", "generation": 1}
    assert await store.cas_set("s", first, 0) is True
    assert (
        await store.cas_set("s", {"session_id": "s", "generation": 1}, 0)
        is False
    )
    assert (await store.load())["s"] == first


@pytest.mark.asyncio
async def test_cas_stale_generation_rejected(store):
    await store.set("s", {"session_id": "s", "generation": 2})
    assert (
        await store.cas_set("s", {"session_id": "s", "generation": 2}, 1)
        is False
    )
    assert (
        await store.cas_set(
            "s", {"session_id": "s", "cwd": "/x", "generation": 3}, 2
        )
        is True
    )
    assert (await store.load())["s"]["cwd"] == "/x"


@pytest.mark.asyncio
async def test_cas_record_without_generation_counts_as_zero(store):
    await store.set("s", {"session_id": "s"})
    assert (
        await store.cas_set("s", {"session_id": "s", "generation": 1}, 0)
        is True
    )


@pytest.mark.asyncio
async def test_concurrent_cas_writers_lose_nothing(store):
    workers = [f"w{i}" for i in range(5)]
    await asyncio.gather(
        *(cas_increment(store, worker, 5) for worker in workers)
    )
    record = (await store.load())["hot"]
    assert record["generation"] == 25
    assert all(record["env"][worker] == "5" for worker in workers)


@pytest.mark.asyncio
async def test_disk_lock_held_by_live_writer_is_waited_out(tmp_path):
    store = _disk_store(tmp_path)
    await store.set("s", {"session_id": "s", "generation": 1})
    lock = tmp_path / "sessions" / "s.json.lock"
    lock.write_bytes(b"9999999")
    claim = asyncio.create_task(
        store.cas_set("s", {"session_id": "s", "generation": 2}, 1)
    )
    await asyncio.sleep(0.05)
    assert not claim.done()
    lock.unlink()
    assert await claim is True
    await store.close()


@pytest.mark.asyncio
async def test_disk_stale_lock_reclaimed(tmp_path):
    store = _disk_store(tmp_path)
    await store.set("s", {"session_id": "s", "generation": 1})
    lock = tmp_path / "sessions" / "s.json.lock"
    lock.write_bytes(b"424242")
    stale = 100.0
    os.utime(
        lock, (lock.stat().st_atime - stale, lock.stat().st_mtime - stale)
    )
    assert (
        await store.cas_set("s", {"session_id": "s", "generation": 2}, 1)
        is True
    )
    assert not lock.exists()
    await store.close()


@pytest.mark.asyncio
async def test_disk_writes_one_file_and_no_leftovers(tmp_path):
    store = _disk_store(tmp_path)
    await store.set("s", {"session_id": "s"})
    assert await store.cas_set("s", {"session_id": "s", "generation": 1}, 0)
    assert not await store.cas_set(
        "s", {"session_id": "s", "generation": 1}, 0
    )
    await store.close()
    stored = json.loads((tmp_path / "sessions" / "s.json").read_bytes())
    assert stored == {"session_id": "s", "generation": 1}
    assert [p.name for p in (tmp_path / "sessions").iterdir()] == ["s.json"]


@pytest.mark.asyncio
async def test_disk_cross_process_cas_writers_lose_nothing(tmp_path):
    """The lockfile protocol's whole point: separate OS processes CAS
    the same record without losing an update."""
    procs = [
        await asyncio.create_subprocess_exec(
            sys.executable, "-c", CHILD_SCRIPT, str(tmp_path), f"p{i}"
        )
        for i in range(3)
    ]
    codes = await asyncio.gather(*(p.wait() for p in procs))
    assert codes == [0, 0, 0]
    store = _disk_store(tmp_path)
    record = (await store.load())["hot"]
    await store.close()
    assert record["generation"] == 15
    assert all(record["env"][f"p{i}"] == "5" for i in range(3))


class RaceOnceClient(FakeConditionalS3Client):
    """Move the stored record between a CAS's compare-read and its
    conditional write, exactly once."""

    def __init__(self) -> None:
        super().__init__()
        self.raced = False

    async def get_object(self, Bucket: str, Key: str) -> dict:
        response = await super().get_object(Bucket, Key)
        if not self.raced:
            self.raced = True
            self.objects[(Bucket, Key)] = json.dumps(
                {"session_id": "s", "cwd": "/winner", "generation": 2}
            ).encode()
        return response


@pytest.mark.asyncio
async def test_s3_cas_write_race_detected_by_conditional_put():
    client = RaceOnceClient()
    with patch_record_s3(client):
        store = RecordNamespaceStore(S3RecordClient(_s3_config(), S3_PREFIX))
        await store.set("s", {"session_id": "s", "generation": 1})
        client.raced = False
        assert (
            await store.cas_set(
                "s", {"session_id": "s", "cwd": "/loser", "generation": 2}, 1
            )
            is False
        )
        entries = await store.load()
        await store.close()
    assert entries["s"]["cwd"] == "/winner"
    assert (BUCKET, f"{S3_PREFIX}s.json") in client.objects
