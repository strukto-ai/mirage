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
import logging
from collections.abc import AsyncIterator, Callable

import pytest
import pytest_asyncio

from mirage import Mount, MountMode, Workspace, WritePolicy
from mirage.cache.file.config import CacheConfig
from mirage.cache.file.ram import RAMFileCacheStore
from mirage.context import current_caller
from mirage.machine.types import MachineOwner
from mirage.types import ReadPolicy, ReadSpec
from mirage.vfs.ram.ram import RAMVFS
from mirage.vfs.s3 import S3VFS, S3Config
from mirage.workspace.dispatcher.held_writes import HeldWrites
from mirage.workspace.dispatcher.serial_writes import SerialWrites
from mirage.workspace.store.disk import DiskWorkspaceStateStore
from mirage.workspace.workspace.meta import WorkspaceMeta
from tests.e2e.s3_mock import (
    MultiBucketS3Client,
    MultiBucketSession,
    patch_s3_session,
)

STALE = "changed since it was read; read it again before writing"
SEED = {"f": b"one\n", "g": b"gee\n"}


@pytest.fixture
def fake():
    session = MultiBucketSession({"b": dict(SEED)})
    with patch_s3_session(session):
        yield session._client


@pytest_asyncio.fixture
async def workspaces(fake) -> AsyncIterator[Callable[..., Workspace]]:
    built: list[Workspace] = []

    def make(
        cache: CacheConfig | None = None, read: ReadSpec | None = None
    ) -> Workspace:
        ws = Workspace(
            {
                "/s3": Mount(
                    S3VFS(S3Config(bucket="b", region="us-east-1")),
                    mode=MountMode.WRITE,
                    write=WritePolicy.STAGED,
                    read=read,
                )
            },
            mode=MountMode.WRITE,
            cache=cache,
        )
        built.append(ws)
        return ws

    yield make
    for ws in built:
        await ws.close()


async def _run(ws: Workspace, line: str) -> tuple[int, str, str]:
    r = await ws.shell(line)
    return r.exit_code, await r.stdout_str(), await r.stderr_str()


def _theirs(fake: MultiBucketS3Client, key: str = "f") -> None:
    fake.buckets["b"][key] = b"theirs\n"


@pytest.mark.asyncio
@pytest.mark.parametrize("cache", [None, CacheConfig()], ids=["bare", "cache"])
async def test_a_write_over_a_change_since_its_read_lands_nothing(
    fake, workspaces, cache
):
    ws = workspaces(cache)
    assert await _run(ws, "cat /s3/f") == (0, "one\n", "")
    _theirs(fake)
    assert await _run(ws, "echo mine > /s3/f") == (
        1,
        "",
        f"bash: line 1: /s3/f: {STALE}\n",
    )
    assert fake.buckets["b"]["f"] == b"theirs\n"


@pytest.mark.asyncio
async def test_one_moved_file_keeps_its_whole_unit_from_landing(
    fake, workspaces
):
    ws = workspaces()
    assert (await _run(ws, "cat /s3/f /s3/g"))[0] == 0
    _theirs(fake)
    code, _, err = await _run(
        ws, "echo mine | tee /s3/g /s3/new /s3/f > /dev/null"
    )
    assert (code, STALE in err) == (1, True)
    assert fake.buckets["b"]["f"] == b"theirs\n"
    assert fake.buckets["b"]["g"] == b"gee\n"
    assert "new" not in fake.buckets["b"]


@pytest.mark.asyncio
async def test_a_file_the_session_never_read_is_overwritten(fake, workspaces):
    ws = workspaces()
    _theirs(fake)
    assert await _run(ws, "echo mine > /s3/f") == (0, "", "")
    assert fake.buckets["b"]["f"] == b"mine\n"


@pytest.mark.asyncio
async def test_a_file_the_session_found_missing_must_still_be_missing(
    fake, workspaces
):
    ws = workspaces()
    assert (await _run(ws, "cat /s3/new"))[0] == 1
    _theirs(fake, "new")
    code, _, err = await _run(ws, "echo mine > /s3/new")
    assert (code, STALE in err) == (1, True)
    assert fake.buckets["b"]["new"] == b"theirs\n"


