import asyncio
import errno
from json import JSONDecodeError

import pytest

import mirage.commands.builtin.generic.grep as grep_module
from mirage.commands.builtin.generic.grep import grep_generic
from mirage.commands.types import Context
from mirage.errors.fs import no_mount
from mirage.io.stream import OutputStream
from mirage.types import ContentType, FileStat, FileType, MountMode, PathSpec
from mirage.utils.key_prefix import mount_key
from mirage.vfs.ram import RAMVFS
from mirage.workspace import Workspace
from mirage.workspace.files import Files
from mirage.workspace.types import MountRow
from tests.fixtures.answers import memory_tree as _make_backend
from tests.fixtures.fault_ram import FaultRAM
from tests.fixtures.readers import readers


@pytest.fixture
def engines(monkeypatch):
    opened = []
    opening = grep_module.open_grep

    def tracked(config):
        engine, warning = opening(config)
        opened.append(engine)
        return engine, warning

    monkeypatch.setattr(grep_module, "open_grep", tracked)
    return opened


@pytest.mark.asyncio
@pytest.mark.parametrize("files", [False, True])
async def test_unstarted_output_releases_the_invocations_engine(
    engines, files
):
    readdir, stat, _, read = _make_backend({"/a": b"a\n"})
    output, _ = await grep_generic(
        [_spec("/a")] if files else [],
        ["a"],
        Context(),
        readdir=readdir,
        stat=stat,
        read=read,
        stdin=b"a\n",
    )
    assert isinstance(output, OutputStream)
    await output.aclose()
    await output.aclose()
    assert len(engines) == 1 and not engines[0].live


@pytest.mark.asyncio
@pytest.mark.parametrize("failure", [False, True])
async def test_output_settles_active_input_before_releasing_engine(
    engines, failure
):
    entered = asyncio.Event()
    ended = []

    async def source():
        try:
            yield b"unfinished"
            entered.set()
            if failure:
                raise ValueError("input failed")
            await asyncio.Event().wait()
        finally:
            ended.append(engines[0].live)

    readdir, stat, _, read = _make_backend({})
    output, _ = await grep_generic(
        [],
        ["z"],
        Context(),
        readdir=readdir,
        stat=stat,
        read=read,
        stdin=source(),
    )
    assert isinstance(output, OutputStream)
    pull = asyncio.create_task(anext(output))
    await entered.wait()
    if failure:
        with pytest.raises(ValueError, match="input failed"):
            await pull
    else:
        await output.aclose()
        with pytest.raises(asyncio.CancelledError):
            await pull
    assert ended == [True]
    assert not engines[0].live


def _spec(path: str) -> PathSpec:
    return PathSpec(
        vfs_path=(path).strip("/"), virtual=path, directory=path, resolved=True
    )


async def _drain_async(stdout):
    if stdout is None:
        return b""
    if isinstance(stdout, bytes):
        return stdout
    chunks = [chunk async for chunk in stdout]
    return b"".join(chunks)


def _make_prefixed_backend(files: dict[str, bytes], mount_prefix: str):
    """Backend that mimics real s3/disk/gdrive readdir: entries returned
    are already prepended with ``mount_prefix``."""

    full_files = {mount_prefix + k: v for k, v in files.items()}
    inferred_dirs: set[str] = {mount_prefix or "/"}
    for f in full_files:
        parts = f.split("/")
        for i in range(1, len(parts)):
            d = "/".join(parts[:i]) or "/"
            inferred_dirs.add(d)

    def _full(p: str) -> str:
        if mount_prefix and not p.startswith(mount_prefix):
            return mount_prefix + p
        return p

    async def readdir(path):
        spec = (
            path
            if isinstance(path, PathSpec)
            else PathSpec(
                vfs_path=(path).strip("/"), virtual=path, directory=path
            )
        )
        p = _full(spec.virtual).rstrip("/") or "/"
        if p not in inferred_dirs:
            raise FileNotFoundError(p)
        prefix = p + "/" if p != "/" else "/"
        children: set[str] = set()
        for f in full_files:
            if f.startswith(prefix):
                child = prefix + f[len(prefix) :].split("/")[0]
                children.add(child)
        for d in inferred_dirs:
            if d == p or not d.startswith(prefix):
                continue
            child = prefix + d[len(prefix) :].split("/")[0]
            children.add(child)
        return sorted(children)

    async def stat(path):
        spec = (
            path
            if isinstance(path, PathSpec)
            else PathSpec(
                vfs_path=(path).strip("/"), virtual=path, directory=path
            )
        )
        p = _full(spec.virtual)
        if p in full_files:
            return FileStat(
                name=p.rsplit("/", 1)[-1],
                size=len(full_files[p]),
                type=FileType.FILE,
                content=ContentType.TEXT,
            )
        if p.rstrip("/") in inferred_dirs:
            return FileStat(
                name=p.rsplit("/", 1)[-1] or "/", type=FileType.DIRECTORY
            )
        raise FileNotFoundError(p)

    async def read_bytes(path):
        spec = (
            path
            if isinstance(path, PathSpec)
            else PathSpec(
                vfs_path=(path).strip("/"), virtual=path, directory=path
            )
        )
        p = _full(spec.virtual)
        if p not in full_files:
            raise FileNotFoundError(p)
        return full_files[p]

    return readdir, stat, read_bytes


@pytest.mark.asyncio
async def test_grep_recursive_files_only_mount_prefix(engines):
    readdir, stat, rb = _make_prefixed_backend(
        {
            "/dir/a.txt": b"apple\n",
            "/dir/b.txt": b"zebra\n",
        },
        mount_prefix="/s3",
    )
    p = PathSpec(
        vfs_path=mount_key("/dir", "/s3"),
        virtual="/dir",
        directory="/dir",
        resolved=True,
    )
    output, _ = await grep_generic(
        [p],
        ["apple"],
        Context(flags={"recursive": True, "files_with_matches": True}),
        readdir=readdir,
        stat=stat,
        read=rb,
    )
    decoded = (await _drain_async(output)).decode().strip()
    assert decoded == "/s3/dir/a.txt"
    assert "/s3/s3" not in decoded
    assert len(engines) == 1 and not engines[0].live


