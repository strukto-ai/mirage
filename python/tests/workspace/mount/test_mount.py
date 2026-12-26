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
from collections.abc import AsyncIterator, Sequence
from types import MappingProxyType
from unittest.mock import AsyncMock

import pytest

from mirage.accessor.ram import RAMAccessor
from mirage.cache.context import read_versioned
from mirage.cache.file.config import CacheConfig
from mirage.cache.index.config import ListResult
from mirage.cache.types import (
    ABSENT_WRITE,
    ANY_WRITE,
    MatchWrite,
    ReplaceRequest,
)
from mirage.commands.builtin.generic_bind import generic
from mirage.commands.config import Context, command
from mirage.commands.spec import CommandSpec
from mirage.commands.spec.types import Argument
from mirage.errors.fs import enoent
from mirage.errors.types import OperationNotSupportedError
from mirage.io.errors import MemoryExhausted
from mirage.io.memory import MemoryBudget, run_with_memory
from mirage.io.types import ByteSource, IOResult, materialize
from mirage.observe.context import (
    RecordingScope,
    command_records,
    record_stream,
)
from mirage.types import FileRead, FileStat, FileType, MountMode, PathSpec
from mirage.vfs.base import BaseVFS
from mirage.vfs.ram import RAMVFS
from mirage.workspace import Workspace
from mirage.workspace.files import Files
from mirage.workspace.mount import MountRegistry
from mirage.workspace.mount.mount import MountEntry
from tests.fixtures.mount_commands import run_on_mount


def _run(coro):
    return asyncio.run(coro)


# ── prefix validation ──────────────────────────


def test_mount_accepts_root_prefix():
    m = MountEntry("/", RAMVFS())
    assert m.prefix == "/"


@pytest.mark.asyncio
@pytest.mark.parametrize("declared", [False, True])
async def test_protected_replacement_requires_an_implemented_hook(
    monkeypatch, declared
):
    if declared:
        monkeypatch.setattr(
            RAMVFS,
            "condition_support",
            {"put": frozenset({"absent", "match"})},
        )
    mount = MountEntry("/data/", RAMVFS())
    path = PathSpec.from_str_path("/data/f", "f")
    closed = []

    async def body():
        try:
            yield b"head"
            yield b"tail"
        finally:
            closed.append(True)

    source = body()
    assert await anext(source) == b"head"
    with pytest.raises(OperationNotSupportedError):
        await mount._replace(
            mount.index, ReplaceRequest(path, source, ABSENT_WRITE)
        )
    assert not await mount.vfs.exists(path)
    assert closed == [True]


@pytest.mark.asyncio
async def test_unconditional_replacement_uses_the_ordinary_writer():
    mount = MountEntry("/data/", RAMVFS())
    path = PathSpec.from_str_path("/data/f", "f")
    await mount._replace(mount.index, ReplaceRequest(path, b"ours", ANY_WRITE))
    assert await materialize(await mount.vfs.read(path)) == b"ours"


def test_mount_rejects_no_leading_slash():
    with pytest.raises(ValueError, match="must start with /"):
        MountEntry("data/", RAMVFS())


def test_mount_rejects_no_trailing_slash():
    with pytest.raises(ValueError, match="must end with /"):
        MountEntry("/data", RAMVFS())


def test_mount_rejects_double_slash():
    with pytest.raises(ValueError, match="must not contain //"):
        MountEntry("/data//sub/", RAMVFS())


def test_mount_valid_prefix():
    m = MountEntry("/data/", RAMVFS())
    assert m.prefix == "/data/"


class MisnamedRenderer(RAMVFS):
    renderers = MappingProxyType({".doc": "render_doc"})


def test_mount_rejects_a_renderer_that_names_no_method():
    with pytest.raises(TypeError, match="'render_doc', which is not a method"):
        MountEntry("/data/", MisnamedRenderer())


# ── read-only enforcement ──────────────────────


@pytest.mark.asyncio
async def test_read_only_blocks_write_cmd():
    ws = Workspace({"/ro/": (RAMVFS(), MountMode.READ)}, mode=MountMode.WRITE)
    io = await ws.shell("mkdir /ro/newdir")
    assert io.exit_code != 0
    assert await io.materialize_stderr() == (
        b"mkdir: cannot create directory '/ro/newdir': Read-only file system\n"
    )


@pytest.mark.asyncio
@pytest.mark.parametrize("mode", [MountMode.READ, MountMode.WRITE])
@pytest.mark.parametrize("declared", [False, True])
@pytest.mark.parametrize("flag", ["help", "version"])
async def test_only_wrapper_responses_bypass_the_write_guard(
    mode, declared, flag
):
    vfs = RAMVFS()
    mount = MountEntry("/ram/", vfs, mode)
    calls: list[str] = []
    options = (Argument(f"--{flag}", action="store_true"),) if declared else ()

    @command(
        "mutate",
        vfs="ram",
        spec=CommandSpec(arguments=(*options,)),
        write=True,
    )
    async def mutate(accessor: RAMAccessor, paths, texts, opts):
        calls.append("handler")
        accessor.store.files["/changed"] = b"changed"
        return b"custom version\n", IOResult()

    mount.register_commands([mutate])
    stdout, io = await mount.run_command("mutate", [], [], {flag: True})
    output = await materialize(stdout)
    # A declared --help is still answered by the decorator's wrapper, but
    # the guard reads only the spec, so a read-only mount refuses it.
    if declared and mode == MountMode.READ:
        assert io.exit_code == 1
        assert io.stderr == b"mutate: read-only mount at /ram/\n"
        assert not calls
        assert "/changed" not in vfs.accessor.store.files
    elif declared and flag == "version":
        assert io.exit_code == 0
        assert output == b"custom version\n"
        assert calls == ["handler"]
        assert vfs.accessor.store.files["/changed"] == b"changed"
    else:
        assert io.exit_code == 0
        assert output
        assert not calls
        assert "/changed" not in vfs.accessor.store.files


@command(
    "cat",
    vfs="ram",
    spec=CommandSpec(arguments=(Argument("path", type="path"),)),
)
async def handed_cat(accessor: RAMAccessor, paths, texts, opts):
    return b"handed\n", IOResult()