@pytest.mark.asyncio
async def test_reading_the_file_again_lets_the_write_land(fake, workspaces):
    ws = workspaces()
    assert (await _run(ws, "cat /s3/f"))[0] == 0
    _theirs(fake)
    assert await _run(ws, "cat /s3/f") == (0, "theirs\n", "")
    assert await _run(ws, "sed -i s/theirs/mine/ /s3/f") == (0, "", "")
    assert fake.buckets["b"]["f"] == b"mine\n"


@pytest.mark.asyncio
async def test_a_refused_landing_drops_the_cached_copy(fake, workspaces):
    """The cache serves without revalidating here, so only the refusal's
    own drop lets the next read see the newer file; the refusal keeps the
    version it lost on, so a retry without a read is refused again."""
    ws = workspaces(
        CacheConfig(), ReadSpec(policy=ReadPolicy.BOUNDED, ttl=600)
    )
    assert await _run(ws, "cat /s3/f") == (0, "one\n", "")
    _theirs(fake)
    assert await _run(ws, "cat /s3/f") == (0, "one\n", "")
    assert (await _run(ws, "echo mine > /s3/f"))[0] == 1
    assert (await _run(ws, "echo mine > /s3/f"))[0] == 1
    assert await _run(ws, "cat /s3/f") == (0, "theirs\n", "")
    assert await _run(ws, "echo mine > /s3/f") == (0, "", "")
    assert fake.buckets["b"]["f"] == b"mine\n"


@pytest.mark.asyncio
async def test_a_unit_appending_lands_after_what_the_store_has_by_then(
    fake, workspaces
):
    # An append depends on no version: the bytes it adds land after what
    # the store holds when the unit ends.
    ws = workspaces()
    assert (await _run(ws, "cat /s3/f"))[0] == 0
    _theirs(fake)
    assert await _run(ws, "echo more >> /s3/f") == (0, "", "")
    assert fake.buckets["b"]["f"] == b"theirs\nmore\n"


@pytest.mark.asyncio
async def test_a_batch_write_call_lands_whole_or_not_at_all(fake, workspaces):
    # One call is one unit: a file that moved since the session read it
    # fails every file of the call, and none lands.
    ws = workspaces()
    assert await ws.vfs.read("/s3/f") == b"one\n"
    _theirs(fake)
    outcomes = await ws.vfs.batch_write(
        [("/s3/g", b"mine\n"), ("/s3/f", b"mine\n")]
    )
    assert [type(o).__name__ for o in outcomes] == ["StaleWriteError"] * 2
    assert fake.buckets["b"]["g"] == b"gee\n"
    assert fake.buckets["b"]["f"] == b"theirs\n"
    assert await ws.vfs.read("/s3/f") == b"theirs\n"
    assert await ws.vfs.batch_write([("/s3/f", b"mine\n")]) == [None]
    assert fake.buckets["b"]["f"] == b"mine\n"


@pytest.mark.asyncio
async def test_a_change_after_the_check_is_refused_by_the_store(
    fake, workspaces, monkeypatch
):
    # The landing's check passes, then another client writes before the
    # landing does: the write carries the version it was based on, so the
    # store refuses it rather than overwrite theirs.
    unchanged = HeldWrites._unchanged

    async def raced(self, files, mounts):
        await unchanged(self, files, mounts)
        _theirs(fake)

    ws = workspaces()
    assert await _run(ws, "cat /s3/f") == (0, "one\n", "")
    monkeypatch.setattr(HeldWrites, "_unchanged", raced)
    assert await _run(ws, "echo mine > /s3/f") == (
        1,
        "",
        f"bash: line 1: /s3/f: {STALE}\n",
    )
    assert fake.buckets["b"]["f"] == b"theirs\n"


