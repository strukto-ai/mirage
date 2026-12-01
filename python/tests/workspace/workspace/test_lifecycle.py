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
import errno
import gc
import io
import os
import threading
from uuid import uuid4

import pytest

from mirage.bridge.sync import soon
from mirage.cache.file.config import CacheConfig
from mirage.cache.index.config import (
    IndexConfig,
    LookupStatus,
    RedisIndexConfig,
)
from mirage.commands.cli.types import CLI, CLIHandler
from mirage.commands.config import Command
from mirage.commands.spec import Argument, CommandSpec
from mirage.core.api.client import SessionPool
from mirage.execution.job import JobState
from mirage.execution.ram import RAMExecutionStore
from mirage.io import IOResult
from mirage.machine.handle import MachineHandle
from mirage.machine.types import MachineOwner, MachineStart
from mirage.runtime.base import Runtime
from mirage.runtime.python.host.fs import HostFs
from mirage.runtime.python.host.open import make_open
from mirage.runtime.types import RunResult
from mirage.shell.console import (
    Channel,
    ConsoleChunk,
    ConsoleStore,
    RAMConsoleStore,
)
from mirage.types import (
    CapacityResult,
    CapacityState,
    FileStat,
    FileType,
    MountMode,
    PathSpec,
)
from mirage.utils.abort import MirageAbortError
from mirage.vfs.call import vfs_call
from mirage.vfs.ram import RAMVFS
from mirage.vfs.types import Effect
from mirage.workspace import Workspace
from mirage.workspace.executor.builtins.shared import expand_operands
from mirage.workspace.mount.namespace import RAMNamespaceStore
from mirage.workspace.mount.spec import Mount
from mirage.workspace.snapshot import to_state_dict
from mirage.workspace.store import RAMWorkspaceStateStore
from mirage.workspace.types import ExecutionNode
from tests.fixtures.vfs_io import override

_RELEASE: list[asyncio.Event] = []


@pytest.mark.parametrize("fail_close", [False, True])
def test_sync_adapter_owner_drains_pools_and_joins_on_concurrent_close(
    monkeypatch, fail_close
):
    vfs = RAMVFS()
    ws = Workspace({"/": vfs}, mode=MountMode.WRITE)
    pool = SessionPool()
    original_close = vfs.close
    closes = []

    async def get():
        return asyncio.get_running_loop(), pool.get()

    owner, session = ws._run_sync(get, "get")
    assert ws._run_sync(get, "get") == (owner, session)

    async def close_mount():
        closes.append(asyncio.get_running_loop())
        await pool.close()
        await original_close()
        if fail_close:
            raise ValueError("close failed")

    async def close_twice():
        return await asyncio.gather(
            ws.close(), ws.close(), return_exceptions=True
        )

    monkeypatch.setattr(vfs, "close", close_mount)
    results = asyncio.run(close_twice())
    assert closes == [owner]
    assert session.closed
    assert owner.is_closed()
    assert not ws._sync_bridge._thread.is_alive()
    if fail_close:
        assert all(isinstance(result, ValueError) for result in results)
    else:
        assert results == [None, None]
    with pytest.raises(RuntimeError, match="Workspace is closed"):
        ws._run_sync(get, "get")


@pytest.mark.asyncio
async def test_close_keeps_loop_responsive_while_kernel_unmount_blocks(
    monkeypatch,
):
    entered, release = threading.Event(), threading.Event()
    ws = Workspace({})

    def unmount():
        entered.set()
        assert release.wait(2)

    monkeypatch.setattr(ws._kernel_mounts, "close", unmount)
    closing = asyncio.create_task(ws.close())
    try:
        assert await asyncio.to_thread(entered.wait, 1)
        await asyncio.sleep(0)
        assert not closing.done()
    finally:
        release.set()
        await closing


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "action",
    ["glob", "midpath", "metadata", "touch", "chmod", "chown", "chgrp"],
)
async def test_first_mount_access_prepares_expansion(action):
    ancestor = RAMVFS()
    ws = Workspace({"/": ancestor}, index=IndexConfig(ttl=600))
    shared = ws.mount("/").index_store
    replacement = RAMVFS()
    replacement.load_state(
        {
            "dirs": ["/", "/dir"],
            "files": {
                "/fresh.txt": b"new",
                "/dir/fresh.txt": b"new",
                "/file": b"new",
            },
        }
    )
    directory = "/data/dir" if action == "midpath" else "/data"
    await shared.set_dir(
        directory,
        [
            (
                "stale.txt",
                FileStat(
                    name="stale.txt", type=FileType.FILE, fingerprint="old"
                ),
            )
        ],
    )
    ws.add_mount("/data", replacement, MountMode.WRITE)
    try:
        if action == "metadata":
            expanded = await expand_operands(
                ws._namespace,
                ws.dispatch,
                [
                    PathSpec(
                        virtual="/data/*.txt",
                        directory="/data/",
                        vfs_path="*.txt",
                        pattern="*.txt",
                        resolved=False,
                    )
                ],
            )
            assert [p.virtual for p in expanded] == ["/data/fresh.txt"]
        elif action in {"touch", "chmod", "chown", "chgrp"}:
            command = {
                "touch": "touch",
                "chmod": "chmod 600",
                "chown": "chown 123",
                "chgrp": "chgrp 456",
            }[action]
            result = await ws.shell(command + " /data/*.txt")
            assert result.exit_code == 0, result.stderr
            assert (
                await ws.shell("echo /data/*.txt")
            ).stdout == b"/data/fresh.txt\n"
        else:
            pattern = "/data/*/*.txt" if action == "midpath" else "/data/*.txt"
            result = await ws.shell("echo " + pattern)
            assert result.stdout == f"{directory}/fresh.txt\n".encode()
    finally:
        await ws.close()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "line",
    [
        "(exec 3</data/file; cat <&3)",
        "x=$(exec 3</data/file)",
        "exec 3</data/file | cat",
        "{ exec 3</data/file; } & wait",
        "bash -c 'exec 3</data/file'",
        "cat <(exec 3</data/file)",
    ],
)
async def test_a_child_shell_closes_what_it_opened(line):
    vfs = RAMVFS()
    vfs.load_state({"files": {"/file": b"seed"}})
    ws = Workspace({"/data": vfs})
    try:
        result = await ws.shell(line)
        assert result.exit_code == 0
        assert result.stdout in (b"", b"seed", None)
        await asyncio.wait_for(ws.unmount("/data"), timeout=5)
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_unmount_waits_for_an_inflight_cache_write(monkeypatch):
    class CachedRAM(RAMVFS):
        caches_reads = True

    old = CachedRAM()
    old.load_state({"files": {"/file": b"old"}})
    ws = Workspace({"/data": old}, cache=CacheConfig())
    entered = asyncio.Event()
    release = asyncio.Event()
    write_cache = ws.cache.set

    async def blocked_set(*args, **kwargs):
        entered.set()
        await release.wait()
        await write_cache(*args, **kwargs)

    monkeypatch.setattr(ws.cache, "set", blocked_set)
    reading = asyncio.create_task(ws.shell("cat /data/file"))
    removing = None
    try:
        await asyncio.wait_for(entered.wait(), timeout=5)
        removing = asyncio.create_task(ws.unmount("/data"))
        await asyncio.sleep(0)
        assert not removing.done()
        with pytest.raises(ValueError, match="duplicate mount prefix"):
            ws.add_mount("/data", CachedRAM())
        release.set()
        await asyncio.wait_for(asyncio.gather(reading, removing), timeout=5)
        assert await ws.cache.get("/data/file") is None
        replacement = CachedRAM()
        replacement.load_state({"files": {"/file": b"new"}})
        ws.add_mount("/data", replacement)
        assert (await ws.shell("cat /data/file")).stdout == b"new"
    finally:
        release.set()
        await asyncio.gather(
            reading, *([removing] if removing else []), return_exceptions=True
        )
        await ws.close()


