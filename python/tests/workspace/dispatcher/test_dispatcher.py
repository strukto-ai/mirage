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
import math
from collections.abc import AsyncIterator
from datetime import datetime, timedelta, timezone
from typing import Any
from unittest.mock import AsyncMock

import pytest
from aiohttp import web
from aiohttp.test_utils import TestServer

from mirage import ReadDirOptions
from mirage.cache.file.config import CacheConfig
from mirage.cache.index import NULL_INDEX, IndexConfig
from mirage.cache.index.scope import command_scope
from mirage.commands.builtin.utils.links import mount_view
from mirage.context import (
    Caller,
    current_caller,
    reset_caller,
    set_current_session,
)
from mirage.core.api.client import api_request, status_error
from mirage.core.api.errors import ResponseTooLargeError
from mirage.core.api.responses import CommandAnswers
from mirage.core.time_range import followed_day
from mirage.io import OpReport
from mirage.io.errors import MemoryExhausted
from mirage.io.memory import body_limit, memory_room
from mirage.mount.changes import SERVED_BY
from mirage.observe.context import (
    record_stream,
)
from mirage.observe.record import OpRecord
from mirage.policy import (
    Action,
    Deny,
    Policies,
    Policy,
    PolicyDenied,
    VfsContext,
    VfsResultContext,
)
from mirage.policy.mixin import SessionScopedMixin
from mirage.types import (
    DirListing,
    FileStat,
    FileType,
    Limit,
    MountMode,
    OnExceed,
    PathSpec,
    ReadPolicy,
    ReadSpec,
    WritePolicy,
)
from mirage.utils.clock import ManualClock
from mirage.utils.errors import MirageAbortError
from mirage.utils.stat_view import ident
from mirage.vfs.ram import RAMVFS
from mirage.workspace import Workspace
from mirage.workspace.mount.spec import Mount
from mirage.workspace.planner.walk import dispatched_read_tree, tree_walk
from tests.fixtures.dispatched import (
    TAPE,
    LimitedRAM,
    ListedRAM,
    Tape,
    mocked_dispatcher,
    structure_only,
)
from tests.fixtures.dispatched_ops import (
    path_of,
)
from tests.fixtures.vfs_io import dispatched


@pytest.mark.asyncio
async def test_an_op_of_an_aborted_line_does_not_begin():
    # TypeScript's guardDispatch refuses the op the same way
    # (abort.test.ts): once an event the command's line answers fired,
    # nothing of the op reaches the cache or the mount.
    dispatcher, cache = mocked_dispatcher(Policies())
    quiet, fired = asyncio.Event(), asyncio.Event()
    fired.set()
    path = path_of("/data/open/a.txt")
    result, _ = await dispatcher.dispatch(
        "read", path, caller=Caller(aborts=(quiet,))
    )
    assert result == b"warm"
    with pytest.raises(MirageAbortError):
        await dispatcher.dispatch(
            "read", path, caller=Caller(aborts=(quiet, fired))
        )
    cache.get_versioned.assert_awaited_once()


@pytest.mark.asyncio
async def test_a_refused_write_closes_the_stream_it_was_handed():
    # A write closes its payload when it ends, however it ends, so a
    # caller hands a response body or an open file over and forgets it.
    # The refusal comes before the write begins and closes it too.
    dispatcher, _ = mocked_dispatcher(Policies())
    fired = asyncio.Event()
    fired.set()
    closed = []

    async def body():
        try:
            yield b"late"
        finally:
            closed.append(True)

    payload = body()
    assert await anext(payload) == b"late"
    with pytest.raises(MirageAbortError):
        await dispatcher.dispatch(
            "write",
            path_of("/data/open/a.txt"),
            caller=Caller(aborts=(fired,)),
            data=payload,
        )
    assert closed == [True]


@pytest.mark.asyncio
async def test_a_hidden_path_denies_a_read_and_refuses_a_create(
    scoped_session,
):
    # The hide's two verdicts, at the dispatcher every surface comes through:
    # absent on a read, EACCES on a create, and a write is never served
    # from structure.
    dispatcher, _ = mocked_dispatcher(Policies())
    structure_only(dispatcher)
    with pytest.raises(FileNotFoundError):
        await dispatcher.dispatch("stat", path_of("/data/locked/other"))
    with pytest.raises(PermissionError):
        await dispatcher.dispatch(
            "write", path_of("/data/locked/f.txt"), data=b"x"
        )


@pytest.mark.asyncio
async def test_a_create_under_a_hidden_directory_is_absent_like_its_reads(
    scoped_session,
):
    # Every read on a hidden directory answers ENOENT, and a create
    # beneath it used to answer EACCES, so a session could map a
    # profile's hidden prefixes by probing writes. The parent decides:
    # under a hidden directory a create is ENOENT, and at a hidden name
    # under a visible directory it keeps EACCES, the way an existing
    # file the session cannot write does. A rename destination is a
    # create and answers the same way, and so is truncate, which
    # creates a missing file at the requested length.
    dispatcher, _ = mocked_dispatcher(Policies())
    for op, kwargs in (
        ("write", {"data": b"x"}),
        ("mkdir", {}),
        ("create", {}),
        ("truncate", {"length": 0}),
    ):
        with pytest.raises(FileNotFoundError):
            await dispatcher.dispatch(
                op, path_of("/data/locked/other/new.txt"), **kwargs
            )
    with pytest.raises(PermissionError):
        await dispatcher.dispatch(
            "truncate", path_of("/data/locked/f.txt"), length=0
        )
    with pytest.raises(FileNotFoundError):
        await dispatcher.dispatch(
            "rename",
            path_of("/data/locked/a.txt"),
            dst=path_of("/data/locked/other/moved"),
        )
    with pytest.raises(PermissionError):
        await dispatcher.dispatch("mkdir", path_of("/data/locked/other"))
    with pytest.raises(PermissionError):
        await dispatcher.dispatch(
            "rename",
            path_of("/data/locked/a.txt"),
            dst=path_of("/data/locked/f.txt"),
        )


@pytest.mark.asyncio
async def test_a_tree_copy_writes_through_a_link_into_another_mount():
    # cp walks a destination holding a link, and the write follows it
    # across mounts where a backend copy would answer EXDEV.
    mounts = {"/ram/": RAMVFS(), "/scratch/": RAMVFS()}
    with Workspace(mounts, mode=MountMode.WRITE) as ws:
        await ws.shell("mkdir -p /ram/d /ram/e/d && echo new > /ram/d/a.txt")
        await ws.shell("echo old > /scratch/a.txt")
        await ws.shell("ln -s /scratch/a.txt /ram/e/d/a.txt")
        assert (await ws.shell("cp -r /ram/d /ram/e")).exit_code == 0
        assert (await ws.shell("cat /scratch/a.txt")).stdout == b"new\n"
        assert ws._namespace.readlink("/ram/e/d/a.txt") == "/scratch/a.txt"