@pytest.mark.asyncio
async def test_grep_recursive_not_a_directory_operand_keeps_the_others():
    """A component that exists as a file makes readdir raise ENOTDIR. GNU
    warns for that operand and still searches the rest, the same as ENOENT.
    """
    readdir, stat, rb, rs = _make_backend(
        {
            "/a.txt": b"hello\n",
            "/real/b.txt": b"foo\n",
        }
    )

    async def readdir_enotdir(path):
        p = path.virtual if isinstance(path, PathSpec) else path
        if p.startswith("/a.txt/"):
            raise NotADirectoryError(p)
        return await readdir(path)

    async def stat_enoent(path):
        # RAM/Redis `stat` still reports a missing path as ENOENT; only
        # `readdir` splits the errno, so that is what the walk must survive.
        p = path.virtual if isinstance(path, PathSpec) else path
        if p.startswith("/a.txt/"):
            raise FileNotFoundError(p)
        return await stat(path)

    output, io = await grep_generic(
        [_spec("/a.txt/x"), _spec("/real")],
        ["foo"],
        Context(flags={"recursive": True, "files_with_matches": True}),
        readdir=readdir_enotdir,
        stat=stat_enoent,
        read=rs,
    )
    decoded = (await _drain_async(output)).decode()
    assert decoded == "/real/b.txt\n"
    assert b"/a.txt/x" in (io.stderr or b"")


async def _nothing(op: str, path: PathSpec, **_):
    return None, None


def _on_a_mount(descendant: str) -> Context:
    """A bag whose files' mount table puts one mount under a path."""
    return Context(
        flags={"recursive": True},
        vfs=Files(
            _nothing,
            readers(
                [
                    MountRow(
                        prefix=p, resource_type="ram", mode=MountMode.READ
                    )
                    for p in ("/", descendant + "/")
                ]
            ),
        ),
    )


@pytest.mark.asyncio
async def test_grep_reads_the_mount_boundaries_off_the_bag():
    # The boundaries used to arrive as their own keyword, which every
    # caller but the two shared builders omitted, so a namespace-only
    # ancestor read as missing on every bespoke backend. Reading them off
    # the bag is what makes that impossible to get wrong: this call passes
    # no boundary argument at all, the way a wrapper does.
    readdir, stat, rb, rs = _make_backend({})
    output, io = await grep_generic(
        [_spec("/ghost")],
        ["x"],
        _on_a_mount("/ghost/deep"),
        readdir=readdir,
        stat=stat,
        read=rs,
    )
    # No hits and no error: the primary backend owns nothing under the
    # parent, and the fan-out searches the mount below it separately.
    assert io.exit_code == 1
    assert io.stderr in (None, b"")


@pytest.mark.asyncio
async def test_grep_still_reports_a_path_with_no_mount_below_it():
    readdir, stat, rb, rs = _make_backend({})
    out, io = await grep_generic(
        [_spec("/nope")],
        ["x"],
        _on_a_mount("/ghost/deep"),
        readdir=readdir,
        stat=stat,
        read=rs,
    )
    await _drain_async(out)
    assert io.exit_code == 2
    assert b"/nope" in (io.stderr or b"")


@pytest.mark.asyncio
async def test_grep_opens_a_folder_only_where_that_may_fail():
    modes = {"/plain": None, "/open": 0o755, "/mine": 0o700, "/shut": 0o044}
    opened = []

    async def stat(path):
        return FileStat(
            name=path.virtual[1:],
            type=FileType.DIRECTORY,
            mode=modes[path.virtual],
        )

    async def read(path):
        opened.append(path.virtual)
        if path.virtual == "/shut":
            raise PermissionError(errno.EACCES, "refused", path.virtual)
        raise IsADirectoryError(errno.EISDIR, "a folder", path.virtual)
        yield b""

    readdir, _, _, _ = _make_backend({})
    output, io = await grep_generic(
        [_spec(path) for path in modes],
        ["foo"],
        Context(flags={"count": True}),
        readdir=readdir,
        stat=stat,
        read=read,
    )
    assert await _drain_async(output) == b"/plain:0\n/open:0\n/mine:0\n"
    assert await io.stderr_str() == (
        "grep: /plain: Is a directory\n"
        "grep: /open: Is a directory\n"
        "grep: /mine: Is a directory\n"
        "grep: /shut: Permission denied\n"
    )
    assert io.exit_code == 2
    assert opened == ["/mine", "/shut"]


@pytest.mark.asyncio
async def test_excluded_entry_that_fails_stat_does_not_stop_the_walk():
    readdir, stat, rb, rs = _make_backend(
        {
            "/data/a.txt": b"apple\n",
            "/data/b.txt": b"apple\n",
        }
    )

    async def listing(path):
        return ["/data/0ghost", *await readdir(path)]

    output, io = await grep_generic(
        [_spec("/data")],
        ["apple"],
        Context(flags={"recursive": True, "exclude_dir": ["0ghost"]}),
        readdir=listing,
        stat=stat,
        read=rs,
    )
    assert (
        await _drain_async(output)
    ) == b"/data/a.txt:apple\n/data/b.txt:apple\n"
    assert io.stderr == b"grep: /data/0ghost: No such file or directory\n"
    assert io.exit_code == 2


@pytest.mark.asyncio
async def test_grep_recursive_separates_context_groups_between_files():
    readdir, stat, rb, rs = _make_backend(
        {
            "/d/f1": b"a\nb\n",
            "/d/f2": b"x\na\ny\n",
        }
    )
    output, io = await grep_generic(
        [_spec("/d")],
        ["a"],
        Context(flags={"recursive": True, "after_context": "1"}),
        readdir=readdir,
        stat=stat,
        read=rs,
    )
    assert (
        await _drain_async(output)
    ) == b"/d/f1:a\n/d/f1-b\n--\n/d/f2:a\n/d/f2-y\n"