@pytest.mark.asyncio
@pytest.mark.parametrize("cancel", [False, True])
async def test_vfs_cannot_be_remounted_while_close_is_pending(
    monkeypatch, cancel
):
    vfs = RAMVFS()
    ws = Workspace({"/data": vfs})
    entered = asyncio.Event()
    release = asyncio.Event()
    closed = asyncio.Event()
    close = vfs.close

    async def blocked_close():
        entered.set()
        await release.wait()
        await close()
        closed.set()

    monkeypatch.setattr(vfs, "close", blocked_close)
    removing = asyncio.create_task(ws.unmount("/data"))
    try:
        await asyncio.wait_for(entered.wait(), timeout=5)
        if cancel:
            removing.cancel()
            with pytest.raises(asyncio.CancelledError):
                await removing
        for prefix in ("/data", "/alias"):
            with pytest.raises(ValueError, match="VFS is being unmounted"):
                ws.add_mount(prefix, vfs)
        release.set()
        await asyncio.wait_for(closed.wait(), timeout=5)
        await asyncio.sleep(0)
        if not cancel:
            await removing
        with pytest.raises(ValueError, match="VFS is closed"):
            ws.add_mount("/data", vfs)
        with pytest.raises(ValueError, match="VFS is closed"):
            Workspace({"/data": vfs})
        ws.add_mount("/data", RAMVFS())
    finally:
        release.set()
        await asyncio.gather(removing, return_exceptions=True)
        await ws.close()


@pytest.mark.asyncio
@pytest.mark.parametrize("change", ["replace", "shadow", "reveal"])
async def test_retired_command_cannot_cache_bytes_for_replacement_mount(
    change,
):
    shadow = change == "shadow"

    class CachedRAM(RAMVFS):
        caches_reads = True

    old = CachedRAM()
    old.load_state({"files": {"/data/file" if shadow else "/file": b"old"}})
    replacement = CachedRAM()
    replacement.load_state(
        {"files": {"/data/file" if change == "reveal" else "/file": b"new"}}
    )
    entered = asyncio.Event()
    release = asyncio.Event()

    async def gate(config, paths, texts, ctx):
        entered.set()
        await release.wait()
        return None, IOResult()

    prefix = "/" if shadow else "/data"
    mounts = {prefix: old}
    if change == "reveal":
        mounts["/"] = replacement
    ws = Workspace(mounts, cache=CacheConfig())
    ws.register_cli(
        "gate",
        CLI(spec=CommandSpec(name="gate"), handlers={"": CLIHandler(fn=gate)}),
    )
    running = asyncio.create_task(ws.shell("cat /data/file; gate"))
    try:
        await asyncio.wait_for(entered.wait(), timeout=5)
        if not shadow:
            await ws.unmount("/data")
        if change != "reveal":
            ws.add_mount("/data", replacement)
        release.set()
        result = await asyncio.wait_for(running, timeout=5)
        assert result.stdout == b"old"
        assert (await ws.shell("cat /data/file")).stdout == b"new"
        assert await ws.cache.get("/data/file") == b"new"
    finally:
        release.set()
        await asyncio.gather(running, return_exceptions=True)
        await ws.close()


@pytest.mark.asyncio
@pytest.mark.parametrize("fail_eviction", [False, True])
@pytest.mark.parametrize("cache_kind", ["file", "index"])
async def test_unmount_keeps_prefix_reserved_until_cache_cleanup(
    monkeypatch, fail_eviction, cache_kind
):
    vfs = RAMVFS()
    vfs.load_state({"files": {"/file": b"old"}})
    ws = Workspace({"/data": vfs}, mode=MountMode.WRITE, cache=CacheConfig())
    cache = ws.cache
    entered = asyncio.Event()
    release = asyncio.Event()
    store = cache if cache_kind == "file" else ws.mount("/data").index_store
    method = "remove" if cache_kind == "file" else "invalidate_prefix"
    evict = getattr(store, method)

    async def blocked_evict(prefix, **kwargs):
        entered.set()
        await release.wait()
        if fail_eviction:
            raise RuntimeError("cache unavailable")
        await evict(prefix, **kwargs)

    monkeypatch.setattr(store, method, blocked_evict)
    await cache.set("/data", b"root")
    await cache.set("/data/file", b"old")
    await cache.set("/database/file", b"peer")
    # The shell finds cat on PATH before the unmount starts: a search
    # during it reads the index the unmount's cleanup holds, and would
    # wait out the cleanup this test keeps blocked.
    await ws.shell("hash cat")
    removing = asyncio.create_task(ws.unmount("data/"))
    try:
        await asyncio.wait_for(entered.wait(), timeout=5)
        with pytest.raises(ValueError, match="duplicate mount prefix"):
            ws.add_mount("/data", RAMVFS())
        with pytest.raises(OSError) as reading:
            await ws.vfs.readdir("/data")
        assert reading.value.errno == errno.EBUSY
        with pytest.raises(OSError) as writing:
            await ws.vfs.write("/data/file", b"changed")
        assert writing.value.errno == errno.EBUSY
        for line in ("cat /data/file", "echo changed > /data/file"):
            assert (await ws.shell(line)).exit_code != 0
        assert vfs.get_state()["files"]["/file"] == b"old"
        release.set()
        if fail_eviction:
            with pytest.raises(RuntimeError, match="cache unavailable"):
                await removing
            assert ws.mount("/data").vfs is vfs
            monkeypatch.setattr(store, method, evict)
            await ws.unmount("/data")
        else:
            await removing
        assert await cache.get("/data") is None
        assert await cache.get("/data/file") is None
        assert await cache.get("/database/file") == b"peer"
        ws.add_mount("/data", RAMVFS())
    finally:
        release.set()
        await asyncio.gather(removing, return_exceptions=True)
        await ws.close()


@pytest.mark.asyncio
@pytest.mark.parametrize("store_kind", ["ram", "redis"])
@pytest.mark.parametrize("shadow", [False, True])
async def test_mount_change_invalidates_index_before_replacement(
    store_kind, shadow
):
    config = IndexConfig()
    if store_kind == "redis":
        url = os.environ.get("REDIS_URL")
        if not url:
            pytest.skip("REDIS_URL not set")
        config = RedisIndexConfig(url=url, key_prefix=f"lifecycle:{uuid4()}:")
    ws = Workspace({"/" if shadow else "/data": RAMVFS()}, index=config)
    index = ws.mount("/" if shadow else "/data").index_store
    entry = FileStat(name="private.txt", type=FileType.FILE, fingerprint="old")
    try:
        await index.put("/data", entry)
        for path in ("/data", "/data/nested", "/database"):
            await index.set_dir(path, [("private.txt", entry)])
        if not shadow:
            await ws.unmount("/data")
        ws.add_mount("/data", RAMVFS())
        if shadow:
            assert await ws.vfs.readdir("/data") == []
        for candidate in (index, ws.mount("/data").index_store):
            for path in (
                "/data",
                "/data/private.txt",
                "/data/nested/private.txt",
            ):
                assert (
                    await candidate.get(path)
                ).status == LookupStatus.NOT_FOUND
            for path in ("/data", "/data/nested"):
                assert (await candidate.list_dir(path)).entries in (None, [])
        assert (await index.list_dir("/database")).entries == [
            "/database/private.txt"
        ]
    finally:
        await index.clear()
        await ws.close()


