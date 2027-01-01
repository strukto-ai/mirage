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
import contextvars
import gzip
from collections.abc import AsyncIterator, Iterator
from contextlib import contextmanager
from dataclasses import dataclass, field, replace
from typing import Any

import pytest

from mirage.cache.file.config import CacheConfig
from mirage.cache.index.scope import command_scope
from mirage.commands.builtin.generic_bind.files import (
    CommandFiles,
    ReadAhead,
    Reading,
    command_files,
    dir_aware_stat,
    dir_aware_stream,
    file_size,
    resolve_or_empty,
    with_reading,
)
from mirage.commands.types import Context
from mirage.context import reset_caller, set_mount_gate
from mirage.context import session_context as caller
from mirage.errors.types import GlobLimitError
from mirage.io import IOResult
from mirage.io.stream import close_quietly
from mirage.io.types import OpReport, materialize
from mirage.mount.changes import RecentChanges
from mirage.policy import Action, Deny, Policy
from mirage.policy.types import VfsContext
from mirage.shell.console.types import Channel
from mirage.types import FileStat, FileType, Limit, MountMode, PathSpec
from mirage.utils.clock import ManualClock
from mirage.vfs.disk import DiskVFS
from mirage.vfs.ram import RAMVFS
from mirage.workspace import Workspace
from mirage.workspace.dispatcher.read_batch import ReadBatch
from mirage.workspace.dispatcher.types import HeldFile
from mirage.workspace.files import Files
from mirage.workspace.planner.constants import READ_AHEAD_BYTES, WALK_ROWS
from mirage.workspace.types import MountRow
from tests.fixtures.readers import readers
from tests.fixtures.vfs_io import BatchedRAM, HeldRAM


@dataclass
class Backend:
    """A keyed store: a directory is explicit or implied by deeper keys,
    and its stat describes both, as a store's stat must."""

    stored: dict[str, bytes] = field(default_factory=dict)
    implicit: set[str] = field(default_factory=set)
    explicit: set[str] = field(default_factory=set)
    listing: Any = None
    calls: list[tuple[str, str, dict[str, Any]]] = field(default_factory=list)

    def _stat(self, at: str) -> FileStat:
        if at in self.explicit or at in self.implicit:
            return FileStat(name=at, type=FileType.DIRECTORY)
        if at in self.stored:
            size = len(self.stored[at])
            return FileStat(name=at, type=FileType.FILE, size=size)
        raise FileNotFoundError(at)

    def _listing(self, at: str) -> list[str]:
        if self.listing is not None:
            return list(self.listing(at))
        names = {*self.implicit, *self.explicit, *self.stored}
        target = at.rstrip("/") or "/"
        return sorted(
            n for n in names if (n.rpartition("/")[0] or "/") == target
        )

    def _read(self, at: str) -> bytes:
        if at not in self.stored:
            raise FileNotFoundError(at)
        return self.stored[at]

    async def _stream(self, at: str) -> AsyncIterator[bytes]:
        yield self._read(at)

    async def __call__(
        self, name: str, path: PathSpec, /, **kwargs: Any
    ) -> tuple[Any, IOResult]:
        self.calls.append((name, path.virtual, kwargs))
        read = self._stream if kwargs.get("stream") else self._read
        call = {"stat": self._stat, "readdir": self._listing, "read": read}
        answer = call.get(name)
        return (answer(path.virtual) if answer else None), IOResult()


def _refusing(at: str) -> list[str]:
    raise PermissionError(at)


def _fabricated(at: str) -> list[str]:
    return ["/real.txt"] if at == "/" else [f"{at}/tables"]


def _driver(at: str) -> list[str]:
    raise ValueError(f"Table '{at}' was not found")


def _st(kind: FileType = FileType.FILE, **fields: Any) -> FileStat:
    return FileStat(name="f", type=kind, **fields)


def _answering(
    st: FileStat, now: FileStat | None = None, warm: bool = False
) -> Any:
    async def dispatch(name, path, /, **kwargs):
        if name == "read":
            return (True if warm else None), IOResult()
        return (now or st) if kwargs.get("fresh") else st, IOResult()

    return dispatch


def _row(prefix: str = "/", **fields: Any) -> MountRow:
    return MountRow(
        prefix=prefix, resource_type="ram", mode=MountMode.WRITE, **fields
    )


def _ctx(dispatch: Any, *rows: MountRow) -> Context:
    return Context(vfs=Files(dispatch, readers(list(rows)), log_ops=False))


@contextmanager
def _on_mount(prefix: str = "/") -> Iterator[None]:
    token = set_mount_gate(prefix, MountMode.WRITE)
    try:
        yield
    finally:
        reset_caller(token)


def _files(ctx: Context) -> CommandFiles:
    with with_reading(ctx, Reading(split=False)) as run:
        return command_files(run)


def _path(virtual: str) -> PathSpec:
    return PathSpec.from_str_path(virtual)


async def _drain(stream: AsyncIterator[bytes]) -> bytes:
    return b"".join([chunk async for chunk in stream])


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "backend,prefix,path,error",
    [
        (Backend(implicit={"/sub"}), None, "/sub", IsADirectoryError),
        (Backend(), "/ghost/alpha/", "/ghost", IsADirectoryError),
        (Backend(), "/else/alpha/", "/ghost", FileNotFoundError),
        (Backend(listing=_fabricated), None, "/nope.txt", FileNotFoundError),
        (Backend(listing=_driver), None, "/nope.txt", FileNotFoundError),
        (
            Backend(listing=_refusing),
            None,
            "/locked/nope.txt",
            FileNotFoundError,
        ),
    ],
    ids="implicit mount-parent unknown fabricated driver refused".split(),
)
async def test_dir_aware_stat_and_stream_judge_each_kind_of_directory(
    backend, prefix, path, error
):
    ctx = _ctx(backend, *([_row(prefix)] if prefix else []))
    with _on_mount():
        files = _files(ctx)
    with pytest.raises(error):
        await dir_aware_stat(files, ctx)(_path(path))
    with pytest.raises(error):
        await _drain(dir_aware_stream(files, ctx)(_path(path)))
    assert [v for n, v, _ in backend.calls if n == "read"] == []
    assert [v for n, v, _ in backend.calls if n == "readdir"] == []


@pytest.mark.asyncio
async def test_dir_aware_stream_closes_the_reader_when_stopped():
    ctx = _ctx(Backend(stored={"/f": b"xy"}))
    closed: list[str] = []

    async def read(path: PathSpec) -> AsyncIterator[bytes]:
        try:
            yield b"x"
            yield b"y"
        finally:
            closed.append(path.virtual)

    files = replace(_files(ctx), read=read)
    stream = dir_aware_stream(files, ctx)(_path("/f"))
    assert await anext(stream) == b"x"
    await close_quietly(stream)
    assert closed == ["/f"]


