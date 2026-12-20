import asyncio
from contextlib import ExitStack
from unittest.mock import patch

import pytest

from mirage.commands.builtin.generic.crossmount.route import handle_cross_mount
from mirage.commands.builtin.generic.crossmount.types import Strategy
from mirage.commands.builtin.utils.stream import (
    is_stdin,
    stdin_fstat,
    stdin_target,
)
from mirage.commands.errors import UsageError
from mirage.core.ram.fs.mkdir import mkdir
from mirage.core.ram.fs.write import write as mem_write
from mirage.io import IOResult
from mirage.io.types import ByteSource, DeviceInput, SizedInput, materialize
from mirage.types import FileStat, FileType, MountMode, PathSpec
from mirage.vfs.disk import DiskVFS
from mirage.vfs.ram import RAMVFS
from mirage.vfs.s3 import S3VFS, S3Config
from mirage.workspace import Workspace
from tests.e2e.s3_mock import S3_SESSION
from tests.fixtures.backend_env import BUCKET, REGION, MockAsyncSession

CALLS: list[tuple[str, str]] = []


def _path(virtual: str) -> PathSpec:
    return PathSpec(
        virtual=virtual,
        directory="/",
        vfs_path=virtual.lstrip("/"),
        raw_path=virtual,
    )


async def _dispatch(*args: object, **kwargs: object) -> None:
    raise AssertionError("dispatch is RELAY-only and must not be called here")


async def _run_single(
    cmd_name: str, scope: PathSpec, *args: object, **kwargs: object
) -> IOResult:
    raise AssertionError("run_single must not be called by these fakes")


def _pick(strategy: Strategy):
    def strategy_for(cmd_name: str) -> Strategy:
        return strategy

    return strategy_for


def _runner(label: str):
    async def run(cmd_name: str, *args: object, **kwargs: object):
        CALLS.append((label, cmd_name))
        return None, IOResult(exit_code=0)

    return run


@pytest.fixture(autouse=True)
def _reset_calls():
    CALLS.clear()


@pytest.mark.asyncio
@pytest.mark.parametrize("input_kind", ["file", "device", "absent", "bytes"])
async def test_search_binds_one_stdin_cursor_with_descriptor_metadata(
    input_kind,
):
    contents = b"hit\n"
    reads = []
    captured = []

    async def input_chunks():
        reads.append("read")
        yield contents

    stat = FileStat(
        name="source",
        type=FileType.FILE if input_kind == "file" else FileType.CHAR_DEVICE,
    )

    async def fstat():
        return stat

    source: ByteSource | None
    if input_kind == "file":
        source = SizedInput(input_chunks(), fstat, "/source")
    elif input_kind == "device":
        source = DeviceInput(fstat, "/source")
    elif input_kind == "absent":
        source = None
    else:
        source = contents

    delegated = []

    async def run_native(_name, paths, _texts, _flags, *, stdin=None, **_):
        delegated.extend(path.raw_path for path in paths)
        if is_stdin(paths[0]):
            if input_kind == "bytes":
                assert (await stdin_fstat(stdin)).type == FileType.FIFO
            else:
                assert stdin is source
                if stdin is not None:
                    assert await stdin_fstat(stdin) is stat
                    assert stdin_target(stdin) == "/source"
                else:
                    assert (
                        await stdin_fstat(stdin)
                    ).type == FileType.CHAR_DEVICE
            captured.append(await materialize(stdin))
        else:
            assert stdin is None
        return None, IOResult()

    out, result = await handle_cross_mount(
        "grep",
        [_path("-"), _path("/ram/log"), _path("-")],
        ["hit"],
        {},
        _dispatch,
        run_native,
        stdin=source,
    )
    assert await materialize(out) == b""
    assert result.exit_code == 0
    assert delegated == ["-", "/ram/log", "-"]
    expected = contents if input_kind in ("file", "bytes") else b""
    assert captured == [expected, b""]
    assert reads == (["read"] if input_kind == "file" else [])


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "strategy,runner",
    [
        (Strategy.RELAY, "run_relay"),
        (Strategy.STREAM, "run_stream"),
        (Strategy.FANOUT, "run_fanout"),
    ],
)
async def test_each_strategy_reaches_its_runner(monkeypatch, strategy, runner):
    mod = "mirage.commands.builtin.generic.crossmount.route"
    monkeypatch.setattr(f"{mod}.strategy_for", _pick(strategy))
    for name in ("run_relay", "run_stream", "run_fanout"):
        monkeypatch.setattr(f"{mod}.{name}", _runner(name))
    _, result = await handle_cross_mount(
        "sort", [_path("/a/x")], [], {}, _dispatch, _run_single
    )
    assert result.exit_code == 0
    assert CALLS == [(runner, "sort")]


