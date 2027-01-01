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

import errno
from dataclasses import replace
from unittest.mock import AsyncMock

import pytest

from mirage.cache.context import publish_read
from mirage.cache.file.config import CacheConfig
from mirage.cache.index.scope import command_scope
from mirage.context import (
    reset_caller,
    set_current_session,
)
from mirage.observe.context import (
    RecordingScope,
    record,
    start_op,
)
from mirage.policy import (
    Action,
    Deny,
    Policies,
    Policy,
    PolicyDenied,
    VfsContext,
    VfsResultContext,
)
from mirage.types import (
    FileStat,
    FileType,
    MountMode,
    PathSpec,
    ReadPolicy,
    ReadSpec,
)
from mirage.utils.ranges import slice_window
from mirage.vfs.ram import RAMVFS
from mirage.workspace import Workspace
from mirage.workspace.mount.mount import MountEntry
from mirage.workspace.mount.spec import Mount
from tests.fixtures.dispatched import TAPE, StandInRAM, Tape, mocked_dispatcher
from tests.fixtures.dispatched_ops import (
    CachingRAM,
    DenyLocked,
    path_of,
)
from tests.fixtures.vfs_io import override, render


@pytest.mark.asyncio
async def test_warm_cache_read_cannot_bypass_pre_vfs():
    # The #241 failure class: a cached read served without consulting
    # the policy would make the cache a policy bypass. The method fires
    # before the cache lookup, so the warm path refuses identically.
    policies = Policies()
    policies.add(DenyLocked())
    dispatcher, cache = mocked_dispatcher(policies)
    with pytest.raises(PolicyDenied):
        await dispatcher.dispatch("read", path_of("/data/locked/a.txt"))
    cache.get_versioned.assert_not_awaited()


@pytest.mark.asyncio
async def test_warm_cache_read_serves_when_no_policy_objects():
    policies = Policies()
    policies.add(DenyLocked())
    dispatcher, cache = mocked_dispatcher(policies)
    result, _ = await dispatcher.dispatch("read", path_of("/data/open/a.txt"))
    assert result == b"warm"
    cache.get_versioned.assert_awaited_once()


@pytest.mark.asyncio
async def test_a_stand_in_gives_way_to_the_read_for_a_cached_file():
    # A call standing in for a read answers None for a file the read
    # cache holds, so ws.vfs reads it and is served the cached copy.
    vfs = StandInRAM()
    vfs._store.dirs.add("/")
    vfs._store.files.update({"/cold": b"a\n", "/warm": b"b\n"})
    ws = Workspace({"/m": vfs}, cache=CacheConfig())
    try:
        await ws.vfs.read("/m/warm")
        for name, kwargs in (("first_lines", {"n": 1}), ("line_count", {})):
            cold, _ = await ws.vfs.dispatch(
                name, PathSpec.from_str_path("/m/cold"), **kwargs
            )
            warm, _ = await ws.vfs.dispatch(
                name, PathSpec.from_str_path("/m/warm"), **kwargs
            )
            assert cold is not None and warm is None
        assert vfs.asked == ["first_lines", "line_count"]
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_warm_read_answers_whether_a_copy_is_held():
    # Presence only: a held copy is never fetched to answer, since every
    # caller then reads the file anyway (wc -c, grep's narrowing).
    vfs = StandInRAM()
    vfs._store.dirs.add("/")
    vfs._store.files.update({"/cold": b"a\n", "/warm": b"b\n"})
    ws = Workspace({"/m": vfs}, cache=CacheConfig())
    try:
        await ws.vfs.read("/m/warm")
        vfs._store.files["/warm"] = b"changed\n"
        reads = AsyncMock(wraps=vfs.read)
        vfs.read = reads
        fetched = AsyncMock(wraps=ws.cache.get)
        ws.cache.get = fetched
        cold, _ = await ws.vfs.dispatch(
            "read", PathSpec.from_str_path("/m/cold"), warm=True
        )
        warm, _ = await ws.vfs.dispatch(
            "read", PathSpec.from_str_path("/m/warm"), warm=True
        )
        assert (cold, warm) == (None, True)
        assert reads.call_args_list == []
        assert fetched.call_args_list == []
    finally:
        await ws.close()