@command(
    "peek",
    vfs="ram",
    spec=CommandSpec(arguments=(Argument("path", type="path"),)),
)
async def handed_peek(accessor: RAMAccessor, paths, texts, ctx):
    return await ctx.vfs.read(paths[0]), IOResult()


class HandedRAM(RAMVFS):
    def commands(self):
        return [handed_cat, handed_peek]


@pytest.mark.asyncio
async def test_a_handed_command_runs_where_the_session_restricts():
    # Mirage cannot see what a handler reads through its own accessor, so
    # it does not try: a hide covers what the handler reads through
    # ctx.vfs.
    profiles = {
        "here": {"paths": {"hide": ["/data/secret"]}},
        "elsewhere": {"paths": {"hide": ["/other/x"]}},
    }
    ws = Workspace(
        {"/data/": HandedRAM(), "/other/": RAMVFS()},
        mode=MountMode.WRITE,
        profiles=profiles,
    )
    try:
        await ws.shell("echo hi > /data/n.txt; echo s > /data/secret")
        for sid in profiles:
            ws.create_session(sid, profile=sid)
        for sid, line, out, err, code in (
            (None, "cat /data/n.txt", b"handed\n", b"", 0),
            ("here", "cat /data/n.txt", b"handed\n", b"", 0),
            ("here", "peek /data/n.txt", b"hi\n", b"", 0),
            ("elsewhere", "peek /data/secret", b"s\n", b"", 0),
            (
                "here",
                "peek /data/secret",
                b"",
                b"peek: /data/secret: No such file or directory\n",
                1,
            ),
        ):
            io = await ws.shell(line, session_id=sid)
            got = (
                await io.materialize_stdout(),
                await io.materialize_stderr(),
                io.exit_code,
            )
            assert got == (out, err, code), (sid, line)
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_the_read_only_refusal_is_newline_terminated():
    # stderr accumulates across a line, so an unterminated refusal ran
    # into the next one: `{ sync /ro/a; sync /ro/b; }` printed the single
    # line `sync: read-only mount at /ro/sync: read-only mount at /ro/`.
    mount = MountEntry("/ro/", RAMVFS(), MountMode.READ)

    @command("sync", vfs="ram", spec=CommandSpec(), write=True)
    async def sync(accessor: RAMAccessor, paths, texts, opts):
        return None, IOResult()

    mount.register_commands([sync])
    _, io = await mount.run_command("sync", [], [], {})
    assert io.stderr == b"sync: read-only mount at /ro/\n"


@pytest.mark.asyncio
@pytest.mark.parametrize("mode", [MountMode.READ, MountMode.WRITE])
@pytest.mark.parametrize("builtin", [False, True])
async def test_only_a_write_command_the_dispatcher_cannot_see_is_refused_up_front(
    mode, builtin
):
    # The dispatcher refuses a builtin's writes, not a user command's.
    vfs = RAMVFS()
    mount = MountEntry("/ram/", vfs, mode)
    calls: list[int] = []

    @command("filter", vfs="ram", spec=CommandSpec(), write=True)
    async def filter_cmd(accessor: RAMAccessor, paths, texts, opts):
        calls.append(len(paths))
        return b"ran\n", IOResult()

    if builtin:
        mount._register_builtins([filter_cmd])
    else:
        mount.register_commands([filter_cmd])
    paths = [PathSpec.from_str_path("/ram/a")]
    stdout, io = await mount.run_command("filter", paths, [], {})
    if mode == MountMode.READ and not builtin:
        assert io.exit_code == 1
        assert io.stderr == b"filter: read-only mount at /ram/\n"
        assert not calls
    else:
        assert io.exit_code == 0
        assert await materialize(stdout) == b"ran\n"
        assert calls == [1]


async def _stat_tally(p: str | PathSpec) -> FileStat:
    name = p if isinstance(p, str) else p.virtual
    if name.endswith("dir.tally"):
        return FileStat(name=name, type=FileType.DIRECTORY)
    return FileStat(name=name, type=FileType.FILE, size=4)


@pytest.mark.asyncio
async def test_a_directory_does_not_route_to_a_filetype_handler():
    # A filetype handler is chosen from the operand's NAME, and a
    # directory can carry any extension, so without a type check `cat`
    # on a directory named `dir.tally` runs the renderer, which reads
    # bytes that are not there and reports ENOENT: registering a
    # renderer made the command worse than the built-in it replaced.
    mount = MountEntry("/", RAMVFS(), MountMode.WRITE)
    fired: list[str] = []
    builtins: list[str] = []

    @command("cat", vfs="ram", spec=CommandSpec())
    async def plain(accessor: RAMAccessor, paths, texts, opts):
        builtins.append(paths[0].virtual)
        return None, IOResult()

    @command("cat", vfs="ram", spec=CommandSpec(), filetype=".tally")
    async def typed(accessor: RAMAccessor, paths, texts, opts):
        fired.append(paths[0].virtual)
        return b"rendered\n", IOResult()

    mount.register_commands([plain, typed])

    async def dispatch(name: str, path: PathSpec, /, **_kw):
        assert name == "stat"
        return await _stat_tally(path), IOResult()

    context = Context(vfs=Files(dispatch, log_ops=False))
    await mount.run_command(
        "cat", [PathSpec.from_str_path("/dir.tally")], [], {}, context
    )
    assert fired == []
    assert builtins == ["/dir.tally"]

    await mount.run_command(
        "cat", [PathSpec.from_str_path("/file.tally")], [], {}, context
    )
    assert fired == ["/file.tally"]


@pytest.mark.asyncio
async def test_write_mode_allows_write_cmd():
    ws = Workspace({"/rw/": (RAMVFS(), MountMode.WRITE)}, mode=MountMode.WRITE)
    io = await ws.shell("mkdir /rw/newdir")
    assert io.exit_code == 0


@pytest.mark.asyncio
async def test_a_command_with_no_workspace_files_is_refused():
    # A generic reaches files only through its line's own; run bare, none.
    ram = RAMVFS()
    reg = MountRegistry()
    reg.mount("/rw/", ram, MountMode.WRITE)
    mount = reg.mount_for("/rw/f")
    scope = PathSpec.from_str_path("/rw/f")
    stdout, io = await mount.run_command(
        "tee", [scope], [], {}, Context(stdin=b"x")
    )
    assert stdout is None
    assert (io.exit_code, io.stderr) == (1, b"tee: no workspace files\n")
    assert "/f" not in ram._store.files