def _broken(strategy_exc: Exception):
    def strategy_for(cmd_name: str) -> Strategy:
        raise strategy_exc

    return strategy_for


@pytest.mark.asyncio
async def test_a_filesystem_error_reports_in_the_commands_voice(monkeypatch):
    monkeypatch.setattr(
        "mirage.commands.builtin.generic.crossmount.route.strategy_for",
        _broken(FileNotFoundError("/a/x")),
    )
    _, result = await handle_cross_mount(
        "sort", [_path("/a/x")], [], {}, _dispatch, _run_single
    )
    # sort's own code for a failed read, not the catch-all 1: GNU sort
    # exits 2 whether the operand is missing or a directory.
    assert result.exit_code == 2
    assert b"sort" in result.stderr


@pytest.mark.asyncio
async def test_a_usage_error_is_the_commands_result(monkeypatch):
    # cmp's bad skip is refused in the relay; it is cmp's result, exit 2,
    # and not an exception that ends the rest of the line.
    monkeypatch.setattr(
        "mirage.commands.builtin.generic.crossmount.route.strategy_for",
        _broken(UsageError("cmp: invalid --ignore-initial value 'z'")),
    )
    _, result = await handle_cross_mount(
        "cmp", [_path("/a/x")], ["z"], {}, _dispatch, _run_single
    )
    assert (result.exit_code, result.stderr) == (
        2,
        b"cmp: invalid --ignore-initial value 'z'\n",
    )


def _run(ws, cmd):
    async def _inner():
        io = await ws.shell(cmd)
        return await io.stdout_str()

    return asyncio.run(_inner())


def _exit(ws, cmd):
    io = asyncio.run(ws.shell(cmd))
    return io.exit_code


def _make_s3_vfs(shared_objects):
    config = S3Config(
        bucket=BUCKET,
        region=REGION,
        aws_access_key_id="testing",
        aws_secret_access_key="testing",
    )
    return S3VFS(config)


def _make_vfs(ptype, tmp_path, idx, shared_s3_objects):
    if ptype == "ram":
        return RAMVFS(), None
    elif ptype == "disk":
        root = tmp_path / f"disk{idx}"
        root.mkdir()
        return DiskVFS(root=str(root)), root
    elif ptype == "s3":
        return _make_s3_vfs(shared_s3_objects), None
    raise ValueError(f"Unknown VFS type: {ptype}")


def _write_file(
    ptype, name, content, disk_root=None, s3_objects=None, mem_accessor=None
):
    path = "/" + name
    if ptype == "ram":
        parts = path.strip("/").split("/")
        for i in range(1, len(parts)):
            d = "/" + "/".join(parts[:i])
            if d not in mem_accessor.store.dirs:
                try:
                    asyncio.run(mkdir(mem_accessor, PathSpec.from_str_path(d)))
                except (FileExistsError, ValueError):
                    pass
        asyncio.run(
            mem_write(mem_accessor, PathSpec.from_str_path(path), content)
        )
    elif ptype == "disk":
        file_path = disk_root / name
        file_path.parent.mkdir(parents=True, exist_ok=True)
        file_path.write_bytes(content)
    elif ptype == "s3":
        s3_objects[name] = content


_PAIRS = [
    ("ram", "ram"),
    ("ram", "s3"),
    ("s3", "ram"),
    ("ram", "disk"),
    ("disk", "ram"),
]


class CrossMountEnv:
    def __init__(
        self,
        ws,
        p1_type,
        p2_type,
        p1_root,
        p2_root,
        shared_s3_objects,
        p1_accessor,
        p2_accessor,
    ):
        self.ws = ws
        self._types = (p1_type, p2_type)
        self._roots = (p1_root, p2_root)
        self._s3_objects = shared_s3_objects
        self._accessors = (p1_accessor, p2_accessor)

    def create_file(self, mount_idx, name, content):
        idx = mount_idx - 1
        ptype = self._types[idx]
        _write_file(
            ptype,
            name,
            content,
            disk_root=self._roots[idx],
            s3_objects=self._s3_objects,
            mem_accessor=self._accessors[idx],
        )

    def run(self, cmd):
        return _run(self.ws, cmd)

    def exit(self, cmd):
        return _exit(self.ws, cmd)