def _workspace() -> Workspace:
    return Workspace({"/m": (RAMVFS(), MountMode.WRITE)}, mode=MountMode.WRITE)


async def _deaf_run(job):
    """A runner that swallows the cancel and keeps going.

    Deliberately not ``sleep``: that is the one command which consumes
    the signal, so it settles through its own runner and would pass even
    when teardown merely requests a cancel. Only settling in teardown
    ends this one.

    Args:
        job: the job being run, whose console proves it started.
    """
    await job.console.emit(Channel.STDOUT, b"partial")
    release = asyncio.Event()
    _RELEASE.append(release)
    try:
        await asyncio.sleep(30)
    except asyncio.CancelledError:
        await release.wait()
    return IOResult(exit_code=0), ExecutionNode(command="deaf", exit_code=0)


async def _submit_deaf(ws: Workspace):
    """Start a deaf job and return it once it is genuinely running.

    Args:
        ws (Workspace): workspace whose table receives the job.
    """
    job = await ws.job_table.submit(command="deaf", run=_deaf_run, cwd="/")
    while not await job.console.snapshot(Channel.STDOUT):
        await asyncio.sleep(0)
    return job


@pytest.mark.asyncio
async def test_close_settles_a_job_that_ignores_the_cancel():
    """Teardown records the outcome, it does not only request a cancel.

    A bare cancel leaves the job RUNNING with no ending chunk, so anyone
    parked on ``wait_finished`` waits forever on a workspace that is
    already gone. The console ends promptly, while workspace teardown
    waits for the managed runner before closing its mounts.
    """
    _RELEASE.clear()
    ws = _workspace()
    job = await _submit_deaf(ws)
    try:
        closing = asyncio.create_task(ws.close())
        await asyncio.wait_for(job.console.wait_finished(), timeout=2)
        assert not closing.done()
        for release in _RELEASE:
            release.set()
        await asyncio.wait_for(closing, timeout=5)

        assert job.signal is not None
        assert job.exit_code == 137
        await asyncio.wait_for(job.console.wait_finished(), timeout=2)
    finally:
        # Unconditional: a failed assertion above must still unblock the
        # runner, or the pending task turns a clean failure into a hang
        # at loop teardown.
        for release in _RELEASE:
            release.set()
        await asyncio.sleep(0)

    # The runner unwinding afterwards must not reopen or relabel it.
    assert job.signal is not None


class _LateWriteStore(RAMConsoleStore):
    """A RAM console that records every write landing after close.

    A Redis console reconnects for such a write, and nothing closes that
    client again. ``gate`` holds writes back until the test opens it.
    """

    def __init__(self) -> None:
        super().__init__()
        self.gate = asyncio.Event()
        self.late: list[Channel] = []

    async def append(self, channel: Channel, data: bytes) -> ConsoleChunk:
        await self.gate.wait()
        if self.closed:
            self.late.append(channel)
        return await super().append(channel, data)


class _OneConsole(RAMExecutionStore):
    """A job store whose every job writes one given console.

    Args:
        store (RAMConsoleStore): the console.
    """

    def __init__(self, store: RAMConsoleStore) -> None:
        super().__init__()
        self._store = store

    def console(self, name: str) -> ConsoleStore:
        return self._store


@pytest.mark.asyncio
async def test_close_keeps_a_console_open_until_its_runner_settles():
    """A disowned job killed by pid settles in its own task.

    It writes its ending as it unwinds, and teardown must not close the
    console under those writes: a console is its job store's, not the
    workspace's, to close.
    """
    store = _LateWriteStore()
    started = asyncio.Event()

    async def run(job):
        started.set()
        await asyncio.sleep(30)

    ws = Workspace(
        {"/m": (RAMVFS(), MountMode.WRITE)},
        mode=MountMode.WRITE,
    )
    ws.job_table.store = _OneConsole(store)
    job = await ws.job_table.submit(command="sleep 30", run=run, cwd="/")
    await asyncio.wait_for(started.wait(), timeout=2)
    await ws.job_table.disown(job.id)
    assert job.process is not None and job.process.terminate()

    async def killed():
        while job.state == JobState.RUNNING:
            await asyncio.sleep(0)

    await asyncio.wait_for(killed(), timeout=2)
    closing = asyncio.create_task(ws.close())
    await asyncio.sleep(0.05)
    store.gate.set()
    await asyncio.wait_for(closing, timeout=5)

    assert store.late == []
    assert not store.closed


@pytest.mark.asyncio
async def test_close_is_idempotent_with_a_job_running():
    _RELEASE.clear()
    ws = _workspace()
    job = await _submit_deaf(ws)
    try:
        closing = asyncio.create_task(ws.close())
        await asyncio.wait_for(job.console.wait_finished(), timeout=2)
        for release in _RELEASE:
            release.set()
        await asyncio.wait_for(closing, timeout=5)
        await asyncio.wait_for(ws.close(), timeout=5)

        assert job.signal is not None
    finally:
        for release in _RELEASE:
            release.set()
        await asyncio.sleep(0)


async def _leave_a_job_running() -> int | None:
    with Workspace({"/data": RAMVFS()}, mode=MountMode.WRITE) as ws:
        await ws.shell("sleep 30 &")
        job = ws.job_table.all_running_jobs()[0]
    return job.signal


def test_a_with_block_exits_inside_a_loop_with_a_job_running():
    # The job runs on the loop the block exits inside, which runs nothing
    # until the exit returns, so the close cannot wait for it.
    statuses: list[int | None] = []
    worker = threading.Thread(
        target=lambda: statuses.append(asyncio.run(_leave_a_job_running())),
        daemon=True,
    )
    worker.start()
    worker.join(timeout=10)
    assert statuses == [9]


@pytest.mark.asyncio
@pytest.mark.parametrize("blocked_phase", ["runtime", "vfs"])
async def test_close_refuses_lifecycle_changes_but_allows_runtime_drain(
    monkeypatch, blocked_phase
):
    entered = asyncio.Event()
    release = asyncio.Event()
    vfs = RAMVFS()
    ws = Workspace({"/m": (vfs, MountMode.WRITE)})
    closes = []
    drained = []

    async def cli(config, paths, texts, ctx):
        return None, IOResult()

    spec = CLI(
        spec=CommandSpec(name="held"), handlers={"": CLIHandler(fn=cli)}
    )
    ws.register_cli("held", spec)

    class DrainingRuntime(Runtime):
        name = "draining"

        async def close(self):
            closes.append("runtime")
            if blocked_phase == "runtime":
                entered.set()
                await release.wait()
            await ws.vfs.write("/m/journal.txt", b"drained")

    close_vfs = vfs.close

    async def closing_vfs():
        closes.append("vfs")
        if blocked_phase == "vfs":
            entered.set()
            await release.wait()
        drained.append(await ws.vfs.read("/m/journal.txt"))
        await close_vfs()

    monkeypatch.setattr(vfs, "close", closing_vfs)
    runtime = DrainingRuntime()
    ws.add_machine(runtime.name, runtime)
    closing = asyncio.create_task(ws.close())
    try:
        await asyncio.wait_for(entered.wait(), timeout=5)
        for mutate in (
            lambda: ws.add_mount("/late", RAMVFS()),
            lambda: ws.set_mount_mode("/m", MountMode.READ),
            lambda: ws.add_machine(runtime.name, runtime),
            lambda: ws.register_cli("late", spec),
        ):
            with pytest.raises(RuntimeError, match="Workspace is closed"):
                mutate()
        with pytest.raises(RuntimeError, match="Workspace is closed"):
            await ws.unregister_cli("held")
        with pytest.raises(RuntimeError, match="Workspace is closed"):
            await ws.unmount("/m")
        with pytest.raises(RuntimeError, match="Workspace is closed"):
            await ws.set_session_profile(ws.default_session_id, {})
    finally:
        release.set()
        await asyncio.wait_for(asyncio.gather(closing, ws.close()), timeout=5)

    assert closes == ["runtime", "vfs"]
    assert drained == [b"drained"]