@pytest.mark.asyncio
async def test_a_file_made_after_the_check_is_refused_by_the_store(
    fake, workspaces, monkeypatch
):
    unchanged = HeldWrites._unchanged

    async def raced(self, files, mounts):
        await unchanged(self, files, mounts)
        _theirs(fake, "n")

    ws = workspaces()
    assert (await _run(ws, "cat /s3/n"))[0] == 1
    monkeypatch.setattr(HeldWrites, "_unchanged", raced)
    assert await _run(ws, "echo mine > /s3/n") == (
        1,
        "",
        f"bash: line 1: /s3/n: {STALE}\n",
    )
    assert fake.buckets["b"]["n"] == b"theirs\n"


@pytest.mark.asyncio
async def test_a_failed_write_waits_for_the_others_of_its_landing(
    fake, workspaces, monkeypatch
):
    # The landing holds its names until every write it started is done, so
    # no later write to them lands under one still running. /s3/b was
    # written, so only /s3/a reports the failure.
    serial = SerialWrites.run
    finished: list[str] = []

    async def one_fails(self, call, mount):
        if call.path.virtual == "/s3/a":
            raise PermissionError(13, "Permission denied", "/s3/a")
        await asyncio.sleep(0.05)
        await serial(self, call, mount)
        finished.append(call.path.virtual)

    monkeypatch.setattr(SerialWrites, "run", one_fails)
    ws = workspaces()
    outcomes = await ws.vfs.batch_write([("/s3/a", b"a"), ("/s3/b", b"b")])
    assert [type(o).__name__ for o in outcomes] == [
        "PermissionError",
        "NoneType",
    ]
    assert finished == ["/s3/b"]


@pytest.mark.asyncio
async def test_a_resize_past_the_staged_limit_is_refused_before_its_bytes(
    fake, workspaces
):
    # A terabyte of zeros is never made: the size it would leave is checked
    # against the room first.
    ws = workspaces()
    code, _, err = await _run(ws, "truncate -s 1099511627776 /s3/f")
    assert code == 1
    assert "Disk quota exceeded" in err
    assert fake.buckets["b"]["f"] == b"one\n"


@pytest.mark.asyncio
async def test_a_unit_past_the_staged_limit_lands_what_it_held_before(
    fake, workspaces
):
    # tee holds /s3/a, then the redirect's write to /s3/b passes the
    # limit: what the unit held before it lands, and /s3/b is left as the
    # redirect made it, empty, as a shell's write past a quota leaves it.
    ws = workspaces(CacheConfig(limit=0, staged_limit=8))
    code, _, err = await _run(ws, "printf 12345 | tee /s3/a > /s3/b")
    assert code == 1
    assert err == "bash: line 1: /s3/b: Disk quota exceeded\n"
    assert fake.buckets["b"]["a"] == b"12345"
    assert fake.buckets["b"]["b"] == b""


@pytest.mark.asyncio
async def test_a_streamed_tee_writes_into_its_unit(fake, workspaces):
    # tee writes as its output is pulled, after the command returned: the
    # writes still join its unit, so the landing is checked.
    ws = workspaces()
    assert await _run(ws, "cat /s3/f") == (0, "one\n", "")
    _theirs(fake)
    code, out, err = await _run(ws, "cat /s3/g | tee /s3/f")
    assert (code, err) == (1, f"bash: line 1: /s3/f: {STALE}\n")
    assert fake.buckets["b"]["f"] == b"theirs\n"


@pytest.mark.asyncio
async def test_a_streamed_tee_on_two_mounts_writes_into_its_unit(fake):
    # tee over two mounts runs as one relay, which writes as its output is
    # pulled too: both writes join the unit, so neither lands over the
    # change.
    ws = Workspace(
        {
            "/s3": Mount(
                S3VFS(S3Config(bucket="b", region="us-east-1")),
                mode=MountMode.WRITE,
                write=WritePolicy.STAGED,
            ),
            "/ram": Mount(
                RAMVFS(), mode=MountMode.WRITE, write=WritePolicy.STAGED
            ),
        },
        mode=MountMode.WRITE,
    )
    try:
        assert await _run(ws, "cat /s3/f") == (0, "one\n", "")
        _theirs(fake)
        code, _, err = await _run(ws, "cat /s3/g | tee /ram/x /s3/f")
        assert (code, err) == (1, f"bash: line 1: /s3/f: {STALE}\n")
        assert fake.buckets["b"]["f"] == b"theirs\n"
        assert (await _run(ws, "cat /ram/x"))[0] == 1
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_batch_write_lands_inside_its_admission(
    fake, workspaces, monkeypatch
):
    # A capture waits for the whole landing, not just the held writes.
    write_out = HeldWrites.write_out
    held: list[bool] = []

    async def watched(self, stage, caller, files=None):
        held.append(current_caller().write_held)
        await write_out(self, stage, caller, files)

    monkeypatch.setattr(HeldWrites, "write_out", watched)
    ws = workspaces()
    assert await ws.vfs.batch_write([("/s3/a", b"a")]) == [None]
    assert held == [True]