@pytest.mark.asyncio
@pytest.mark.parametrize("quiet", [False, True])
async def test_recursive_grep_stops_reading_and_closes_stream(quiet, engines):
    readdir, stat, rb, _ = _make_backend(
        {
            "/d/a/first": b"hit\n",
            "/d/a/later": b"hit\n",
            "/d/later": b"hit\n",
            "/later": b"hit\n",
        }
    )
    opened = []
    closed = []

    async def stream(path):
        opened.append(path.virtual)
        try:
            yield b"hit\n"
            raise AssertionError("read beyond the first match")
        finally:
            closed.append(path.virtual)

    output, io = await grep_generic(
        [_spec("/d"), _spec("/later")],
        ["hit"],
        Context(flags={"recursive": True, "quiet": quiet}),
        readdir=readdir,
        stat=stat,
        read=stream,
    )
    assert opened == []  # Opening the command is lazy too.
    if quiet:
        assert await _drain_async(output) == b""
        assert io.exit_code == 0
    else:
        assert await anext(output) == b"/d/a/first:hit\n"
        await output.aclose()
    assert opened == ["/d/a/first"]
    assert closed == opened
    assert len(engines) == 1 and not engines[0].live


@pytest.mark.asyncio
async def test_recursive_quiet_no_match_visits_every_file():
    readdir, stat, rb, _ = _make_backend({"/d/a": b"no\n", "/d/b": b"no\n"})
    opened = []

    async def stream(path):
        opened.append(path.virtual)
        yield await rb(path)

    output, io = await grep_generic(
        [_spec("/d")],
        ["hit"],
        Context(flags={"recursive": True, "quiet": True}),
        readdir=readdir,
        stat=stat,
        read=stream,
    )
    assert await _drain_async(output) == b""
    assert io.exit_code == 1
    assert opened == ["/d/a", "/d/b"]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "paths,flags,expected,status",
    [
        (["/missing"], {}, b"", 2),
        (["/data"], {}, b"", 2),
        (["/data/bad.txt"], {}, b"", 2),
        (["/missing", "/data/a.txt"], {}, b"/data/a.txt:alice\n", 2),
        (["/missing", "/data/a.txt"], {"quiet": True}, b"", 0),
        (["/data"], {"recursive": True}, b"/data/a.txt:alice\n", 2),
    ],
)
@pytest.mark.parametrize("streamed", [False, True])
async def test_grep_no_messages_keeps_operand_failures(
    paths, flags, expected, status, streamed
):
    readdir, stat, rb, _ = _make_backend(
        {
            "/data/a.txt": b"alice\n",
            "/data/bad.txt": b"alice\n",
        }
    )

    async def read_bytes(path):
        if path.virtual == "/data/bad.txt":
            raise PermissionError(path.virtual)
        return await rb(path)

    async def read_stream(path):
        yield await read_bytes(path)

    output, io = await grep_generic(
        [_spec(path) for path in paths],
        ["alice"],
        Context(flags={"no_messages": True, **flags}),
        readdir=readdir,
        stat=stat,
        read=read_stream if streamed else read_bytes,
    )
    assert await _drain_async(output) == expected
    assert await _drain_async(io.stderr) == b""
    assert io.exit_code == status


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "error",
    [
        ValueError("invalid backend value"),
        no_mount("/data/a.txt"),
        JSONDecodeError("invalid backend JSON", "{", 0),
        UnicodeDecodeError("utf-8", b"\xff", 0, 1, "invalid backend text"),
    ],
)
@pytest.mark.parametrize(
    "paths,recursive",
    [
        (["/data/a.txt"], False),
        (["/data/a.txt", "/data/b.txt"], False),
        (["/data"], True),
    ],
)
@pytest.mark.parametrize("no_messages", [False, True])
@pytest.mark.parametrize("streamed", [False, True])
async def test_grep_propagates_non_filesystem_read_failures(
    error, paths, recursive, no_messages, streamed
):
    readdir, stat, rb, _ = _make_backend(
        {
            "/data/a.txt": b"alice\n",
            "/data/b.txt": b"alice\n",
        }
    )

    async def read_bytes(path):
        await rb(path)
        raise error

    async def read_stream(path):
        yield await read_bytes(path)

    output, _ = await grep_generic(
        [_spec(path) for path in paths],
        ["alice"],
        Context(flags={"no_messages": no_messages, "recursive": recursive}),
        readdir=readdir,
        stat=stat,
        read=read_stream if streamed else read_bytes,
    )
    with pytest.raises(type(error)) as raised:
        await _drain_async(output)
    assert raised.value is error


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "paths,flags",
    [
        (["/data/a.txt"], {}),
        (["/data/a.txt", "/data/b.txt"], {}),
        (["/data"], {"recursive": True}),
    ],
)
@pytest.mark.parametrize("missing", [False, True])
async def test_grep_publishes_status_before_output_and_on_close(
    paths, flags, missing
):
    readdir, stat, rb, _ = _make_backend(
        {"/data/a.txt": b"alice\nalice\n", "/data/b.txt": b"alice\n"}
    )
    closed = []

    async def read_stream(path):
        try:
            yield await rb(path)
        finally:
            closed.append(path.virtual)

    output, io = await grep_generic(
        [_spec(path) for path in (["/missing"] if missing else []) + paths],
        ["alice"],
        Context(flags=flags),
        readdir=readdir,
        stat=stat,
        read=read_stream,
    )
    expected = 2 if missing else 0
    assert b"alice" in await anext(output)
    assert io.exit_code == expected
    await output.aclose()
    assert io.exit_code == expected
    assert closed == ["/data/a.txt"]
    expected_stderr = (
        b"grep: /missing: No such file or directory\n" if missing else b""
    )
    assert (io.stderr or b"") == expected_stderr


@pytest.mark.asyncio
@pytest.mark.parametrize("no_messages", [False, True])
async def test_grep_preserves_binary_notice_before_read_failure(no_messages):
    readdir, stat, rb, _ = _make_backend({"/data/a.txt": b"alice\xff\n"})

    async def read_stream(path):
        yield await rb(path)
        raise PermissionError(path.virtual)

    output, io = await grep_generic(
        [_spec("/data/a.txt")],
        ["alice"],
        Context(flags={"no_messages": no_messages}, env={"LC_ALL": "C.UTF-8"}),
        readdir=readdir,
        stat=stat,
        read=read_stream,
    )
    assert await _drain_async(output) == b""
    assert io.exit_code == 2
    expected = b"grep: /data/a.txt: binary file matches\n"
    if not no_messages:
        expected += b"grep: /data/a.txt: Permission denied\n"
    assert io.stderr == expected