class _DirVoiceRAM(RAMVFS):
    """A RAM store that answers a read of a path in ``voiced`` in another
    store's voice: an error of its own, or no bytes."""

    def __init__(self, voice: Any, voiced: set[str]) -> None:
        super().__init__()
        self.voice = voice
        self.voiced = voiced

    def _answer(self, path: PathSpec) -> bytes:
        if not callable(self.voice):
            return self.voice
        raise self.voice(path.virtual)

    async def read(
        self, path: PathSpec, offset: int = 0, size: int | None = None
    ) -> bytes:
        if path.mount_path in self.voiced:
            return self._answer(path)
        return await super().read(path, offset, size)


def _host_named(at: str) -> OSError:
    return IsADirectoryError(21, "Is a directory", "/host" + at)


async def _drained(stream: AsyncIterator[bytes]) -> bytes:
    return b"".join([chunk async for chunk in stream])


_WS_READS = {
    "bytes": lambda ws, path: ws.vfs.read(path),
    "range": lambda ws, path: ws.vfs.read(path, offset=0, size=4),
    "stream": lambda ws, path: _drained_stream(ws, path),
}


async def _drained_stream(ws: Workspace, path: str) -> bytes:
    return await _drained(await ws.vfs.read(path, stream=True))


@pytest.mark.asyncio
@pytest.mark.parametrize("read", sorted(_WS_READS))
@pytest.mark.parametrize(
    "voice,dirs,files,path,error",
    [
        (None, {"/sub"}, {"/sub/x": b"x"}, "/m/sub", IsADirectoryError),
        (RuntimeError, {"/d"}, {}, "/m/d", IsADirectoryError),
        (_host_named, {"/d"}, {}, "/m/d", IsADirectoryError),
        (b"", {"/d"}, {}, "/m/d", IsADirectoryError),
        (PermissionError, set(), {"/f": b"x"}, "/m/f", PermissionError),
    ],
    ids="keyed opaque host empty other".split(),
)
async def test_a_read_of_a_directory_is_refused_for_every_caller(
    voice, dirs, files, path, error, read
):
    # A directory read may yield ENOENT, an opaque error or no bytes.
    # Like a command, ws.vfs gets GNU's EISDIR at the path it named.
    # Other failures pass through unchanged.
    vfs = _DirVoiceRAM(voice, {*dirs, "/f"} if voice else set())
    vfs._store.dirs.update({"/", *dirs})
    vfs._store.files.update(files)
    ws = Workspace({"/m": vfs})
    try:
        with pytest.raises(error) as raised:
            await _WS_READS[read](ws, path)
        assert path in str(raised.value)
        assert "/host" not in str(raised.value)
    finally:
        await ws.close()


@pytest.mark.asyncio
@pytest.mark.parametrize("read", sorted(_WS_READS))
async def test_a_read_through_a_link_takes_its_targets_kind(read):
    # GNU's cat calls a link to a directory a directory, at the name it
    # was given; a link that leads nowhere stays absent, though its
    # parent lists its name.
    vfs = RAMVFS()
    vfs._store.dirs.add("/")
    vfs._store.dirs.add("/sub")
    vfs._store.files["/sub/x"] = b"x"
    ws = Workspace({"/m": vfs}, mode=MountMode.WRITE)
    try:
        await ws.shell("ln -s /m/sub /m/alias; ln -s /m/nope /m/gone")
        with pytest.raises(IsADirectoryError) as raised:
            await _WS_READS[read](ws, "/m/alias")
        assert "/m/alias" in str(raised.value)
        with pytest.raises(FileNotFoundError):
            await _WS_READS[read](ws, "/m/gone")
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_hidden_link_to_a_directory_stays_missing():
    # The probe walks no further than the caller sees: a hidden link to
    # a visible directory answers as a missing name, never as the
    # directory its target is.
    vfs = RAMVFS()
    vfs._store.dirs.add("/")
    vfs._store.dirs.add("/sub")
    vfs._store.files["/sub/x"] = b"x"
    ws = Workspace({"/m": vfs}, mode=MountMode.WRITE)
    try:
        await ws.shell("ln -s /m/sub /m/alias")
        ws.create_session("agent", profile={"paths": {"hide": ["/m/alias"]}})
        with pytest.raises(FileNotFoundError):
            await ws.vfs.read("/m/alias", session_id="agent")
        with pytest.raises(FileNotFoundError):
            await _drained(
                await ws.vfs.read("/m/alias", session_id="agent", stream=True)
            )
        io = await ws.shell("cat /m/alias", session_id="agent")
        assert io.stderr == b"cat: /m/alias: No such file or directory\n"
        with pytest.raises(IsADirectoryError):
            await ws.vfs.read("/m/alias")
    finally:
        await ws.close()


class _UpstreamFailingRAM(_DirVoiceRAM):
    """A store whose backend fails for a path in ``voiced``, on a stat as
    on a read."""

    async def stat(self, path: PathSpec) -> FileStat:
        if path.mount_path in self.voiced:
            self._answer(path)
        return await super().stat(path)


def _upstream(at: str) -> OSError:
    return OSError(errno.EIO, "upstream 502 Bad Gateway", at)


@pytest.mark.asyncio
@pytest.mark.parametrize("read", sorted(_WS_READS))
async def test_a_file_whose_backend_fails_keeps_its_error(read):
    # The directory probe's stat fails too, which proves nothing; the
    # parent's listing names the file, so reading past that stat called
    # it a directory.
    vfs = _UpstreamFailingRAM(_upstream, {"/f"})
    vfs._store.dirs.add("/")
    vfs._store.files["/f"] = b"x"
    ws = Workspace({"/m": vfs})
    try:
        with pytest.raises(OSError) as raised:
            await _WS_READS[read](ws, "/m/f")
        assert raised.value.errno == errno.EIO
    finally:
        await ws.close()