@pytest.mark.asyncio
async def test_a_change_during_the_writes_fails_only_its_own_file(
    fake, workspaces, monkeypatch
):
    # Both files pass the check; /s3/g changes while the writes run, so the
    # store refuses it alone. /s3/f was written, and its answer says so.
    serial = SerialWrites.run

    async def racing(self, call, mount):
        if call.path.virtual == "/s3/g":
            await asyncio.sleep(0.05)
            _theirs(fake, "g")
        await serial(self, call, mount)

    ws = workspaces()
    assert await ws.vfs.read("/s3/f") == b"one\n"
    assert await ws.vfs.read("/s3/g") == b"gee\n"
    monkeypatch.setattr(SerialWrites, "run", racing)
    outcomes = await ws.vfs.batch_write(
        [("/s3/f", b"mine\n"), ("/s3/g", b"mine\n")]
    )
    assert [type(o).__name__ for o in outcomes] == [
        "NoneType",
        "StaleWriteError",
    ]
    assert fake.buckets["b"]["f"] == b"mine\n"
    assert fake.buckets["b"]["g"] == b"theirs\n"


@pytest.mark.asyncio
async def test_a_refused_landing_fails_a_file_reached_through_a_link(
    fake, workspaces
):
    # /s3/alias/../f reaches /s3/nested/f through the link, not /s3/f: the
    # answer follows the file the write held.
    fake.buckets["b"]["nested/f"] = b"one\n"
    fake.buckets["b"]["nested/dir/x"] = b"x"
    ws = workspaces()
    await ws.vfs.symlink("/s3/alias", "/s3/nested/dir")
    assert await ws.vfs.read("/s3/nested/f") == b"one\n"
    fake.buckets["b"]["nested/f"] = b"theirs\n"
    outcomes = await ws.vfs.batch_write([("/s3/alias/../f", b"mine\n")])
    assert [type(o).__name__ for o in outcomes] == ["StaleWriteError"]
    assert fake.buckets["b"]["nested/f"] == b"theirs\n"
    assert fake.buckets["b"]["f"] == b"one\n"


@pytest.mark.asyncio
async def test_a_refused_landing_fails_a_file_named_from_the_root(
    fake, workspaces
):
    # A path without its leading slash is written from the root, and the
    # refusal reaches it the same way.
    ws = workspaces()
    assert await ws.vfs.read("/s3/f") == b"one\n"
    _theirs(fake)
    outcomes = await ws.vfs.batch_write([("s3/f", b"mine\n")])
    assert [type(o).__name__ for o in outcomes] == ["StaleWriteError"]
    assert fake.buckets["b"]["f"] == b"theirs\n"


@pytest.mark.asyncio
async def test_a_link_loop_in_a_batch_fails_only_its_own_file(
    fake, workspaces
):
    # The loop's write says why it failed; the other file still lands.
    ws = workspaces()
    await ws.vfs.symlink("/s3/one", "/s3/two")
    await ws.vfs.symlink("/s3/two", "/s3/one")
    outcomes = await ws.vfs.batch_write([("/s3/a", b"a"), ("/s3/one/x", b"x")])
    assert outcomes[0] is None
    assert isinstance(outcomes[1], OSError)
    assert fake.buckets["b"]["a"] == b"a"