@pytest.mark.asyncio
async def test_grep_preserves_stderr_added_before_drain():
    readdir, stat, rb, rs = _make_backend({"/data/a.txt": b"alice\n"})
    output, io = await grep_generic(
        [_spec("/missing"), _spec("/data/a.txt")],
        ["*alice"],
        Context(flags={"extended_regexp": True}),
        readdir=readdir,
        stat=stat,
        read=rs,
    )
    io.stderr = b"backend: scan fallback\n" + (io.stderr or b"")
    assert await _drain_async(output) == b"/data/a.txt:alice\n"
    assert io.exit_code == 2
    assert io.stderr == (
        b"backend: scan fallback\n"
        b"grep: warning: * at start of expression\n"
        b"grep: /missing: No such file or directory\n"
    )


@pytest.mark.asyncio
async def test_grep_settles_late_binary_detection_after_a_match():
    readdir, stat, rb, _ = _make_backend({"/data/a.txt": b"alice\n"})

    async def read_stream(path):
        yield await rb(path)
        yield b"\0"

    output, io = await grep_generic(
        [_spec("/data/a.txt")],
        ["alice"],
        Context(flags={"args_I": True}),
        readdir=readdir,
        stat=stat,
        read=read_stream,
    )
    assert await anext(output) == b"alice\n"
    assert io.exit_code == 0
    assert await _drain_async(output) == b""
    assert io.exit_code == 1


@pytest.mark.asyncio
async def test_grep_flushes_binary_notice_on_early_close():
    readdir, stat, rb, _ = _make_backend({"/data/a.txt": b"alice\xff\n"})

    async def read_stream(path):
        yield await rb(path)
        yield b"alice\n"

    output, io = await grep_generic(
        [_spec("/data/a.txt")],
        ["alice"],
        Context(env={"LC_ALL": "C.UTF-8"}),
        readdir=readdir,
        stat=stat,
        read=read_stream,
    )
    assert await anext(output) == b"alice\n"
    await output.aclose()
    assert io.exit_code == 0
    assert io.stderr == b"grep: /data/a.txt: binary file matches\n"


@pytest.mark.asyncio
async def test_false_flags_turn_nothing_on():
    readdir, stat, rb, rs = _make_backend({"/data/a.txt": b"Apple\n"})
    output, io = await grep_generic(
        [_spec("/data/a.txt"), _spec("/data")],
        ["apple"],
        Context(flags={"ignore_case": False, "recursive": False}),
        readdir=readdir,
        stat=stat,
        read=rs,
    )
    assert await _drain_async(output) == b""
    assert await _drain_async(io.stderr) == b"grep: /data: Is a directory\n"


def test_grep_r(env):
    env.create_file("f.txt", b"hello\nworld\n")
    result = env.run("grep -r -l hello /data")
    assert "f.txt" in result


def test_grep_l(env):
    env.create_file("a.txt", b"hello\n")
    result = env.run("grep -r -l hello /data")
    assert "a.txt" in result


def test_grep_q(env):
    env.create_file("f.txt", b"hello\n")
    result = env.run("grep -q hello /data/f.txt")
    assert result == ""


def test_grep_R(env):
    env.create_file("f.txt", b"hello\n")
    result = env.run("grep -R hello /data")
    assert "hello" in result


def test_grep_H(env):
    env.create_file("f.txt", b"hello\n")
    result = env.run("grep -H hello /data/f.txt")
    assert "hello" in result


def test_grep_h(env):
    env.create_file("f.txt", b"hello\n")
    result = env.run("grep -r -h hello /data")
    assert "hello" in result


def _seed(env) -> None:
    env.create_file("notes.tex", b"score 9\n")
    env.create_file("notes.txt", b"score 8\n")
    env.create_file("sub/inner.tex", b"score 7\n")


def test_include_filters_the_recursive_walk(env):
    _seed(env)
    out = env.run("grep -RInE --include='*.tex' score /data")
    assert out == (
        "/data/notes.tex:1:score 9\n/data/sub/inner.tex:1:score 7\n"
    )


def test_a_later_exclude_overrides_an_earlier_include(env):
    _seed(env)
    result = asyncio.run(
        env.ws.shell(
            "grep -r --include='*.tex' --exclude='notes.*' score /data"
        )
    )
    assert result.exit_code == 0
    assert result.stdout == b"/data/sub/inner.tex:score 7\n"


def test_a_later_include_overrides_an_earlier_exclude(env):
    # GNU 3.11 resolves the two kinds by line order, so the reversed
    # spelling searches what the previous test skipped.
    _seed(env)
    result = asyncio.run(
        env.ws.shell(
            "grep -r --exclude='notes.*' --include='*.tex' score /data"
        )
    )
    assert result.exit_code == 0
    assert result.stdout == (
        b"/data/notes.tex:score 9\n/data/sub/inner.tex:score 7\n"
    )


def test_same_pattern_resolves_by_line_order(env):
    # Pinned GNU 3.11: include-then-exclude of one pattern skips the
    # file, exclude-then-include searches it. The reversed order also
    # flips the no-match default, which is what admits notes.txt below.
    _seed(env)
    skipped = asyncio.run(
        env.ws.shell("grep -r --include='*.tex' --exclude='*.tex' score /data")
    )
    assert skipped.exit_code == 1
    searched = asyncio.run(
        env.ws.shell("grep -r --exclude='*.tex' --include='*.tex' score /data")
    )
    assert searched.exit_code == 0
    assert searched.stdout == (
        b"/data/notes.tex:score 9\n"
        b"/data/notes.txt:score 8\n"
        b"/data/sub/inner.tex:score 7\n"
    )


