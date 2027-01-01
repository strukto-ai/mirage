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
import logging
from collections.abc import AsyncIterator, Awaitable, Callable
from types import MappingProxyType
from unittest.mock import AsyncMock

import pytest

from mirage.cache.file.config import CacheConfig
from mirage.cache.index.config import ListResult
from mirage.cache.types import (
    ABSENT_WRITE,
    ANY_WRITE,
    MatchWrite,
    ReplaceRequest,
)
from mirage.commands.builtin.generic_bind import generic
from mirage.commands.registry import command
from mirage.commands.spec import CommandSpec
from mirage.commands.spec.types import Argument
from mirage.commands.types import Context
from mirage.core.api.base import BackendClient
from mirage.core.ram.client import RAMState
from mirage.errors.fs import enoent
from mirage.errors.types import OperationNotSupportedError
from mirage.io.types import ByteSource, IOResult, materialize
from mirage.policy import Policy, VfsContext
from mirage.types import FileStat, FileType, MountMode, PathSpec
from mirage.utils.errors import MirageAbortError
from mirage.vfs.base import VFS
from mirage.vfs.ram import RAMVFS
from mirage.workspace import Workspace
from mirage.workspace.files import Files
from mirage.workspace.mount import MountRegistry
from mirage.workspace.mount.mount import MountEntry
from tests.fixtures.mount_commands import run_on_mount
from tests.fixtures.mounted_reads import ReadsMany


def _run(coro):
    return asyncio.run(coro)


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
    async def mutate(client: RAMState, paths, texts, opts):
        calls.append("handler")
        client.store.files["/changed"] = b"changed"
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
        assert "/changed" not in vfs.client.store.files
    elif declared and flag == "version":
        assert io.exit_code == 0
        assert output == b"custom version\n"
        assert calls == ["handler"]
        assert vfs.client.store.files["/changed"] == b"changed"
    else:
        assert io.exit_code == 0
        assert output
        assert not calls
        assert "/changed" not in vfs.client.store.files


@command(
    "cat",
    vfs="ram",
    spec=CommandSpec(arguments=(Argument("path", type="path"),)),
)
async def handed_cat(client: RAMState, paths, texts, opts):
    return b"handed\n", IOResult()


@command(
    "peek",
    vfs="ram",
    spec=CommandSpec(arguments=(Argument("path", type="path"),)),
)
async def handed_peek(client: RAMState, paths, texts, ctx):
    return await ctx.vfs.read(paths[0]), IOResult()


class HandedRAM(RAMVFS):
    def commands(self):
        return [handed_cat, handed_peek]


@pytest.mark.asyncio
async def test_a_handed_command_runs_where_the_session_restricts():
    # Mirage cannot see what a handler reads through its own client, so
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
    async def sync(client: RAMState, paths, texts, opts):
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
    async def filter_cmd(client: RAMState, paths, texts, opts):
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
    async def plain(client: RAMState, paths, texts, opts):
        builtins.append(paths[0].virtual)
        return None, IOResult()

    @command("cat", vfs="ram", spec=CommandSpec(), filetype=".tally")
    async def typed(client: RAMState, paths, texts, opts):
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
async def csv_cat(client, paths, texts, opts):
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
async def csv_summary(client, paths, texts, opts):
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
    async def streaming(client: RAMState, paths, texts, opts):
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
    async def writer(client, paths, texts, opts):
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


async def _stamp(client, paths, texts, ctx):
    client.store.files["/a.txt"] = b"v2\n"
    return None, IOResult()


@pytest.mark.asyncio
@pytest.mark.parametrize("write", [True, False])
async def test_a_user_write_drops_only_its_own_mounts_caches(write):
    one, two = RAMVFS(), RAMVFS()
    for vfs, key in ((one, "/a.txt"), (two, "/b.txt")):
        vfs.caches_reads = True
        vfs.client.store.files[key] = b"v1\n"
    ws = Workspace(
        {"/one/": one, "/two/": two}, mode=MountMode.WRITE, cache=CacheConfig()
    )
    try:
        stamp = command("stamp", vfs=None, spec=CommandSpec(), write=write)
        ws.mount("/one/").register_commands([stamp(_stamp)])
        await ws.shell("cat /one/a.txt /two/b.txt")
        two.client.store.files["/b.txt"] = b"v2\n"
        assert (await ws.shell("cd /one && stamp")).exit_code == 0
        own = (await ws.shell("cat /one/a.txt")).stdout
        other = (await ws.shell("cat /two/b.txt")).stdout
        assert (own, other) == (b"v2\n" if write else b"v1\n", b"v1\n")
    finally:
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


_LISTED = FileStat(name="a", size=1, type=FileType.FILE)


class _Drive(VFS):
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
    vfs = ReadsMany({"a": b"a\n"})
    mount = MountEntry("/m/", vfs)
    assert list(await mount.batch_read(["/m/a", "/m/n\udcff"], 10)) == ["/m/a"]
    assert await mount.batch_read(["/m/n\udcff"], 10) == {}
    assert vfs.asked == 1