def _counted_workspace(
    race: bool = False, filetype: str | None = None
) -> tuple[Workspace, list[str]]:
    """A caching mount whose reads answer ``BODY``, one tally per fetch.

    The counted read replaces the mount's plain read, or with
    ``filetype`` renders only that extension; with ``race`` the first
    fetch is overtaken by a write.

    Args:
        race (bool): overtake the first fetch with a write.
        filetype (str | None): the extension the counted read renders.
    """
    fetched: list[str] = []
    ws = Workspace(
        {"/data/": CachingRAM()}, mode=MountMode.WRITE, cache=CacheConfig()
    )

    async def counted(client, path: PathSpec, **kwargs) -> bytes:
        fetched.append(path.virtual)
        if race and len(fetched) == 1:
            await ws.vfs.write("/data/f.count", b"NEWER")
        return slice_window(
            b"BODY", kwargs.get("offset", 0), kwargs.get("size")
        )

    vfs = ws.mount("/data/").vfs
    if filetype is None:
        vfs.reads_ranges = False
        override(vfs, "read", counted)
    else:
        render(vfs, filetype, counted)
    return ws, fetched


@pytest.mark.asyncio
async def test_ranges_of_an_unranged_read_come_from_one_kept_read():
    # A read op with no remote range would fetch the whole file and
    # slice it for every range, so the first range keeps the file and
    # the rest, and the whole read, are served from it.
    ws, fetched = _counted_workspace()
    await ws.vfs.write("/data/f.count", b"STORED")
    await ws.cache.remove("/data/f.count")
    assert await ws.vfs.read("/data/f.count", 0, 2) == b"BO"
    assert await ws.vfs.read("/data/f.count", 2, 2) == b"DY"
    assert await ws.vfs.read("/data/f.count", 0, 0) == b""
    assert await ws.vfs.read("/data/f.count") == b"BODY"
    assert fetched == ["/data/f.count"]


@pytest.mark.asyncio
async def test_a_raw_read_keeps_what_a_command_reads():
    # The stored bytes are what the cache holds under the path, so the
    # cat after a raw read is served warm.
    ws, fetched = _counted_workspace(filetype=".count")
    await ws.vfs.write("/data/f.count", b"STORED")
    assert await ws.vfs.read("/data/f.count", raw=True) == b"STORED"
    assert await ws.cache.get("/data/f.count") == b"STORED"
    out = await ws.shell("cat /data/f.count")
    assert await out.stdout_str() == "STORED"
    assert fetched == []


@pytest.mark.asyncio
async def test_a_direct_read_neither_serves_nor_keeps_the_cache():
    # A follow's poll asks for what the backend holds now: the warm copy
    # is not served, and the read leaves the cache as it found it.
    ws, fetched = _counted_workspace()
    path = PathSpec.from_str_path("/data/f.count")
    await ws.cache.set("/data/f.count", b"WARM")
    whole, _ = await ws.dispatch("read", path, direct=True)
    window, _ = await ws.dispatch("read", path, offset=1, size=2, direct=True)
    assert (whole, window) == (b"BODY", b"OD")
    assert fetched == ["/data/f.count", "/data/f.count"]
    assert await ws.cache.get("/data/f.count") == b"WARM"
    await ws.cache.remove("/data/f.count")
    await ws.dispatch("read", path, direct=True)
    assert not await ws.cache.exists("/data/f.count")


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "path, raw", [("/data/f.txt", False), ("/data/f.count", True)]
)
async def test_a_natively_ranged_read_keeps_nothing(path: str, raw: bool):
    ws, _ = _counted_workspace(filetype=".count")
    await ws.vfs.write(path, b"0123456789")
    await ws.cache.remove(path)
    assert await ws.vfs.read(path, 2, 3, raw=raw) == b"234"
    assert ws.vfs.records[-1].bytes == 3
    assert not await ws.cache.exists(path)


@pytest.mark.asyncio
async def test_a_write_racing_the_fetch_keeps_the_read_out_of_the_cache():
    # The write lands after the fetch began, so the bytes it read may be
    # older than the file; keeping them would serve the old file. The
    # write keeps its own bytes, which the next read is served.
    ws, fetched = _counted_workspace(race=True)
    await ws.vfs.write("/data/f.count", b"STORED")
    await ws.cache.remove("/data/f.count")
    await ws.vfs.read("/data/f.count")
    assert await ws.vfs.read("/data/f.count") == b"NEWER"
    assert len(fetched) == 1


@pytest.mark.asyncio
async def test_a_render_is_neither_kept_nor_served_to_a_command():
    # The file cache holds what commands read under the path alone, so a
    # kept render would be what cat prints, and a kept cat what the
    # renderer read returns.
    ws, fetched = _counted_workspace(filetype=".count")
    await ws.vfs.write("/data/f.count", b"STORED")
    await ws.cache.remove("/data/f.count")
    assert await ws.vfs.read("/data/f.count") == b"BODY"
    assert not await ws.cache.exists("/data/f.count")
    out = await ws.shell("cat /data/f.count")
    assert await out.stdout_str() == "STORED"
    assert await ws.vfs.read("/data/f.count", 0, 2) == b"BO"
    assert await ws.vfs.read("/data/f.count") == b"BODY"
    assert fetched == ["/data/f.count"] * 3