@pytest.mark.asyncio
@pytest.mark.parametrize("read", sorted(_WS_READS))
async def test_a_read_of_a_file_empty_or_not_is_answered(read):
    vfs = RAMVFS()
    vfs._store.dirs.add("/")
    vfs._store.files.update({"/f": b"data", "/empty": b""})
    ws = Workspace({"/m": vfs})
    try:
        assert await _WS_READS[read](ws, "/m/f") == b"data"
        assert await _WS_READS[read](ws, "/m/empty") == b""
    finally:
        await ws.close()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("path", "error"),
    [
        ("/m/missing/", IsADirectoryError),
        ("/m/d/f/", IsADirectoryError),
        ("/m/d/", IsADirectoryError),
        ("/m/d/./", IsADirectoryError),
        ("/m/d/f/./", NotADirectoryError),
        ("/m/missing/./", FileNotFoundError),
    ],
)
async def test_a_write_to_a_slash_terminated_name_is_refused_for_every_caller(
    path, error
):
    # `x/` names a directory, so ws.vfs refuses to create a file there
    # before anything is looked up, as the shell's tee and truncate do.
    # Behind a dot the walk through it answers first, as GNU's does.
    vfs = RAMVFS()
    vfs._store.dirs.update({"/", "/d"})
    vfs._store.files["/d/f"] = b"x"
    ws = Workspace({"/m": vfs}, mode=MountMode.WRITE)
    try:
        for write in (
            lambda: ws.vfs.write(path, b"y"),
            lambda: ws.vfs.append(path, b"y"),
            lambda: ws.vfs.pwrite(path, b"y", 0),
            lambda: ws.vfs.truncate(path, 0),
        ):
            with pytest.raises(error):
                await write()
        assert vfs._store.files == {"/d/f": b"x"}
    finally:
        await ws.close()


class _FollowedRAM(RAMVFS):
    def __init__(self, after, end: float = 0) -> None:
        super().__init__()
        self._after = after
        self._end = end

    async def follow(self, path, n, interval, index=NULL_INDEX):
        return followed_day([{"ts": "1"}], 1, self._end, 0.001, self._after)


async def _nothing_after(last):
    return []


async def _stalled_after(last):
    await asyncio.Event().wait()
    return []


@pytest.mark.parametrize(
    "after", [_nothing_after, _stalled_after], ids=["idle", "stalled"]
)
@pytest.mark.asyncio
async def test_a_waiting_follow_closes_through_the_mount(after):
    # A follow past its day waits to be closed, idle or on an ask the
    # backend never answers; the pull that waits on it is cancelled and the
    # close reaches it through the mount's wrappers, or the follow holds the
    # mount forever.
    vfs = _FollowedRAM(after)
    vfs._store.dirs.add("/")
    vfs._store.files["/day"] = b'{"ts":"1"}\n'
    ws = Workspace({"/m": vfs}, mode=MountMode.WRITE)
    try:
        stream, _ = await ws.dispatch(
            "follow", PathSpec.from_str_path("/m/day"), n=1, interval=0.001
        )
        assert await anext(stream) == b'{"ts":"1"}\n'
        idle = asyncio.ensure_future(anext(stream))
        await asyncio.sleep(0.05)
        idle.cancel()
        with pytest.raises(asyncio.CancelledError):
            await idle
        await asyncio.wait_for(stream.aclose(), 0.5)
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_follow_polls_past_what_its_command_was_answered():
    # Its polls come as its lines are pulled, after the call and after its
    # command's scope: each still asks the service live.
    answers = CommandAnswers()
    answers.govern(ReadSpec(policy=ReadPolicy.BOUNDED, ttl=600))
    asked = 0

    async def send(read):
        nonlocal asked
        asked += 1
        return f'[{{"ts": "{asked}"}}]'

    async def after(last):
        return await answers.ask(["day"], send)

    vfs = _FollowedRAM(after, end=math.inf)
    vfs._store.dirs.add("/")
    vfs._store.files["/day"] = b'{"ts":"1"}\n'
    ws = Workspace({"/m": vfs}, mode=MountMode.WRITE)
    try:
        async with command_scope():
            assert await after(None) == await after(None) == [{"ts": "1"}]
            stream, _ = await ws.dispatch(
                "follow", PathSpec.from_str_path("/m/day"), n=1, interval=0.001
            )
            lines = [await anext(stream), await anext(stream)]
        lines.append(await anext(stream))
        await stream.aclose()
        assert lines == [f'{{"ts":"{n}"}}\n'.encode() for n in (1, 2, 3)]
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_fresh_stat_asks_past_a_stale_listing():
    # The index holds a listing up to its TTL old: `wc -c` and `cmp -s`
    # take the size from a stat that asks the backend now.
    vfs = RAMVFS()
    vfs._store.dirs.add("/")
    vfs._store.files["/f"] = b"grown\n"
    ws = Workspace({"/m": vfs}, mode=MountMode.WRITE)
    try:
        await ws.mount("/m").index.set_dir(
            "/m",
            [("f", FileStat(name="f", type=FileType.FILE, size=3))],
            datetime.now(timezone.utc) + timedelta(hours=1),
        )
        path = PathSpec.from_str_path("/m/f")
        listed, _ = await ws.dispatch("stat", path)
        now, _ = await ws.dispatch("stat", path, fresh=True)
        assert (listed.size, now.size) == (3, 6)
        out = await ws.shell("wc -c /m/f")
        assert await out.stdout_str() == "6 /m/f\n"
    finally:
        await ws.close()


class _AskedRAM(RAMVFS):
    """RAM with an index, as a service has, that notes each stat it is
    asked, True for one asked live."""

    index_ttl = 600

    def __init__(self) -> None:
        super().__init__()
        self.asked: list[bool] = []

    async def stat(self, path: PathSpec) -> FileStat:
        read = current_caller().listing_read
        self.asked.append(read is not None and read.direct)
        return await super().stat(path)


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "options,live",
    [
        ({}, False),
        ({"fresh": True}, True),
        # A seek checks the answer again as it reads.
        ({"fresh": True, "reuse_probe": True}, False),
    ],
)
async def test_a_stat_that_checks_a_listing_is_asked_live(options, live):
    vfs = _AskedRAM()
    ws = Workspace({"/m": vfs}, mode=MountMode.WRITE)
    try:
        await ws.vfs.write("/m/f", b"data\n")
        vfs.asked.clear()
        path = PathSpec.from_str_path("/m/f")
        async with command_scope():
            await ws.dispatch("stat", path, **options)
        assert vfs.asked == [live]
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_size_check_takes_a_listing_its_own_command_fetched():
    vfs = _AskedRAM()
    ws = Workspace({"/m": vfs}, mode=MountMode.WRITE)
    try:
        await ws.vfs.write("/m/f", b"data\n")
        path = PathSpec.from_str_path("/m/f")
        check = {"fresh": True, "reuse_listing": True}
        async with command_scope():
            await ws.dispatch("readdir", PathSpec.from_str_path("/m"))
            vfs.asked.clear()
            row, _ = await ws.dispatch("stat", path, **check)
            assert (row.size, vfs.asked) == (5, [])
            await ws.dispatch("stat", path, fresh=True)
            assert vfs.asked == [True]
        async with command_scope():
            await ws.dispatch("stat", path, **check)
            assert vfs.asked == [True, True]
    finally:
        await ws.close()