@pytest.fixture(params=_PAIRS, ids=[f"{a}->{b}" for a, b in _PAIRS])
def cross(request, tmp_path):
    p1_type, p2_type = request.param

    shared_s3_objects = {}

    p1, p1_root = _make_vfs(p1_type, tmp_path, 1, shared_s3_objects)
    p2, p2_root = _make_vfs(p2_type, tmp_path, 2, shared_s3_objects)

    ws = Workspace(
        {"/m1": (p1, MountMode.WRITE), "/m2": (p2, MountMode.WRITE)},
        mode=MountMode.WRITE,
    )
    ws.get_session(ws.default_session_id).cwd = "/m1"

    p1_acc = p1.accessor if hasattr(p1, "accessor") else None
    p2_acc = p2.accessor if hasattr(p2, "accessor") else None

    env = CrossMountEnv(
        ws,
        p1_type,
        p2_type,
        p1_root,
        p2_root,
        shared_s3_objects,
        p1_acc,
        p2_acc,
    )

    if p1_type == "s3" or p2_type == "s3":
        mock_session = MockAsyncSession(shared_s3_objects)
        stack = ExitStack()
        stack.enter_context(patch(S3_SESSION, return_value=mock_session))
        with stack:
            yield env
    else:
        yield env


def test_cp_cross(cross):
    cross.create_file(1, "f.txt", b"hello\n")
    cross.run("cp /m1/f.txt /m2/copy.txt")
    assert cross.run("cat /m2/copy.txt") == "hello\n"


def test_mv_cross(cross):
    cross.create_file(1, "f.txt", b"hello\n")
    cross.run("mv /m1/f.txt /m2/moved.txt")
    assert cross.run("cat /m2/moved.txt") == "hello\n"
    assert cross.exit("cat /m1/f.txt") != 0


def test_diff_cross(cross):
    cross.create_file(1, "a.txt", b"hello\n")
    cross.create_file(2, "b.txt", b"world\n")
    result = cross.run("diff /m1/a.txt /m2/b.txt")
    assert "hello" in result or "world" in result


def test_diff_identical_cross(cross):
    cross.create_file(1, "a.txt", b"same\n")
    cross.run("cp /m1/a.txt /m2/b.txt")
    assert cross.run("diff /m1/a.txt /m2/b.txt") == ""


def test_cat_multi_cross(cross):
    cross.create_file(1, "a.txt", b"aaa\n")
    cross.create_file(2, "b.txt", b"bbb\n")
    assert cross.run("cat /m1/a.txt /m2/b.txt") == "aaa\nbbb\n"


def test_head_cross(cross):
    cross.create_file(1, "a.txt", b"aaa\n")
    cross.create_file(2, "b.txt", b"bbb\n")
    result = cross.run("head -n 1 /m1/a.txt /m2/b.txt")
    assert "==> /m1/a.txt <==" in result
    assert "==> /m2/b.txt <==" in result


def test_grep_cross(cross):
    cross.create_file(1, "a.txt", b"hello world\n")
    cross.create_file(2, "b.txt", b"foo bar\n")
    result = cross.run("grep hello /m1/a.txt /m2/b.txt")
    assert "/m1/a.txt:" in result


def test_wc_cross(cross):
    cross.create_file(1, "a.txt", b"one\ntwo\n")
    cross.create_file(2, "b.txt", b"three\n")
    result = cross.run("wc -l /m1/a.txt /m2/b.txt")
    assert "/m1/a.txt" in result
    assert "/m2/b.txt" in result


def test_redirect_cross(cross):
    cross.create_file(1, "f.txt", b"hello\n")
    cross.run("cat /m1/f.txt > /m2/out.txt")
    assert cross.run("cat /m2/out.txt") == "hello\n"


def test_pipe_cross(cross):
    cross.create_file(1, "f.txt", b"hello\nworld\n")
    result = cross.run("cat /m1/f.txt | grep hello")
    assert "hello" in result