def test_read_only_allows_read_cmd():
    ws = Workspace({"/ro/": (RAMVFS(), MountMode.READ)})
    scope = PathSpec(
        vfs_path="ro", virtual="/ro/", directory="/ro/", resolved=False
    )
    _, io = _run(run_on_mount(ws, "ls", [scope]))
    assert io.exit_code == 0


# ── run_command ────────────────────────────────


def test_execute_cmd_cat(ram_vfs):
    ws = Workspace({"/data/": (ram_vfs, MountMode.WRITE)})
    scope = PathSpec.from_str_path("/data/hello.txt")
    stdout, io = _run(run_on_mount(ws, "cat", [scope]))
    assert io.exit_code == 0
    assert stdout


def test_execute_cmd_not_found(registry):
    mount = registry.mount_for("/data/hello.txt")
    stdout, io = _run(mount.run_command("nonexistent_cmd", [], [], {}))
    assert io.exit_code == 127
    assert b"command not found" in io.stderr


def test_execute_cmd_ls(ram_vfs):
    ws = Workspace({"/data/": (ram_vfs, MountMode.WRITE)})
    scope = PathSpec(
        vfs_path="data", virtual="/data/", directory="/data/", resolved=False
    )
    _, io = _run(run_on_mount(ws, "ls", [scope]))
    assert io.exit_code == 0


def test_execute_cmd_with_flag_kwargs(ram_vfs):
    ws = Workspace({"/data/": (ram_vfs, MountMode.WRITE)})
    scope = PathSpec.from_str_path("/data/hello.txt")
    _, io = _run(run_on_mount(ws, "cat", [scope], flags={"n": True}))
    assert io.exit_code == 0


@pytest.mark.asyncio
async def test_execute_cmd_with_texts(ram_vfs):
    ws = Workspace({"/data/": (ram_vfs, MountMode.WRITE)})
    scope = PathSpec.from_str_path("/data/hello.txt")
    stdout, io = await run_on_mount(ws, "grep", [scope], ["hello"])
    assert b"hello" in stdout
    assert io.exit_code == 0


# ── call ─────────────────────────────────


def test_execute_op_stat(registry):
    mount = registry.mount_for("/data/hello.txt")
    result = _run(mount.call("stat", "/hello.txt"))
    assert result is not None
    assert result.size > 0


def test_execute_op_readdir(registry):
    mount = registry.mount_for("/data/")
    result = _run(mount.call("readdir", "/"))
    assert isinstance(result, list)
    assert len(result) > 0


def test_execute_op_no_such_op(registry):
    mount = registry.mount_for("/data/hello.txt")
    with pytest.raises(OperationNotSupportedError, match="no op") as exc_info:
        _run(mount.call("nonexistent_op", "/file.txt"))
    assert exc_info.value.filename == "/file.txt"
    assert exc_info.value.errno == errno.ENOTSUP


# ── command resolution ─────────────────────────


def test_resolve_command_exists(registry):
    mount = registry.mount_for("/data/hello.txt")
    cmd = mount.resolve_command("cat")
    assert cmd is not None
    assert cmd.name == "cat"


def test_resolve_command_missing(registry):
    mount = registry.mount_for("/data/hello.txt")
    cmd = mount.resolve_command("nonexistent")
    assert cmd is None


@command("cat", vfs=None, spec=CommandSpec(), filetype=".csv")
async def csv_cat(accessor, paths, texts, opts):
    return b"", IOResult()


def test_a_filetype_command_added_later_keeps_the_generic(registry):
    mount = registry.mount_for("/data/hello.txt")
    mount.register_commands([csv_cat])
    assert mount.resolve_command("cat", ".csv").fn is csv_cat
    assert mount.resolve_command("cat", ".txt") is generic("cat")


@command(
    "summarize",
    vfs=None,
    spec=CommandSpec(
        arguments=(Argument("paths", type="path", nargs="*", metavar=""),)
    ),
    filetype=".csv",
)
async def csv_summary(accessor, paths, texts, opts):
    return b"ok", IOResult()


@pytest.mark.asyncio
async def test_a_command_for_one_filetype_runs_only_on_that_filetype():
    ws = Workspace({"/ram/": RAMVFS()}, mode=MountMode.WRITE)
    await ws.shell("echo hit > /ram/x.csv; echo hit > /ram/x.txt")
    ws.mount("/ram/").register_commands([csv_summary])
    csv = await ws.shell("summarize /ram/x.csv")
    txt = await ws.shell("summarize /ram/x.txt")
    assert (csv.exit_code, await csv.stdout_str()) == (0, "ok")
    assert (txt.exit_code, await txt.materialize_stderr()) == (
        127,
        b"bash: line 1: summarize: command not found",
    )


@pytest.mark.asyncio
async def test_a_builtin_write_command_is_held_at_its_write():
    vfs = RAMVFS()
    vfs._store.files["/a"] = b"original"
    ws = Workspace({"/ram/": (vfs, MountMode.READ)}, mode=MountMode.WRITE)
    # The write is refused where it happens and gzip says so in its own
    # words (the fatal write_error form), leaving the store untouched.
    io = await ws.shell("gzip /ram/a")
    assert (io.exit_code, await io.materialize_stderr()) == (
        1,
        b"\ngzip: /ram/a.gz: Read-only file system\n",
    )
    assert vfs._store.files == {"/a": b"original"}


@pytest.mark.asyncio
async def test_closing_command_output_finalizes_its_source():
    mount = MountEntry("/", RAMVFS(), MountMode.WRITE)
    io = IOResult(exit_code=1)

    @command("streaming", vfs="ram", spec=CommandSpec())
    async def streaming(accessor: RAMAccessor, paths, texts, opts):
        async def source():
            try:
                yield b"first\n"
                yield b"second\n"
            finally:
                io.exit_code = 0
                io.stderr = b"finished\n"

        return source(), io

    mount.register_commands([streaming])
    output, result = await mount.run_command("streaming", [], [], {})
    assert await anext(output) == b"first\n"
    await output.aclose()
    assert result.exit_code == 0
    assert result.stderr == b"finished\n"