@pytest.mark.asyncio
async def test_a_mount_reads_the_stored_bytes_and_a_run_across_renders():
    backend = Backend(stored={"/f": b"x"}, explicit={"/d"})
    with _on_mount():
        on_mount = _files(_ctx(backend))
    across = _files(_ctx(backend))
    assert await materialize(on_mount.read(_path("/f"))) == b"x"
    assert await materialize(across.read(_path("/f"))) == b"x"
    with pytest.raises(IsADirectoryError):
        await materialize(across.read(_path("/d")))
    assert [(name, kwargs) for name, _, kwargs in backend.calls] == [
        (
            "read",
            {"stream": True, "filetype": None, "offset": 0, "size": None},
        ),
        ("stat", {}),
        ("read", {"stream": True}),
        ("stat", {}),
    ]


@pytest.mark.asyncio
async def test_a_glob_past_its_mounts_limit_is_refused_and_none_is_stdin():
    backend = Backend(stored={f"/f{i}.txt": b"" for i in range(3)})
    row = _row("/", walk_limit=2)
    with _on_mount():
        capped = _files(_ctx(backend, row))
        roomy = _files(_ctx(backend, _row("/", walk_limit=3)))
    across = _files(_ctx(backend, row))
    spec = PathSpec(
        virtual="/*.txt",
        directory="/",
        vfs_path="*.txt",
        pattern="*.txt",
        resolved=False,
    )
    for files in (capped, across):
        with pytest.raises(GlobLimitError) as refused:
            await resolve_or_empty(files, [spec])
        assert str(refused.value) == (
            "/*.txt: matches more than 2 files (walk_limit); narrow the path"
        )
    assert len(await resolve_or_empty(roomy, [spec])) == 3
    assert await resolve_or_empty(capped, []) == []


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "st,now,warm,pin,size",
    [
        (_st(size=7), None, False, None, 7),
        (_st(size=7), _st(size=9), False, None, None),
        (_st(size=7), None, True, None, None),
        (_st(size=7), None, False, {"/f": "v1"}, None),
        (_st(size=7, mode=0o644), None, False, None, None),
        (_st(), None, False, None, None),
        (_st(FileType.CHAR_DEVICE, size=0), None, False, None, None),
    ],
    ids="file moved cached pinned mode unsized device".split(),
)
async def test_file_size_answers_a_store_files_unmoved_unpinned_size(
    st, now, warm, pin, size
):
    ctx = _ctx(_answering(st, now, warm))
    with _on_mount():
        bound = file_size(command_files(ctx), ctx)
    token = caller.bind_caller(
        caller.current_caller().changed({"revisions": pin})
    )
    try:
        assert await bound(_path("/f")) == size
    finally:
        caller.reset_caller(token)


class ResizedRAM(RAMVFS):
    async def stat(self, path: PathSpec) -> FileStat:
        row = await super().stat(path)
        self._store.files["/f"] = b"abcdefg"
        return replace(row, fingerprint=f"v{row.size}")


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("command", "expected"), [("tail -c 2", "fg"), ("wc -c", "7 /m/f\n")]
)
@pytest.mark.parametrize("initial", [b"abcde", b""])
async def test_a_fingerprint_alone_cannot_pin_the_opened_size(
    command, expected, initial
):
    vfs = ResizedRAM()
    vfs._store.files["/f"] = initial
    with Workspace({"/m": vfs}) as ws:
        result = await ws.shell(f"{command} /m/f")
        assert result.exit_code == 0
        assert await result.stdout_str() == expected


class ProbedRAM(RAMVFS):
    @property
    def _pins_ranges(self) -> bool:
        return True

    def __init__(self, fingerprint: str | None) -> None:
        super().__init__()
        self._store.files["/f"] = b"abcde"
        self.stamp = fingerprint
        self.probes = 0
        self.windows: list[tuple[int, int | None, str | None]] = []

    async def stat(self, path: PathSpec) -> FileStat:
        self.probes += 1
        return replace(await super().stat(path), fingerprint=self.stamp)

    def read(self, path, offset=0, size=None, version=None):
        assert version == self.stamp
        self.windows.append((offset, size, version))
        return super().read(path, offset, size)


@pytest.mark.asyncio
@pytest.mark.parametrize(("stamp", "requests"), [("v1", 1), (None, 2)])
async def test_size_checks_reuse_only_this_commands_versioned_stat(
    stamp, requests
):
    vfs = ProbedRAM(stamp)
    with Workspace({"/m": vfs}) as ws:
        result = await ws.shell("tail -c 2 /m/f")
        assert await result.stdout_str() == "de"
        assert vfs.probes == requests
        assert vfs.windows == [(3, 2, stamp)]
        result = await ws.shell("wc -c /m/f")
        assert await result.stdout_str() == "5 /m/f\n"
        assert vfs.probes == requests + 2


class EmptyReadRAM(ProbedRAM):
    def __init__(self, replace_with_directory: bool):
        super().__init__("v1")
        self._store.files["/f"] = b""
        self.replace_with_directory = replace_with_directory

    @property
    def _read_proves_file(self) -> bool:
        return not self.replace_with_directory

    async def stat(self, path: PathSpec) -> FileStat:
        row = await super().stat(path)
        if self.probes == 1 and self.replace_with_directory:
            del self._store.files["/f"]
            self._store.dirs.add("/f")
        return row

    async def read(self, path, offset=0, size=None, version=None):
        self.windows.append((offset, size, version))
        return b""


@pytest.mark.asyncio
async def test_tail_reads_an_empty_file_without_rechecking_its_seek_size():
    vfs = EmptyReadRAM(False)
    with Workspace({"/m": vfs}) as ws:
        result = await ws.shell("tail -c 2 /m/f")
        assert result.exit_code == 0
        assert await result.stdout_str() == ""
        assert vfs.windows == [(0, None, None)]
        assert vfs.probes == 1


@pytest.mark.asyncio
async def test_tail_rechecks_when_a_directory_also_reads_as_empty():
    with Workspace({"/m": EmptyReadRAM(True)}) as ws:
        result = await ws.shell("tail -c 2 /m/f")
        assert result.exit_code == 1
        assert "Is a directory" in await result.stderr_str()