def test_no_match_default_follows_the_first_kind(env):
    # GNU 3.11: a file matching no rule is searched when the first
    # filter option is an exclude, skipped when it is an include.
    _seed(env)
    exclude_first = asyncio.run(
        env.ws.shell("grep -r --exclude='*.log' --include='*.zzz' score /data")
    )
    assert exclude_first.exit_code == 0
    include_first = asyncio.run(
        env.ws.shell("grep -r --include='*.zzz' --exclude='*.log' score /data")
    )
    assert include_first.exit_code == 1


def test_explicit_operand_follows_the_order_rule(env):
    _seed(env)
    admitted = asyncio.run(
        env.ws.shell(
            "grep --exclude='*.txt' --include='*.txt' score /data/notes.txt"
        )
    )
    assert admitted.exit_code == 0
    skipped = asyncio.run(
        env.ws.shell(
            "grep --include='*.txt' --exclude='*.txt' score /data/notes.txt"
        )
    )
    assert skipped.exit_code == 1


def test_exclude_dir_prunes_the_walk(env):
    _seed(env)
    out = env.run("grep -r --include='*.tex' --exclude-dir=sub score /data")
    assert out == "/data/notes.tex:score 9\n"


def test_include_with_a_slash_matches_nothing(env):
    _seed(env)
    result = asyncio.run(
        env.ws.shell("grep -r --include='sub/*.tex' score /data")
    )
    assert result.exit_code == 1
    assert result.stdout in (None, b"", b"\n") or not result.stdout


def test_include_filters_an_explicit_operand_in_silence(env):
    _seed(env)
    result = asyncio.run(
        env.ws.shell("grep --include='*.tex' -n score /data/notes.txt")
    )
    assert result.exit_code == 1
    assert not result.stderr


def test_the_walk_reads_binary_extensions_as_any_file(env):
    # A file's name never keeps the walk from reading it, -a or not; only
    # its mount's exclude does.
    _seed(env)
    env.create_file("data.parquet", b"score binary\n")
    assert "/data/data.parquet:score binary" in env.run("grep -r score /data")
    assert "/data/data.parquet:score binary" in env.run("grep -ra score /data")


def test_dash_a_is_accepted_on_an_explicit_operand(env):
    _seed(env)
    out = env.run("grep -aoiE 'SCORE' /data/notes.tex")
    assert out == "score\n"


GNU_GREP = [
    (
        "printf 'foo\\n' > a; mkdir d; cp a d/b; grep -c foo d; echo rc=$?",
        "0\nrc=2\n",
        "grep: d: Is a directory\n",
        0,
    ),
    (
        "printf 'foo\\n' > a; "
        "mkdir d; "
        "cp a d/b; "
        "grep -c foo a d 2>&1; "
        "echo rc=$?",
        "a:1\ngrep: d: Is a directory\nd:0\nrc=2\n",
        "",
        0,
    ),
    (
        "printf 'foo\\n' > a; "
        "mkdir d; "
        "cp a d/b; "
        "grep -c -s foo d a; "
        "echo rc=$?",
        "d:0\na:1\nrc=2\n",
        "",
        0,
    ),
    (
        "printf 'foo\\n' > a; "
        "mkdir d; "
        "cp a d/b; "
        "for o in -v -H -h -Z --label=X; "
        "do grep -cs $o foo d; "
        "grep -cs $o foo d a; "
        "done | tr '\\0' @",
        "0\nd:0\na:0\nd:0\nd:0\na:1\n0\n0\n1\n0\nd@0\na@1\n0\nd:0\na:1\n",
        "",
        0,
    ),
    (
        "printf 'foo\\n' > a; "
        "mkdir d; "
        "cp a d/b; "
        "for o in -l -L -q; "
        "do grep -c $o foo d a 2>&1; "
        "echo rc=$?; "
        "done",
        "grep: d: Is a directory\n"
        "a\n"
        "rc=2\n"
        "grep: d: Is a directory\n"
        "d\n"
        "rc=2\n"
        "grep: d: Is a directory\n"
        "rc=0\n",
        "",
        0,
    ),
    (
        "printf 'foo\\n' > a; "
        "mkdir d; "
        "cp a d/b; "
        "grep -c -m 0 foo d a; "
        "echo rc=$?; "
        "grep -u -m 0 '\\(' nope d; "
        "echo rc=$?; "
        "grep -c -m 0 -L foo d a; "
        "echo rc=$?",
        "rc=1\nrc=1\nd\na\nrc=2\n",
        "grep: warning: --unix-byte-offsets (-u) is obsolete\n"
        "grep: d: Is a directory\n",
        0,
    ),
    (
        "printf 'foo\\n' > a; "
        "mkdir d; "
        "cp a d/b; "
        "grep -c -d skip foo d a; "
        "echo rc=$?; "
        "grep -c --include='*.c' foo d a; "
        "echo rc=$?",
        "a:1\nrc=0\nd:0\nrc=2\n",
        "grep: d: Is a directory\n",
        0,
    ),
    (
        "printf 'foo\\n' > a; "
        "mkdir d; "
        "cp a d/b; "
        "grep foo d a 2>&1; "
        "echo rc=$?; "
        "grep -LZ foo d | tr '\\0' @",
        "grep: d: Is a directory\na:foo\nrc=2\nd@",
        "grep: d: Is a directory\n",
        0,
    ),
    (
        "printf '[\\n' > $'p\\xff'; "
        "for o in -f$'p\\xff' -A$'1\\xff'; do "
        "grep $o x p 2>&1 | od -An -tx1 | head -n 1; done",
        " 67 72 65 70 3a 20 70 ff 3a 31 3a 20 49 6e 76 61\n"
        " 67 72 65 70 3a 20 31 ff 3a 20 69 6e 76 61 6c 69\n",
        "",
        0,
    ),
    (
        "for o in '-m x -u' '-u -m x -u' '-m x -A y' '-A y -m x' "
        "'-m x -E -P' '-E -P -m x' '-m x --binary-files=y'; do "
        "echo x | grep $o x 2>&1; done",
        "grep: invalid max count\n"
        "grep: warning: --unix-byte-offsets (-u) is obsolete\n"
        "grep: invalid max count\n"
        "grep: invalid max count\n"
        "grep: y: invalid context length argument\n"
        "grep: invalid max count\n"
        "grep: conflicting matchers specified\n"
        "grep: invalid max count\n",
        "",
        2,
    ),
    (
        "echo x | grep -u -u x; echo x | grep -E -P -u x; echo $?; echo x | "
        "grep -E -u -P x; echo $?",
        "x\n2\n2\n",
        "grep: warning: --unix-byte-offsets (-u) is obsolete\ngrep: warning: "
        "--unix-byte-offsets (-u) is obsolete\ngrep: conflicting matchers "
        "specified\ngrep: warning: --unix-byte-offsets (-u) is obsolete\n"
        "grep: conflicting matchers specified\n",
        0,
    ),
    (
        "mkdir s; echo x > s/a; echo x > b; grep --exclude-dir s x s; echo "
        "$?; grep --exclude 's/a' x s/a b; grep --exclude '*' x - < b; grep "
        "-r --exclude-dir '*' x .; echo $?",
        "1\nb:x\nx\n1\n",
        "",
        0,
    ),
    (
        "mkdir s; echo x > b; grep -q -L -m 0 x s b; echo $?; grep -L -m 0 x "
        "b; echo $?; grep -q -L y s b; echo $?",
        "1\nb\n1\n2\n",
        "grep: s: Is a directory\n",
        0,
    ),
]