@pytest.mark.asyncio
@pytest.mark.parametrize("started", [False, True])
async def test_native_output_close_joins_producer_and_releases_mount(started):
    closed = asyncio.Event()

    @command("writer", vfs="ram", spec=CommandSpec())
    async def writer(accessor, paths, texts, opts):
        return _HeldSource(b"prefix", closed.set), IOResult()

    mount = MountEntry("/", RAMVFS(), MountMode.WRITE)
    mount.register_commands([writer])
    output, _ = await mount.run_command("writer", [], [], {})
    if started:
        assert await anext(output) == b"prefix"
    await asyncio.wait_for(output.aclose(), 1)
    assert closed.is_set()
    await asyncio.wait_for(mount.activity.wait(), 1)


class _HeldSource:
    """Yields its bytes once, then waits until it is closed, once."""

    def __init__(self, data, on_close):
        self._data = data
        self._on_close = on_close

    def __aiter__(self):
        return self

    async def __anext__(self):
        if self._data:
            data, self._data = self._data, b""
            return data
        await asyncio.Event().wait()

    async def aclose(self):
        if self._on_close is not None:
            self._on_close()
            self._on_close = None


class _OpenStream:
    """A stream that holds something open before it is pulled."""

    def __init__(self) -> None:
        self.closed = 0

    def __aiter__(self) -> "_OpenStream":
        return self

    async def __anext__(self) -> bytes:
        return b"x\n"

    async def aclose(self) -> None:
        self.closed += 1


class _EagerFollow(RAMVFS):
    def __init__(self) -> None:
        super().__init__()
        self.opened = _OpenStream()

    async def follow(self, path: PathSpec, n: int, interval: float):
        return self.opened


@pytest.mark.asyncio
async def test_a_stream_closed_before_its_first_pull_closes_its_source():
    vfs = _EagerFollow()
    mount = MountEntry("/", vfs, MountMode.WRITE)
    stream = await mount.call("follow", "/a.txt", 1, 1.0)
    await stream.aclose()
    assert vfs.opened.closed >= 1


@pytest.mark.asyncio
async def test_a_pulled_stream_closes_its_source_once_through_the_wrappers():
    vfs = _EagerFollow()
    mount = MountEntry("/", vfs, MountMode.WRITE)
    stream = await mount.call("follow", "/a.txt", 1, 1.0)
    assert await anext(stream) == b"x\n"
    await stream.aclose()
    assert vfs.opened.closed >= 1


# ── user writes past the dispatcher ──────────────────────────


async def _stamp(accessor, paths, texts, ctx):
    accessor.store.files["/a.txt"] = b"v2\n"
    return None, IOResult()


@pytest.mark.asyncio
@pytest.mark.parametrize("write", [True, False])
async def test_a_user_write_drops_only_its_own_mounts_caches(write):
    one, two = RAMVFS(), RAMVFS()
    for vfs, key in ((one, "/a.txt"), (two, "/b.txt")):
        vfs.caches_reads = True
        vfs.accessor.store.files[key] = b"v1\n"
    ws = Workspace(
        {"/one/": one, "/two/": two}, mode=MountMode.WRITE, cache=CacheConfig()
    )
    try:
        stamp = command("stamp", vfs=None, spec=CommandSpec(), write=write)
        ws.mount("/one/").register_commands([stamp(_stamp)])
        await ws.shell("cat /one/a.txt /two/b.txt")
        two.accessor.store.files["/b.txt"] = b"v2\n"
        assert (await ws.shell("cd /one && stamp")).exit_code == 0
        own = (await ws.shell("cat /one/a.txt")).stdout
        other = (await ws.shell("cat /two/b.txt")).stdout
        assert (own, other) == (b"v2\n" if write else b"v1\n", b"v1\n")
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_stream_hints_require_a_declared_keyword_even_with_kwargs(
    monkeypatch,
):
    seen = []

    async def coroutine(path, *, consume_all=False, **kwargs):
        seen.append((consume_all, kwargs))
        return b"data"

    async def generator(path, consume_all=False, **kwargs):
        seen.append((consume_all, kwargs))
        yield b"data"

    async def variadic(path, **kwargs):
        seen.append((False, kwargs))
        return b"data"

    async def positional(path, consume_all=False, /, **kwargs):
        seen.append((consume_all, kwargs))
        yield b"data"

    mount = MountEntry("/data/", RAMVFS())
    for read, accepts in (
        (coroutine, True),
        (generator, True),
        (variadic, False),
        (positional, False),
    ):
        monkeypatch.setattr(mount.vfs, "read", read)
        for whole in (False, True):
            source = mount.read_stream("/data/f", consume_all=whole)
            assert await materialize(source) == b"data"
            assert seen.pop() == (whole and accepts, {"index": mount.index})


async def _versioned(data: bytes, path: PathSpec) -> AsyncIterator[bytes]:
    rec = record_stream("read", path.virtual, "ram")
    if rec is not None:
        rec.fingerprint = "v1"
    yield data


class _VersionedStream(RAMVFS):
    """Answers a whole read with a stream that records its version."""

    async def read(
        self, path: PathSpec, offset: int = 0, size: int | None = None
    ) -> ByteSource:
        if offset or size is not None:
            return await super().read(path, offset, size)
        return _versioned(await super().read(path), path)


# A read-modify-write sends the version of the bytes it read, so a whole
# read collected from a stream carries the version the stream recorded.
@pytest.mark.asyncio
async def test_a_collected_stream_hands_its_version_to_the_bytes():
    vfs = _VersionedStream()
    vfs._store.files["/f"] = b"old"
    ws = Workspace({"/m": vfs}, mode=MountMode.WRITE)
    try:
        mount = ws.mount("/m")
        data, version = await read_versioned(
            PathSpec.from_str_path("/m/f"), lambda: mount.call("read", "/m/f")
        )
        assert (data, version) == (b"old", "v1")
    finally:
        await ws.close()