class ReadsResults(Policy):
    async def post_vfs(self, ctx: VfsResultContext) -> Action | None:
        return None


@pytest.mark.asyncio
async def test_a_bounded_stream_stops_before_a_cold_cache_drains_the_file():
    tape = Tape()
    with Workspace({"/tape/": tape}, cache=CacheConfig()) as ws:
        stream = await ws.vfs.read(TAPE, offset=8, size=4, stream=True)
        assert [chunk async for chunk in stream] == [b"8901"]
        assert (tape.reads, tape.pulled, tape.closed) == (1, 2, True)
        assert await ws.vfs.read(TAPE) == tape.files["a.txt"]
        warm = await ws.vfs.read(TAPE, offset=13, size=4, stream=True)
        assert [chunk async for chunk in warm] == [b"3456"]
        assert (tape.reads, tape.pulled) == (2, 7)


@pytest.mark.asyncio
async def test_a_bounded_stream_only_sees_errors_in_the_requested_prefix():
    tape = Tape()
    tape.fail_at = 10
    with Workspace({"/tape/": tape}, cache=CacheConfig()) as ws:
        stream = await ws.vfs.read(TAPE, offset=8, size=2, stream=True)
        assert [chunk async for chunk in stream] == [b"89"]
        with pytest.raises(OSError, match="tape snapped"):
            await ws.vfs.read(TAPE, offset=8, size=3, stream=True)
        assert tape.reads == 2


@pytest.mark.asyncio
async def test_a_streamed_read_arrives_as_pulled_and_fills_the_cache():
    tape = Tape()
    with Workspace(
        {"/tape/": tape}, mode=MountMode.WRITE, cache=CacheConfig()
    ) as ws:
        report = OpReport()
        stream, _ = await ws.dispatch("read", TAPE, stream=True, report=report)
        assert tape.pulled == 1
        assert not report.completed
        chunks = [chunk async for chunk in stream]
        assert chunks == [b"0123456789"] * 5
        assert (report.completed, report.bytes) == (True, 50)
        warm, _ = await ws.dispatch("read", TAPE)
        assert warm == b"0123456789" * 5
        assert tape.reads == 1


@pytest.mark.asyncio
async def test_the_report_names_the_path_the_op_ran_on():
    # A record names the file a link led to, read off the report rather
    # than from a second follow of the link.
    with Workspace({"/ram/": RAMVFS()}, mode=MountMode.WRITE) as ws:
        await ws.shell("echo body > /ram/a.txt; ln -s a.txt /ram/lk")
        report = OpReport()
        await ws.dispatch(
            "read", PathSpec.from_str_path("/ram/lk"), report=report
        )
        assert report.path == "/ram/a.txt"


@pytest.mark.asyncio
async def test_a_streamed_read_fails_at_the_call():
    with Workspace({"/tape/": Tape()}, mode=MountMode.WRITE) as ws:
        report = OpReport()
        with pytest.raises(FileNotFoundError):
            await ws.dispatch(
                "read",
                PathSpec.from_str_path("/tape/missing.txt"),
                stream=True,
                report=report,
            )
        assert not report.completed


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "policies,kwargs",
    [([], {"offset": 5}), ([], {"size": 4}), ([ReadsResults()], {})],
)
async def test_a_window_or_a_post_vfs_policy_gets_whole_bytes(
    policies, kwargs
):
    tape = Tape()
    with Workspace(
        {"/tape/": tape}, mode=MountMode.WRITE, policies=policies
    ) as ws:
        got, _ = await ws.dispatch("read", TAPE, stream=True, **kwargs)
        assert isinstance(got, bytes)
        assert tape.reads == 1


@pytest.mark.asyncio
@pytest.mark.parametrize("on_exceed", [OnExceed.TRUNCATE, OnExceed.ERROR])
async def test_a_mount_read_entry_never_cuts_a_stream(on_exceed):
    tape = Tape()
    with Workspace({"/tape/": tape}, mode=MountMode.WRITE) as ws:
        ws.namespace.mount_for("/tape/a.txt").command_limits["read"] = Limit(
            max_bytes=15, on_exceed=on_exceed
        )
        stream, _ = await ws.dispatch("read", TAPE, stream=True, filetype=None)
        got = b"".join([chunk async for chunk in stream])
        assert got == tape.files["a.txt"]
        assert tape.pulled == 5


@pytest.mark.asyncio
async def test_a_stream_closed_before_its_first_pull_closes_and_keeps_nothing():
    tape = Tape()
    with Workspace({"/tape/": tape}, mode=MountMode.WRITE) as ws:
        stream, _ = await ws.dispatch("read", TAPE, stream=True)
        await stream.aclose()
        assert (tape.pulled, tape.closed) == (1, True)
        await ws.dispatch("read", TAPE)
        assert tape.reads == 2


@pytest.mark.asyncio
async def test_a_write_during_a_stream_keeps_none_of_it():
    tape = Tape()
    with Workspace(
        {"/tape/": tape}, mode=MountMode.WRITE, cache=CacheConfig()
    ) as ws:
        stream, _ = await ws.dispatch("read", TAPE, stream=True)
        await ws.dispatch("write", TAPE, data=b"new")
        assert [chunk async for chunk in stream][0] == b"0123456789"
        got, _ = await ws.dispatch("read", TAPE)
        assert (got, tape.reads) == (b"new", 1)


@pytest.mark.asyncio
async def test_a_stat_after_the_commands_probe_is_the_probes_answer():
    # Under read: fresh the probe already asked the backend about the
    # command's operand. The stat after it is that answer, stamped as any
    # stat is; a write in the command sends the next one to the backend.
    ws = Workspace({"/data/": RAMVFS()}, mode=MountMode.WRITE)
    await ws.shell("echo hello > /data/a.txt")
    spec = PathSpec.from_str_path("/data/a.txt")
    manager = ws.namespace.mount_for("/data/a.txt").cache_manager
    probed = FileStat(name="a.txt", size=9, type=FileType.FILE)
    async with command_scope():
        manager.note_probed(spec, probed)
        row, _ = await ws.dispatch("stat", spec)
        assert (row.size, row.dev) == (9, ident("/data/"))
        await ws.dispatch("write", spec, data=b"hi")
        row, _ = await ws.dispatch("stat", spec)
        assert row.size == 2


@pytest.mark.asyncio
async def test_a_stream_past_the_drain_budget_keeps_nothing():
    tape = Tape()
    with Workspace(
        {"/tape/": tape}, mode=MountMode.WRITE, cache=CacheConfig()
    ) as ws:
        manager = ws.namespace.mount_for("/tape/a.txt").cache_manager
        manager._file_cache.max_drain_bytes = 20
        stream, _ = await ws.dispatch("read", TAPE, stream=True)
        assert len(b"".join([chunk async for chunk in stream])) == 50
        await ws.dispatch("read", TAPE)
        assert tape.reads == 2