@pytest.mark.asyncio
async def test_unmount_preserves_operations_of_each_surviving_vfs():
    class LabeledRAM(RAMVFS):
        def __init__(self, label):
            super().__init__()
            self.label = label
            self.closes = 0

        @vfs_call(effect=Effect.READ)
        async def identity(self, path):
            if self.closes:
                raise RuntimeError("VFS closed")
            return self.label.encode()

        async def close(self):
            self.closes += 1
            await super().close()

    class SpecializedRAM(LabeledRAM):
        @vfs_call(effect=Effect.READ)
        async def unique(self, path):
            return self.label.encode()

    first = LabeledRAM("first")
    second = SpecializedRAM("second")
    third = LabeledRAM("third")
    ws = Workspace({})

    async def identity(path, name="identity"):
        result, _ = await ws.dispatch(name, PathSpec.from_str_path(path))
        return result.decode()

    try:
        ws.add_mount("/first", first)
        ws.add_mount("/second", second)
        ws.add_mount("/third", third)
        assert await identity("/first/file") == "first"
        assert await identity("/second/file") == "second"
        assert await identity("/third/file") == "third"
        await ws.unmount("/second")
        assert second.closes == 1
        assert await identity("/first/file") == "first"
        assert await identity("/third/file") == "third"
        with pytest.raises(OSError) as missing:
            await identity("/first/file", "unique")
        assert missing.value.errno == errno.ENOTSUP
        await ws.unmount("/third")
        assert await identity("/first/file") == "first"
        assert await ws.vfs.readdir("/")
    finally:
        await ws.close()


@pytest.mark.asyncio
@pytest.mark.parametrize("secondary", [False, True])
@pytest.mark.parametrize("failure", [False, True])
async def test_close_settles_pending_profile_persistence(
    monkeypatch, secondary, failure
):
    ws = Workspace({})
    await ws.ensure_sessions_loaded()
    ws.create_session("peer")
    await ws.flush_sessions()
    session_id = "peer" if secondary else ws.default_session_id
    store = ws.state_store.sessions(ws.workspace_id)
    entered, release = asyncio.Event(), asyncio.Event()
    events = []
    cas_set = store.cas_set
    close_store = ws.state_store.close

    async def delayed_write(*args):
        entered.set()
        await release.wait()
        try:
            assert "store-closed" not in events
            if failure:
                raise RuntimeError("store unavailable")
            return await cas_set(*args)
        finally:
            events.append("write-finished")

    async def tracked_close():
        events.append("store-closed")
        await close_store()

    monkeypatch.setattr(store, "cas_set", delayed_write)
    monkeypatch.setattr(ws.state_store, "close", tracked_close)
    updating = asyncio.create_task(
        ws.set_session_profile(
            session_id, {"paths": {"hide": ["/data/secret"]}}
        )
    )
    closing = None
    try:
        await asyncio.wait_for(entered.wait(), 5)
        closing = asyncio.create_task(ws.close())
        await asyncio.sleep(0)
        assert not closing.done()
        assert events == []
        with pytest.raises(RuntimeError, match="Workspace is closed"):
            await ws.set_session_profile(session_id, {})
        with pytest.raises(TimeoutError):
            await asyncio.wait_for(asyncio.shield(closing), timeout=0.03)
        release.set()
        if failure:
            with pytest.raises(RuntimeError, match="store unavailable"):
                await updating
        else:
            assert await updating is ws.get_session(session_id)
        await asyncio.wait_for(closing, 5)
        assert events == ["write-finished", "store-closed"]
    finally:
        release.set()
        await asyncio.gather(updating, return_exceptions=True)
        if closing is not None:
            await closing
        await ws.close()


@pytest.mark.asyncio
@pytest.mark.parametrize("drop", [False, True])
async def test_close_settles_a_metadata_write_in_flight(monkeypatch, drop):
    ws = Workspace({})
    store = ws.state_store
    entered, release = asyncio.Event(), asyncio.Event()
    events = []
    cas_set_meta = store.cas_set_meta
    drop_state = store.drop
    close_store = store.close

    async def delayed_meta(*args):
        entered.set()
        await release.wait()
        try:
            return await cas_set_meta(*args)
        finally:
            events.append("meta-written")

    async def tracked_drop(workspace_id):
        events.append("state-dropped")
        await drop_state(workspace_id)

    async def tracked_close():
        events.append("store-closed")
        await close_store()

    monkeypatch.setattr(store, "cas_set_meta", delayed_meta)
    monkeypatch.setattr(store, "drop", tracked_drop)
    monkeypatch.setattr(store, "close", tracked_close)
    loading = asyncio.create_task(ws.ensure_sessions_loaded())
    closing = None
    try:
        await asyncio.wait_for(entered.wait(), 5)
        closing = asyncio.create_task(ws.delete() if drop else ws.close())
        with pytest.raises(TimeoutError):
            await asyncio.wait_for(asyncio.shield(closing), timeout=0.03)
        assert events == []
        release.set()
        await asyncio.wait_for(loading, 5)
        await asyncio.wait_for(closing, 5)
        assert events == [
            "meta-written",
            *(["state-dropped"] if drop else []),
            "store-closed",
        ]
    finally:
        release.set()
        await asyncio.gather(loading, return_exceptions=True)
        if closing is not None:
            await asyncio.gather(closing, return_exceptions=True)
        await ws.close()


def test_close_lands_a_stream_the_collector_closed(monkeypatch):
    vfs = RAMVFS()
    ws = Workspace({"/data/": vfs}, mode=MountMode.WRITE)
    loop = asyncio.new_event_loop()
    opener = make_open(ws.vfs, loop, HostFs(ws.vfs, loop))
    at_close = []
    close_vfs = vfs.close

    async def snapshot_close():
        at_close.append(vfs._store.files.get("/f"))
        await close_vfs()

    monkeypatch.setattr(vfs, "close", snapshot_close)
    enabled = gc.isenabled()
    gc.disable()
    try:
        stream = opener("/data/f", "wb", buffering=0)
        stream.write(b"landed")
        core = stream._handle.files._core
        release = core.release

        async def slow_release(fh):
            await asyncio.sleep(0.05)
            await release(fh)

        monkeypatch.setattr(core, "release", slow_release)
        cycle = [stream]
        cycle.append(cycle)
        del stream, cycle
        gc.collect()
    finally:
        if enabled:
            gc.enable()
    assert vfs._store.files.get("/f") == b""
    loop.run_until_complete(ws.close())
    loop.close()
    assert at_close == [b"landed"]