@pytest.mark.asyncio
async def test_a_ranged_render_reaches_the_renderer_as_its_range():
    # A render is never kept, so filling the whole file for a range would
    # only render more than the read asked for.
    ws, _ = _counted_workspace()
    windows: list[tuple[int | None, int | None]] = []

    async def windowed(client, path: PathSpec, **kwargs) -> bytes:
        windows.append((kwargs.get("offset"), kwargs.get("size")))
        return b"RE"

    render(ws.mount("/data/").vfs, ".count", windowed)
    await ws.vfs.write("/data/f.count", b"STORED")
    assert await ws.vfs.read("/data/f.count", 0, 2) == b"RE"
    assert windows == [(0, 2)]


async def _render_count(client, path: PathSpec, **kwargs) -> bytes:
    return b"RENDER"


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "window, rendered",
    [((), b"RENDER"), ((0, 2), b"RE")],
    ids=["whole", "ranged"],
)
async def test_a_renderer_registered_after_the_probe_is_not_kept(
    window, rendered
):
    # The fill is chosen after the probe, but the op is resolved only
    # once the mount is ready; a renderer landing in between runs, and
    # its rendering must not become what cat reads, which is the counted
    # read's stored bytes. A ranged read on a store with no native range
    # fills the whole file too.
    ws, _ = _counted_workspace()
    await ws.vfs.write("/data/f.count", b"STORED")
    await ws.cache.remove("/data/f.count")
    mount = ws.mount("/data/")
    probe, ready = ws.cache.get_versioned, mount.ensure_ready
    probed = False

    async def probe_once(path, *args, **kwargs):
        nonlocal probed
        probed = True
        return await probe(path, *args, **kwargs)

    async def register_after_probe():
        if probed and not mount.renders(".count"):
            render(mount.vfs, ".count", _render_count)
        await ready()

    ws.cache.get_versioned = probe_once
    mount.ensure_ready = register_after_probe
    assert await ws.vfs.read("/data/f.count", *window) == rendered
    assert not await ws.cache.exists("/data/f.count")
    out = await ws.shell("cat /data/f.count")
    assert await out.stdout_str() == "BODY"


@pytest.mark.asyncio
async def test_a_path_the_line_retracted_is_not_served_from_the_cache():
    # A copy still running has recorded that it replaced the path, but the
    # dispatcher evicts only once the copy ends.
    tape = Tape()
    with Workspace({"/tape/": tape}, mode=MountMode.WRITE) as ws:
        await ws.dispatch("read", TAPE)
        scope = RecordingScope()
        try:
            record("copy", TAPE.virtual, "tape", 0, start_op())
            await ws.dispatch("read", TAPE)
        finally:
            scope.close()
        assert tape.reads == 2


class _RetainedReadPolicy(Policy):
    def __init__(self) -> None:
        self.stage = ""
        self.seen: list[tuple[str, bytes | None]] = []

    async def pre_vfs(self, ctx: VfsContext) -> Action | None:
        if ctx.call.name == "read":
            self.seen.append(("pre", None))
            if self.stage == "pre":
                return Deny("pre sealed")
        return None

    async def post_vfs(self, ctx: VfsResultContext) -> Action | None:
        if ctx.call.name == "read":
            assert isinstance(ctx.result, bytes)
            self.seen.append(("post", ctx.result))
            if self.stage == "post":
                return Deny("post sealed")
        return None


@pytest.mark.asyncio
@pytest.mark.parametrize("path", ["/data/file", "/unmounted"])
async def test_retained_read_runs_current_pre_and_post_policy_without_fetch(
    path, monkeypatch
):
    policy = _RetainedReadPolicy()
    ws = Workspace({"/data": RAMVFS()}, policies=[policy])
    call = AsyncMock(side_effect=AssertionError("unexpected backend call"))
    monkeypatch.setattr(MountEntry, "call", call)
    try:
        for stage in ("pre", "post", ""):
            policy.stage = stage
            policy.seen.clear()
            if stage:
                with pytest.raises(PolicyDenied) as failure:
                    await ws.vfs.dispatch(
                        "read", path_of(path), retained=b"secret"
                    )
                assert failure.value.errno == errno.EACCES
            else:
                result, _ = await ws.vfs.dispatch(
                    "read", path_of(path), retained=b"secret"
                )
                assert result == b"secret"
            expected = [("pre", None)]
            if stage != "pre":
                expected.append(("post", b"secret"))
            assert policy.seen == expected
        call.assert_not_awaited()
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_hidden_retained_read_is_refused_before_policy_and_restored(
    monkeypatch,
):
    policy = _RetainedReadPolicy()
    ws = Workspace({"/data": RAMVFS()}, policies=[policy])
    session = ws.create_session(
        "reader", profile={"paths": {"hide": ["/data/f"]}}
    )
    call = AsyncMock(side_effect=AssertionError("unexpected backend call"))
    monkeypatch.setattr(MountEntry, "call", call)
    token = set_current_session(session)
    try:
        with pytest.raises(FileNotFoundError):
            await ws.vfs.dispatch(
                "read", path_of("/data/f"), retained=b"secret"
            )
        assert policy.seen == []
        await ws.set_session_profile("reader", {})
        result, _ = await ws.vfs.dispatch(
            "read", path_of("/data/f"), retained=b"secret"
        )
        assert result == b"secret"
        assert ws.vfs.records == []
        call.assert_not_awaited()
    finally:
        reset_caller(token)
        await ws.close()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "op,data", [("read", None), ("read", "secret"), ("write", b"secret")]
)
async def test_retained_is_an_internal_bytes_read_argument(op, data):
    ws = Workspace({"/": RAMVFS()})
    try:
        with pytest.raises(TypeError, match="retained is only valid"):
            await ws.vfs.dispatch(op, path_of("/file"), retained=data)
    finally:
        await ws.close()