@pytest.mark.asyncio
@pytest.mark.parametrize(("line", "stdout", "stderr", "status"), GNU_GREP)
async def test_grep_answers_as_gnu_grep_does(line, stdout, stderr, status):
    # Outputs from GNU grep 3.11 (debian:stable-slim), each line in a fresh
    # directory.
    ws = Workspace({"/data": RAMVFS()}, mode=MountMode.WRITE)
    try:
        await ws.shell("cd /data")
        io = await ws.shell(line)
        assert (
            await io.stdout_str(),
            await io.stderr_str(),
            io.exit_code,
        ) == (stdout, stderr, status)
    finally:
        await ws.close()


GNU_GREP_ACROSS = [
    (
        "printf 'ab\\n' > a; printf 'ab\\n' > m/b; "
        "printf 'ok\\n(\\n[a\\n' > p; : > none; "
        "grep -E -e '[' -f p a m; echo rc=$?; "
        "grep -c -f none a m nope; echo rc=$?; grep -vc '' a m nope; "
        "echo rc=$?; grep -vcx '' a m/b; grep -P -e ab -e ab a m/b",
        "rc=2\nrc=1\nrc=1\na:1\nm/b:1\na:ab\nm/b:ab\n",
        "grep: Invalid regular expression\ngrep: p:2: Unmatched ( or \\(\n"
        "grep: p:3: Unmatched [, [^, [:, [., or [=\n",
        0,
    ),
    (
        "printf 'foo\\n' > a; printf 'foo\\nbar\\n' > m/b; grep foo a m/b",
        "a:foo\nm/b:foo\n",
        "",
        0,
    ),
    (
        "printf 'foo\\n' > a; "
        "printf 'foo\\nbar\\n' > m/b; "
        "grep -r foo . | sort",
        "./a:foo\n./m/b:foo\n",
        "",
        0,
    ),
    (
        "printf 'foo\\n' > a; "
        "printf 'foo\\nbar\\n' > m/b; "
        "grep -rl foo . | sort",
        "./a\n./m/b\n",
        "",
        0,
    ),
    (
        "printf 'foo\\n' > a; "
        "printf 'foo\\nbar\\n' > m/b; "
        "grep -rc foo . | sort",
        "./a:1\n./m/b:1\n",
        "",
        0,
    ),
    (
        "printf 'foo\\n' > a; "
        "printf 'foo\\nbar\\n' > m/b; "
        "grep -rq foo .; "
        "echo rc=$?",
        "rc=0\n",
        "",
        0,
    ),
    (
        "printf 'foo\\n' > a; "
        "printf 'foo\\nbar\\n' > m/b; "
        "grep -rq nope .; "
        "echo rc=$?",
        "rc=1\n",
        "",
        0,
    ),
    (
        "printf 'foo\\n' > a.txt; "
        "printf 'foo\\n' > m/b.txt; "
        "printf 'foo\\n' > m/c.py; "
        "grep -r --include='*.txt' foo . | sort",
        "./a.txt:foo\n./m/b.txt:foo\n",
        "",
        0,
    ),
    (
        "printf 'foo\\n' > a.txt; "
        "printf 'foo\\n' > m/b.txt; "
        "printf 'foo\\n' > m/c.py; "
        "grep -r --exclude='*.txt' foo . | sort",
        "./m/c.py:foo\n",
        "",
        0,
    ),
    (
        "printf 'foo\\n' > a; "
        "printf 'foo\\n' > m/b; "
        "grep -r --exclude-dir=m foo . | sort",
        "./a:foo\n",
        "",
        0,
    ),
    (
        "printf 'foo\\n' > a; "
        "printf 'foo\\nbar\\n' > m/b; "
        "grep -rh foo . | sort",
        "foo\nfoo\n",
        "",
        0,
    ),
    (
        "printf 'foo\\n' > m/b; grep foo nope m/b; echo rc=$?",
        "m/b:foo\nrc=2\n",
        "grep: nope: No such file or directory\n",
        0,
    ),
    (
        "printf 'foo\\n' > m/b; grep -s foo nope m/b; echo rc=$?",
        "m/b:foo\nrc=2\n",
        "",
        0,
    ),
    (
        "printf 'foo\\n' > a; printf 'bar\\n' > m/b; grep -L foo a m/b",
        "m/b\n",
        "",
        0,
    ),
    (
        "printf 'a\\nfoo\\nb\\n' > a; "
        "printf 'c\\nfoo\\nd\\n' > m/b; "
        "grep -A1 foo a m/b",
        "a:foo\na-b\n--\nm/b:foo\nm/b-d\n",
        "",
        0,
    ),
    (
        "printf 'a\\nfoo\\nb\\n' > a; "
        "printf 'c\\nfoo\\nd\\n' > m/b; "
        "grep -C1 foo a m/b",
        "a-a\na:foo\na-b\n--\nm/b-c\nm/b:foo\nm/b-d\n",
        "",
        0,
    ),
    (
        "printf 'foo\\nfoo\\n' > a; "
        "printf 'foo\\nfoo\\n' > m/b; "
        "grep -m1 foo a m/b",
        "a:foo\nm/b:foo\n",
        "",
        0,
    ),
    (
        "printf 'foo\\n' > a; printf 'foo\\nbar\\n' > m/b; grep -c foo a m/b",
        "a:1\nm/b:1\n",
        "",
        0,
    ),
    (
        "printf 'foo\\n' > a; printf 'foo\\nbar\\n' > m/b; grep -n foo a m/b",
        "a:1:foo\nm/b:1:foo\n",
        "",
        0,
    ),
    (
        "printf 'foo\\n' > a; printf 'foo\\nbar\\n' > m/b; grep -o oo a m/b",
        "a:oo\nm/b:oo\n",
        "",
        0,
    ),
    (
        "printf 'foo\\n' > a; printf 'foo\\nbar\\n' > m/b; grep -v foo a m/b",
        "m/b:bar\n",
        "",
        0,
    ),
    (
        "printf 'foo\\n' > a; "
        "printf 'foo\\nbar\\n' > m/b; "
        "grep -q foo a m/b; "
        "echo rc=$?",
        "rc=0\n",
        "",
        0,
    ),
    (
        "printf 'foo\\n' > a; printf 'foo\\nbar\\n' > m/b; grep -l foo a m/b",
        "a\nm/b\n",
        "",
        0,
    ),
    (
        "printf 'foo\\n' > a; "
        "printf 'foo\\nbar\\n' > m/b; "
        "grep -Zl foo a m/b | od -c | head -2",
        "0000000   a  \\0   m   /   b  \\0\n0000006\n",
        "",
        0,
    ),
    (
        "printf 'foo\\n' > a; printf 'foo\\n' > m/b; grep foo - m/b < a",
        "(standard input):foo\nm/b:foo\n",
        "",
        0,
    ),
    (
        "printf 'foo\\n' > a; printf 'foo\\n' > m/b; grep -r foo a m | sort",
        "a:foo\nm/b:foo\n",
        "",
        0,
    ),
    (
        "printf 'foo\\n' > a; "
        "mkdir m/d; "
        "printf 'foo\\n' > m/d/b; "
        "grep -r foo m/d nope; "
        "echo rc=$?",
        "m/d/b:foo\nrc=2\n",
        "grep: nope: No such file or directory\n",
        0,
    ),
    (
        "printf 'foo\\0x\\n' > a; printf 'foo\\n' > m/b; grep foo a m/b",
        "m/b:foo\n",
        "grep: a: binary file matches\n",
        0,
    ),
    (
        "printf 'foo\\n' > a; printf 'foo\\n' > m/b; grep -e foo -e bar a m/b",
        "a:foo\nm/b:foo\n",
        "",
        0,
    ),
    (
        "printf 'foo\\n' > a; "
        "printf 'foo\\n' > m/b; "
        "printf 'foo\\n' > pats; "
        "grep -f pats a m/b",
        "a:foo\nm/b:foo\n",
        "",
        0,
    ),
    (
        "export LC_ALL=C.UTF-8; "
        "printf 'caf\\351 foo\\nfoo\\n' > f; "
        "printf 'foo\\n' > t; "
        "cp f t m; "
        "grep foo f m/t nope t m/f 2>&1; "
        "echo rc=$?",
        "f:foo\n"
        "grep: f: binary file matches\n"
        "m/t:foo\n"
        "grep: nope: No such file or directory\n"
        "t:foo\n"
        "m/f:foo\n"
        "grep: m/f: binary file matches\n"
        "rc=2\n",
        "",
        0,
    ),
    (
        "export LC_ALL=C.UTF-8; "
        "printf 'caf\\351 foo\\nfoo\\n' > f; "
        "printf 'foo\\n' > t; "
        "mkdir m/d; "
        "cp f m/d; "
        "grep -r foo t m/d nope t 2>&1; "
        "echo rc=$?",
        "t:foo\n"
        "m/d/f:foo\n"
        "grep: m/d/f: binary file matches\n"
        "grep: nope: No such file or directory\n"
        "t:foo\n"
        "rc=2\n",
        "",
        0,
    ),
    (
        "printf 'foo\\n' > a; "
        "cp a m/b; "
        "grep foo a m nope m/b 2>&1; "
        "echo rc=$?",
        "a:foo\n"
        "grep: m: Is a directory\n"
        "grep: nope: No such file or directory\n"
        "m/b:foo\n"
        "rc=2\n",
        "",
        0,
    ),
    (
        "printf 'foo\\n' > a; "
        "printf 'bar\\n' > m/b; "
        "grep -E '*foo' m/b a; "
        "echo rc=$?; "
        "grep -u foo m/b a; "
        "echo rc=$?; "
        "grep -E '*foo' m/b b; "
        "echo rc=$?",
        "a:foo\nrc=0\na:foo\nrc=0\nrc=2\n",
        "grep: warning: * at start of expression\n"
        "grep: warning: --unix-byte-offsets (-u) is obsolete\n"
        "grep: warning: * at start of expression\n"
        "grep: b: No such file or directory\n",
        0,
    ),
    (
        "mkdir d; "
        "printf 'bar\\n' > d/b; "
        "ln -s ../d d/up; "
        "printf 'foo\\n' > m/a; "
        "grep -R foo d m/a; "
        "echo rc=$?; "
        "grep -R zzz d m/a; "
        "echo rc=$?",
        "m/a:foo\nrc=0\nrc=1\n",
        "grep: d/up: warning: recursive directory loop\n"
        "grep: d/up: warning: recursive directory loop\n",
        0,
    ),
    (
        "printf 'foo\\n' > a; "
        "mkdir d m/e; "
        "cp a d/b; "
        "cp a m/e/c; "
        "grep -c foo m a m/e d 2>&1; "
        "echo rc=$?",
        "grep: m: Is a directory\n"
        "m:0\n"
        "a:1\n"
        "grep: m/e: Is a directory\n"
        "m/e:0\n"
        "grep: d: Is a directory\n"
        "d:0\n"
        "rc=2\n",
        "",
        0,
    ),
    (
        "printf 'foo\\n' > a; "
        "mkdir m/e; "
        "cp a m/e/c; "
        "for o in -s -v -h -Z --label=X; "
        "do grep -c $o foo a m/e 2> /dev/null; "
        "done | tr '\\0' @",
        "a:1\nm/e:0\na:0\nm/e:0\n1\n0\na@1\nm/e@0\na:1\nm/e:0\n",
        "",
        0,
    ),
    (
        "printf 'foo\\n' > a; "
        "mkdir m/e; "
        "cp a m/e/c; "
        "for o in -l -L -q '-m 0'; "
        "do grep -c $o foo m/e a 2>&1; "
        "echo rc=$?; "
        "done",
        "grep: m/e: Is a directory\n"
        "a\n"
        "rc=2\n"
        "grep: m/e: Is a directory\n"
        "m/e\n"
        "rc=2\n"
        "grep: m/e: Is a directory\n"
        "rc=0\n"
        "rc=1\n",
        "",
        0,
    ),
    (
        "printf 'foo\\n' > a; "
        "cp a m/b; "
        "grep -c foo m; "
        "grep -cH foo m; "
        "grep -c -d skip foo m a m/b; "
        "echo rc=$?",
        "0\nm:0\na:1\nm/b:1\nrc=0\n",
        "grep: m: Is a directory\ngrep: m: Is a directory\n",
        0,
    ),
    (
        "printf 'foo\\n' > a; "
        "mkdir m/e; "
        "cp a m/e/c; "
        "grep -r -m 0 foo nope m/e a; "
        "echo rc=$?; "
        "grep -u -m 0 '\\(' '' a m/e; "
        "echo rc=$?; "
        "grep -r -m 0 -L foo nope a m/e; "
        "echo rc=$?",
        "rc=1\nrc=1\na\nm/e/c\nrc=2\n",
        "grep: warning: --unix-byte-offsets (-u) is obsolete\n"
        "grep: nope: No such file or directory\n",
        0,
    ),
]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("line", "stdout", "stderr", "status"), GNU_GREP_ACROSS
)
async def test_grep_across_mounts_answers_as_gnu_grep(
    line, stdout, stderr, status
):
    # Outputs from GNU grep 3.11 (debian:stable-slim), each line in a fresh
    # directory holding a directory m, which mirage mounts on its own, as a
    # second device would be.
    ws = Workspace(
        {"/data": RAMVFS(), "/data/m": RAMVFS()}, mode=MountMode.WRITE
    )
    try:
        await ws.shell("cd /data")
        io = await ws.shell(line)
        assert (
            await io.stdout_str(),
            await io.stderr_str(),
            io.exit_code,
        ) == (stdout, stderr, status)
    finally:
        await ws.close()