@pytest.mark.asyncio
async def test_close_lands_work_handed_while_its_jobs_settle(monkeypatch):
    vfs = RAMVFS()
    ws = Workspace({"/data/": vfs}, mode=MountMode.WRITE)
    landed: list[bool] = []
    at_close: list[list[bool]] = []
    close_vfs = vfs.close
    kill_all = ws.job_table.kill_all

    async def snapshot_close():
        at_close.append(list(landed))
        await close_vfs()

    async def land():
        await asyncio.sleep(0.05)
        landed.append(True)

    async def kill_and_hand():
        await kill_all()
        soon(asyncio.get_running_loop(), land())

    monkeypatch.setattr(vfs, "close", snapshot_close)
    monkeypatch.setattr(ws.job_table, "kill_all", kill_and_hand)
    await ws.close()
    # A job killed before its runner started hands its readers' release to
    # the loop as its task ends, after the close began.
    assert at_close == [[True]]


def test_sync_exit_leaves_a_metadata_write_to_its_blocked_loop(monkeypatch):
    owner = asyncio.new_event_loop()
    exited = threading.Event()
    results = []

    async def exit_during_write():
        ws = Workspace({})
        store = ws.state_store
        entered, release = asyncio.Event(), asyncio.Event()
        cas_set_meta = store.cas_set_meta

        async def delayed_meta(*args):
            entered.set()
            await release.wait()
            return await cas_set_meta(*args)

        monkeypatch.setattr(store, "cas_set_meta", delayed_meta)
        with ws:
            loading = asyncio.ensure_future(ws.ensure_sessions_loaded())
            await entered.wait()
        exited.set()
        release.set()
        results.extend(await asyncio.gather(loading, return_exceptions=True))

    worker = threading.Thread(
        target=owner.run_until_complete,
        args=(exit_during_write(),),
        daemon=True,
    )
    worker.start()
    assert exited.wait(10)
    worker.join(10)
    assert not worker.is_alive()
    owner.close()
    assert len(results) == 1


def test_sync_exit_waits_for_a_metadata_write_on_the_owner_loop(monkeypatch):
    caller = asyncio.new_event_loop()
    entered, release, exited = (threading.Event() for _ in range(3))
    events = []

    async def exit_during_write():
        ws = Workspace({})
        store = ws.state_store
        cas_set_meta = store.cas_set_meta
        close_store = store.close

        async def delayed_meta(*args):
            entered.set()
            await asyncio.to_thread(release.wait, 10)
            try:
                return await cas_set_meta(*args)
            finally:
                events.append("meta-written")

        async def tracked_close():
            events.append("store-closed")
            await close_store()

        monkeypatch.setattr(store, "cas_set_meta", delayed_meta)
        monkeypatch.setattr(store, "close", tracked_close)
        with ws:
            asyncio.run_coroutine_threadsafe(
                ws.ensure_sessions_loaded(), ws._vfs_loop
            )
            await asyncio.to_thread(entered.wait, 10)
        exited.set()

    worker = threading.Thread(
        target=caller.run_until_complete,
        args=(exit_during_write(),),
        daemon=True,
    )
    worker.start()
    try:
        assert entered.wait(10)
        assert not exited.wait(0.05)
        assert events == []
    finally:
        release.set()
    assert exited.wait(10)
    worker.join(10)
    assert not worker.is_alive()
    caller.close()
    assert events == ["meta-written", "store-closed"]


def test_sync_exit_waits_for_a_metadata_write_on_an_async_owner(monkeypatch):
    owner = asyncio.new_event_loop()
    worker = threading.Thread(target=owner.run_forever, daemon=True)
    worker.start()
    entered, release, exited = (threading.Event() for _ in range(3))
    events = []
    ws = Workspace({})
    store = ws.state_store
    cas_set_meta = store.cas_set_meta
    close_store = store.close

    async def delayed_meta(*args):
        entered.set()
        await asyncio.to_thread(release.wait, 10)
        try:
            return await cas_set_meta(*args)
        finally:
            events.append("meta-written")

    async def tracked_close():
        events.append("store-closed")
        await close_store()

    def exit_context():
        with ws:
            pass
        exited.set()

    monkeypatch.setattr(store, "cas_set_meta", delayed_meta)
    monkeypatch.setattr(store, "close", tracked_close)
    loading = asyncio.run_coroutine_threadsafe(
        ws.ensure_sessions_loaded(), owner
    )
    try:
        assert entered.wait(10)
        threading.Thread(target=exit_context, daemon=True).start()
        assert not exited.wait(0.05)
        assert events == []
    finally:
        release.set()
    assert exited.wait(10)
    loading.result(10)
    owner.call_soon_threadsafe(owner.stop)
    worker.join(10)
    owner.close()
    assert events == ["meta-written", "store-closed"]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "surface,streaming",
    [
        ("op", False),
        ("op", True),
        ("command", False),
        ("command", True),
        ("df", False),
    ],
)
@pytest.mark.parametrize("borrowed", [False, True])
async def test_unmount_waits_for_admitted_vfs_use(
    monkeypatch, surface, streaming, borrowed
):
    vfs = RAMVFS()
    entered = asyncio.Event()
    release = asyncio.Event()
    closed = False
    index_closed = False

    async def chunks():
        entered.set()
        await release.wait()
        assert not closed
        assert not index_closed
        yield b"value"

    async def read_body():
        if streaming:
            return chunks()
        entered.set()
        await release.wait()
        assert not closed
        assert not index_closed
        return b"value"

    async def read(accessor, scope, **kwargs):
        return await read_body()

    async def command(accessor, paths, texts, opts):
        return await read_body(), IOResult()

    async def capacity():
        entered.set()
        await release.wait()
        assert not closed
        assert not index_closed
        return CapacityResult(state=CapacityState.UNKNOWN)

    monkeypatch.setattr(vfs, "capacity", capacity)
    mounts = {"/data": vfs}
    owner = Workspace(mounts)
    ws = (
        await Workspace.from_state(await to_state_dict(owner), mounts=mounts)
        if borrowed
        else owner
    )
    override(vfs, "read", read)
    ws.mount("/data").register(
        Command(
            name="readvalue",
            spec=CommandSpec(
                arguments=(
                    Argument("paths", type="path", nargs="*", metavar=""),
                )
            ),
            vfs="ram",
            filetype=None,
            fn=command,
        )
    )
    close_vfs = vfs.close
    index = ws.mount("/data").index_store
    close_index = index.close

    async def close_index_store():
        nonlocal index_closed
        index_closed = True
        await close_index()

    monkeypatch.setattr(index, "close", close_index_store)

    async def close():
        nonlocal closed
        closed = True
        await close_vfs()

    monkeypatch.setattr(vfs, "close", close)

    async def consume():
        if surface == "df":
            result = await ws.shell("df /data")
            assert result.exit_code == 0
            return b"value"
        if surface == "command":
            return (await ws.shell("readvalue /data/file")).stdout
        value, _ = await ws.dispatch(
            "read", PathSpec.from_str_path("/data/file")
        )
        if isinstance(value, bytes):
            return value
        return b"".join([chunk async for chunk in value])

    running = asyncio.create_task(consume())
    removing = None
    try:
        await asyncio.wait_for(entered.wait(), 5)
        removing = asyncio.create_task(ws.unmount("/data"))
        async with asyncio.timeout(5):
            while ws._registry.try_mount_for_prefix("/data") is not None:
                await asyncio.sleep(0)
        assert not removing.done()
        assert not closed
        assert not index_closed
        release.set()
        assert await asyncio.wait_for(running, 5) == b"value"
        await asyncio.wait_for(removing, 5)
        assert closed == (not borrowed)
        assert index_closed
    finally:
        release.set()
        await asyncio.gather(
            running, *([removing] if removing else []), return_exceptions=True
        )
        await ws.close()
        await owner.close()