# A rewrite's write proves the copy it extends by the read before it, so a
# read collected from a stream leaves its record in the block around it.
@pytest.mark.asyncio
async def test_a_collected_read_stays_in_the_records_around_it():
    vfs = _VersionedStream()
    vfs._store.files["/f"] = b"old"
    ws = Workspace({"/m": vfs}, mode=MountMode.WRITE)
    scope = RecordingScope()
    try:
        with command_records() as mine:
            await ws.mount("/m").call("read", "/m/f")
        assert ("read", "v1") in [(r.op, r.fingerprint) for r in mine]
    finally:
        scope.close()
        await ws.close()


class _Racing(RAMVFS):
    """Numbers each whole read's version and holds the first one open
    until ``gate`` is set."""

    def __init__(self) -> None:
        super().__init__()
        self.calls = 0
        self.started = asyncio.Event()
        self.gate = asyncio.Event()

    async def read(
        self, path: PathSpec, offset: int = 0, size: int | None = None
    ) -> ByteSource:
        if offset or size is not None:
            return await super().read(path, offset, size)
        self.calls += 1
        if self.calls == 1:
            self.started.set()
        return self._numbered(path, self.calls)

    async def _numbered(self, path: PathSpec, n: int) -> AsyncIterator[bytes]:
        rec = record_stream("read", path.virtual, "ram")
        if rec is not None:
            rec.fingerprint = f"v{n}"
        if n == 1:
            await self.gate.wait()
        yield f"bytes{n}".encode()


# Two reads of one file in one command share its records; the one that
# finishes last still labels its bytes with its own version.
@pytest.mark.asyncio
async def test_parallel_collected_reads_keep_their_own_versions():
    vfs = _Racing()
    vfs._store.files["/f"] = b"x"
    ws = Workspace({"/m": vfs}, mode=MountMode.WRITE)
    mount = ws.mount("/m")
    path = PathSpec.from_str_path("/m/f")
    scope = RecordingScope()
    try:
        with command_records():
            first = asyncio.create_task(
                read_versioned(path, lambda: mount.call("read", "/m/f"))
            )
            await vfs.started.wait()
            second = await read_versioned(
                path, lambda: mount.call("read", "/m/f")
            )
            vfs.gate.set()
            older = await first
        assert (older, second) == ((b"bytes1", "v1"), (b"bytes2", "v2"))
    finally:
        scope.close()
        await ws.close()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "condition", [ANY_WRITE, ABSENT_WRITE, MatchWrite("v1")]
)
async def test_native_replacement_preserves_the_settled_condition(
    monkeypatch, condition
):
    vfs = RAMVFS()
    monkeypatch.setattr(
        RAMVFS, "condition_support", {"put": frozenset({"absent", "match"})}
    )
    native = AsyncMock(return_value=None)
    monkeypatch.setattr(vfs, "_replace", native)
    mount = MountEntry("/data/", vfs)
    ordinary = AsyncMock()
    monkeypatch.setattr(mount, "_write", ordinary)
    path = PathSpec.from_str_path("/data/f", "f")
    closed = []

    async def body():
        try:
            yield b"head"
            yield b"tail"
        finally:
            closed.append(True)

    source = body()
    assert await anext(source) == b"head"
    request = ReplaceRequest(path, source, condition)
    await mount._replace(mount.index, request)
    assert native.await_args.args[0] is request
    ordinary.assert_not_awaited()
    assert closed == [True]


class _Built(BaseVFS):
    """Answers a whole read with bytes built for it, as a renderer does."""

    name = "built"

    async def read(
        self, path: PathSpec, offset: int = 0, size: int | None = None
    ) -> ByteSource:
        return b"x" * 16


@pytest.mark.asyncio
async def test_a_whole_read_built_fresh_must_fit_in_what_is_left():
    built = MountEntry("/b/", _Built())
    ram = RAMVFS()
    ram._store.files["/f"] = b"x" * 16
    stored = MountEntry("/r/", ram)
    budget = MemoryBudget(8, lambda: 0)
    with pytest.raises(MemoryExhausted):
        await run_with_memory(budget, built.call("read", "/b/f"))
    with pytest.raises(MemoryExhausted):
        await run_with_memory(budget, built.call("read", "/b/f", size=1))
    assert await run_with_memory(budget, stored.call("read", "/r/f")) == (
        b"x" * 16
    )


class _WindowStream(BaseVFS):
    name = "window_stream"
    closed = 0

    async def read(self, path: PathSpec) -> AsyncIterator[bytes]:
        try:
            rec = record_stream("read", path.virtual, self.name)
            if rec is not None:
                rec.fingerprint = "v1"
            yield b"abc"
            yield b"def"
            raise AssertionError("read past the requested window")
        finally:
            self.closed += 1


@pytest.mark.asyncio
async def test_an_unranged_stream_closes_at_the_window_end() -> None:
    vfs = _WindowStream()
    mount = MountEntry("/s/", vfs)
    path = PathSpec.from_str_path("/s/f")
    budget = MemoryBudget(2, lambda: 0)
    data, version = await read_versioned(
        path,
        lambda: run_with_memory(
            budget, mount.call("read", path, offset=2, size=2)
        ),
    )
    assert (data, version, vfs.closed) == (b"cd", None, 1)
    with pytest.raises(MemoryExhausted):
        await run_with_memory(
            budget, mount.call("read", path, offset=2, size=3)
        )
    assert vfs.closed == 2


_LISTED = FileStat(name="a", size=1, type=FileType.FILE)


class _Drive(BaseVFS):
    """Reads what a listing named."""

    name = "drive"

    async def read(
        self,
        path: PathSpec,
        offset: int = 0,
        size: int | None = None,
        entry: FileStat | None = None,
    ) -> ByteSource:
        if entry is None:
            raise enoent(path)
        return b"x"

    async def readdir(
        self, path: PathSpec, limit: int | None = None
    ) -> list[FileStat]:
        return [_LISTED]

    async def write(self, path: PathSpec, data: ByteSource) -> None:
        return None