class HeldFolders(VFS):
    """A mount of folders alone, not local, that lists ``d``, ``d/a``,
    ``d/b`` and ``d/c``, each with a file ``f``, and says when a call
    begins."""

    name = "folders"

    def __init__(self) -> None:
        super().__init__()
        self.asked: list[str] = []
        self.most = 0
        self.hold: Callable[[str], Awaitable[None] | None] | None = None
        self._ram = RAMVFS()
        self._running = 0
        for path in ("/d", "/d/a", "/d/b", "/d/c"):
            self._ram._store.dirs.add(path)
            self._ram._store.files[f"{path}/f"] = b"\n"

    async def _begun(self, name: str) -> None:
        self.asked.append(name)
        self._running += 1
        self.most = max(self.most, self._running)
        try:
            await ((self.hold and self.hold(name)) or asyncio.sleep(0))
        finally:
            self._running -= 1

    async def stat(self, path: PathSpec) -> FileStat:
        await self._begun(f"stat {path.virtual}")
        return await self._ram.stat(path)

    async def readdir(self, path: PathSpec) -> list[FileStat]:
        await self._begun(path.virtual)
        return await self._ram.readdir(path)


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "line,call,printed",
    [
        ("ls /m/d", "/m/d", "a\nb\nc\nf\n"),
        ("stat -c %n /m/d/f", "stat /m/d/f", "/m/d/f\n"),
    ],
)
async def test_a_line_does_not_wait_for_a_call_a_stopped_line_left(
    line, call, printed
):
    vfs = HeldFolders()
    ws = Workspace({"/m": vfs})
    begun, cancel = asyncio.Event(), asyncio.Event()

    def hold(name: str) -> Awaitable[None] | None:
        if name != call or begun.is_set():
            return None
        begun.set()
        return asyncio.Event().wait()

    vfs.hold = hold
    try:
        stopped = asyncio.create_task(ws.shell(line, cancel=cancel))
        await begun.wait()
        # One that came while the call was running, and one after it.
        waiting = asyncio.create_task(ws.shell(line))
        await asyncio.sleep(0)
        cancel.set()
        with pytest.raises(MirageAbortError):
            await stopped
        for result in (await waiting, await ws.shell(line)):
            assert await result.stdout_str() == printed
    finally:
        await ws.close()


@pytest.mark.asyncio
@pytest.mark.parametrize("by, times", [(None, 1), (BackendClient(), 2)])
async def test_a_walk_reads_ahead_past_a_listing_dropped_as_it_came(by, times):
    vfs = HeldFolders()
    ws = Workspace({"/m": vfs})
    begun, dropped = asyncio.Event(), asyncio.Event()

    def hold(name: str) -> Awaitable[None] | None:
        if name != "/m/d" or begun.is_set():
            return None
        begun.set()
        return dropped.wait()

    vfs.hold = hold
    try:
        running = asyncio.create_task(ws.shell("ls -R /m/d"))
        await begun.wait()
        await ws.registry.drop_caches(by)
        dropped.set()
        assert await (await running).stdout_str() == (
            "/m/d:\na\nb\nc\nf\n\n/m/d/a:\nf\n\n/m/d/b:\nf\n\n/m/d/c:\nf\n"
        )
        listed = [name for name in vfs.asked if not name.startswith("stat")]
        # The host's drop names no change, so what came is the line's to use.
        assert sorted(listed) == [
            *["/m/d"] * times,
            "/m/d/a",
            "/m/d/b",
            "/m/d/c",
        ]
        assert vfs.most == 3
    finally:
        await ws.close()