@pytest.mark.asyncio
async def test_a_refused_landing_fails_only_the_files_it_held(fake):
    # The RAM file landed at once; only the staged file reports the
    # refusal.
    ws = Workspace(
        {
            "/s3": Mount(
                S3VFS(S3Config(bucket="b", region="us-east-1")),
                mode=MountMode.WRITE,
                write=WritePolicy.STAGED,
            ),
            "/ram": Mount(RAMVFS(), mode=MountMode.WRITE),
        },
        mode=MountMode.WRITE,
    )
    try:
        assert await ws.vfs.read("/s3/f") == b"one\n"
        _theirs(fake)
        outcomes = await ws.vfs.batch_write(
            [("/s3/f", b"mine\n"), ("/ram/x", b"x")]
        )
        assert [type(o).__name__ for o in outcomes] == [
            "StaleWriteError",
            "NoneType",
        ]
        assert await ws.vfs.read("/ram/x") == b"x"
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_write_past_the_staged_limit_is_edquot(fake, workspaces):
    # Writes up to the limit are held and land; the one past it fails as
    # a write past a quota does.
    ws = workspaces(CacheConfig(limit=0, staged_limit=8))
    code, _, err = await _run(
        ws, "printf 1234 | tee /s3/a > /dev/null; printf 123456789 > /s3/b"
    )
    assert code == 1
    assert err == "bash: line 1: /s3/b: Disk quota exceeded\n"
    assert fake.buckets["b"]["a"] == b"1234"
    assert "b" not in fake.buckets["b"]


class _Crash(Exception):
    pass


def _restarted(root: str, bucket: str = "b") -> Workspace:
    return Workspace(
        {
            "/s3": Mount(
                S3VFS(S3Config(bucket=bucket, region="us-east-1")),
                mode=MountMode.WRITE,
                write=WritePolicy.STAGED,
            )
        },
        mode=MountMode.WRITE,
        store=DiskWorkspaceStateStore(root),
        workspace_id="w",
    )


async def _crash_after_one_file(
    monkeypatch: pytest.MonkeyPatch, root: str, cache: RAMFileCacheStore
) -> None:
    """Land /s3/f of a two-file landing, then stop as a crash would:
    nothing after it runs, so its record stays, and the workspace's close
    leaves the cache as a crash leaves it."""
    land = HeldWrites._land

    async def first_only(self, mount, files, caller, stage=None):
        await land(
            self,
            mount,
            [held for held in files if held.path.virtual == "/s3/f"],
            caller,
            stage,
        )
        raise _Crash()

    async def kept(*args) -> None:
        return None

    ws = _restarted(root)
    with monkeypatch.context() as m:
        m.setattr(HeldWrites, "_land", first_only)
        m.setattr(HeldWrites, "_uncommit", kept)
        with pytest.raises(_Crash):
            await ws.vfs.batch_write(
                [("/s3/f", b"mine\n"), ("/s3/n", b"new\n")]
            )
        m.setattr(cache, "clear", kept)
        await ws.close()


async def _stopped(self, owner: MachineOwner) -> bool:
    return False


@pytest.mark.asyncio
@pytest.mark.parametrize("outlives", [True, False], ids=["redis", "ram"])
async def test_a_restart_finishes_a_landing_a_crash_cut_off(
    fake, monkeypatch, tmp_path, caplog, outlives
):
    """The first file landed before the crash and moved, so the restart
    leaves it; the second is still missing as it was, so the restart
    writes it from the bytes the cache kept. A cache that does not outlive
    the process kept none, so the restart can only name the file."""
    cache = RAMFileCacheStore()
    cache.outlives_process = outlives
    monkeypatch.setattr(
        "mirage.workspace.workspace.workspace.build_file_cache",
        lambda *args, **kwargs: cache,
    )
    await _crash_after_one_file(monkeypatch, str(tmp_path), cache)
    assert (fake.buckets["b"]["f"], "n" in fake.buckets["b"]) == (
        b"mine\n",
        False,
    )
    monkeypatch.setattr(WorkspaceMeta, "owner_runs", _stopped)
    ws = _restarted(str(tmp_path))
    (landing,) = await ws._meta.lapsed_landings()
    kept = [file.kept for file in landing.files if file.kept is not None]
    assert len(kept) == (2 if outlives else 0)
    with caplog.at_level(logging.WARNING):
        assert (await _run(ws, "cat /s3/f"))[1] == "mine\n"
    assert fake.buckets["b"].get("n") == (b"new\n" if outlives else None)
    warned = "/s3/n" in caplog.text and "Redis cache" in caplog.text
    assert warned is not outlives
    assert await ws._meta.lapsed_landings() == []
    assert [await cache.get(key) for key in kept] == [None] * len(kept)
    await ws.close()