@pytest.mark.asyncio
async def test_a_lookup_finds_a_file_a_listing_landing_beside_it_names(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    mount = MountEntry("/d/", _Drive())
    await mount.index.set_dir("/d/w", [])
    list_dir = mount.index.list_dir
    landed: list[bool] = []

    async def racing(vfs_path: str, child: str | None = None) -> ListResult:
        stale = await list_dir(vfs_path, child)
        if not landed:
            landed.append(True)
            await mount.index.set_dir("/d/w", [("a", _LISTED)])
        return stale

    monkeypatch.setattr(mount.index, "list_dir", racing)
    assert await mount.call("read", "/d/w/a") == b"x"


class _FailingRAM(RAMVFS):
    """A RAM mount whose read of one file fails."""

    async def read(self, path, offset=0, size=None):
        if path.virtual.endswith("/bad"):
            raise OSError(errno.EIO, "unreadable", path.virtual)
        return await super().read(path, offset, size)


@pytest.mark.asyncio
async def test_a_batch_read_without_one_on_the_vfs_reads_each_file():
    # The VFS reads no batch, so each file is read as its own read would
    # read it; one longer than the limit, and one whose read fails, is left
    # for that read.
    vfs = _FailingRAM()
    vfs._store.files.update(
        {"/a": b"a\n", "/big": b"x" * 9, "/bad": b"b\n", "/e": b""}
    )
    mount = MountEntry("/d/", vfs)
    assert not vfs.supports("batch_read")
    read = await mount.batch_read(["/d/a", "/d/big", "/d/bad", "/d/e"], 8)
    assert read == {"/d/a": b"a\n", "/d/e": b""}


class _CountedRAM(RAMVFS):
    """A RAM mount that counts its reads, local or a store read at once."""

    concurrent_reads = 4

    def __init__(self, local: bool) -> None:
        super().__init__()
        self.local = local
        self.reads: list[str] = []

    async def read(self, path, offset=0, size=None):
        self.reads.append(path.virtual)
        # Scheduler turns, no time: a store read at once has its three reads
        # under way together before any lands.
        for _ in range(100):
            if self.local or len(self.reads) >= 3:
                break
            await asyncio.sleep(0)
        return await super().read(path, offset, size)


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "local, read",
    [(True, ["/d/a", "/d/b"]), (False, ["/d/a", "/d/b", "/d/c"])],
    ids=["one-at-a-time", "at-once"],
)
async def test_a_batch_read_starts_no_file_past_its_total_and_keeps_each(
    local, read
):
    # Read one after another, the batch starts no file once what it kept
    # reaches its total; read at once, each file fetched is kept, so none
    # is read again by its own read.
    vfs = _CountedRAM(local)
    vfs._store.files.update({f"/{name}": b"x" * 6 for name in "abc"})
    mount = MountEntry("/d/", vfs)
    kept = await mount.batch_read(["/d/a", "/d/b", "/d/c"], 8, 0, 10)
    assert sorted(kept) == read
    assert sorted(vfs.reads) == read


class _Shrinking(BaseVFS):
    """Reads one file after another; reading b fails after the workspace's
    stores grow by 5 bytes."""

    name = "shrinking"
    local = True

    def __init__(self, used: list[int]) -> None:
        super().__init__()
        self.used = used

    async def read(
        self, path: PathSpec, offset: int = 0, size: int | None = None
    ) -> ByteSource:
        if path.virtual == "/d/b":
            self.used[0] = 5
            raise enoent(path.virtual)
        return b"x" * 6


@pytest.mark.asyncio
async def test_a_batch_read_keeps_only_what_still_fits_once_its_reads_end():
    # a fit when it arrived, but the stores grew while b was read: once
    # the reads end, what is kept must fit in what is left now.
    used = [0]
    mount = MountEntry("/d/", _Shrinking(used))
    budget = MemoryBudget(10, lambda: used[0])
    kept = await run_with_memory(
        budget, mount.batch_read(["/d/a", "/d/b"], 8, 0, 10)
    )
    assert kept == {}


class _Streamed(BaseVFS):
    """Answers a whole read as a stream, 16 bytes in four chunks, each one
    a round trip after the last."""

    name = "streamed"

    async def read(
        self, path: PathSpec, offset: int = 0, size: int | None = None
    ) -> AsyncIterator[bytes]:
        for _ in range(4):
            await asyncio.sleep(0)
            yield b"x" * 4


@pytest.mark.asyncio
async def test_a_batch_read_leaves_out_what_its_own_read_could_not_fit():
    # The files a batch reads must fit together, beside what the batch
    # already holds, in what the workspace has left, as one file must for
    # its own read, so a read of one left out meets the refusal; what a RAM
    # store holds is already counted. The store is not local, so the batch
    # asks for f and g at once and their chunks arrive in turn: once both
    # are 12 bytes in, f's last would take the bytes built past the 24
    # left, counting g's still arriving, so f is left out, and its bytes go
    # with it, which leaves room for g's last.
    ram = RAMVFS()
    ram._store.files.update({"/f": b"x" * 16, "/g": b"x" * 16})
    one = MemoryBudget(8, lambda: 0)
    both = MemoryBudget(24, lambda: 0)
    built = MountEntry("/b/", _Built())
    streamed = MountEntry("/s/", _Streamed())
    stored = MountEntry("/r/", ram)
    assert await run_with_memory(one, built.batch_read(["/b/f"], 64)) == {}
    assert await run_with_memory(one, streamed.batch_read(["/s/f"], 64)) == {}
    assert await run_with_memory(
        both, built.batch_read(["/b/f", "/b/g"], 64)
    ) == {"/b/f": b"x" * 16}
    assert (
        await run_with_memory(both, built.batch_read(["/b/f"], 64, 16)) == {}
    )
    assert await run_with_memory(
        both, streamed.batch_read(["/s/f", "/s/g"], 64)
    ) == {"/s/g": b"x" * 16}
    assert await run_with_memory(
        one, stored.batch_read(["/r/f", "/r/g"], 64)
    ) == {"/r/f": b"x" * 16, "/r/g": b"x" * 16}
    assert await streamed.batch_read(["/s/f"], 64) == {"/s/f": b"x" * 16}


class _Remote(BaseVFS):
    """A store whose reads each wait a round trip; counts how many of them
    are out at once."""

    name = "remote"
    concurrent_reads = 3

    def __init__(self) -> None:
        super().__init__()
        self.out = 0
        self.most = 0

    async def read(
        self, path: PathSpec, offset: int = 0, size: int | None = None
    ) -> ByteSource:
        self.out += 1
        self.most = max(self.most, self.out)
        await asyncio.sleep(0)
        self.out -= 1
        return b"x"