class StuckRAM(RAMVFS):
    """A mount whose calls of one kind are never answered."""

    local = False
    caches_reads = False

    def __init__(self) -> None:
        super().__init__()
        self.stuck = ""
        for folder in ("/a", "/b"):
            self._store.dirs.add(folder)
            self._store.files[f"{folder}/f"] = b"x\n"

    def supports(self, name: str) -> bool:
        return name not in ("read_tree", "walk_tree") and super().supports(
            name
        )

    async def _held(self, name: str) -> None:
        if self.stuck == name:
            await asyncio.Event().wait()

    async def stat(self, path: PathSpec) -> FileStat:
        await self._held("stat")
        return await super().stat(path)

    async def readdir(self, path: PathSpec) -> list[FileStat]:
        await self._held("readdir")
        return await super().readdir(path)

    async def read(
        self, path: PathSpec, offset: int = 0, size: int | None = None
    ) -> bytes | AsyncIterator[bytes]:
        await self._held("read")
        if self.stuck == "pull":
            return self._pulls()
        return await super().read(path, offset, size)

    async def _pulls(self) -> AsyncIterator[bytes]:
        yield b"x\n"
        await self._held("pull")


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "stuck,line",
    [
        ("read", "cp /m/a/f /out"),
        ("read", "mv /m/a/f /out"),
        ("read", "tar -cf /out.tar /m/a"),
        ("read", "cat < /m/a/f"),
        ("read", "source /m/a/f"),
        ("read", "diff -r /m/a /m/b"),
        ("read", "sort /m/a/f"),
        ("read", "diff /m/a/f /m/b/f"),
        ("pull", "cp /m/a/f /out"),
        ("pull", "mv /m/a/f /out"),
        ("pull", "tar -cf /out.tar /m/a"),
        ("pull", "cat < /m/a/f"),
        ("pull", "source /m/a/f"),
        ("pull", "diff -r /m/a /m/b"),
        ("pull", "sort /m/a/f"),
        ("read", "grep -f /m/a/f /m/b/f"),
        ("read", "find -files0-from /m/a/f"),
        ("stat", "realpath /m/a/f"),
        ("stat", "cd /m/a"),
        ("stat", "find /m/a -ls"),
        ("readdir", "rm -r /m/a"),
        ("stat", "stat /m/a/f"),
        ("stat", "test -f /m/a/f"),
        ("stat", "cp /m/a/f /out"),
        ("stat", "rm /m/a/f"),
        ("stat", "touch /m/a/f"),
        ("readdir", "ls /m/a"),
        ("readdir", "find /m/a"),
        ("readdir", "diff -r /m/a /m/b"),
        ("readdir", "rg x /m/a"),
        ("readdir", "cp -r /m/a /out"),
    ],
)
async def test_timeout_ends_a_command_on_a_stuck_call(stuck, line, caplog):
    mount = StuckRAM()
    ws = Workspace({"/": RAMVFS(), "/m": mount}, mode=MountMode.WRITE)
    mount.stuck = stuck
    running = asyncio.all_tasks()
    try:
        result = await ws.shell(f"timeout 0.1 bash -c '{line}'")
        assert (result.exit_code, await result.stderr_str()) == (124, "")
        # What it read ahead is stopped with it.
        if left := asyncio.all_tasks() - running:
            _, left = await asyncio.wait(left, timeout=10)
        assert not left
        # Nothing of it holds up the next command, and nobody is paged for it.
        mount.stuck = ""
        after = await ws.shell("cat /m/a/f")
        assert await after.stdout_str() == "x\n"
        assert [r for r in caplog.records if r.levelno > logging.DEBUG] == []
    finally:
        await ws.close()


class StopsItsLine(RAMVFS):
    """A mount whose first call stops the line that makes it and is never
    answered."""

    local = False
    caches_reads = False

    def __init__(self) -> None:
        super().__init__()
        self.stop = asyncio.Event()
        self.later: list[str] = []
        for folder in ("/a", "/b"):
            self._store.dirs.add(folder)
            self._store.files[f"{folder}/f"] = b"x\n"

    def supports(self, name: str) -> bool:
        return name not in ("read_tree", "walk_tree") and super().supports(
            name
        )

    async def _begun(self, name: str, path: PathSpec) -> None:
        if self.stop.is_set():
            self.later.append(f"{name} {path.virtual}")
            return
        self.stop.set()
        await asyncio.Event().wait()

    async def stat(self, path: PathSpec) -> FileStat:
        await self._begun("stat", path)
        return await super().stat(path)

    async def readdir(self, path: PathSpec) -> list[FileStat]:
        await self._begun("readdir", path)
        return await super().readdir(path)

    async def read(
        self, path: PathSpec, offset: int = 0, size: int | None = None
    ) -> bytes:
        await self._begun("read", path)
        return await super().read(path, offset, size)


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "line",
    [
        "cat < /m/a/f",
        "sort /m/a/f",
        "cmp /m/a/f /m/b/f",
        "paste /m/a/f /m/b/f",
        "diff /m/a/f /m/b/f",
        "diff -r /m/a /m/b",
        "md5sum /m/a/f /m/b/f",
        "du /m/a /m/b",
        "find /m/a /m/b -maxdepth 1",
        "ls /m/a /m/b",
        "cp -r /m/a /m/b /out",
    ],
)
async def test_a_stopped_line_asks_for_nothing_more(line):
    mount = StopsItsLine()
    ws = Workspace({"/": RAMVFS(), "/m": mount}, mode=MountMode.WRITE)
    try:
        await ws.shell("mkdir /out")
        with pytest.raises(MirageAbortError):
            await ws.shell(line, cancel=mount.stop)
        await ws.shell("sleep 0")
        assert mount.later == []
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_read_its_stop_gave_up_is_not_looked_into():
    mount = StopsItsLine()
    judged: list[tuple[str, bool]] = []

    class Recorder(Policy):
        async def pre_vfs(self, ctx: VfsContext) -> None:
            if ctx.path.virtual == "/m/a/f":
                judged.append((ctx.call.name, mount.stop.is_set()))

    ws = Workspace({"/m": mount}, policies=[Recorder()])
    try:
        with pytest.raises(MirageAbortError):
            await ws.shell("sort /m/a/f", cancel=mount.stop)
        await ws.shell("sleep 0")
        assert judged == [("read", False)]
    finally:
        await ws.close()