@pytest.mark.asyncio
async def test_a_landing_that_finishes_leaves_no_record(
    fake, monkeypatch, tmp_path
):
    monkeypatch.setattr(WorkspaceMeta, "owner_runs", _stopped)
    ws = _restarted(str(tmp_path))
    assert await ws.vfs.batch_write(
        [("/s3/f", b"mine\n"), ("/s3/n", b"new\n")]
    ) == [None, None]
    assert await ws._meta.lapsed_landings() == []
    await ws.close()


@pytest.mark.asyncio
async def test_a_landing_whose_record_fails_still_lands(
    fake, monkeypatch, tmp_path, caplog
):
    async def refused(self, landing):
        raise RuntimeError("store down")

    monkeypatch.setattr(WorkspaceMeta, "begin_landing", refused)
    ws = _restarted(str(tmp_path))
    with caplog.at_level(logging.WARNING):
        assert await ws.vfs.batch_write(
            [("/s3/f", b"mine\n"), ("/s3/n", b"new\n")]
        ) == [None, None]
    assert (fake.buckets["b"]["f"], fake.buckets["b"]["n"]) == (
        b"mine\n",
        b"new\n",
    )
    assert "without a record" in caplog.text
    await ws.close()


@pytest.mark.asyncio
async def test_a_close_waits_for_a_pass_finishing_a_cut_off_landing(
    fake, monkeypatch, tmp_path
):
    """A pass finishing a crashed landing in another task writes through
    what teardown closes: closing waits for it, so the replay ends before
    the cache closes, however long the rest of teardown takes."""
    cache = RAMFileCacheStore()
    cache.outlives_process = True
    monkeypatch.setattr(
        "mirage.workspace.workspace.workspace.build_file_cache",
        lambda *args, **kwargs: cache,
    )
    await _crash_after_one_file(monkeypatch, str(tmp_path), cache)
    monkeypatch.setattr(WorkspaceMeta, "owner_runs", _stopped)
    order: list[str] = []
    entered = asyncio.Event()
    release = asyncio.Event()
    finish = HeldWrites.finish_landing
    close_cache = cache.close

    async def held(self, landing, caller):
        entered.set()
        await release.wait()
        unfinished = await finish(self, landing, caller)
        order.append("replayed")
        return unfinished

    async def closed() -> None:
        order.append("cache closed")
        await close_cache()

    monkeypatch.setattr(HeldWrites, "finish_landing", held)
    monkeypatch.setattr(cache, "close", closed)
    ws = _restarted(str(tmp_path))
    loading = asyncio.create_task(ws.ensure_sessions_loaded())
    reached = asyncio.create_task(entered.wait())
    await asyncio.wait({reached, loading}, return_when=asyncio.FIRST_COMPLETED)
    if not reached.done():
        reached.cancel()
        await ws.close()
        pytest.fail("recovery never reached the dispatcher")
    closing = asyncio.create_task(ws.close())
    await asyncio.wait({closing}, timeout=0.2)
    release.set()
    await asyncio.gather(loading, closing)
    assert order == ["replayed", "cache closed"]
    assert fake.buckets["b"]["n"] == b"new\n"