class _Local(_Remote):
    """The same store, holding its data locally."""

    local = True


@pytest.mark.asyncio
async def test_a_batch_read_asks_a_store_for_as_many_as_it_reads_at_once():
    # Each read of a store that is not local waits a round trip, so a batch
    # with no batch read of its own asks it for its concurrent_reads files
    # at once; a local one is read a file after another.
    paths = [f"/d/f{i}" for i in range(7)]
    remote, local = _Remote(), _Local()
    assert await MountEntry("/d/", remote).batch_read(paths, 64) == {
        p: b"x" for p in paths
    }
    assert await MountEntry("/d/", local).batch_read(paths, 64) == {
        p: b"x" for p in paths
    }
    assert (remote.most, local.most) == (3, 1)


class _Batched(BaseVFS):
    """Reads a batch itself, keeping the room each batch read was handed."""

    name = "batched"

    def __init__(self) -> None:
        super().__init__()
        self.rooms: list[int | None] = []

    async def batch_read(
        self, paths: list[PathSpec], limit: int, room: int | None = None
    ) -> dict[str, bytes]:
        self.rooms.append(room)
        return {p.virtual: b"x" for p in paths}


@pytest.mark.asyncio
async def test_a_batch_read_hands_its_vfs_the_room_its_files_must_fit():
    # A VFS that reads a batch itself is handed what the workspace has left
    # beside what the batch already holds, and no bound without a budget.
    vfs = _Batched()
    mount = MountEntry("/b/", vfs)
    budget = MemoryBudget(24, lambda: 0)
    assert await run_with_memory(
        budget, mount.batch_read(["/b/f"], 64, 16)
    ) == {"/b/f": b"x"}
    await mount.batch_read(["/b/f"], 64, 16)
    assert vfs.rooms == [8, None]


class _StoresGrow(BaseVFS):
    """Reads a batch whole, taking no room, while the workspace's stores
    grow by ``grows`` bytes."""

    name = "grows"

    def __init__(self, files: dict[str, bytes], grows: int) -> None:
        super().__init__()
        self.files = files
        self.grows = grows
        self.held = 0

    async def batch_read(
        self, paths: list[PathSpec], limit: int
    ) -> dict[str, bytes]:
        self.held += self.grows
        return {p.virtual: self.files[p.virtual] for p in paths}


@pytest.mark.asyncio
async def test_a_batch_read_keeps_what_fits_in_the_room_left_once_it_is_done():
    # The stores grew by 10 bytes while the VFS read, so of what it answers
    # the mount keeps, in the order asked, only what fits beside the 16 the
    # batch holds in the 22 left now: /g/a, then /g/c after /g/b no longer
    # fits.
    vfs = _StoresGrow(
        {"/g/a": b"a" * 4, "/g/b": b"b" * 8, "/g/c": b"c" * 2}, 10
    )
    mount = MountEntry("/g/", vfs)
    budget = MemoryBudget(32, lambda: vfs.held)
    got = await run_with_memory(
        budget, mount.batch_read(["/g/a", "/g/b", "/g/c"], 64, 16)
    )
    assert got == {"/g/a": b"a" * 4, "/g/c": b"c" * 2}


class _ReadsMany(BaseVFS):
    name = "reads_many"

    def __init__(self, files: dict[str, bytes]) -> None:
        super().__init__()
        self.files = files
        self.asked = 0

    async def read(
        self, path: PathSpec, offset: int = 0, size: int | None = None
    ) -> bytes:
        return self.files[path.vfs_path][offset:][:size]

    async def read_many(
        self,
        paths: Sequence[PathSpec],
        *,
        first_lines: int | None = None,
        last_lines: int | None = None,
    ) -> AsyncIterator[FileRead]:
        self.asked += 1

        async def rows() -> AsyncIterator[FileRead]:
            for path in paths:
                data = self.files[path.vfs_path]
                yield FileRead(
                    path,
                    data,
                    FileStat(
                        name=path.vfs_path,
                        type=FileType.FILE,
                        size=len(data),
                        fingerprint=f"v-{path.vfs_path}",
                        revision=f"r-{path.vfs_path}",
                    ),
                )

        return rows()


@pytest.mark.asyncio
async def test_a_read_many_batch_keeps_only_what_fits_its_total() -> None:
    # Each file fits the per-file limit; with a total of 1000 bytes, /m/b no
    # longer fits beside /m/a, and /m/c after it still does.
    vfs = _ReadsMany({"a": b"a" * 600, "b": b"b" * 600, "c": b"c"})
    mount = MountEntry("/m/", vfs)
    paths = ["/m/a", "/m/b", "/m/c"]
    assert sorted(await mount.batch_read(paths, 1000)) == paths
    assert sorted(await mount.batch_read(paths, 1000, 0, 1000)) == [
        "/m/a",
        "/m/c",
    ]
    # With no room left the store is not asked at all.
    assert await mount.batch_read(paths, 1000, 0, 0) == {}
    assert vfs.asked == 2


@pytest.mark.asyncio
async def test_a_read_many_batch_skips_a_file_past_its_limit_first() -> None:
    # /m/a is past the per-file limit, so it takes none of the 2000 bytes the
    # batch may hold and /m/b still fits.
    vfs = _ReadsMany({"a": b"a" * 1500, "b": b"b" * 600})
    mount = MountEntry("/m/", vfs)
    assert list(await mount.batch_read(["/m/a", "/m/b"], 1000)) == ["/m/b"]


@pytest.mark.asyncio
async def test_a_read_many_batch_records_each_file_with_its_version() -> None:
    # The fingerprint keeps the cache's copy checkable; the revision pins a
    # snapshot to what was read.
    mount = MountEntry("/m/", _ReadsMany({"a": b"a\n", "b": b"b\n"}))
    scope = RecordingScope()
    try:
        await mount.batch_read(["/m/a", "/m/b"], 1000)
    finally:
        scope.close()
    assert [
        (r.op, r.path, r.fingerprint, r.revision) for r in scope.records
    ] == [
        ("read", "/m/a", "v-a", "r-a"),
        ("read", "/m/b", "v-b", "r-b"),
    ]