class _RecordedTape(Tape):
    """A Tape whose stream records itself with a token, as a backend's
    does."""

    async def read(
        self, path: PathSpec, offset: int = 0, size: int | None = None
    ) -> AsyncIterator[bytes]:
        stream = await super().read(path, offset, size)
        return self._recorded(stream, path)

    async def _recorded(
        self, stream: AsyncIterator[bytes], path: PathSpec
    ) -> AsyncIterator[bytes]:
        rec = record_stream("read", path.virtual, "tape", fingerprint="v1")
        async for chunk in stream:
            if rec is not None:
                rec.bytes += len(chunk)
            yield chunk
        if rec is not None:
            rec.complete = True


class _HeldTape(_RecordedTape):
    """A Tape whose read waits for its gate after it is counted."""

    def __init__(self) -> None:
        super().__init__()
        self.gate = asyncio.Event()

    async def read(
        self, path: PathSpec, offset: int = 0, size: int | None = None
    ) -> AsyncIterator[bytes]:
        stream = await super().read(path, offset, size)
        await self.gate.wait()
        return stream


async def _drain(stream: AsyncIterator[bytes]) -> bytes:
    return b"".join([chunk async for chunk in stream])


def _observed(ws: Workspace) -> list[OpRecord]:
    manager = ws.namespace.mount_for("/tape/a.txt").cache_manager
    seen: list[OpRecord] = []
    observe = manager.observe

    def spy(rec: OpRecord, owner: Caller | None = None) -> None:
        if rec.complete:
            seen.append(rec)
        observe(rec, owner)

    manager.observe = spy
    return seen


@pytest.mark.asyncio
async def test_concurrent_cold_streamed_reads_share_one_backend_read():
    tape = _RecordedTape()
    with Workspace(
        {
            "/tape/": Mount(
                tape, mode=MountMode.WRITE, write=WritePolicy.STAGED
            )
        },
        mode=MountMode.WRITE,
        cache=CacheConfig(),
    ) as ws:
        seen = _observed(ws)
        reports = [OpReport(), OpReport()]
        first, _ = await ws.dispatch(
            "read", TAPE, stream=True, report=reports[0]
        )
        second, _ = await ws.dispatch(
            "read", TAPE, stream=True, report=reports[1]
        )
        got = await asyncio.gather(_drain(first), _drain(second))
        assert got == [b"0123456789" * 5] * 2
        assert (tape.reads, tape.pulled) == (1, 5)
        assert [report.source for report in reports] == [None, "ram"]
        assert len(seen) >= 2
        assert {rec.fingerprint for rec in seen} == {"v1"}


@pytest.mark.asyncio
@pytest.mark.parametrize("policy", [ReadPolicy.BOUNDED, ReadPolicy.FRESH])
async def test_a_cold_read_tells_the_cache_its_mount_read_policy(policy):
    tape = _RecordedTape()
    tape.read_revalidatable = True
    with Workspace(
        {"/tape/": tape},
        mode=MountMode.WRITE,
        cache=CacheConfig(),
        read=ReadSpec(policy=policy),
    ) as ws:
        manager = ws.namespace.mount_for("/tape/a.txt").cache_manager
        told: list[bool] = []
        fill, fill_stream = manager.fill, manager.fill_stream

        async def whole(*args: Any, **kwargs: Any) -> Any:
            told.append(kwargs["fresh"])
            return await fill(*args, **kwargs)

        def streamed(*args: Any, **kwargs: Any) -> Any:
            told.append(kwargs["fresh"])
            return fill_stream(*args, **kwargs)

        manager.fill, manager.fill_stream = whole, streamed
        await ws.dispatch("read", TAPE)
        await ws.cache.remove("/tape/a.txt")
        stream, _ = await ws.dispatch("read", TAPE, stream=True)
        await _drain(stream)
        assert told == [policy is ReadPolicy.FRESH] * 2


class _FailingTape(_HeldTape):
    """A held Tape whose stream fails before its first chunk."""

    async def _pulled(self, data: bytes) -> AsyncIterator[bytes]:
        raise OSError("tape snapped")
        yield data


def _staged_tape(tape: Tape) -> Workspace:
    return Workspace(
        {
            "/tape/": Mount(
                tape, mode=MountMode.WRITE, write=WritePolicy.STAGED
            )
        },
        mode=MountMode.WRITE,
        cache=CacheConfig(),
    )


@pytest.mark.asyncio
async def test_a_joined_ranged_read_counts_the_window_it_asked_for():
    tape = _HeldTape()
    with _staged_tape(tape) as ws:
        seen = _observed(ws)
        reports = [OpReport(), OpReport()]
        reads = [
            asyncio.ensure_future(
                ws.dispatch("read", TAPE, report=reports[0])
            ),
            asyncio.ensure_future(
                ws.dispatch("read", TAPE, offset=1, size=3, report=reports[1])
            ),
        ]
        for _ in range(20):
            await asyncio.sleep(0)
        tape.gate.set()
        got = await asyncio.gather(*reads)
        assert [data for data, _ in got] == [b"0123456789" * 5, b"123"]
        assert tape.reads == 1
        assert (reports[1].source, reports[1].bytes) == ("ram", 3)
        assert [rec.bytes for rec in seen if rec.source == "ram"] == [3]


@pytest.mark.asyncio
async def test_a_joined_stream_that_fails_before_its_first_chunk_reports_nothing():
    tape = _FailingTape()
    with _staged_tape(tape) as ws:
        reports = [OpReport(), OpReport()]
        reads = [
            asyncio.ensure_future(
                ws.dispatch("read", TAPE, stream=True, report=report)
            )
            for report in reports
        ]
        for _ in range(20):
            await asyncio.sleep(0)
        tape.gate.set()
        got = await asyncio.gather(*reads, return_exceptions=True)
        assert all(isinstance(error, OSError) for error in got)
        assert tape.reads == 1
        assert [report.completed for report in reports] == [False, False]