@pytest.mark.asyncio
@pytest.mark.parametrize("error", [FileNotFoundError, PermissionError])
@pytest.mark.parametrize("current", ["file", "directory", "gone"])
async def test_a_failed_read_rechecks_a_probed_empty_file(error, current):
    class FailedReadRAM(EmptyReadRAM):
        def read(self, path, offset=0, size=None, version=None):
            raise error(path.virtual)

    vfs = FailedReadRAM(False)
    path = _path("/m/f")
    with Workspace({"/m": vfs}) as ws:
        async with command_scope():
            await ws.dispatch("stat", path)
            if current != "file":
                del vfs._store.files["/f"]
            if current == "directory":
                vfs._store.dirs.add("/f")
            with pytest.raises(
                IsADirectoryError if current == "directory" else error
            ):
                await ws.dispatch("read", path)
            assert vfs.probes == 2
            if current == "directory":
                row, _ = await ws.dispatch("stat", path)
                assert row.type == FileType.DIRECTORY


@pytest.mark.asyncio
@pytest.mark.parametrize("drop", [True, False])
async def test_a_cache_drop_or_an_explicit_poll_requires_a_new_stat(drop):
    vfs = ProbedRAM("v1")
    path = _path("/m/f")
    with Workspace({"/m": vfs}) as ws:
        async with command_scope():
            first, _ = await ws.dispatch("stat", path)
            vfs._store.files["/f"] = b"abcdef"
            vfs.stamp = "v2"
            if drop:
                await ws.namespace.registry.drop_caches()
            second, _ = await ws.dispatch(
                "stat", path, fresh=True, reuse_probe=drop
            )
            assert (first.size, second.size, vfs.probes) == (5, 6, 2)


@pytest.mark.asyncio
async def test_a_glob_read_warms_the_operands_after_it():
    vfs = BatchedRAM()
    names = [f"/f{i:02}" for i in range(12)]
    vfs._store.files.update({name: b"x\n" for name in names})
    with Workspace({"/r/": vfs}, cache=CacheConfig()) as ws:
        out = await ws.shell("cat /r/f*")
        assert await out.stdout_str() == "x\n" * 12
    warmed = [f"/r{name}" for name in names[1:]]
    assert vfs.reads == ["/r/f00"]
    assert vfs.batches == [warmed[:8], warmed[8:]]


@pytest.mark.asyncio
@pytest.mark.parametrize("in_flight", [True, False])
async def test_a_batch_read_ahead_outlives_a_hosts_drop(in_flight):
    names = [f"/f{i:02}" for i in range(12)]
    outside, drops = contextvars.copy_context(), []

    class DroppedRAM(BatchedRAM):
        async def batch_read(self, paths, limit):
            bodies = await super().batch_read(paths, limit)
            drops.append(
                asyncio.create_task(ws.registry.drop_caches(), context=outside)
            )
            if in_flight:
                await drops[-1]
            return bodies

    vfs = DroppedRAM()
    vfs._store.files.update({name: b"x\n" for name in names})
    warmed = [f"/r{name}" for name in names[1:]]
    with Workspace({"/r/": vfs}, cache=CacheConfig()) as ws:
        out = await ws.shell("cat /r/f*")
        assert await out.stdout_str() == "x\n" * 12
        assert vfs.reads == ["/r/f00"]
        assert vfs.batches == [warmed[:8], warmed[8:]]
        # The next command asks for all of them again.
        await asyncio.gather(*drops)
        await ws.shell("cat /r/f*")
        assert [name for batch in vfs.batches[2:] for name in batch] == warmed


@pytest.mark.asyncio
async def test_a_glob_read_with_no_cache_reads_each_file_once():
    # A mount that caches reads, in a workspace with no cache to keep
    # them: nothing is warmed, since a warmed file would be read again.
    # The files are held for the command instead, as on a mount that holds
    # its data locally: the first is read on its own, before the command
    # knows its mount holds, and the rest in one batch.
    vfs = BatchedRAM()
    names = [f"/f{i:02}" for i in range(12)]
    vfs._store.files.update({name: b"x\n" for name in names})
    with Workspace({"/r/": vfs}) as ws:
        out = await ws.shell("cat /r/f*")
        assert await out.stdout_str() == "x\n" * 12
    assert vfs.reads == ["/r/f00"]
    assert vfs.batches == [[f"/r{name}" for name in names[1:]]]


@pytest.mark.asyncio
@pytest.mark.parametrize("cache", [None, CacheConfig()], ids=["none", "kept"])
async def test_a_glob_read_on_a_live_source_reads_ahead_its_files(cache):
    # A live source, whose reads no cache keeps, is read ahead as a mount
    # that holds its data is: the files after the first go out together,
    # each handed out once, in a workspace with a cache or with none.
    vfs = BatchedRAM()
    vfs.caches_reads = False
    names = [f"/f{i:02}" for i in range(12)]
    vfs._store.files.update({name: b"x\n" for name in names})
    with Workspace({"/r/": vfs}, cache=cache) as ws:
        out = await ws.shell("cat /r/f*")
        assert await out.stdout_str() == "x\n" * 12
    assert vfs.reads == ["/r/f00"]
    assert vfs.batches == [[f"/r{name}" for name in names[1:]]]


class ReadIntentRAM(RAMVFS):
    def __init__(self) -> None:
        super().__init__()
        self.intent: list[bool] = []
        self.reader_ready = False

    async def stat(self, path: PathSpec) -> FileStat:
        # Hold the copy until the reader has asked for stdin. Production
        # dispatch never waits and may legitimately win this race.
        if path.virtual == "/r/ready":
            session = caller.current_caller().session
            assert session is not None and session.job_waits is not None
            pipe = session.job_waits.output.target.pipe_for(Channel.STDOUT)
            assert pipe is not None
            await asyncio.wait_for(pipe.asked(), timeout=5)
            self.reader_ready = True
        return await super().stat(path)

    async def read(self, path, offset=0, size=None, *, consume_all=False):
        if path.virtual == "/r/ready":
            assert self.reader_ready
            self.reader_ready = False
        self.intent.append(consume_all)
        return await super().read(path, offset, size)


@pytest.mark.asyncio
async def test_only_readers_that_need_eof_request_the_whole_stream():
    vfs = ReadIntentRAM()
    vfs._store.files["/ready"] = b"one\ntwo\n"
    vfs._store.files["/f.gz"] = gzip.compress(b"one\ntwo\n")
    vfs._store.files["/f"] = b"one\ntwo\n"
    with Workspace({"/r/": vfs}, cache=None) as ws:
        for line in (
            "wc -l /r/f",
            "sha256sum /r/f",
            "gzip -l /r/f.gz",
            "cat /r/f | head -c 1",
            "cat /r/ready | wc -c",
            "tail -n +1 /r/ready | wc -c",
            "cat /r/f | head -c 1 | wc -c",
            "cat /r/f | wc -c /r/f",
            "grep -m1 one /r/f",
            "wc -c /r/f",
        ):
            out = await ws.shell(line)
            assert out.exit_code == 0 and not await out.stderr_str()
    assert vfs.intent == [
        True,
        True,
        True,
        False,
        True,
        False,
        False,
        False,
        False,
    ]