@pytest.mark.asyncio
@pytest.mark.parametrize("cancel_unmount", [False, True])
async def test_workspace_close_waits_for_vfs_retirements(
    monkeypatch, cancel_unmount
):
    vfs = RAMVFS()
    ws = Workspace({"/data": vfs})
    entered = asyncio.Event()
    release = asyncio.Event()
    events = []
    close_vfs = vfs.close
    close_store = ws.state_store.close

    async def retiring_close():
        entered.set()
        await release.wait()
        await close_vfs()
        events.append("vfs")

    async def store_close():
        events.append("store")
        await close_store()

    monkeypatch.setattr(vfs, "close", retiring_close)
    monkeypatch.setattr(ws.state_store, "close", store_close)
    removing = asyncio.create_task(ws.unmount("/data"))
    closing = None
    try:
        await asyncio.wait_for(entered.wait(), 5)
        if cancel_unmount:
            removing.cancel()
            with pytest.raises(asyncio.CancelledError):
                await removing
        closing = asyncio.create_task(ws.close())
        with pytest.raises(TimeoutError):
            await asyncio.wait_for(asyncio.shield(closing), 0.03)
        assert events == []
        release.set()
        await asyncio.wait_for(closing, 5)
        assert events == ["vfs", "store"]
    finally:
        release.set()
        await asyncio.gather(
            removing, *([closing] if closing else []), return_exceptions=True
        )
        await ws.close()


@pytest.mark.asyncio
async def test_unmount_drains_metadata_glob_and_its_index_writes(monkeypatch):
    vfs = RAMVFS()
    ws = Workspace({"/data": vfs}, index=IndexConfig(ttl=600))
    entered, release = asyncio.Event(), asyncio.Event()
    closed = False
    raw = ws.mount("/data").index_store
    close_vfs = vfs.close

    async def close():
        nonlocal closed
        closed = True
        await close_vfs()

    async def readdir(accessor, path, *, index, **kwargs):
        entered.set()
        await release.wait()
        assert not closed
        await index.set_dir(
            "/data",
            [
                (
                    "late",
                    FileStat(
                        name="late", type=FileType.FILE, fingerprint="late"
                    ),
                )
            ],
        )
        return []

    override(vfs, "readdir", readdir)
    monkeypatch.setattr(vfs, "close", close)
    expanding = asyncio.create_task(
        expand_operands(
            ws._namespace,
            ws.dispatch,
            [
                PathSpec(
                    virtual="/data/*",
                    directory="/data/",
                    vfs_path="*",
                    pattern="*",
                    resolved=False,
                )
            ],
        )
    )
    removing = None
    try:
        await asyncio.wait_for(entered.wait(), 5)
        removing = asyncio.create_task(ws.unmount("/data"))
        await asyncio.sleep(0.02)
        assert not removing.done()
        assert not closed
        release.set()
        await expanding
        await removing
        assert closed
        assert (await raw.list_dir("/data")).entries is None
    finally:
        release.set()
        await asyncio.gather(
            expanding,
            *([] if removing is None else [removing]),
            return_exceptions=True,
        )
        await ws.close()


@pytest.mark.asyncio
@pytest.mark.parametrize("kind", ["every", "one"])
async def test_unmount_drains_service_index_invalidation(monkeypatch, kind):
    vfs = RAMVFS()
    ws = Workspace({"/data": vfs})
    entered, release = asyncio.Event(), asyncio.Event()
    index = ws.mount("/data").index_store
    invalidate = index.invalidate
    invalidated = []

    async def delayed_invalidate():
        entered.set()
        await release.wait()
        assert not vfs.is_closed
        await invalidate()
        invalidated.append(True)

    monkeypatch.setattr(index, "invalidate", delayed_invalidate)
    updating = asyncio.create_task(
        ws._registry.drop_caches()
        if kind == "every"
        else ws.mount("/data").drop_caches()
    )
    removing = None
    try:
        await asyncio.wait_for(entered.wait(), 5)
        removing = asyncio.create_task(ws.unmount("/data"))
        await asyncio.sleep(0.02)
        assert not removing.done()
        assert not vfs.is_closed
        release.set()
        await updating
        await removing
        assert vfs.is_closed
        assert invalidated == [True]
    finally:
        release.set()
        await asyncio.gather(
            updating,
            *([] if removing is None else [removing]),
            return_exceptions=True,
        )
        await ws.close()


@pytest.mark.asyncio
@pytest.mark.parametrize("used", [False, True])
@pytest.mark.parametrize("wrapped", [False, True])
@pytest.mark.parametrize("unmount", [False, True])
async def test_restored_workspace_leaves_borrowed_mounts_open(
    used, wrapped, unmount
):
    vfs = RAMVFS()
    vfs.load_state({"files": {"/file": b"seed"}})
    ws = Workspace({"/data": vfs})
    state = await to_state_dict(ws)
    override = Mount(vfs, index=IndexConfig(ttl=37)) if wrapped else vfs
    replica = await Workspace.from_state(state, mounts={"/data": override})
    try:
        if used:
            assert (await replica.shell("cat /data/file")).stdout == b"seed"
        if unmount:
            await replica.unmount("/data")
            assert not vfs.is_closed
        await replica.close()
        assert not vfs.is_closed
        assert (await ws.shell("cat /data/file")).stdout == b"seed"
        await ws.close()
        assert vfs.is_closed
    finally:
        await replica.close()
        await ws.close()


def test_delete_clears_a_namespace_store_passed_in_directly():
    # A store handed in directly is where this workspace's links live,
    # so delete clears it too, not only the planes the state store owns.
    async def go():
        namespace = RAMNamespaceStore()
        ws = Workspace(
            {"/data/": RAMVFS()},
            mode=MountMode.WRITE,
            namespace_store=namespace,
        )
        await namespace.set("/data/l", {"mode": 0o600})
        await ws.delete()
        return await namespace.load()

    assert asyncio.run(go()) == {}


def test_delete_after_close_refuses_rather_than_keep_the_state_quietly():
    # close() closed the stores the state lives in, so a later delete
    # has nothing it can drop; it says so instead of answering success.
    async def go():
        ws = Workspace({"/data/": RAMVFS()}, mode=MountMode.WRITE)
        await ws.close()
        await ws.delete()

    with pytest.raises(RuntimeError, match="closed before delete"):
        asyncio.run(go())


@pytest.mark.asyncio
async def test_close_releases_later_resources_after_multiple_errors(
    monkeypatch,
):
    vfs = RAMVFS()
    ws = Workspace(mounts={"/data": vfs}, machines=[])
    closed = []

    async def runtime_close():
        closed.append("runtime")
        raise ValueError("runtime close failed")

    async def vfs_close():
        closed.append("vfs")
        raise RuntimeError("vfs close failed")

    async def store_close():
        closed.append("store")

    def processes_stop():
        closed.append("processes")
        raise OSError("process cancellation failed")

    monkeypatch.setattr(ws.process_table, "stop", processes_stop)
    monkeypatch.setattr(ws._runtimes, "close", runtime_close)
    monkeypatch.setattr(vfs, "close", vfs_close)
    monkeypatch.setattr(ws._state_store, "close", store_close)
    with pytest.raises(BaseExceptionGroup) as error:
        await ws.close()
    assert closed == ["processes", "runtime", "vfs", "store"]
    assert len(error.value.exceptions) == 3
    with pytest.raises(BaseExceptionGroup) as repeated:
        await ws.close()
    assert repeated.value is error.value
    assert closed == ["processes", "runtime", "vfs", "store"]