class _TextNames(RAMVFS):
    """A store whose names are text, as an object store's are."""

    byte_names = False


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("line", "code", "told"),
    [
        ("cat {n}", 1, "cat: {n}: No such file or directory"),
        ("cat < {n}", 1, "bash: line 1: {n}: No such file or directory"),
        ("sort {n}", 2, "sort: cannot read: {n}: No such file or directory"),
        ("test -e {n}", 1, ""),
        ("rm -f {n}", 0, ""),
        ("rm {n}", 1, "rm: cannot remove '{n}': No such file or directory"),
        ("echo x > {n}", 1, "bash: line 1: {n}: Invalid argument"),
        ("echo x >> {n}", 1, "bash: line 1: {n}: Invalid argument"),
        ("touch {n}", 1, "touch: cannot touch '{n}': Invalid argument"),
        ("touch -c {n}", 0, ""),
        (
            "mkdir {n}",
            1,
            "mkdir: cannot create directory '{n}': Invalid argument",
        ),
        (
            "mkdir {n}/x",
            1,
            "mkdir: cannot create directory '{n}/x': No such file or directory",
        ),
        (
            "mkdir -p d/{n}/x/y",
            1,
            "mkdir: cannot create directory 'd/{n}': Invalid argument",
        ),
        (
            "echo x > {n}/x",
            1,
            "bash: line 1: {n}/x: No such file or directory",
        ),
        (
            "cp p {n}",
            1,
            "cp: cannot create regular file '{n}': Invalid argument",
        ),
        ("cp {n} q", 1, "cp: cannot stat '{n}': No such file or directory"),
        (
            "mv p {n}",
            1,
            "mv: cannot move 'p' to a subdirectory of itself, '{n}'",
        ),
        (
            "mv p {n}/q",
            1,
            "mv: cannot move 'p' to '{n}/q': No such file or directory",
        ),
        ("mv {n} q", 1, "mv: cannot stat '{n}': No such file or directory"),
        (
            "ln p {n}",
            1,
            "ln: failed to create hard link '{n}' => 'p': Invalid argument",
        ),
        (
            "truncate -s 3 {n}",
            1,
            "truncate: cannot open '{n}' for writing: Invalid argument",
        ),
        ("truncate -c -s 3 {n}", 0, ""),
        ("sort -o {n} p", 2, "sort: open failed: {n}: Invalid argument"),
        (
            "touch none/{n}",
            1,
            "touch: cannot touch 'none/{n}': No such file or directory",
        ),
        (
            "echo x > none/{n}",
            1,
            "bash: line 1: none/{n}: No such file or directory",
        ),
        (
            "mkdir none/{n}",
            1,
            "mkdir: cannot create directory 'none/{n}': "
            "No such file or directory",
        ),
        (
            "mv p none/{n}",
            1,
            "mv: cannot move 'p' to 'none/{n}': No such file or directory",
        ),
        ("cat p/{n}", 1, "cat: p/{n}: Not a directory"),
        ("touch p/{n}", 1, "touch: cannot touch 'p/{n}': Not a directory"),
        (
            "mkdir -p p/{n}/x",
            1,
            "mkdir: cannot create directory 'p': Not a directory",
        ),
        (
            "mkdir -p p/q/{n}",
            1,
            "mkdir: cannot create directory 'p': Not a directory",
        ),
    ],
)
async def test_a_name_a_store_cannot_hold_is_missing_and_cannot_be_made(
    line: str, code: int, told: str
):
    # What Linux says on a disk whose names are text (vfat), but for the
    # quoting coreutils gives such a name.
    ws = Workspace({"/t": _TextNames()}, mode=MountMode.EXEC)
    try:
        await ws.shell("cd /t; echo a > p; mkdir d")
        io = await ws.shell(line.format(n="$'n\\xff'"))
        assert io.exit_code == code
        said = told.format(n="n\udcff").encode("utf-8", "surrogateescape")
        assert await io.materialize_stderr() == (said + b"\n" if told else b"")
        left = await ws.shell("ls -A . d")
        assert await left.materialize_stdout() == b".:\nd\np\n\nd:\n"
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_mkdir_p_makes_the_folders_above_a_name_a_store_cannot_hold():
    ws = Workspace({"/t": _TextNames()}, mode=MountMode.EXEC)
    try:
        await ws.shell("cd /t; ls")
        io = await ws.shell("mkdir -pv a/b/$'n\\xff'/c d/$'n\\xff'; find .")
        assert await io.materialize_stdout() == (
            b"mkdir: created directory 'a'\n"
            b"mkdir: created directory 'a/b'\n"
            b"mkdir: created directory 'd'\n"
            b".\n./a\n./a/b\n./d\n"
        )
        assert await io.materialize_stderr() == (
            b"mkdir: cannot create directory 'a/b/n\xff': Invalid argument\n"
            b"mkdir: cannot create directory 'd/n\xff': Invalid argument\n"
        )
    finally:
        await ws.close()


def test_a_mount_says_the_first_name_its_store_cannot_hold():
    mount = MountEntry("/m\udcff/", _TextNames())
    assert mount.unspelled("/m\udcff/a/b") is None
    assert mount.unspelled("/m\udcff/a/n\udcff/b\udcfe") == (
        "/m\udcff/a/n\udcff"
    )
    assert not mount.spells("/m\udcff/n\udcff")
    assert MountEntry("/r/", RAMVFS()).spells("/r/n\udcff")


@pytest.mark.asyncio
async def test_a_store_of_bytes_holds_any_name():
    ws = Workspace({"/r": RAMVFS()}, mode=MountMode.EXEC)
    try:
        io = await ws.shell(
            "cd /r; echo a > $'n\\xff'; mkdir -p $'d\\xff/x'; "
            "mv $'n\\xff' $'m\\xff'; cat $'m\\xff'; ls"
        )
        assert await io.materialize_stdout() == b"a\nd\xff\nm\xff\n"
        assert await io.materialize_stderr() == b""
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_batch_leaves_out_a_name_its_store_cannot_hold():
    vfs = _ReadsMany({"a": b"a\n"})
    mount = MountEntry("/m/", vfs)
    assert list(await mount.batch_read(["/m/a", "/m/n\udcff"], 10)) == ["/m/a"]
    assert await mount.batch_read(["/m/n\udcff"], 10) == {}
    assert vfs.asked == 1