class PagedRAM(RAMVFS):
    def __init__(self):
        super().__init__()
        self.pulls = 0

    async def stat(self, path: PathSpec) -> FileStat:
        return replace(await super().stat(path), size=None)

    async def read(self, path, offset=0, size=None):
        data = await super().read(path, offset, size)
        for start in range(0, len(data), 4):
            self.pulls += 1
            yield data[start : start + 4]


@pytest.mark.asyncio
async def test_a_closed_pipe_does_not_request_another_page_to_fill_its_buffer():
    vfs = PagedRAM()
    vfs._store.files["/f"] = b"one\ntwo\n"
    with Workspace({"/r/": vfs}, cache=None) as ws:
        prefix = await ws.shell("cat /r/f | head -n 1")
        assert (prefix.stdout, prefix.exit_code, vfs.pulls) == (b"one\n", 0, 1)
        whole = await ws.shell("cat /r/f | wc -l")
        assert (whole.stdout, whole.exit_code, vfs.pulls) == (b"2\n", 0, 3)


class WindowedRAM(RAMVFS):
    def __init__(self):
        super().__init__()
        self.fetched = 0
        self.pipe_copies: list[str] = []

    async def read(self, path, offset=0, size=None, *, check_remaining=None):
        if check_remaining is not None:
            self.pipe_copies.append(path.virtual)
        data = self._store.files["/f"]
        self.fetched += 1
        yield data[:65536]
        if check_remaining is not None:
            check_remaining(len(data) - 65536)
        self.fetched += 1
        yield data[65536:]


@pytest.mark.asyncio
async def test_redirected_copy_does_not_share_the_stage_pipe():
    vfs = WindowedRAM()
    vfs._store.files["/f"] = vfs._store.files["/g"] = b"x" * 65537
    with Workspace(
        {"/r/": vfs, "/out/": (RAMVFS(), MountMode.WRITE)}, cache=None
    ) as ws:
        out = await ws.shell(
            "{ cat /r/g > /out/saved & wait; cat /r/f; } | head -c1; "
            "wc -c < /out/saved"
        )
        assert (await out.stdout_str(), await out.stderr_str()) == (
            "x65537\n",
            "",
        )
        redirected = await ws.shell("{ exec > /out/other; cat /r/g; } | wc -c")
        assert not await redirected.stderr_str()
        assert vfs.pipe_copies == ["/r/f"]


@pytest.mark.asyncio
@pytest.mark.parametrize("writer", ["cat", "cat -u", "tail -n +1"])
async def test_a_direct_copy_stops_before_fetching_bytes_that_cannot_fit(
    writer,
):
    vfs = WindowedRAM()
    vfs._store.files["/f"] = b"x" * 65537
    with Workspace({"/r/": vfs}, cache=None) as ws:
        out = await ws.shell(f"set -o pipefail; {writer} /r/f | head -c1")
        assert (
            await out.stdout_str(),
            await out.stderr_str(),
            out.exit_code,
        ) == ("x", "", 141)
        assert vfs.fetched == 1
        full = await ws.shell(f"{writer} /r/f | wc -c")
        assert (await full.stdout_str(), full.exit_code) == ("65537\n", 0)
        assert vfs.fetched == 3


@pytest.mark.asyncio
@pytest.mark.parametrize("command", ["wc -l", "sha256sum", "md5"])
async def test_pipeline_producers_keep_the_ordinary_read_path(command):
    vfs = ReadIntentRAM()
    vfs._store.files["/f"] = b"one\ntwo\n"
    with Workspace({"/r/": vfs}, cache=None) as ws:
        operand = f"{command} /r/f"
        standalone = await ws.shell(operand)
        expected = await standalone.stdout_str()
        assert standalone.exit_code == 0 and expected
        assert vfs.intent == [True]
        for line, whole in (
            (f"{operand} | cat", False),
            (f"echo | {operand} |& cat", False),
            (f"echo | {operand}", True),
            (f'echo "$({operand})"', True),
        ):
            vfs.intent.clear()
            result = await ws.shell(line)
            assert result.exit_code == 0 and not await result.stderr_str()
            assert await result.stdout_str() == expected
            assert vfs.intent == [whole]


class DenyC(Policy):
    async def pre_vfs(self, ctx: VfsContext) -> Action | None:
        if ctx.call.name == "read" and ctx.path.virtual == "/r/c":
            return Deny("sealed")
        return None


class SealingRAM(RAMVFS):
    """Installs a policy refusing reads of c as its read-ahead reads c."""

    def __init__(self) -> None:
        super().__init__()
        self.ws: Workspace | None = None

    async def read(self, path, offset=0, size=None):
        if path.virtual == "/r/c" and self.ws is not None:
            self.ws.policies.add(DenyC())
        return await super().read(path, offset, size)


@pytest.mark.asyncio
async def test_a_held_file_meets_a_policy_installed_after_it_was_read_ahead():
    # c is read ahead while a policy refusing it is installed: its read
    # meets that policy instead of being answered from the held bytes.
    vfs = SealingRAM()
    vfs._store.files.update({"/a": b"a\n", "/b": b"b\n", "/c": b"c\n"})
    with Workspace({"/r/": vfs}) as ws:
        vfs.ws = ws
        out = await ws.shell("cat /r/a /r/b /r/c")
        assert await out.stdout_str() == "a\nb\n"
        assert await out.stderr_str() == "cat: /r/c: Permission denied\n"
        assert out.exit_code == 1


class OneByOneLiveRAM(RAMVFS):
    """A live source that reads each file on its own, two at once; the
    read of f02 waits until a read past its pair starts, or long past
    when one would."""

    concurrent_reads = 2
    local = False
    caches_reads = False

    def __init__(self) -> None:
        super().__init__()
        self.reads: list[str] = []
        self.waited: list[bool] = []

    async def read(self, path, offset=0, size=None):
        self.reads.append(path.virtual)
        if path.virtual == "/r/f02":
            for _ in range(200):
                if "/r/f03" in self.reads:
                    break
                await asyncio.sleep(0)
            self.waited.append("/r/f03" in self.reads)
        return await super().read(path, offset, size)