@pytest.mark.asyncio
async def test_concurrent_cold_whole_reads_share_one_backend_read():
    tape = _HeldTape()
    with Workspace(
        {
            "/tape/": Mount(
                tape, mode=MountMode.WRITE, write=WritePolicy.STAGED
            )
        },
        mode=MountMode.WRITE,
        cache=CacheConfig(),
    ) as ws:
        seen = _observed(ws)
        manager = ws.namespace.mount_for("/tape/a.txt").cache_manager
        fill, entered = manager.fill, asyncio.Semaphore(0)

        async def spy(*args: Any, **kwargs: Any) -> Any:
            entered.release()
            return await fill(*args, **kwargs)

        manager.fill = spy
        reports = [OpReport(), OpReport()]
        reads = [
            asyncio.ensure_future(ws.dispatch("read", TAPE, report=report))
            for report in reports
        ]
        await entered.acquire()
        await entered.acquire()
        tape.gate.set()
        got = await asyncio.gather(*reads)
        assert [data for data, _ in got] == [b"0123456789" * 5] * 2
        assert tape.reads == 1
        assert sorted(str(report.source) for report in reports) == [
            "None",
            "ram",
        ]
        assert len(seen) >= 2
        assert {rec.fingerprint for rec in seen} == {"v1"}


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "line",
    [
        "cat /d/a.txt",
        "head -n 1 /d/a.txt",
        "tail -n 1 /d/a.txt",
        "wc -l /d/a.txt",
        "grep a /d/a.txt",
        "rg a /d/a.txt",
        "sort /d/a.txt",
        "md5sum /d/a.txt",
    ],
)
async def test_a_command_reads_at_the_dispatcher(line):
    with Workspace({"/d/": RAMVFS()}, mode=MountMode.WRITE) as ws:
        await ws.vfs.write("/d/a.txt", b"a\nb\n")
        seen = dispatched(ws)
        out = await ws.shell(line)
        await out.stdout_str()
        assert out.exit_code == 0
        assert ("read", "/d/a.txt") in seen


@pytest.mark.asyncio
async def test_zero_ttl_walk_keeps_each_post_vfs_decision():
    seen = []

    class JudgeStats(Policy):
        async def post_vfs(self, ctx: VfsResultContext) -> Action | None:
            seen.append((ctx.call.name, ctx.path.virtual))
            if ctx.call.name == "stat" and ctx.path.virtual == "/r/a":
                return Deny("blocked")
            return None

    ram = RAMVFS()
    ram._store.files["/a"] = b"hello"
    with Workspace({"/r/": ram}, policies=[JudgeStats()]) as ws:
        result = await ws.shell("rg --max-depth 1 --files /r")
    assert seen == [
        ("stat", "/r"),
        ("read_tree", "/r"),
        ("readdir", "/r"),
        ("stat", "/r/a"),
    ]
    assert result.stdout == b""
    assert result.exit_code == 2
    assert b"Permission denied" in result.stderr


@pytest.mark.asyncio
@pytest.mark.parametrize("when", ["during", "after"])
@pytest.mark.parametrize(
    "registered,hook",
    [(False, "post_vfs"), (True, "post_vfs"), (True, "pre_vfs")],
)
async def test_zero_ttl_walk_rechecks_a_newly_active_policy(
    when, registered, hook
):
    seen = []

    class JudgeStats(Policy, SessionScopedMixin):
        active = False

        async def wants_for(self, method: str, session_id: str) -> bool:
            return (
                self.active
                and method == hook
                and session_id == ws.default_session_id
            )

        async def pre_vfs(self, ctx: VfsContext) -> Action | None:
            if ctx.call.name in {"readdir", "stat"}:
                seen.append((ctx.call.name, ctx.path.virtual))
            return Deny("blocked") if ctx.call.name == "stat" else None

        post_vfs = pre_vfs

    policy = JudgeStats()
    ram = RAMVFS()
    ram._store.files["/a"] = b"hello"
    with Workspace({"/r": ram}) as ws:
        if registered:
            ws.policies.add(policy)

        def activate():
            policy.active = True
            if not registered:
                ws.policies.add(policy)

        original = ram.readdir

        async def listing(path: PathSpec) -> list[FileStat]:
            rows = await original(path)
            ram.readdir = original
            activate()
            return rows

        if when == "during":
            ram.readdir = listing
        files = ws.vfs
        read_tree = dispatched_read_tree(
            files.dispatch, mount_view(files), None, False
        )
        readdir, stat = tree_walk(read_tree, files.readdir, files.stat, False)
        assert await readdir(path_of("/r")) == ["/r/a"]
        if when == "after":
            activate()
        with pytest.raises(PolicyDenied):
            await stat(path_of("/r/a"))
    expected = [("readdir", "/r")] if when == "during" else []
    assert seen == [*expected, ("stat", "/r/a")]


@pytest.mark.asyncio
async def test_zero_ttl_walk_rechecks_a_sibling_only_after_a_write_below():
    ram = RAMVFS()
    ram._store.dirs.add("/d")
    ram._store.files["/d/a"] = b"a"
    ram._store.files["/d/b"] = b"b"
    with Workspace({"/r": ram}, mode=MountMode.WRITE) as ws:
        files = ws.vfs
        read_tree = dispatched_read_tree(
            files.dispatch, mount_view(files), None, False
        )
        lookup = AsyncMock(wraps=files.stat)
        readdir, stat = tree_walk(read_tree, files.readdir, lookup, False)
        assert await readdir(path_of("/r/d")) == ["/r/d/a", "/r/d/b"]
        await files.write("/r/different", b"outside")
        assert (await stat(path_of("/r/d/a"))).size == 1
        lookup.assert_not_awaited()
        await files.write("/r/d/b", b"longer")
        assert (await stat(path_of("/r/d/b"))).size == 6
        lookup.assert_awaited_once()


@pytest.mark.asyncio
async def test_zero_ttl_walk_rechecks_a_level_after_a_link_is_redirected():
    ram = RAMVFS()
    ram._store.dirs.update({"/left", "/left/d", "/right", "/right/d"})
    ram._store.files["/left/d/a"] = b"a"
    ram._store.files["/right/d/a"] = b"longer"
    with Workspace({"/r": ram}, mode=MountMode.WRITE) as ws:
        files = ws.vfs
        await ws.dispatch("symlink", path_of("/r/link"), target="/r/left")
        read_tree = dispatched_read_tree(
            files.dispatch, mount_view(files), None, False
        )
        readdir, stat = tree_walk(read_tree, files.readdir, files.stat, False)
        assert await readdir(path_of("/r/link/d")) == ["/r/link/d/a"]
        await ws.dispatch("unlink", path_of("/r/link"))
        await ws.dispatch("symlink", path_of("/r/link"), target="/r/right")
        assert (await stat(path_of("/r/link/d/a"))).size == 6


@pytest.mark.asyncio
@pytest.mark.parametrize("bound", [False, True])
async def test_zero_ttl_walk_drops_a_level_when_its_session_hides_a_child(
    bound,
):
    ram = RAMVFS()
    ram._store.files["/a"] = b"hello"
    with Workspace({"/r": ram}) as ws:
        files = (await ws.session("reader")).vfs if bound else ws.vfs
        read_tree = dispatched_read_tree(
            files.dispatch, mount_view(files), None, False
        )
        readdir, stat = tree_walk(read_tree, files.readdir, files.stat, False)
        assert await readdir(path_of("/r")) == ["/r/a"]
        await ws.set_session_profile(
            "reader" if bound else ws.default_session_id,
            {"paths": {"hide": ["/r/a"]}},
        )
        with pytest.raises(FileNotFoundError):
            await stat(path_of("/r/a"))
        assert await readdir(path_of("/r")) == []