GNU_GREP_REFUSALS = [
    (
        [
            ("readdir", "/d", "EACCES"),
            ("read_tree", "/d", "EACCES"),
        ],
        "mkdir d; printf a > d/f; grep -r a .; echo rc=$?",
        "rc=2\n",
        "grep: ./d: Permission denied\n",
        0,
    ),
    (
        [
            ("read", "/d/f", "EACCES"),
        ],
        "mkdir d; printf a > d/f; printf b > d/g; grep -r . d; echo rc=$?",
        "d/g:b\nrc=2\n",
        "grep: d/f: Permission denied\n",
        0,
    ),
    (
        [
            ("read", "/d/f", "EACCES"),
        ],
        "mkdir d; printf a > d/f; printf b > d/g; grep -rl . d; echo rc=$?",
        "d/g\nrc=2\n",
        "grep: d/f: Permission denied\n",
        0,
    ),
    (
        [
            ("read", "/d/f", "EACCES"),
        ],
        "mkdir d; printf a > d/f; printf b > d/g; grep -rs . d; echo rc=$?",
        "d/g:b\nrc=2\n",
        "",
        0,
    ),
]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("faults", "line", "stdout", "stderr", "status"), GNU_GREP_REFUSALS
)
async def test_grep_refusals_answer_as_gnu_does(
    faults, line, stdout, stderr, status
):
    # Outputs from GNU grep 3.11 (debian:stable-slim) run as an unprivileged
    # user, each line in a fresh directory after a chmod that makes its
    # refusals; here the mount refuses the same calls instead.
    ws = Workspace({"/data": FaultRAM(faults)}, mode=MountMode.WRITE)
    try:
        await ws.shell("cd /data")
        io = await ws.shell(line)
        assert (
            await io.stdout_str(),
            await io.stderr_str(),
            io.exit_code,
        ) == (stdout, stderr, status)
    finally:
        await ws.close()