@pytest.mark.asyncio
async def test_no_pass_finishes_a_cut_off_landing_once_closing_began(
    fake, monkeypatch, tmp_path
):
    """Recovery writes through what teardown closes: once closing began,
    none starts, and the landing waits for the next start."""
    cache = RAMFileCacheStore()
    cache.outlives_process = True
    monkeypatch.setattr(
        "mirage.workspace.workspace.workspace.build_file_cache",
        lambda *args, **kwargs: cache,
    )
    await _crash_after_one_file(monkeypatch, str(tmp_path), cache)
    monkeypatch.setattr(WorkspaceMeta, "owner_runs", _stopped)
    replayed: list[str] = []

    async def counted(self, landing, caller):
        replayed.append(landing.unit)
        return []

    monkeypatch.setattr(HeldWrites, "finish_landing", counted)
    ws = _restarted(str(tmp_path))
    closing = asyncio.create_task(ws.close())
    await asyncio.sleep(0)
    await ws._finish_landings()
    await closing
    assert replayed == []
    assert "n" not in fake.buckets["b"]


@pytest.mark.asyncio
@pytest.mark.parametrize("fault", ["read", "replay", "claimed"])
async def test_a_landing_a_restart_cannot_finish_stays_recorded(
    fake, monkeypatch, tmp_path, caplog, fault
):
    """The record cannot be read, the replay fails, or another start took
    the landing: this start writes nothing of it and leaves the record for
    the start that can, warning where something failed."""
    cache = RAMFileCacheStore()
    cache.outlives_process = True
    monkeypatch.setattr(
        "mirage.workspace.workspace.workspace.build_file_cache",
        lambda *args, **kwargs: cache,
    )
    await _crash_after_one_file(monkeypatch, str(tmp_path), cache)
    monkeypatch.setattr(WorkspaceMeta, "owner_runs", _stopped)
    lapsed = WorkspaceMeta.lapsed_landings

    async def unreadable(self):
        raise OSError("record unreadable")

    async def failing(self, landing, caller):
        raise OSError("store down")

    async def taken(self, unit):
        return False

    with monkeypatch.context() as m:
        if fault == "read":
            m.setattr(WorkspaceMeta, "lapsed_landings", unreadable)
        elif fault == "replay":
            m.setattr(HeldWrites, "finish_landing", failing)
        else:
            m.setattr(WorkspaceMeta, "claim_landing", taken)
        ws = _restarted(str(tmp_path))
        with caplog.at_level(logging.WARNING):
            await ws.ensure_sessions_loaded()
    assert "n" not in fake.buckets["b"]
    assert len(await lapsed(ws._meta)) == 1
    warned = {
        "read": "could not read the staged writes",
        "replay": "the next start tries again",
        "claimed": None,
    }[fault]
    assert (warned is None) or warned in caplog.text
    await ws.close()


@pytest.mark.asyncio
async def test_a_restart_leaves_a_file_whose_prefix_mounts_another_store(
    fake, monkeypatch, tmp_path, caplog
):
    """/s3 mounts another bucket after the restart: the landing's files
    were bound for the first one, so none is written to the second."""
    cache = RAMFileCacheStore()
    cache.outlives_process = True
    monkeypatch.setattr(
        "mirage.workspace.workspace.workspace.build_file_cache",
        lambda *args, **kwargs: cache,
    )
    await _crash_after_one_file(monkeypatch, str(tmp_path), cache)
    fake.buckets["c"] = {}
    monkeypatch.setattr(WorkspaceMeta, "owner_runs", _stopped)
    ws = _restarted(str(tmp_path), "c")
    with caplog.at_level(logging.WARNING):
        await ws.ensure_sessions_loaded()
    assert fake.buckets["c"] == {}
    assert "n" not in fake.buckets["b"]
    assert "/s3/n" in caplog.text
    await ws.close()


@pytest.mark.asyncio
async def test_a_restart_leaves_a_file_of_a_store_that_names_no_location(
    fake, monkeypatch, tmp_path, caplog
):
    """A store that does not say where its files live (Box, Dropbox)
    cannot be told from another account or folder of the same service, so
    a restart writes none of its files and names them."""
    cache = RAMFileCacheStore()
    cache.outlives_process = True
    monkeypatch.setattr(
        "mirage.workspace.workspace.workspace.build_file_cache",
        lambda *args, **kwargs: cache,
    )
    monkeypatch.setattr(S3VFS, "storage_location", lambda self: None)
    await _crash_after_one_file(monkeypatch, str(tmp_path), cache)
    monkeypatch.setattr(WorkspaceMeta, "owner_runs", _stopped)
    ws = _restarted(str(tmp_path))
    with caplog.at_level(logging.WARNING):
        await ws.ensure_sessions_loaded()
    assert "n" not in fake.buckets["b"]
    assert "/s3/n" in caplog.text
    await ws.close()