def test_cross_vfs_md5_fans_out(cross):
    cross.create_file(1, "a.txt", b"hello\n")
    cross.create_file(2, "b.txt", b"world\n")
    single = cross.run("md5 /m1/a.txt") + cross.run("md5 /m2/b.txt")
    assert cross.run("md5 /m1/a.txt /m2/b.txt") == single


def test_cross_vfs_du_fans_out(cross):
    cross.create_file(1, "a.txt", b"hello\n")
    cross.create_file(2, "b.txt", b"world!!\n")
    out = cross.run("du -b -c /m1/a.txt /m2/b.txt")
    assert "6\t/m1/a.txt" in out
    assert "8\t/m2/b.txt" in out
    assert "14\ttotal" in out


def test_cross_vfs_file_fans_out(cross):
    cross.create_file(1, "a.txt", b"hello\n")
    cross.create_file(2, "b.txt", b"world\n")
    out = cross.run("file /m1/a.txt /m2/b.txt")
    assert "/m1/a.txt:" in out
    assert "/m2/b.txt:" in out


GNU_ROUTE_ACROSS = [
    (
        "printf 'a\\n' > a; "
        "printf 'b\\n' > m/b; "
        "tar -cf m/t.tar a; "
        "tar -tf m/t.tar",
        "a\n",
        "",
        0,
    ),
    (
        "printf 'a\\n' > a; "
        "printf 'b\\n' > m/b; "
        "tar -cf t.tar a m/b; "
        "tar -tf t.tar",
        "a\nm/b\n",
        "",
        0,
    ),
    (
        "printf 'a\\n' > a; tar -cf t.tar a; tar -xf t.tar -C m; cat m/a",
        "a\n",
        "",
        0,
    ),
    (
        "printf 'a\\n' > a; tar -cf t.tar a; tar -xvf t.tar -C m; ls m",
        "a\na\n",
        "",
        0,
    ),
    (
        "mkdir d; printf 'a\\n' > d/f; tar -czf m/t.tgz d; tar -tzf m/t.tgz",
        "d/\nd/f\n",
        "",
        0,
    ),
    (
        "printf 'a\\n' > a; printf 'b\\n' > m/b; tar -cf - a m/b | tar -tf -",
        "a\nm/b\n",
        "",
        0,
    ),
    (
        "printf 'a\\n' > a; "
        "printf 'b\\n' > m/b; "
        "zip -q m/z.zip a; "
        "unzip -l m/z.zip | tail -1",
        "        2                     1 file\n",
        "",
        0,
    ),
    (
        "printf 'a\\n' > a; zip -q z.zip a; unzip -q z.zip -d m; cat m/a",
        "a\n",
        "",
        0,
    ),
    (
        "printf 'a\\n' > a; zip -q z.zip a; unzip z.zip -d m",
        "Archive:  z.zip\n extracting: m/a                     \n",
        "",
        0,
    ),
    (
        "mkdir d; "
        "printf 'a\\n' > d/f; "
        "zip -qr m/z.zip d; "
        "unzip -l m/z.zip | tail -1",
        "        2                     2 files\n",
        "",
        0,
    ),
    (
        "printf 'a\\n' > a; "
        "printf 'bb\\n' > m/b; "
        "du -a --apparent-size -b . | sort -k2",
        "5\t.\n2\t./a\n3\t./m\n3\t./m/b\n",
        "",
        0,
    ),
    (
        "printf 'a\\n' > a; printf 'bb\\n' > m/b; du -s --apparent-size -b m",
        "3\tm\n",
        "",
        0,
    ),
    (
        "printf 'a\\n' > a; printf 'bb\\n' > m/b; du -b a m/b",
        "2\ta\n3\tm/b\n",
        "",
        0,
    ),
    (
        "printf 'a\\n' > a; "
        "mkdir m/d; "
        "printf 'bb\\n' > m/d/b; "
        "du -ab m | sort -k2",
        "3\tm\n3\tm/d\n3\tm/d/b\n",
        "",
        0,
    ),
    (
        "printf 'a\\n' > a; printf 'bb\\n' > m/b; du -cb a m/b",
        "2\ta\n3\tm/b\n5\ttotal\n",
        "",
        0,
    ),
    (
        "printf 'a\\n' > a; printf 'bb\\n' > m/b; find . -type f | sort",
        "./a\n./m/b\n",
        "",
        0,
    ),
    (
        "printf 'a\\n' > a; printf 'bb\\n' > m/b; find . -name b",
        "./m/b\n",
        "",
        0,
    ),
    (
        "printf 'a\\n' > a; "
        "printf 'bb\\n' > m/b; "
        "find . -size -2c -type f | sort",
        "",
        "",
        0,
    ),
    (
        "printf 'a\\n' > a; printf 'bb\\n' > m/b; find m a -type f",
        "m/b\na\n",
        "",
        0,
    ),
    (
        "printf 'a\\n' > a; printf 'bb\\n' > m/b; find . -maxdepth 1 | sort",
        ".\n./a\n./m\n",
        "",
        0,
    ),
    (
        "printf 'a\\n' > a; "
        "mkdir m/d; "
        "printf 'bb\\n' > m/d/b; "
        "find . -mindepth 2 | sort",
        "./m/d\n./m/d/b\n",
        "",
        0,
    ),
    (
        "printf 'a\\n' > a; "
        "printf 'bb\\n' > m/b; "
        "find . -type f -exec cat {} \\; "
        "| sort",
        "a\nbb\n",
        "",
        0,
    ),
    (
        "printf 'a\\n' > a; printf 'bb\\n' > m/b; find . -empty | sort",
        "",
        "",
        0,
    ),
    (
        "printf 'a\\n' > a; printf 'bb\\n' > m/b; find . -path './m/*' | sort",
        "./m/b\n",
        "",
        0,
    ),
    (
        "printf 'a\\n' > a; "
        "printf 'bb\\n' > m/b; "
        "find . -type f -printf '%s %p\\n' | sort",
        "2 ./a\n3 ./m/b\n",
        "",
        0,
    ),
    (
        "printf 'a\\n' > a; printf 'bb\\n' > m/b; find . -type d | sort",
        ".\n./m\n",
        "",
        0,
    ),
    (
        "printf 'a\\n' > a; "
        "printf 'bb\\n' > m/b; "
        "find . -type f -delete; "
        "find . | sort",
        ".\n./m\n",
        "",
        0,
    ),
    (
        "printf 'a\\n' > a; printf 'bb\\n' > m/b; ls -R",
        ".:\na\nm\n\n./m:\nb\n",
        "",
        0,
    ),
    (
        "printf 'a\\n' > a; printf 'bb\\n' > m/b; ls a m",
        "a\n\nm:\nb\n",
        "",
        0,
    ),
    (
        "printf 'a\\n' > a; printf 'bb\\n' > m/b; ls -d a m m/b",
        "a\nm\nm/b\n",
        "",
        0,
    ),
    (
        "printf 'a\\n' > a; printf 'bb\\n' > m/b; wc a m/b",
        "1 1 2 a\n1 1 3 m/b\n2 2 5 total\n",
        "",
        0,
    ),
    (
        "printf 'a\\n' > a; printf 'bb\\n' > m/b; wc -l a m/b",
        "1 a\n1 m/b\n2 total\n",
        "",
        0,
    ),
    (
        "printf 'a\\n' > a; printf 'bb\\n' > m/b; cat a m/b",
        "a\nbb\n",
        "",
        0,
    ),
    (
        "printf 'a\\n' > a; printf 'bb\\n' > m/b; head -n1 a m/b",
        "==> a <==\na\n\n==> m/b <==\nbb\n",
        "",
        0,
    ),
    (
        "printf 'a\\n' > a; printf 'bb\\n' > m/b; tail -n1 a m/b",
        "==> a <==\na\n\n==> m/b <==\nbb\n",
        "",
        0,
    ),
    (
        "printf 'a\\nb\\n' > a; "
        "printf 'a\\nc\\n' > m/b; "
        "diff a m/b; "
        "echo rc=$?",
        "2c2\n< b\n---\n> c\nrc=1\n",
        "",
        0,
    ),
    (
        "printf 'a\\nb\\n' > a; "
        "printf 'a\\nc\\n' > m/b; "
        "diff -u a m/b | tail -n +3",
        "@@ -1,2 +1,2 @@\n a\n-b\n+c\n",
        "",
        0,
    ),
    (
        "printf 'a\\nb\\n' > a; "
        "printf 'a\\nb\\n' > m/b; "
        "diff a m/b; "
        "echo rc=$?",
        "rc=0\n",
        "",
        0,
    ),
    (
        "mkdir d m/d; "
        "printf 'a\\n' > d/f; "
        "printf 'b\\n' > m/d/f; "
        "diff -r d m/d; "
        "echo rc=$?",
        "diff -r d/f m/d/f\n1c1\n< a\n---\n> b\nrc=1\n",
        "",
        0,
    ),
    (
        "mkdir d m/d; "
        "printf 'a\\n' > d/f; "
        "printf 'a\\n' > d/g; "
        "printf 'a\\n' > m/d/f; "
        "diff -r d m/d; "
        "echo rc=$?",
        "Only in d: g\nrc=1\n",
        "",
        0,
    ),
    (
        "printf 'abc\\n' > a; printf 'abd\\n' > m/b; cmp a m/b; echo rc=$?",
        "a m/b differ: char 3, line 1\nrc=1\n",
        "",
        0,
    ),
    (
        "printf 'abc\\n' > a; printf 'abc\\n' > m/b; cmp a m/b; echo rc=$?",
        "rc=0\n",
        "",
        0,
    ),
    (
        "printf 'abc\\n' > a; printf 'abd\\n' > m/b; cmp -l a m/b; echo rc=$?",
        "3 143 144\nrc=1\n",
        "",
        0,
    ),
    (
        "printf 'x\\n' | tee a m/b; cat a m/b",
        "x\nx\nx\n",
        "",
        0,
    ),
    (
        "printf 'x\\n' | tee -a a m/b > /dev/null; "
        "printf 'y\\n' | tee -a a m/b > /dev/null; "
        "cat a m/b",
        "x\ny\nx\ny\n",
        "",
        0,
    ),
    (
        "printf 'x\\n' | tee a m/nope/b; echo rc=$?",
        "x\nrc=1\n",
        "tee: m/nope/b: No such file or directory\n",
        0,
    ),
    (
        "printf 'a\\n' > m/b; sed -i 's/a/z/' m/b; cat m/b",
        "z\n",
        "",
        0,
    ),
    (
        "printf 'a\\n' > a; "
        "printf 'a\\n' > m/b; "
        "sed -i 's/a/z/' a m/b; "
        "cat a m/b",
        "z\nz\n",
        "",
        0,
    ),
    (
        "printf 'a\\n' > a; "
        "printf 'a\\n' > m/b; "
        "sed -i.bak 's/a/z/' m/b; "
        "cat m/b m/b.bak",
        "z\na\n",
        "",
        0,
    ),
    (
        "printf 'a\\n' > a; printf 'b\\n' > m/b; sed 's/^/x/' a m/b",
        "xa\nxb\n",
        "",
        0,
    ),
    (
        "printf 'b\\na\\n' > a; printf 'c\\n' > m/b; sort a m/b",
        "a\nb\nc\n",
        "",
        0,
    ),
    (
        "printf 'b\\na\\n' > a; sort a -o m/s; cat m/s",
        "a\nb\n",
        "",
        0,
    ),
    (
        "printf 'a\\n' > a; "
        "printf 'b\\n' > m/b; "
        "awk '{print FILENAME\": \"$0}' a m/b",
        "a: a\nm/b: b\n",
        "",
        0,
    ),
    (
        "printf 'a\\n' > a; printf 'b\\n' > m/b; paste a m/b",
        "a\tb\n",
        "",
        0,
    ),
    (
        "printf 'a\\nb\\n' > a; printf 'b\\nc\\n' > m/b; comm a m/b",
        "a\n\t\tb\n\tc\n",
        "",
        0,
    ),
    (
        "printf '1 a\\n' > a; printf '1 b\\n' > m/b; join a m/b",
        "1 a b\n",
        "",
        0,
    ),
    (
        "printf 'a\\n' > a; printf 'b\\n' > m/b; md5sum a m/b",
        "60b725f10c9c85c70d97880dfe8191b3  a\n"
        "3b5d5c3712955042212316173ccf37be  m/b\n",
        "",
        0,
    ),
    (
        "printf 'a\\n' > a; "
        "printf 'b\\n' > m/b; "
        "md5sum a m/b > m/sums; "
        "md5sum -c m/sums",
        "a: OK\nm/b: OK\n",
        "",
        0,
    ),
    (
        "printf 'a\\n' > a; printf 'b\\n' > m/b; stat -c '%n %s' a m/b",
        "a 2\nm/b 2\n",
        "",
        0,
    ),
    (
        "printf 'a\\n' > a; printf 'b\\n' > m/b; cut -c1 a m/b",
        "a\nb\n",
        "",
        0,
    ),
    (
        "printf 'a\\n' > a; printf 'b\\n' > m/b; nl a m/b",
        "     1\ta\n     2\tb\n",
        "",
        0,
    ),
    (
        "printf 'a\\n' > a; printf 'b\\n' > m/b; uniq a m/c; cat m/c",
        "a\n",
        "",
        0,
    ),
    (
        "printf 'a\\n' > a; gzip -c a > m/a.gz; gunzip -c m/a.gz",
        "a\n",
        "",
        0,
    ),
    (
        "printf 'a\\n' > m/a; gzip m/a; ls m; gunzip m/a.gz; cat m/a",
        "a.gz\na\n",
        "",
        0,
    ),
    (
        "printf 'a\\n' > a; printf 'b\\n' > m/b; grep -c '' a m/b",
        "a:1\nm/b:1\n",
        "",
        0,
    ),
    (
        "printf 'a\\n' > a; printf 'b\\n' > m/b; xxd a m/x; cat m/x",
        "00000000: 610a                                     a.\n",
        "",
        0,
    ),
    (
        "printf 'a\\n' > a; ln -s ../a m/l; cat m/l",
        "a\n",
        "",
        0,
    ),
    (
        "printf 'a\\n' > a; ln -s /data/a m/l; readlink m/l; cat m/l",
        "/data/a\na\n",
        "",
        0,
    ),
    (
        "printf 'a\\n' > m/b; ln -s m/b l; cat l; rm l; ls m",
        "a\nb\n",
        "",
        0,
    ),
    (
        "printf 'a\\n' > a; printf 'b\\n' > m/b; rm a m/b; ls; ls m",
        "m\n",
        "",
        0,
    ),
    (
        "mkdir m/d; printf 'b\\n' > m/d/b; rm -r m/d; ls m",
        "",
        "",
        0,
    ),
    (
        "printf 'a\\n' > a; "
        "printf 'b\\n' > m/b; "
        "truncate -s 0 a m/b; "
        "wc -c a m/b",
        "0 a\n0 m/b\n0 total\n",
        "",
        0,
    ),
    (
        "printf 'a\\n' > a; touch -r a m/b; ls m",
        "b\n",
        "",
        0,
    ),
    (
        "printf 'a\\n' > a; printf 'b\\n' > m/b; realpath a m/b",
        "/data/a\n/data/m/b\n",
        "",
        0,
    ),
    (
        "printf 'a\\n' > a; printf 'b\\n' > m/b; base64 m/b",
        "Ygo=\n",
        "",
        0,
    ),
    (
        "printf 'a\\n' > a; printf 'b\\n' > m/b; tree --noreport .",
        ".\n|-- a\n`-- m\n    `-- b\n",
        "",
        0,
    ),
    (
        "printf a > a; printf bb > m/b; du -abx . | sort -k2",
        "1\t.\n1\t./a\n",
        "",
        0,
    ),
    (
        "printf a > a; printf bb > m/b; du -sbx .",
        "1\t.\n",
        "",
        0,
    ),
    (
        "printf a > a; printf bb > m/b; find . -xdev | sort",
        ".\n./a\n./m\n",
        "",
        0,
    ),
    (
        "printf a > a; printf bb > m/b; find . -mount -type f | sort",
        "./a\n",
        "",
        0,
    ),
    (
        "printf a > a; printf bb > m/b; find m -xdev | sort",
        "m\nm/b\n",
        "",
        0,
    ),
    (
        "printf a > a; printf bb > m/b; ls -R",
        ".:\na\nm\n\n./m:\nb\n",
        "",
        0,
    ),
]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("line", "stdout", "stderr", "status"), GNU_ROUTE_ACROSS
)
async def test_route_across_mounts_answers_as_gnu_coreutils(
    line, stdout, stderr, status
):
    # Outputs from coreutils 9.7, tar, diffutils, sed, zip, unzip and tree
    # (debian:stable-slim), each line in a fresh directory holding a
    # directory m, which mirage mounts on its own: GNU answers the same
    # across devices, but for hard links and renames.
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