@pytest.mark.asyncio
@pytest.mark.parametrize("other", ["", " /r/f"])
@pytest.mark.parametrize(
    ("options", "name", "said"),
    [
        ("--exclude-dir=d", "d", True),
        ("-r --exclude-dir=d", "d", True),
        ("-d skip", "d", True),
        ("--exclude=f", "f", True),
        # One that anyone may read costs no look.
        ("--exclude-dir=open", "open", False),
    ],
)
async def test_grep_opens_what_its_options_pass_over(
    options, name, said, other
):
    shut = [
        (op, path, "EACCES")
        for op in ("read", "readdir")
        for path in ("/d", "/f", "/open")
    ]
    ws = Workspace(
        {"/w": FaultRAM(shut), "/r": RAMVFS()}, mode=MountMode.WRITE
    )
    try:
        await ws.shell(
            "mkdir /w/d /w/open; echo x > /w/f; echo x > /r/f; "
            "chmod 311 /w/d; chmod 0 /w/f; chmod 755 /w/open"
        )
        io = await ws.shell(f"grep {options} x /w/{name}{other}")
        denied = f"grep: /w/{name}: Permission denied\n" if said else ""
        found = "/r/f:x\n" if other and "--exclude=f" not in options else ""
        assert (await io.stdout_str(), await io.stderr_str()) == (
            found,
            denied,
        )
        assert io.exit_code == (2 if said else 0 if found else 1)
    finally:
        await ws.close()