@pytest.mark.asyncio
async def test_a_restart_names_a_file_whose_version_it_cannot_read(
    fake, monkeypatch, tmp_path, caplog
):
    cache = RAMFileCacheStore()
    cache.outlives_process = True
    monkeypatch.setattr(
        "mirage.workspace.workspace.workspace.build_file_cache",
        lambda *args, **kwargs: cache,
    )
    await _crash_after_one_file(monkeypatch, str(tmp_path), cache)

    async def unknown(self, mount, path):
        return None

    monkeypatch.setattr(WorkspaceMeta, "owner_runs", _stopped)
    monkeypatch.setattr(HeldWrites, "_version_now", unknown)
    ws = _restarted(str(tmp_path))
    with caplog.at_level(logging.WARNING):
        await ws.ensure_sessions_loaded()
    assert "n" not in fake.buckets["b"]
    assert "/s3/f" in caplog.text and "/s3/n" in caplog.text
    await ws.close()


@pytest.mark.asyncio
async def test_a_cancelled_waiter_leaves_a_claimed_replay_to_finish(
    fake, monkeypatch, tmp_path
):
    """The waiter is cancelled after the landing was claimed: the replay
    goes on, so the claim ends with it, and the next call waits for that
    same pass rather than find the landing owned by a process that
    runs."""
    cache = RAMFileCacheStore()
    cache.outlives_process = True
    monkeypatch.setattr(
        "mirage.workspace.workspace.workspace.build_file_cache",
        lambda *args, **kwargs: cache,
    )
    await _crash_after_one_file(monkeypatch, str(tmp_path), cache)
    me = MachineOwner("host:boot", 99999, 1.0)

    async def mine(self) -> MachineOwner:
        return me

    async def runs(self, owner: MachineOwner) -> bool:
        return owner == me

    monkeypatch.setattr(WorkspaceMeta, "owner", mine)
    monkeypatch.setattr(WorkspaceMeta, "owner_runs", runs)
    finish = HeldWrites.finish_landing
    entered = asyncio.Event()
    release = asyncio.Event()

    async def held(self, landing, caller):
        entered.set()
        await release.wait()
        return await finish(self, landing, caller)

    monkeypatch.setattr(HeldWrites, "finish_landing", held)
    ws = _restarted(str(tmp_path))
    first = asyncio.ensure_future(ws.ensure_sessions_loaded())
    await entered.wait()
    assert not ws.sessions_loaded
    first.cancel()
    with pytest.raises(asyncio.CancelledError):
        await first
    release.set()
    await ws.ensure_sessions_loaded()
    assert ws.sessions_loaded
    assert fake.buckets["b"]["n"] == b"new\n"
    assert await ws._meta.lapsed_landings() == []
    await ws.close()


@pytest.mark.asyncio
async def test_a_landing_whose_record_probe_fails_still_lands(
    fake, monkeypatch, tmp_path, caplog
):
    # Appends are checked against nothing, so only the record needs their
    # versions; a probe that fails leaves the landing to go on without one.
    async def down(self, mount, path):
        raise OSError("stat failed")

    monkeypatch.setattr(HeldWrites, "_version_now", down)
    ws = _restarted(str(tmp_path))
    with caplog.at_level(logging.WARNING):
        assert await _run(ws, "echo x | tee -a /s3/f >> /s3/g") == (
            0,
            "",
            "",
        )
    assert (fake.buckets["b"]["f"], fake.buckets["b"]["g"]) == (
        b"one\nx\n",
        b"gee\nx\n",
    )
    assert "without a record" in caplog.text
    await ws.close()