@pytest.mark.asyncio
async def test_a_live_source_read_file_by_file_holds_as_many_as_it_reads_at_once():
    # Each batch holds the two files the source reads at once, so a read
    # waits on no more than the one read beside its own.
    vfs = OneByOneLiveRAM()
    names = [f"/f{i:02}" for i in range(6)]
    vfs._store.files.update({name: b"x\n" for name in names})
    with Workspace({"/r/": vfs}) as ws:
        out = await ws.shell("cat /r/f*")
        assert await out.stdout_str() == "x\n" * 6
    assert sorted(vfs.reads) == [f"/r{name}" for name in names]
    assert vfs.waited == [False]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "line,reads,batches",
    [
        (
            "grep -rc x /r/d",
            [],
            [
                ["00", "01", "02", "03", "04", "05", "06", "07"],
                ["08", "09", "10", "11"],
            ],
        ),
        ("grep -rc --include='f0[05]' x /r/d", [], [["00", "05"]]),
    ],
    ids=["reads-all", "filtered"],
)
async def test_a_walk_warms_ahead_only_while_it_reads_what_it_lists(
    line, reads, batches
):
    # A search no hint narrows reads every file it lists, so it warms from
    # its first file; one whose --include leaves files out warms the others
    # and nothing it skips.
    vfs = BatchedRAM()
    vfs._store.dirs.add("/d")
    vfs._store.files.update({f"/d/f{i:02}": b"x\n" for i in range(12)})
    with Workspace({"/r/": vfs}, cache=CacheConfig()) as ws:
        await (await ws.shell(line)).stdout_str()
    assert vfs.reads == [f"/r/d/f{n}" for n in reads]
    assert vfs.batches == [[f"/r/d/f{n}" for n in b] for b in batches]


@pytest.mark.asyncio
@pytest.mark.parametrize("cached", [False, True])
async def test_a_closed_pipe_keeps_pending_reads_but_starts_no_new_batch(
    cached,
):
    # The first match closes the reader. The next write is refused at f09,
    # after the search has consumed the rest of the first batch.
    vfs = BatchedRAM()
    vfs._store.dirs.add("/d")
    names = [f"/d/f{i:02}" for i in range(12)]
    vfs._store.files.update(dict.fromkeys(names, b"zzz\n"))
    for i in (0, 9):
        vfs._store.files[names[i]] = b"ada" + b"x" * 65536 + b"\n"
    with Workspace(
        {"/r/": vfs}, cache=CacheConfig() if cached else None
    ) as ws:
        out = await ws.shell(
            'rg -j1 ada /r/d | head -c1; echo "${PIPESTATUS[*]}"'
        )
        assert await out.stdout_str() == "/0 0\n"
        assert not await out.stderr_str()
    assert vfs.batches == [[f"/r{name}" for name in names[:8]]]
    assert vfs.reads == ["/r/d/f08", "/r/d/f09"]


@pytest.mark.asyncio
async def test_a_glob_read_on_a_local_mount_is_answered_from_held_batches():
    # The first batch only learns that the mount holds its data, so the
    # first operand is read on its own; the read after it reads ahead from
    # itself, every file the batch has room for.
    vfs = HeldRAM()
    names = [f"/f{i:02}" for i in range(12)]
    vfs._store.files.update({name: b"x\n" for name in names})
    with Workspace({"/r/": vfs}) as ws:
        out = await ws.shell("cat /r/f*")
        assert await out.stdout_str() == "x\n" * 12
    assert vfs.reads == ["/r/f00"]
    assert vfs.batches == [[f"/r{name}" for name in names[1:]]]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "line,reads,batches",
    [
        (
            "grep -rc x /r/d",
            [],
            [
                ["00", "01", "02", "03", "04", "05", "06", "07"],
                ["08", "09", "10", "11"],
            ],
        ),
        ("grep -rc --include='f0[05]' x /r/d", [], [["00", "05"]]),
    ],
    ids=["reads-all", "filtered"],
)
async def test_a_walk_on_a_local_mount_holds_ahead_while_it_reads_what_it_lists(
    line, reads, batches
):
    # The first batch, one file after two read in a row, only learns that
    # the mount holds its data; the read that lands on it reads ahead from
    # itself, and the pace doubles on each read a batch answers.
    held, printed = HeldRAM(), []
    for vfs in (held, RAMVFS()):
        vfs._store.dirs.add("/d")
        vfs._store.files.update({f"/d/f{i:02}": b"x\n" for i in range(12)})
        with Workspace({"/r/": vfs}) as ws:
            printed.append(await (await ws.shell(line)).stdout_str())
    assert printed[0] == printed[1]
    assert held.reads == [f"/r/d/f{n}" for n in reads]
    assert held.batches == [[f"/r/d/f{n}" for n in b] for b in batches]


@pytest.mark.asyncio
@pytest.mark.parametrize("held", [False, True], ids=["kept", "held"])
async def test_a_walk_fetches_no_file_its_mounts_exclude_names_ahead(held):
    # The walk leaves the excluded .bin files unread, and read-ahead, which
    # warms what follows each read, fetches none of them either; a .bin
    # named on the line is still read.
    vfs = HeldRAM() if held else BatchedRAM()
    vfs._store.dirs.add("/d")
    names = [f"f{i:02}" + (".bin" if i % 3 == 2 else "") for i in range(12)]
    vfs._store.files.update({f"/d/{n}": b"x\n" for n in names})
    mount = (vfs, MountMode.READ, {"@all": Limit(exclude=("*.bin",))})
    with Workspace(
        {"/r/": mount}, cache=None if held else CacheConfig()
    ) as ws:
        out = await (await ws.shell("grep -rc x /r/d")).stdout_str()
        fetched = vfs.reads + [p for batch in vfs.batches for p in batch]
        named = await (await ws.shell("grep -c x /r/d/f02.bin")).stdout_str()
    kept = [f"/r/d/{n}" for n in names if not n.endswith(".bin")]
    assert out.count(":1\n") == len(kept) == 8 and ".bin" not in out
    assert sorted(fetched) == kept
    assert named == "1\n"


@pytest.mark.asyncio
async def test_a_walk_back_in_a_parent_directory_reads_each_file_once():
    # b/ sorts between a and c, so the walk reads a, then b/'s files, then
    # comes back for c and d; the batch d/ sent before the mount was known
    # to hold its data held nothing, and c and d are read once each.
    vfs = HeldRAM()
    vfs._store.dirs.update({"/d", "/d/b"})
    names = ["a", "a2", "c", "c2", "c3"]
    vfs._store.files.update({f"/d/{n}": b"x\n" for n in names})
    vfs._store.files.update({f"/d/b/f{i}": b"x\n" for i in range(6)})
    with Workspace({"/r/": vfs}) as ws:
        out = await (await ws.shell("grep -rc x /r/d")).stdout_str()
    assert out.count(":1\n") == 11
    read = vfs.reads + [p for batch in vfs.batches for p in batch]
    assert sorted(read) == sorted(set(read))
    assert len(read) == 11