@pytest.mark.asyncio
@pytest.mark.parametrize("cls", [LimitedRAM, ListedRAM])
async def test_rm_r_leaves_the_files_a_nested_mount_covers(cls):
    vfs = cls()
    vfs._store.dirs.update({"/d", "/d/sub"})
    vfs._store.files["/d/x.txt"] = b"x\n"
    for i in range(3):
        vfs._store.files[f"/d/sub/c{i}.txt"] = b"c\n"
    with Workspace(
        {"/ram/": vfs, "/ram/d/sub/": RAMVFS()}, mode=MountMode.WRITE
    ) as ws:
        out = await ws.shell("rm -r /ram/d; echo $?")
        assert (await out.stdout_str(), await out.stderr_str()) == (
            "1\n",
            "rm: skipping '/ram/d/sub', since it's on a different device\n",
        )
    assert sorted(vfs._store.files) == [
        "/d/sub/c0.txt",
        "/d/sub/c1.txt",
        "/d/sub/c2.txt",
    ]


class CutRAM(RAMVFS):
    """A RAM mount whose listing stops at a walk's ``limit``."""

    def __init__(self) -> None:
        super().__init__()
        self.asked: list[int | None] = []
        self._store.dirs.add("/d")
        for name in ("a", "b", "sec"):
            self._store.files[f"/d/{name}"] = b""

    async def readdir(self, path, *, options=ReadDirOptions()):
        self.asked.append(options.limit)
        rows = list(await super().readdir(path))
        if options.limit is None or len(rows) < options.limit:
            return rows
        return DirListing(rows[: options.limit], partial=True)


@pytest.mark.asyncio
async def test_a_cut_listing_is_not_kept_as_the_whole_directory():
    vfs = CutRAM()
    with Workspace({"/ram/": vfs}) as ws:
        cut, _ = await ws.dispatch("readdir", path_of("/ram/d"), limit=2)
        whole, _ = await ws.dispatch("readdir", path_of("/ram/d"))
    assert vfs.asked == [2, None]
    assert (len(cut), len(whole)) == (2, 3)


class KeywordRAM(RAMVFS):
    """A RAM mount whose listing names ``options`` beside taking any
    keyword."""

    def __init__(self) -> None:
        super().__init__()
        self.asked: list[ReadDirOptions] = []
        self._store.dirs.add("/d")

    async def readdir(self, path, *, options=ReadDirOptions(), **kwargs):
        self.asked.append(options)
        return await super().readdir(path)


@pytest.mark.asyncio
async def test_a_listing_taking_any_keyword_is_handed_the_options_it_names():
    vfs = KeywordRAM()
    with Workspace({"/ram/": vfs}) as ws:
        await ws.dispatch("readdir", path_of("/ram/d"), limit=2)
    assert vfs.asked == [ReadDirOptions(limit=2)]


@pytest.mark.asyncio
async def test_direct_readdir_rejects_provider_options():
    vfs = KeywordRAM()
    with Workspace({"/ram": vfs}) as ws:
        with pytest.raises(
            TypeError, match="unexpected keyword argument 'options'"
        ):
            await ws.dispatch(
                "readdir",
                path_of("/ram/d"),
                options=ReadDirOptions(remaining_depth=5),
            )
    assert vfs.asked == []


def _unexpected_read_depth() -> int:
    pytest.fail("raw dispatcher forwarded an internal callback")


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "name,level", [("readdir", {}), ("read_tree", {"level": True})]
)
async def test_raw_directory_dispatch_cannot_request_deeper_provider_work(
    name, level
):
    vfs = KeywordRAM()
    path = path_of("/ram/d")
    with Workspace({"/ram": Mount(vfs, index=IndexConfig(ttl=600))}) as ws:
        await ws.dispatch(
            name,
            path,
            limit=2,
            _directory_read_depth={"path": path, "depth": 5},
            _read_depth=_unexpected_read_depth,
            **level,
        )
    assert vfs.asked == [ReadDirOptions(limit=2)]


@pytest.mark.asyncio
async def test_a_bare_kwargs_listing_does_not_opt_in_to_options():
    class Bare(RAMVFS):
        async def readdir(self, path, **kwargs):
            assert set(kwargs) == {"index"}
            return await super().readdir(path)

    vfs = Bare()
    vfs._store.dirs.update({"/d", "/d/sub"})
    with Workspace({"/ram": vfs}) as ws:
        output = await ws.shell("find /ram/d -maxdepth 2")
    assert output.stdout == b"/ram/d\n/ram/d/sub\n"


@pytest.mark.asyncio
async def test_a_hide_below_a_listing_drops_the_walks_limit():
    # The hide filters the listing after the backend answers, so a cut
    # one could leave nothing visible and still read as complete.
    vfs = CutRAM()
    with Workspace({"/ram/": vfs}) as ws:
        sess = ws.create_session(
            "veiled", profile={"paths": {"hide": ["/ram/d/sec"]}}
        )
        token = set_current_session(sess)
        try:
            listed, _ = await ws.dispatch(
                "readdir", path_of("/ram/d"), limit=2
            )
        finally:
            reset_caller(token)
    assert vfs.asked == [None]
    assert listed == ["/ram/d/a", "/ram/d/b"]


class _SealedReads(Policy):
    async def pre_vfs(self, ctx: VfsContext) -> Action | None:
        if not ctx.write and ctx.path.virtual == "/data/secret":
            return Deny("sealed")
        return None


@pytest.mark.asyncio
async def test_a_hide_answers_before_any_policy_and_leaves_no_record():
    ws = Workspace(
        {"/data/": RAMVFS()}, mode=MountMode.WRITE, policies=[_SealedReads()]
    )
    try:
        await ws.shell("echo s > /data/secret")
        ws.create_session(
            "veiled", profile={"paths": {"hide": ["/data/secret"]}}
        )
        with pytest.raises(FileNotFoundError) as hidden:
            await ws.vfs.read("/data/secret", session_id="veiled")
        assert getattr(hidden.value, "decision", None) is None
        with pytest.raises(PermissionError) as denied:
            await ws.vfs.read("/data/secret")
        decision = getattr(denied.value, "decision", None)
        assert decision is not None and decision.reason == "sealed"
    finally:
        await ws.close()


