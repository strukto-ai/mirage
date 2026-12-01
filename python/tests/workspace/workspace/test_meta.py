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

import pytest

from mirage.cache.staged.types import LandedFile, StagedLanding
from mirage.cache.types import OwnRead
from mirage.machine.types import MachineOwner, MachineStart
from mirage.workspace.session import SessionManager
from mirage.workspace.store.disk import DiskWorkspaceStateStore
from mirage.workspace.store.ram import RAMWorkspaceStateStore
from mirage.workspace.workspace.meta import WorkspaceMeta


def _meta(root: str) -> WorkspaceMeta:
    return WorkspaceMeta(
        "ws1",
        DiskWorkspaceStateStore(root),
        SessionManager("default"),
        "default",
        False,
    )


def _start(tag: str) -> MachineStart:
    return MachineStart(tag, MachineOwner("host:boot", 7, 100.0), 200.0)


@pytest.mark.asyncio
async def test_a_start_kept_first_holds_and_a_second_is_answered_with_it(
    tmp_path,
):
    meta = _meta(str(tmp_path))
    assert await meta.begin_start("box", _start("mine")) == _start("mine")
    assert await meta.begin_start("box", _start("theirs")) == _start("mine")
    assert await _meta(str(tmp_path)).start_of("box") == _start("mine")


@pytest.mark.asyncio
async def test_keeping_the_machine_a_start_made_ends_the_start(tmp_path):
    meta = _meta(str(tmp_path))
    await meta.begin_start("box", _start("mine"))
    await meta.remember("box", "sb-1")
    assert (await meta.recall("box"), await meta.start_of("box")) == (
        "sb-1",
        None,
    )


@pytest.mark.asyncio
async def test_ending_a_start_leaves_one_with_another_tag(tmp_path):
    meta = _meta(str(tmp_path))
    await meta.begin_start("box", _start("theirs"))
    await meta.end_start("box", "mine")
    assert await meta.start_of("box") == _start("theirs")
    await meta.end_start("box", "theirs")
    assert await meta.start_of("box") is None


@pytest.mark.asyncio
async def test_forgetting_a_machine_drops_its_start_and_spares_the_others(
    tmp_path,
):
    meta = _meta(str(tmp_path))
    await meta.remember("other", "sb-9")
    await meta.begin_start("box", _start("mine"))
    await meta.forget("box")
    assert await meta.start_of("box") is None
    assert await meta.remembered() == {"other": "sb-9"}


@pytest.mark.asyncio
async def test_no_start_is_kept_once_another_build_kept_its_machine(
    tmp_path,
):
    # Another build kept its sandbox after this one found none: a start
    # here would make a second sandbox and overwrite the first.
    meta = _meta(str(tmp_path))
    await meta.remember("box", "sb-theirs")
    assert await meta.begin_start("box", _start("mine")) is None
    assert await meta.start_of("box") is None


@pytest.mark.asyncio
async def test_a_found_machine_is_kept_only_while_its_start_stands(
    tmp_path,
):
    meta = _meta(str(tmp_path))
    await meta.begin_start("box", _start("theirs"))
    assert await meta.adopt("box", "mine", "sb-mine") is False
    assert (await meta.recall("box"), await meta.start_of("box")) == (
        None,
        _start("theirs"),
    )
    assert await meta.adopt("box", "theirs", "sb-theirs") is True
    assert (await meta.recall("box"), await meta.start_of("box")) == (
        "sb-theirs",
        None,
    )
    assert await meta.adopt("box", "theirs", "sb-theirs") is True


@pytest.mark.asyncio
async def test_a_released_start_keeps_its_tag_and_time_but_no_owner(
    tmp_path,
):
    meta = _meta(str(tmp_path))
    await meta.begin_start("box", _start("mine"))
    await meta.release_start("box", "other")
    assert await meta.start_of("box") == _start("mine")
    await meta.release_start("box", "mine")
    assert await meta.start_of("box") == MachineStart(
        "mine", MachineOwner("", 0, 0.0), 200.0
    )


@pytest.mark.asyncio
async def test_every_start_under_way_is_listed_by_name(tmp_path):
    meta = _meta(str(tmp_path))
    await meta.begin_start("box", _start("a"))
    await meta.begin_start("vm", _start("b"))
    await meta.remember("vm", "sb-1")
    assert await meta.machine_starts() == {"box": _start("a")}


@pytest.mark.asyncio
async def test_a_machine_named_proto_lists_its_start(tmp_path):
    meta = _meta(str(tmp_path))
    await meta.begin_start("__proto__", _start("a"))
    assert await meta.machine_starts() == {"__proto__": _start("a")}