@pytest.mark.asyncio
async def test_a_walk_below_a_subtree_answer_reads_ahead_into_the_next_directory():
    # The mount answers the walk's subtree in one read, so its files are
    # one run in the order the walk reads them: a batch runs on from a/
    # into b/ and c/, and the first file of b/ and of c/ is warmed with the
    # files before it instead of each directory starting over with a read
    # of its own, which on a remote store is a round trip a directory.
    vfs = BatchedRAM()
    vfs._store.dirs.update({"/d", "/d/a", "/d/b", "/d/c"})
    names = [f"/d/{d}/f{i}" for d in "abc" for i in range(4)]
    vfs._store.files.update({name: b"x\n" for name in names})
    with Workspace({"/r/": vfs}, cache=CacheConfig()) as ws:
        out = await (await ws.shell("grep -rc x /r/d")).stdout_str()
    assert out.count(":1\n") == 12
    assert vfs.reads == []
    assert vfs.batches == [
        [f"/r{name}" for name in names[:8]],
        [f"/r{name}" for name in names[8:]],
    ]


class CountedDisk(DiskVFS):
    """A disk mount that counts its whole reads and its batches."""

    def __init__(self, root: str) -> None:
        super().__init__(root=root)
        self.reads: list[str] = []
        self.batches: list[list[str]] = []

    async def read(self, path, offset=0, size=None):
        self.reads.append(path.virtual)
        return await super().read(path, offset, size)

    async def batch_read(self, paths, limit, room=None):
        self.batches.append([path.virtual for path in paths])
        return await super().batch_read(paths, limit, room)


@pytest.mark.asyncio
async def test_a_walk_listed_a_directory_at_a_time_reads_each_file_once(
    tmp_path,
):
    # Disk answers no subtree read, so the walk lists each directory on its
    # own, one level at a time. d/'s files a0..a5 and c0..c2 are one run,
    # so the batch a5's read sends holds c0 while the walk is down in b/,
    # whose seventeen folders are more listings than a command keeps: each
    # is a listing as a readdir's is, and the run with a batch out is the
    # last to go, so c0 is served from it, and every file is read once.
    root = tmp_path / "d"
    for name in [f"a{i}" for i in range(6)] + [f"c{i}" for i in range(3)]:
        (root / name).parent.mkdir(parents=True, exist_ok=True)
        (root / name).write_bytes(b"x\n")
    for i in range(17):
        for j in range(2):
            leaf = root / "b" / f"s{i:02}" / f"f{j}"
            leaf.parent.mkdir(parents=True, exist_ok=True)
            leaf.write_bytes(b"x\n")
    vfs = CountedDisk(str(tmp_path))
    with Workspace({"/r/": vfs}) as ws:
        out = await (await ws.shell("grep -rc x /r/d")).stdout_str()
    assert out.count(":1\n") == 43
    read = vfs.reads + [p for batch in vfs.batches for p in batch]
    assert sorted(read) == sorted(set(read))
    assert len(read) == 43


@pytest.mark.asyncio
async def test_a_glob_read_warms_as_many_as_its_mount_reads_at_once():
    # READ_AHEAD files go before the mount has said how many it reads at
    # once; every batch after takes the mount's concurrent_reads.
    vfs = BatchedRAM()
    vfs.concurrent_reads = 16
    names = [f"/f{i:02}" for i in range(40)]
    vfs._store.files.update({name: b"x\n" for name in names})
    with Workspace({"/r/": vfs}, cache=CacheConfig()) as ws:
        out = await ws.shell("cat /r/f*")
        assert await out.stdout_str() == "x\n" * 40
    warmed = [f"/r{name}" for name in names[1:]]
    assert vfs.reads == ["/r/f00"]
    assert vfs.batches == [warmed[:8], warmed[8:24], warmed[24:]]


@pytest.mark.asyncio
async def test_a_read_passing_a_report_is_left_to_the_dispatcher():
    # The read of b lands on a batch that holds it, but it passes a report,
    # which only the dispatcher stamps, so the dispatcher reads b; c, read
    # without one, is answered from the batch.
    changes = RecentChanges(ManualClock(), 1)
    reads: list[tuple[str, OpReport | None]] = []

    async def inner(
        name: str, path: PathSpec, **options: Any
    ) -> tuple[Any, IOResult]:
        if name == "batch_read":
            held: dict[str, HeldFile] = {}
            if options["hold"]:
                for spec in [path, *options["paths"]]:
                    held[spec.virtual] = HeldFile(spec.virtual, b"held")
            batch = ReadBatch(
                holds=True, held=held, changes=changes, count=changes.count
            )
            return batch, IOResult()
        report = options.get("report")
        if report is not None:
            report.served()
        reads.append((path.virtual, report))
        return b"read", IOResult()

    a, b, c = (_path(f"/r/{name}") for name in "abc")
    ahead = ReadAhead(inner, [a, b, c])
    report = OpReport()
    assert (await ahead.dispatch("read", a))[0] == b"read"
    assert (await ahead.dispatch("read", b, report=report))[0] == b"read"
    assert (await ahead.dispatch("read", c))[0] == b"held"
    assert reads == [("/r/a", None), ("/r/b", report)]
    assert report.completed


@pytest.mark.asyncio
@pytest.mark.parametrize("sizes", ["unsized", "known_tail", "outlier"])
async def test_held_batches_learn_unsized_files_in_one_walk(sizes):
    changes = RecentChanges(ManualClock(), 1)
    rows: dict[str, FileStat] = {}
    files: dict[str, bytes] = {}
    batches: list[list[str]] = []
    for i in range(100):
        key = f"f{i:03}"
        size = 20_000
        if sizes == "outlier":
            size = READ_AHEAD_BYTES - 7 if i == 3 else 1
        known = sizes == "known_tail" and i >= 8
        files[f"/r/{key}"] = bytes(1 if known else size)
        rows[key] = FileStat(
            name=key, type=FileType.FILE, size=1 if known else None
        )

    async def inner(
        name: str, path: PathSpec, **options: Any
    ) -> tuple[Any, IOResult]:
        if name == "read_tree":
            return rows, IOResult()
        assert name == "batch_read" and options["hold"]
        paths = [p.virtual for p in (path, *options["paths"])]
        batches.append(paths)
        assert sum(len(files[p]) for p in paths) <= READ_AHEAD_BYTES
        held = {p: HeldFile(p, files[p]) for p in paths}
        return ReadBatch(
            holds=True, held=held, changes=changes, count=changes.count
        ), IOResult()

    ahead = ReadAhead(inner, [])
    ahead.reads_every()
    await ahead.dispatch("read_tree", _path("/r"))
    for name, body in files.items():
        assert (await ahead.dispatch("read", _path(name)))[0] is body
    assert [p for batch in batches for p in batch] == list(files)
    widths = [len(batch) for batch in batches]
    if sizes == "known_tail":
        assert widths == [8, 64, 28]
    elif sizes == "unsized":
        assert widths == [8, 52, 40]
    else:
        assert min(widths[:-1]) >= 8 and len(widths) == 3