async def _lines_running(ws: Workspace, count: int) -> None:
    for _ in range(500):
        if len(ws._lines) == count:
            return
        await asyncio.sleep(0.01)
    raise AssertionError(f"expected {count} lines, saw {len(ws._lines)}")


@pytest.mark.asyncio
async def test_cancel_stops_only_the_named_sessions_lines():
    ws = Workspace({"/": (RAMVFS(), MountMode.WRITE)})
    ws.create_session("a")
    ws.create_session("b")
    a = asyncio.create_task(ws.shell("sleep 30", session_id="a"))
    b = asyncio.create_task(ws.shell("sleep 30", session_id="b"))
    try:
        await _lines_running(ws, 2)
        assert await ws.cancel("a") == 1
        with pytest.raises(MirageAbortError):
            await a
        assert not b.done()
        assert await ws.cancel() == 1
        with pytest.raises(MirageAbortError):
            await b
        assert ws._lines == {}
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_cancel_reaches_a_line_queued_behind_another():
    ws = Workspace({"/": (RAMVFS(), MountMode.WRITE)})
    running = asyncio.create_task(ws.shell("sleep 30"))
    queued = asyncio.create_task(ws.shell("echo late"))
    try:
        await _lines_running(ws, 2)
        assert await ws.cancel(ws.default_session_id) == 2
        for line in (running, queued):
            with pytest.raises(MirageAbortError):
                await line
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_kill_stops_background_jobs_and_keeps_the_session():
    ws = Workspace({"/": (RAMVFS(), MountMode.WRITE)})
    ws.create_session("a")
    try:
        await ws.shell("sleep 30 &", session_id="a")
        assert await ws.kill("a") == 1
        assert ws.job_table.running_jobs("a") == []
        io = await ws.shell("echo alive", session_id="a")
        assert await io.stdout_str() == "alive\n"
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_closing_a_session_cancels_its_running_line():
    ws = Workspace({"/": (RAMVFS(), MountMode.WRITE)})
    ws.create_session("a")
    line = asyncio.create_task(ws.shell("sleep 30", session_id="a"))
    try:
        await _lines_running(ws, 1)
        await asyncio.wait_for(ws.close_session("a"), timeout=5)
        with pytest.raises(MirageAbortError):
            await line
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_capture_answers_ebusy_while_a_line_will_not_end():
    ws = Workspace({"/": (RAMVFS(), MountMode.WRITE)})
    line = asyncio.create_task(ws.shell("sleep 30"))
    try:
        await _lines_running(ws, 1)
        with pytest.raises(OSError) as raised:
            async with ws._quiesced(0.1):
                pass
        assert raised.value.errno == errno.EBUSY
        assert await ws.cancel() == 1
        with pytest.raises(MirageAbortError):
            await line
        await ws.snapshot(io.BytesIO())
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_line_started_during_a_capture_runs_after_it():
    ws = Workspace({"/": (RAMVFS(), MountMode.WRITE)})
    order: list[str] = []
    try:
        async with ws._quiesced():
            line = asyncio.create_task(ws.shell("echo after"))
            await asyncio.sleep(0.05)
            assert not line.done()
            order.append("captured")
        io_result = await line
        order.append(await io_result.stdout_str())
        assert order == ["captured", "after\n"]
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_cancel_reaches_a_line_queued_behind_a_capture():
    ws = Workspace({"/": (RAMVFS(), MountMode.WRITE)})
    try:
        async with ws._quiesced():
            line = asyncio.create_task(ws.shell("echo late > /f"))
            await asyncio.sleep(0.05)
            assert await ws.cancel() == 1
            with pytest.raises(MirageAbortError):
                await line
        result = await ws.shell("cat /f")
        assert result.exit_code == 1
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_write_from_outside_a_line_waits_for_a_capture():
    ws = Workspace({"/": (RAMVFS(), MountMode.WRITE)})
    try:
        async with ws._quiesced():
            write = asyncio.create_task(ws.vfs.write("/f", b"late"))
            await asyncio.sleep(0.05)
            assert not write.done()
        await write
        assert await ws.vfs.read("/f") == b"late"
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_diff_worker_is_workspace_owned_for_single_and_cross_mount_commands():
    ws = Workspace(
        {"/left": RAMVFS(), "/right": RAMVFS()}, mode=MountMode.WRITE
    )
    try:
        assert not ws._diff_pool._entries
        await ws.shell(
            "printf 'a\\n' > /left/a; printf 'b\\n' > /left/b; printf 'c\\n' > /right/c"
        )
        single = await ws.shell("diff /left/a /left/b")
        assert single.exit_code == 1
        entry = next(iter(ws._diff_pool._entries))
        process = entry.worker._process
        cross = await ws.shell("diff /left/a /right/c")
        assert cross.exit_code == 1
        assert next(iter(ws._diff_pool._entries)).worker._process is process
        assert await cross.materialize_stdout() == b"1c1\n< a\n---\n> c\n"
    finally:
        await ws.close()
    assert process is not None and process.returncode is not None
    assert not ws._diff_pool._entries


@pytest.mark.asyncio
async def test_execution_cleanup_failure_still_stops_diff_pool_and_other_resources(
    monkeypatch,
):
    ws = Workspace({"/": RAMVFS()}, mode=MountMode.WRITE)
    await ws.shell("printf 'a\\n' > /a; printf 'b\\n' > /b; diff /a /b")
    process = next(iter(ws._diff_pool._entries)).worker._process
    closed = []

    class FailedExecution:
        def cancel(self):
            closed.append("cancel")

        async def aclose(self):
            assert ws._diff_pool._stopped
            raise ValueError("execution cleanup failed")

    async def close_runtimes():
        closed.append("runtimes")

    execution = FailedExecution()
    ws._shell_executions[execution] = None
    monkeypatch.setattr(ws._runtimes, "close", close_runtimes)
    with pytest.raises(ValueError, match="execution cleanup failed"):
        await ws.close()
    assert closed == ["cancel", "runtimes"]
    assert process is not None and process.returncode is not None
    assert not ws._diff_pool._entries


class _Napper(MachineHandle):
    """A machine that can pause, recording its close and pause in
    ``log``."""

    provider = "napper"

    def __init__(self, name: str) -> None:
        super().__init__(name)
        self.log: list[str] = []

    async def connect(self) -> None:
        return None

    async def _exec_argv(self, argv, stdin, env, cwd, output, errors):
        return RunResult(exit_code=0)

    async def close(self) -> None:
        await super().close()
        self.log.append("close")

    def config_asks_to_pause(self) -> bool:
        return True

    async def pause(self) -> None:
        self.log.append("pause")


class _Unasked(_Napper):
    """A machine whose config doesn't ask to pause it."""

    def config_asks_to_pause(self) -> bool:
        return False


class _Insomniac(_Napper):
    """A machine whose pause is refused, as a busy E2B node refuses a
    pause."""

    async def pause(self) -> None:
        self.log.append("pause")
        raise RuntimeError("pause refused")


class _Started(_Unasked):
    """A machine Mirage started, as an E2B machine with no sandbox id
    reports once it connected."""

    def __init__(self, name: str) -> None:
        super().__init__(name)
        self.memory_given = None

    @property
    def started_by_mirage(self) -> bool:
        return True

    def bind_memory(self, memory) -> None:
        super().bind_memory(memory)
        self.memory_given = memory

    async def destroy(self) -> None:
        self.log.append("destroy")