@pytest.mark.asyncio
@pytest.mark.parametrize("path", ["/data/file", "/unmounted"])
async def test_retained_stat_runs_current_policy_without_backend(
    path, monkeypatch
):
    stage = ""
    seen = []
    row = FileStat(
        name="file", type=FileType.FILE, size=None, extra={"tag": "kept"}
    )

    class RetainedStatPolicy(Policy):
        async def pre_vfs(self, ctx):
            if ctx.call.name == "stat":
                seen.append("pre")
                if stage == "pre":
                    return Deny("stat sealed")
            return None

        async def post_vfs(self, ctx):
            if ctx.call.name == "stat":
                seen.append("post")
                assert ctx.result == row
                if stage == "post":
                    return Deny("stat result sealed")
            return None

    ws = Workspace({"/data": RAMVFS()}, policies=[RetainedStatPolicy()])
    call = AsyncMock(
        side_effect=AssertionError("retained stat reached backend")
    )
    monkeypatch.setattr(MountEntry, "call", call)
    session = ws.create_session("reader")
    token = set_current_session(session)
    try:
        for stage in ("pre", "post", ""):
            seen.clear()
            if stage:
                with pytest.raises(PolicyDenied):
                    await ws.vfs.dispatch("stat", path_of(path), retained=row)
            else:
                result, _ = await ws.vfs.dispatch(
                    "stat", path_of(path), retained=row
                )
                assert result == row
            assert seen == (["pre"] if stage == "pre" else ["pre", "post"])
        await ws.set_session_profile("reader", {"paths": {"hide": [path]}})
        seen.clear()
        with pytest.raises(FileNotFoundError):
            await ws.vfs.dispatch("stat", path_of(path), retained=row)
        assert seen == []
        await ws.set_session_profile("reader", {})
        assert (await ws.vfs.dispatch("stat", path_of(path), retained=row))[
            0
        ] == row
        call.assert_not_awaited()
    finally:
        reset_caller(token)
        await ws.close()


@pytest.mark.asyncio
@pytest.mark.parametrize("fresh", [False, True])
@pytest.mark.parametrize("now", ["v1", "v2"])
async def test_a_command_reads_what_it_read_ahead_before_a_newer_copy(
    fresh, now
):
    reads: list[str] = []

    class Stamped(CachingRAM):
        read_revalidatable = True

        async def stat(self, path):
            return replace(await super().stat(path), fingerprint=now)

        async def read(self, path, *args, **kwargs):
            reads.append(path.virtual)
            return await super().read(path, *args, **kwargs)

    vfs = Stamped()
    vfs._store.files["/f"] = b"backend"
    policy = ReadSpec(policy=ReadPolicy.FRESH) if fresh else ReadSpec()
    ws = Workspace({"/data": Mount(vfs, read=policy)}, cache=CacheConfig())
    path = path_of("/data/f")
    manager = ws.registry.mount_for("/data/f").cache_manager

    async def ahead() -> bytes:
        publish_read("/data/f", b"old", "v1")
        return b"old"

    try:
        async with command_scope():
            await manager.fill(path, ahead, ahead=True)
            await manager.drop(outside=True)
            # Another command's read, since the drop.
            await ws.cache.set("/data/f", b"new", fingerprint="v2")
            served, _ = await ws.dispatch("read", path)
        assert served == (b"new" if fresh and now == "v2" else b"old")
        assert reads == []
        # The newer copy is there for the next command, whatever A was served.
        assert await ws.cache.get("/data/f") == b"new"
    finally:
        await ws.close()