@pytest.mark.asyncio
async def test_subtree_answers_past_walk_rows_go_once_read_into():
    # What a walk's subtree answers hold is bounded however large the
    # tree: past WALK_ROWS, those the reads have moved into go, oldest
    # first, and one no read has reached stays for a command that reads
    # only after its walk (tar).
    changes = RecentChanges(ManualClock(), 1)
    sizes = {"/r/a": WALK_ROWS + 1, "/r/b": 1, "/r/c": 1}
    row = FileStat(name="f", type=FileType.FILE, size=1)

    async def inner(
        name: str, path: PathSpec, **options: Any
    ) -> tuple[Any, IOResult]:
        if name == "read_tree":
            rows = {f"f{i}": row for i in range(sizes[path.virtual])}
            return rows, IOResult()
        if name == "batch_read":
            batch = ReadBatch(
                holds=False, held={}, changes=changes, count=changes.count
            )
            return batch, IOResult()
        return b"read", IOResult()

    ahead = ReadAhead(inner, [])
    for root in ("/r/a", "/r/b"):
        await ahead.dispatch("read_tree", _path(root))
    assert [tree.root for tree in ahead.trees] == ["/r/a", "/r/b"]
    await ahead.dispatch("read", _path("/r/a/f0"))
    await ahead.dispatch("read_tree", _path("/r/c"))
    assert [tree.root for tree in ahead.trees] == ["/r/b", "/r/c"]


@pytest.mark.asyncio
async def test_files_named_after_a_walk_are_read_ahead_across_its_folders():
    # A copy names its files once its walk is done: they go out together
    # beside the first whatever folder lists them, sized as their listing
    # sized them, and a file it does not name is never fetched.
    changes = RecentChanges(ManualClock(), 1)
    batches: list[tuple[list[str], dict[str, FileStat]]] = []

    async def inner(
        name: str, path: PathSpec, **options: Any
    ) -> tuple[Any, IOResult]:
        if name == "read_tree":
            rows = {
                key: FileStat(name=key, type=FileType.FILE, size=2)
                for key in ("kept", "left")
            }
            return rows, IOResult()
        if name == "batch_read":
            paths = [p.virtual for p in (path, *options["paths"])]
            batches.append((paths, options["stats"]))
            held = {p: HeldFile(p, p.encode()) for p in paths}
            return ReadBatch(
                holds=True, held=held, changes=changes, count=changes.count
            ), IOResult()
        assert (name, path.virtual) == ("read", "/r/d0/kept")
        return path.virtual.encode(), IOResult()

    ahead = ReadAhead(inner, [])
    folders = [f"/r/d{i}" for i in range(6)]
    for folder in folders:
        await ahead.dispatch("read_tree", _path(folder), level=True)
    files = [f"{folder}/kept" for folder in folders]
    ahead.reads_files(_path(name) for name in files)
    for name in files:
        data, _ = await ahead.dispatch("read", _path(name))
        assert data == name.encode()
    assert [names for names, _ in batches] == [files[1:]]
    assert {n: row.size for n, row in batches[0][1].items()} == dict.fromkeys(
        files[1:], 2
    )


@pytest.mark.asyncio
async def test_a_filtered_walk_tests_each_file_it_passes_over_once():
    # A walk that reads none of its listed files (its search left none in)
    # scans past them once; no later read tests them again.
    row = FileStat(name="f", type=FileType.FILE, size=1)

    async def inner(
        name: str, path: PathSpec, **options: Any
    ) -> tuple[Any, IOResult]:
        if name == "read_tree":
            return {f"f{i:03}": row for i in range(100)}, IOResult()
        return b"read", IOResult()

    tested: list[str] = []

    def reads(name: str) -> bool:
        tested.append(name)
        return False

    ahead = ReadAhead(inner, [])
    await ahead.dispatch("read_tree", _path("/r/a"))
    ahead.reads_every(reads)
    for i in range(100):
        await ahead.dispatch("read", _path(f"/r/a/f{i:03}"))
    assert len(tested) == 100


@pytest.mark.asyncio
async def test_a_subtree_answer_past_its_limit_is_held():
    # The walk keeps an answer that came past its limit, so the read-ahead
    # batches the files below it too.
    row = FileStat(name="f", type=FileType.FILE, size=1)

    async def inner(
        name: str, path: PathSpec, **options: Any
    ) -> tuple[Any, IOResult]:
        return {f"f{i}": row for i in range(3)}, IOResult()

    ahead = ReadAhead(inner, [])
    await ahead.dispatch("read_tree", _path("/r/a"), limit=2)
    await ahead.dispatch("read_tree", _path("/r/b"), limit=3)
    await ahead.dispatch("read_tree", _path("/r/c"))
    assert [tree.root for tree in ahead.trees] == ["/r/a", "/r/b", "/r/c"]


@pytest.mark.asyncio
async def test_an_operands_stat_goes_once_its_read_begins():
    # A batch sizes the files ahead of a read by their stats, so a command
    # naming many operands holds the stats of those it has yet to read.
    changes = RecentChanges(ManualClock(), 1)

    async def inner(
        name: str, path: PathSpec, **options: Any
    ) -> tuple[Any, IOResult]:
        if name == "stat":
            row = FileStat(name=path.virtual, type=FileType.FILE, size=1)
            return row, IOResult()
        if name == "batch_read":
            batch = ReadBatch(
                holds=False, held={}, changes=changes, count=changes.count
            )
            return batch, IOResult()
        return b"read", IOResult()

    a, b = _path("/r/a"), _path("/r/b")
    ahead = ReadAhead(inner, [a, b])
    for path in (a, b):
        await ahead.dispatch("stat", path)
    await ahead.dispatch("read", a)
    assert list(ahead.stats) == ["/r/b"]
    await ahead.dispatch("read", b)
    assert ahead.stats == {}


@pytest.mark.asyncio
async def test_custom_reading_keeps_its_bytes_instead_of_raw_size_and_ranges():
    backend = Backend(stored={"/f": b"raw"})
    ctx = _ctx(backend, _row(calls=frozenset({"read_range"})))

    async def rendered(ctx, path):
        yield backend.stored[path.virtual] + b" rendered"

    with _on_mount():
        assert command_files(ctx).answers("read_range")
        with with_reading(ctx, Reading(split=True, stream=rendered)) as run:
            files = command_files(run)
            assert not files.answers("read_range")
            assert (
                await file_size(files, run, opened=True)(_path("/f")) is None
            )
            assert (
                await materialize(files.read(_path("/f"))) == b"raw rendered"
            )
    assert backend.calls == []


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "size,now,expected", [(7, 7, 7), (7, 9, None), (0, 0, None)]
)
async def test_opened_file_sizes_still_refuse_changed_and_pipe_sizes(
    size, now, expected
):
    ctx = _ctx(
        _answering(_st(size=size, mode=0o644), _st(size=now, mode=0o644))
    )
    with _on_mount():
        assert (
            await file_size(command_files(ctx), ctx, opened=True)(_path("/f"))
            == expected
        )