class _Listening(Policy):
    def __init__(self) -> None:
        self.asked: list[str] = []

    async def pre_vfs(self, ctx: VfsContext) -> Action | None:
        self.asked.append(ctx.path.virtual)
        return None


class _SeesResults(Policy):
    async def pre_vfs(self, ctx: VfsContext) -> Action | None:
        return None

    async def post_vfs(self, ctx: VfsResultContext) -> Action | None:
        return None


@pytest.mark.asyncio
async def test_a_copy_from_a_pipe_keeps_its_bytes_under_file_hooks():
    with Workspace(
        {"/ram/": RAMVFS()}, mode=MountMode.WRITE, policies=[_SeesResults()]
    ) as ws:
        ran = await ws.shell("cp <(printf x) /ram/out")
        assert ran.exit_code == 0
        assert await ws.vfs.read("/ram/out") == b"x"


class _NoopReads(Policy):
    async def post_vfs(self, ctx: VfsResultContext) -> Action | None:
        return None


@pytest.mark.asyncio
async def test_a_bounded_read_of_a_live_pipe_leaves_the_rest_under_post_vfs():
    # A pipe's bytes come from the line's own writer; collecting them for
    # a post_vfs policy would take what the next reader is owed.
    with Workspace({"/ram/": RAMVFS()}, policies=[_NoopReads()]) as ws:
        result = await ws.shell(
            'f() { head -c 1 "$1"; echo; cat "$1"; }; '
            "f <(printf a; sleep 1; printf rest)"
        )
    assert result.stdout == b"a\nrest"


@pytest.mark.asyncio
async def test_direct_mount_api_reads_keep_two_workspace_contexts_apart():
    seen = []
    reply = b"xx"

    async def answer(request):
        return web.Response(body=reply)

    app = web.Application()
    app.router.add_get("/", answer)
    async with TestServer(app) as server:
        url = str(server.make_url("/"))

        class ReplyRAM(RAMVFS):
            async def read(self, path, offset=0, size=None):
                await asyncio.sleep(0)
                seen.append((body_limit(), memory_room()))
                return await api_request(
                    "GET", url, error_of=status_error, read="bytes"
                )

        small = Workspace(
            {"/body": ReplyRAM()}, max_memory=1048576, max_body_bytes=2097152
        )
        large = Workspace(
            {"/body": ReplyRAM()}, max_memory=4194304, max_body_bytes=8388608
        )
        try:
            await asyncio.gather(
                small.vfs.read("/body/file"), large.vfs.read("/body/file")
            )
            assert sorted(seen) == [(2097152, 1048576), (8388608, 4194304)]
        finally:
            await small.close()
            await large.close()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("body", "memory", "failure"),
    [(1024, 8192, ResponseTooLargeError), (4096, 1024, MemoryExhausted)],
)
async def test_deferred_mount_reads_retain_body_and_memory(
    body, memory, failure
):
    seen = []
    reply = b"x" * 2048

    async def answer(request):
        return web.Response(body=reply)

    app = web.Application()
    app.router.add_get("/", answer)
    async with TestServer(app) as server:
        url = str(server.make_url("/"))

        class ReplyTape(Tape):
            caches_reads = False

            async def read(self, path, offset=0, size=None):
                try:
                    yield b"x"
                    seen.append(("page", body_limit(), memory_room()))
                    yield await api_request(
                        "GET", url, error_of=status_error, read="bytes"
                    )
                finally:
                    seen.append(("close", body_limit(), memory_room()))

        ws = Workspace(
            {"/body": ReplyTape()}, max_body_bytes=body, max_memory=memory
        )
        try:
            result = await ws.vfs.read("/body/a.txt", stream=True)
            with pytest.raises(failure):
                async for _ in result:
                    pass
            assert seen == [("page", body, memory), ("close", body, memory)]
        finally:
            await ws.close()


@pytest.mark.asyncio
async def test_a_write_is_waited_out_by_every_machine_but_the_one_serving_it():
    clock = ManualClock()
    ws = Workspace({"/data": RAMVFS()}, mode=MountMode.WRITE, clock=clock)
    try:
        clock.advance(1)
        changes = ws.registry.changes
        token = SERVED_BY.set("box")
        try:
            await ws.vfs.write("/data/a", b"x")
        finally:
            SERVED_BY.reset(token)
        await ws.vfs.read("/data/a")
        await changes.wait_out({"/data": 0.0}, "box")
        assert clock.monotonic() == 1.0
        await changes.wait_out({"/data": 0.0}, "gpu")
        assert clock.monotonic() == 2.0
        await ws.vfs.write("/data/b", b"y")
        await changes.wait_out({"/data": 0.0}, "box")
        assert clock.monotonic() == 3.0
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_write_through_a_link_is_waited_out_where_it_lands():
    clock = ManualClock()
    ws = Workspace({"/data": RAMVFS()}, mode=MountMode.WRITE, clock=clock)
    try:
        assert (await ws.shell("ln -s /data/f /alias")).exit_code == 0
        clock.advance(1)
        await ws.vfs.write("/alias", b"x")
        await ws.registry.changes.wait_out({"/data": 0.0}, "box")
        assert clock.monotonic() == 2.0
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_mount_point_is_one_folder_of_the_directory_it_sits_in():
    outer = RAMVFS()
    outer.load_state({"files": {}, "dirs": ["/", "/held", "/s"]})
    ws = Workspace(
        {
            "/d": outer,
            "/d/m": RAMVFS(),
            "/d/held": RAMVFS(),
            "/d/x/y": RAMVFS(),
        },
        mode=MountMode.WRITE,
    )
    try:
        result = await ws.shell(
            "stat -c '%h %n' /d /d/x /d/m;"
            " find /d -maxdepth 1 -type d -printf '%n %p\\n'"
        )
        assert await result.stdout_str() == (
            "6 /d\n3 /d/x\n2 /d/m\n6 /d\n2 /d/held\n2 /d/m\n2 /d/s\n3 /d/x\n"
        )
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_link_made_removed_or_renamed_moves_its_folders_time():
    ws = Workspace({"/d": RAMVFS()}, mode=MountMode.WRITE)
    old = "touch -d '2000-01-01 00:00:00' /d/f; "
    year = "stat -c '%y' /d/f | cut -c1-4"
    try:
        await ws.shell("mkdir /d/f")
        out = []
        for change in (
            "ln -s /x /d/f/l",
            "rm /d/f/l",
            "ln -s /x /d/f/m && touch -d '2000-01-01 00:00:00' /d/f"
            " && mv /d/f/m /d/f/n",
        ):
            result = await ws.shell(f"{old}{change} && {year}")
            out.append(await result.stdout_str())
        assert len(out) == 3 and all(out)
        assert "2000\n" not in out
    finally:
        await ws.close()