LANDING = StagedLanding(
    "u1",
    (
        LandedFile(
            "/s3/a", "/s3/", "etag-a", False, "s3:aws:b", "staged:u1/0"
        ),
        LandedFile(
            "/s3/b", "/s3/", OwnRead.ABSENT, False, "s3:aws:b", "staged:u1/1"
        ),
        LandedFile("/s3/log", "/s3/", None, True, "s3:aws:b", None),
    ),
)


@pytest.mark.asyncio
async def test_a_landing_is_lapsed_only_once_its_owner_stops(tmp_path):
    meta = _meta(str(tmp_path))
    await meta.begin_landing(LANDING)
    assert await _meta(str(tmp_path)).lapsed_landings() == []
    stopped = _meta(str(tmp_path))

    async def gone(owner: MachineOwner) -> bool:
        return False

    stopped.owner_runs = gone  # type: ignore[method-assign]
    assert await stopped.lapsed_landings() == [LANDING]


@pytest.mark.asyncio
async def test_an_ended_landing_is_forgotten(tmp_path):
    meta = _meta(str(tmp_path))

    async def gone(owner: MachineOwner) -> bool:
        return False

    meta.owner_runs = gone  # type: ignore[method-assign]
    await meta.begin_landing(LANDING)
    await meta.begin_start("box", _start("mine"))
    await meta.end_landing("u1")
    await meta.end_landing("u1")
    assert await meta.lapsed_landings() == []
    assert await meta.start_of("box") == _start("mine")


@pytest.mark.asyncio
async def test_one_start_alone_claims_a_lapsed_landing():
    # Two starts find the landing lapsed at once: the record takes one of
    # them as its owner, so only that one finishes it. Once that one stops
    # too, the next start takes it up.
    store = RAMWorkspaceStateStore()

    def record() -> WorkspaceMeta:
        return WorkspaceMeta(
            "ws1", store, SessionManager("default"), "default", False
        )

    await record().begin_landing(LANDING)
    running: set[int] = set()

    def restart(pid: int) -> WorkspaceMeta:
        meta = record()
        owner = MachineOwner("host:boot", pid, 100.0)

        async def mine() -> MachineOwner:
            return owner

        async def runs(other: MachineOwner) -> bool:
            await asyncio.sleep(0)
            return other.pid in running

        meta.owner = mine  # type: ignore[method-assign]
        meta.owner_runs = runs  # type: ignore[method-assign]
        return meta

    running.update({11, 12})
    one, two = restart(11), restart(12)
    claims = await asyncio.gather(
        one.claim_landing("u1"), two.claim_landing("u1")
    )
    assert sorted(claims) == [False, True]
    assert await restart(13).claim_landing("u1") is False
    running.clear()
    assert await restart(13).claim_landing("u1") is True
    assert await restart(14).claim_landing("u2") is False


@pytest.mark.asyncio
async def test_a_malformed_landing_entry_is_passed_over(tmp_path):
    # Only an entry naming a process and whole files is a landing; any
    # other shape (a damaged or a newer record) is left alone, neither
    # finished nor claimed.
    owner = {"host": "h", "pid": 1, "started": 1.0}
    file = {
        "path": "/s3/a",
        "prefix": "/s3/",
        "before": "etag-a",
        "location": "s3:aws:b",
        "kept": None,
    }
    entries = {
        "not-a-dict": "x",
        "no-files": {"owner": owner},
        "file-not-a-dict": {"owner": owner, "files": ["x"]},
        "no-path": {"owner": owner, "files": [{**file, "path": 1}]},
        "no-location": {"owner": owner, "files": [{**file, "location": 1}]},
        "bad-before": {"owner": owner, "files": [{**file, "before": 1}]},
        "bad-kept": {"owner": owner, "files": [{**file, "kept": 1}]},
        "owner-not-a-dict": {"owner": "x", "files": [file]},
        "bad-pid": {"owner": {**owner, "pid": "1"}, "files": [file]},
        "bad-started": {"owner": {**owner, "started": "1"}, "files": [file]},
        "good": {"owner": owner, "files": [file]},
    }
    store = DiskWorkspaceStateStore(str(tmp_path))
    await store.replace_meta(
        "ws1",
        {
            "workspace_id": "ws1",
            "default_session_id": "default",
            "staged_landings": entries,
        },
    )
    meta = _meta(str(tmp_path))

    async def gone(other: MachineOwner) -> bool:
        return False

    meta.owner_runs = gone  # type: ignore[method-assign]
    assert [each.unit for each in await meta.lapsed_landings()] == ["good"]
    assert await meta.claim_landing("not-a-dict") is False
    assert await meta.claim_landing("bad-pid") is False


def test_only_a_store_that_outlives_the_process_keeps_landings(tmp_path):
    ram = WorkspaceMeta(
        "ws1",
        RAMWorkspaceStateStore(),
        SessionManager("default"),
        "default",
        False,
    )
    assert (ram.keeps_landings, _meta(str(tmp_path)).keeps_landings) == (
        False,
        True,
    )