@pytest.mark.asyncio
@pytest.mark.parametrize("opened", [False, True])
async def test_unknown_sizes_do_not_refresh_backend_metadata(opened):
    row = _st()

    async def dispatch(name, path, /, **kwargs):
        assert not kwargs.get("fresh")
        return (None if name == "read" else row), IOResult()

    ctx = _ctx(dispatch)
    with _on_mount():
        assert (
            await file_size(command_files(ctx), ctx, opened=opened)(
                _path("/f")
            )
            is None
        )


class TreeRAM(RAMVFS):
    """A RAM mount noting each folder its tree read is asked for."""

    def __init__(self) -> None:
        super().__init__()
        self.trees: list[str] = []

    async def read_tree(self, path):
        self.trees.append(path.virtual)
        return await super().read_tree(path)


@pytest.mark.asyncio
async def test_a_walk_across_mounts_reads_no_tree_a_mount_sits_under():
    vfs = TreeRAM()
    vfs._store.dirs.update({"/d", "/d/sub", "/e"})
    vfs._store.files.update({"/d/x": b"", "/e/y": b""})
    nested = RAMVFS()
    nested._store.files["/z"] = b""
    with Workspace({"/r/": vfs, "/r/d/sub/": nested}) as ws:
        out = await ws.shell("ls -R /r")
        assert await out.stdout_str() == (
            "/r:\nd\ne\n\n/r/d:\nsub\nx\n\n/r/d/sub:\nz\n\n/r/e:\ny\n"
        )
    assert vfs.trees == ["/r/e"]


class ListedRAM(TreeRAM):
    """A remote mount that records its listings and stats, counting how
    many run at once; a listing yields a turn, so one too many is
    counted, then waits for a sibling's to arrive, a bounded number of
    turns so listings made one at a time still finish."""

    concurrent_reads = 2
    index_ttl = 600
    local = False
    sole_writer = False

    def __init__(self) -> None:
        super().__init__()
        self.listed: list[str] = []
        self.statted: list[str] = []
        self.in_flight = 0
        self.peak = 0

    async def readdir(self, path: PathSpec) -> list[FileStat]:
        self.listed.append(path.virtual.rstrip("/"))
        self.in_flight += 1
        self.peak = max(self.peak, self.in_flight)
        try:
            for _ in range(200):
                await asyncio.sleep(0)
                if self.in_flight >= self.concurrent_reads:
                    break
            return await super().readdir(path)
        finally:
            self.in_flight -= 1

    async def stat(self, path: PathSpec) -> FileStat:
        self.statted.append(path.virtual)
        return await super().stat(path)


@pytest.mark.asyncio
async def test_a_nested_glob_bounds_concurrent_listings_and_keeps_output_order():
    vfs = ListedRAM()
    agents = ("a", "b", "c")
    automations = ("x", "y")
    listed = ["/m"]
    stats = []
    stdout = ""
    for agent in agents:
        listed.append(f"/m/{agent}/automations")
        for automation in automations:
            parent = f"/{agent}/automations/{automation}"
            stats.append(f"/m{parent}/config.json")
            line = f'"{agent}/{automation}"\n'
            stdout += line
            vfs._store.dirs.update(
                (f"/{agent}", f"/{agent}/automations", parent)
            )
            vfs._store.files[f"{parent}/config.json"] = line.encode()

    with Workspace({"/m": (vfs, MountMode.READ)}) as ws:
        out = await ws.shell("cat /m/*/automations/*/config.json")
        assert await out.stdout_str() == stdout
        assert out.exit_code == 0
    assert sorted(vfs.listed) == sorted(listed)
    assert sorted(vfs.statted) == sorted(stats)
    assert vfs.peak == 2


@pytest.mark.asyncio
async def test_depth_limited_find_lists_siblings_in_bounded_groups():
    vfs = ListedRAM()
    names = [f"/{i}" for i in range(5)]
    expected = ["/m"]
    for name in names:
        vfs._store.dirs.update((name, name + "/d", name + "/d/deeper"))
        expected.extend(("/m" + name, "/m" + name + "/d"))
    with Workspace({"/m": (vfs, MountMode.READ)}) as ws:
        out = await ws.shell("find /m -maxdepth 2 -type d")
        assert await out.stdout_str() == "\n".join(expected) + "\n"
        assert out.exit_code == 0
    assert sorted(vfs.listed) == ["/m", *("/m" + name for name in names)]
    assert vfs.statted == ["/m"]
    assert vfs.trees == []
    assert vfs.peak == 2


@pytest.mark.asyncio
async def test_read_ahead_keeps_only_the_window_it_is_in():
    async def inner(name, path, **options):
        assert name == "stat"
        return FileStat(name=path.virtual, type=FileType.FILE, size=1), (
            IOResult()
        )

    ahead = ReadAhead(inner, [_path("/r/list")])
    for start in range(0, 12, 4):
        window = [_path(f"/r/f{i}") for i in range(start, start + 4)]
        ahead.reads_window(window)
        for path in window:
            await ahead.dispatch("stat", path)
        ahead.answered(path.virtual for path in window[:2])
        assert ahead.next.names == [path.virtual for path in window[2:]]
        assert ahead.stats.keys() <= {path.virtual for path in window}
        assert list(ahead.specs) == ahead.operands.names == ["/r/list"]


@pytest.mark.asyncio
async def test_a_stopped_read_leaves_its_batch_to_no_one():
    # The batch ends with the read that began it, and a read that waited
    # for the batch reads its own file.
    a, b, c = (_path(f"/r/{name}") for name in "abc")
    begun = asyncio.Event()
    ended = asyncio.Event()

    async def inner(
        name: str, path: PathSpec, **options: Any
    ) -> tuple[Any, IOResult]:
        if name == "batch_read":
            begun.set()
            try:
                await asyncio.Event().wait()
            finally:
                ended.set()
        if path is a:
            await asyncio.Event().wait()
        return path.virtual.encode(), IOResult()

    ahead = ReadAhead(inner, [a, b, c])
    first = asyncio.create_task(ahead.dispatch("read", a))
    await begun.wait()
    second = asyncio.create_task(ahead.dispatch("read", b))
    await asyncio.sleep(0)
    first.cancel()
    await asyncio.wait([first])
    assert first.cancelled()
    assert (await second)[0] == b"/r/b"
    assert ended.is_set()
    assert not ahead.reading