class _Unkillable(_Started):
    """A machine Mirage started whose removal fails, as E2B refusing a
    kill."""

    async def destroy(self) -> None:
        self.log.append("destroy")
        raise RuntimeError("kill refused")


def _built(box: MachineHandle, store=None) -> Workspace:
    return Workspace(
        {"/": RAMVFS()},
        mode=MountMode.EXEC,
        machines={"box": box},
        workspace_id="w",
        store=store if store is not None else RAMWorkspaceStateStore(),
    )


@pytest.mark.asyncio
async def test_a_machine_mirage_started_is_paused_on_a_plain_close():
    box = _Started("box")
    await _built(box).close()
    assert box.log == ["close", "pause"]


@pytest.mark.asyncio
async def test_a_machine_mirage_started_is_paused_when_the_pause_names_none():
    box = _Started("box")
    await _built(box).pause(machines=[])
    assert box.log == ["close", "pause"]


@pytest.mark.asyncio
async def test_a_machine_mirage_started_is_removed_on_delete_never_paused():
    box = _Started("box")
    await _built(box).delete()
    assert box.log == ["close", "destroy"]


@pytest.mark.asyncio
async def test_a_machine_whose_removal_failed_is_kept_past_the_delete(caplog):
    store = RAMWorkspaceStateStore()
    box = _Unkillable("box")
    ws = _built(box, store)
    await box.memory_given.remember("box", "sb-1")
    with pytest.raises(RuntimeError, match="kill refused"):
        await ws.delete()
    assert (await store.load_meta("w"))["machines"] == {"box": "sb-1"}
    assert "sb-1" in caplog.text


@pytest.mark.asyncio
async def test_a_start_whose_cleanup_failed_is_kept_past_the_delete(caplog):
    # Its tag is how a later delete finds the sandbox the start may have
    # made; dropping it with the record would leave that sandbox unseen.
    store = RAMWorkspaceStateStore()
    box = _Unkillable("box")
    ws = _built(box, store)
    start = MachineStart("t1", MachineOwner("host:boot", 7, 1.0), 2.0)
    await box.memory_given.begin_start("box", start)
    with pytest.raises(RuntimeError, match="kill refused"):
        await ws.delete()
    record = await store.load_meta("w")
    assert record["machine_starts"]["box"]["tag"] == "t1"
    assert "t1" in caplog.text


@pytest.mark.asyncio
async def test_a_start_of_a_machine_named_proto_is_kept_past_the_delete(
    caplog,
):
    store = RAMWorkspaceStateStore()
    box = _Started("box")
    ws = _built(box, store)
    start = MachineStart("t1", MachineOwner("host:boot", 7, 1.0), 2.0)
    await box.memory_given.begin_start("__proto__", start)
    await ws.delete()
    record = await store.load_meta("w")
    assert list(record["machine_starts"]) == ["__proto__"]
    assert "t1" in caplog.text


@pytest.mark.asyncio
async def test_a_machine_the_config_no_longer_names_is_kept_past_the_delete():
    store = RAMWorkspaceStateStore()
    box = _Started("box")
    ws = _built(box, store)
    await box.memory_given.remember("gone", "sb-9")
    await ws.delete()
    assert (await store.load_meta("w"))["machines"] == {"gone": "sb-9"}


@pytest.mark.asyncio
async def test_a_delete_that_removed_every_machine_leaves_no_record():
    store = RAMWorkspaceStateStore()
    await _built(_Started("box"), store).delete()
    assert await store.load_meta("w") is None


@pytest.mark.asyncio
async def test_what_mirage_started_is_kept_in_the_record_for_the_next_build():
    store = RAMWorkspaceStateStore()
    first = _Started("box")
    ws = _built(first, store)
    await first.memory_given.remember("box", "sb-1")
    await first.memory_given.remember("other", "sb-2")
    await ws.close()
    second = _Started("box")
    again = _built(second, store)
    memory = second.memory_given
    assert [await memory.recall("box"), await memory.recall("other")] == [
        "sb-1",
        "sb-2",
    ]
    await memory.forget("box")
    assert [await memory.recall("box"), await memory.recall("other")] == [
        None,
        "sb-2",
    ]
    assert isinstance((await store.load_meta("w"))["default_session_id"], str)
    await again.close()


@pytest.mark.asyncio
async def test_pause_raises_a_machines_failed_pause():
    box = _Insomniac("box")
    ws = Workspace({"/": RAMVFS()}, mode=MountMode.EXEC, machines={"box": box})
    with pytest.raises(RuntimeError, match="pause refused"):
        await ws.pause()
    assert box.log == ["close", "pause"]


@pytest.mark.asyncio
async def test_pause_closes_the_workspace_then_pauses_its_machines():
    box = _Napper("box")
    ws = Workspace({"/": RAMVFS()}, mode=MountMode.EXEC, machines={"box": box})
    await ws.pause()
    assert box.log == ["close", "pause"]


@pytest.mark.asyncio
async def test_pause_without_a_list_pauses_the_machines_whose_config_asks():
    a, b = _Napper("a"), _Unasked("b")
    ws = Workspace(
        {"/": RAMVFS()}, mode=MountMode.EXEC, machines={"a": a, "b": b}
    )
    await ws.pause()
    assert (a.log, b.log) == (["close", "pause"], ["close"])


@pytest.mark.asyncio
async def test_pause_pauses_exactly_the_machines_it_names():
    a, b = _Napper("a"), _Unasked("b")
    ws = Workspace(
        {"/": RAMVFS()}, mode=MountMode.EXEC, machines={"a": a, "b": b}
    )
    await ws.pause(machines=["b"])
    assert (a.log, b.log) == (["close"], ["close", "pause"])


@pytest.mark.asyncio
async def test_pause_with_an_empty_list_pauses_nothing():
    box = _Napper("box")
    ws = Workspace({"/": RAMVFS()}, mode=MountMode.EXEC, machines={"box": box})
    await ws.pause(machines=[])
    assert box.log == ["close"]


@pytest.mark.asyncio
async def test_pause_refuses_an_unknown_machine_before_closing_anything():
    box = _Napper("box")
    ws = Workspace({"/": RAMVFS()}, mode=MountMode.EXEC, machines={"box": box})
    with pytest.raises(ValueError, match="unknown machine: 'bxo'"):
        await ws.pause(machines=["bxo"])
    assert box.log == []
    await ws.pause(machines=["box"])
    assert box.log == ["close", "pause"]


@pytest.mark.asyncio
async def test_a_later_pause_refuses_a_machine_the_first_left_unpaused():
    box = _Napper("box")
    ws = Workspace({"/": RAMVFS()}, mode=MountMode.EXEC, machines={"box": box})
    await ws.pause(machines=[])
    with pytest.raises(RuntimeError, match="paused without pausing 'box'"):
        await ws.pause(machines=["box"])
    await ws.pause(machines=[])
    assert box.log == ["close"]


@pytest.mark.asyncio
async def test_a_plain_close_leaves_machines_running():
    box = _Napper("box")
    ws = Workspace({"/": RAMVFS()}, mode=MountMode.EXEC, machines={"box": box})
    await ws.close()
    assert box.log == ["close"]


@pytest.mark.asyncio
async def test_pause_after_close_refuses_rather_than_leave_machines_running():
    box = _Napper("box")
    ws = Workspace({"/": RAMVFS()}, mode=MountMode.EXEC, machines={"box": box})
    await ws.close()
    with pytest.raises(RuntimeError, match="closed before pause"):
        await ws.pause()
    assert box.log == ["close"]
