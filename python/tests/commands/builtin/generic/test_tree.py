from types import SimpleNamespace

import pytest

from mirage import RAMVFS, MountMode, Workspace
from mirage.commands.builtin.generic.tree import (
    _HELD_LINES,
    TreeFlags,
    _segments_match,
    parse_flags,
    tree,
)
from mirage.commands.spec import SPECS
from mirage.io.stream import close_quietly
from mirage.io.types import IOResult, materialize
from mirage.types import ContentType, FileStat, FileType, PathSpec
from mirage.workspace.executor.command.flags import (
    parse_flags as parse_line_flags,
)
from tests.fixtures.fault_ram import FaultRAM


async def _tree(*args, **kwargs):
    output, io = await tree(*args, **kwargs)
    return await materialize(output), io


def _spec(path: str) -> PathSpec:
    return PathSpec(virtual=path, directory=path, vfs_path=path.strip("/"))


def _file(name: str, size: int = 0) -> FileStat:
    return FileStat(
        name=name, size=size, type=FileType.FILE, content=ContentType.TEXT
    )


def _dir(name: str) -> FileStat:
    return FileStat(name=name, size=None, type=FileType.DIRECTORY)


def _make_backend(tree_map: dict[str, FileStat]):
    async def stat(p: PathSpec, index=None) -> FileStat:
        if p.virtual not in tree_map:
            raise FileNotFoundError(p.virtual)
        return tree_map[p.virtual]

    async def readdir(p: PathSpec, _index=None) -> list[str]:
        if p.virtual not in tree_map:
            raise FileNotFoundError(p.virtual)
        if tree_map[p.virtual].type != FileType.DIRECTORY:
            raise ValueError(f"not a directory: {p.virtual}")
        prefix = p.virtual.rstrip("/") + "/"
        children: list[str] = []
        for key in tree_map:
            if key == p.virtual:
                continue
            if key.startswith(prefix):
                remainder = key[len(prefix) :]
                if "/" not in remainder:
                    children.append(key)
        return sorted(children)

    return readdir, stat


@pytest.mark.asyncio
async def test_tree_hides_dotfiles_by_default():
    tree_map = {
        "/r": _dir("r"),
        "/r/.hidden": _file(".hidden"),
        "/r/visible.txt": _file("visible.txt"),
    }
    readdir, stat = _make_backend(tree_map)
    output, _ = await _tree([_spec("/r")], readdir=readdir, stat=stat)
    decoded = output.decode()
    assert ".hidden" not in decoded
    assert "visible.txt" in decoded


@pytest.mark.asyncio
async def test_tree_empty_dir_reports_zero_counts():
    tree_map = {"/r": _dir("r")}
    readdir, stat = _make_backend(tree_map)
    output, io = await _tree([_spec("/r")], readdir=readdir, stat=stat)
    assert output.decode().splitlines() == ["/r", "", "0 directories, 0 files"]
    assert io.exit_code == 0


@pytest.mark.asyncio
async def test_tree_not_a_directory_matches_the_missing_path_shape():
    """GNU `tree /a.txt/x` prints the same `[error opening dir]` body and
    exits 2 as `tree /nope`; ENOTDIR must not escape the walk.
    """

    async def readdir(p: PathSpec, _index=None) -> list[str]:
        raise NotADirectoryError(p.virtual)

    async def stat(p: PathSpec, index=None) -> FileStat:
        raise NotADirectoryError(p.virtual)

    output, io = await _tree([_spec("/a.txt/x")], readdir=readdir, stat=stat)
    lines = output.decode().splitlines()
    assert lines == [
        "/a.txt/x  [error opening dir]",
        "",
        "0 directories, 0 files",
    ]
    assert io.exit_code == 2


@pytest.mark.asyncio
async def test_tree_root_whose_entries_all_fail_to_stat_is_drawn_plainly():
    """tree 2.2.1 on a readable directory without search permission
    lists its names, stats none, and draws the root plainly with exit 0;
    only a root it cannot open is marked.
    """

    async def readdir(p: PathSpec, _index=None) -> list[str]:
        return ["/r/x", "/r/y"]

    async def stat(p: PathSpec, index=None) -> FileStat:
        raise PermissionError(p.virtual)

    output, io = await _tree([_spec("/r")], readdir=readdir, stat=stat)
    assert output.decode().splitlines() == ["/r", "", "0 directories, 0 files"]
    assert io.exit_code == 0


def _dispatch_pair(parent: dict, child: dict, root: str):
    """The dispatcher's view: each path answered by its OWNING mount.

    A key the parent holds under the mount root is shadowed and cannot be
    reached through it, which is the whole point of crossing.
    """
    parent_readdir, _ = _make_backend(parent)
    child_readdir, _ = _make_backend(child)

    def owner(virtual: str) -> tuple[dict, object]:
        under = virtual == root or virtual.startswith(root + "/")
        return (child, child_readdir) if under else (parent, parent_readdir)

    async def readdir_path(virtual: str) -> list[str]:
        _, readdir = owner(virtual)
        return await readdir(_spec(virtual))

    async def stat_path(path: str | PathSpec):
        virtual = path.virtual if isinstance(path, PathSpec) else path
        rows, _ = owner(virtual)
        return rows.get(virtual)

    return readdir_path, stat_path


def _under(roots: list[str], path: str) -> list[str]:
    return [
        r
        for r in roots
        if r.startswith(path.rstrip("/") + "/") and r != path.rstrip("/")
    ]


def _mounts_view(roots: list[str]):
    return SimpleNamespace(
        descendants=lambda path: _under(roots, path),
        visible_descendants=lambda path: _under(roots, path),
        is_root=lambda path: path.rstrip("/") in roots,
        root_of=lambda path: "/",
        landing=None,
        walk_limit=lambda path: -1,
    )


@pytest.mark.asyncio
async def test_tree_crosses_into_a_nested_mount():
    """Real ``tree`` draws the mounted filesystem's entries under the mount
    point, never the ones it covers, and counts the whole thing once
    (pinned on tree 2.2.1 over a tmpfs at the same spot). Concatenating a
    per-mount run cannot do that: it would print two roots and two
    summaries.
    """
    parent = {
        "/base": _dir("base"),
        "/base/top.txt": _file("top.txt"),
        "/base/inner": _dir("inner"),
        "/base/inner/leftover.txt": _file("leftover.txt"),
    }
    child = {
        "/base/inner": _dir("inner"),
        "/base/inner/real.txt": _file("real.txt"),
        "/base/inner/deep": _dir("deep"),
        "/base/inner/deep/d.txt": _file("d.txt"),
    }
    readdir, stat = _make_backend(parent)
    readdir_path, stat_path = _dispatch_pair(parent, child, "/base/inner")
    output, io = await _tree(
        [_spec("/base")],
        readdir=readdir,
        stat=stat,
        mounts=_mounts_view(["/base/inner"]),
        readdir_path=readdir_path,
        stat_path=stat_path,
    )
    assert output.decode().splitlines() == [
        "/base",
        "|-- inner",
        "|   |-- deep",
        "|   |   `-- d.txt",
        "|   `-- real.txt",
        "`-- top.txt",
        "",
        "3 directories, 3 files",
    ]
    assert io.exit_code == 0


async def _nothing_there(path):
    return None


@pytest.mark.asyncio
@pytest.mark.parametrize("known", [True, False])
async def test_tree_prints_a_mount_roots_own_details(known):
    parent = {"/base": _dir("base"), "/base/inner": _dir("inner")}
    child = {"/base/inner": _dir("inner")}
    child["/base/inner"] = FileStat(
        name="",
        type=FileType.DIRECTORY,
        mode=0o40700,
        modified="2001-02-03T04:05:06Z",
    )
    readdir, stat = _make_backend(parent)
    readdir_path, stat_path = _dispatch_pair(parent, child, "/base/inner")

    async def without_root(path):
        virtual = path.virtual if isinstance(path, PathSpec) else path
        return None if virtual == "/base/inner" else await stat_path(path)

    output, _ = await _tree(
        [_spec("/base")],
        flags=TreeFlags(perms=True, no_report=True),
        readdir=readdir,
        stat=stat,
        mounts=_mounts_view(["/base/inner"]),
        readdir_path=readdir_path,
        stat_path=stat_path if known else without_root,
    )
    row = output.decode().splitlines()[-1]
    assert row.endswith("inner")
    assert ("drwx------" in row) is known


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "flags,asked",
    [
        (TreeFlags(), []),
        (TreeFlags(sizes=True), []),
        (TreeFlags(show_hidden=True), ["/base/.log"]),
        (TreeFlags(show_hidden=True, ignore_pattern=".l*"), []),
        (TreeFlags(perms=True), ["/base/inner"]),
        (TreeFlags(dates=True), ["/base/inner"]),
        (TreeFlags(owner=True), ["/base/inner"]),
        (TreeFlags(group=True), ["/base/inner"]),
        (TreeFlags(sort="mtime"), ["/base/inner"]),
        (TreeFlags(sort="ctime"), ["/base/inner"]),
    ],
)
async def test_tree_asks_a_mount_for_its_root_where_the_line_needs_it(
    flags, asked
):
    rows = {
        "/base": _dir("base"),
        "/base/.log": _file(".log"),
        "/base/inner": _dir("inner"),
    }
    readdir, stat = _make_backend({"/base": rows["/base"]})
    roots = ["/base/.log", "/base/inner"]
    seen: list[str] = []

    async def readdir_path(virtual: str) -> list[str]:
        return []

    async def stat_path(path: str | PathSpec) -> FileStat | None:
        virtual = path.virtual if isinstance(path, PathSpec) else path
        if virtual in roots:
            seen.append(virtual)
        return rows.get(virtual)

    output, _ = await _tree(
        [_spec("/base")],
        flags=flags,
        readdir=readdir,
        stat=stat,
        mounts=_mounts_view(roots),
        readdir_path=readdir_path,
        stat_path=stat_path,
    )
    assert seen == asked
    if asked == ["/base/.log"]:
        assert output.decode().splitlines() == [
            "/base",
            "|-- .log",
            "`-- inner",
            "",
            "2 directories, 1 file",
        ]


@pytest.mark.asyncio
async def test_tree_counts_no_bytes_for_a_missing_path():
    readdir, stat = _make_backend({})
    output, io = await _tree(
        [_spec("/gone")],
        flags=TreeFlags(du=True),
        readdir=readdir,
        stat=stat,
        stat_path=_nothing_there,
    )
    assert output.decode().splitlines()[-1].split()[0] == "0"
    assert io.exit_code == 2


@pytest.mark.asyncio
async def test_tree_json_writes_a_name_it_cannot_decode_as_its_bytes():
    name = "bad\udcff"
    readdir, stat = _make_backend({"/r": _dir("r"), f"/r/{name}": _file(name)})
    output, _ = await _tree(
        [_spec("/r")],
        flags=TreeFlags(json=True, no_report=True),
        readdir=readdir,
        stat=stat,
    )
    assert b'"name":"bad\xff"' in output


_SIZED = {
    "/r": _dir("r"),
    "/r/a.txt": _file("a.txt", 6),
    "/r/b": _dir("b"),
    "/r/b/z10": _file("z10", 6),
    "/r/b/z9": _file("z9", 1),
    "/r/empty": _dir("empty"),
    "/r/.gitignore": _file(".gitignore", 6),
    "/r/x.log": _file("x.log", 3),
}


async def _read_gitignore(path: PathSpec):
    assert path.virtual == "/r/.gitignore"
    yield b"*.log\n"


@pytest.mark.parametrize(
    "flags,expected",
    [
        (
            TreeFlags(du=True, sizes=True),
            "[      12304]  /r\n|-- [          6]  a.txt\n"
            "|-- [       4103]  b\n|   |-- [          6]  z10\n"
            "|   `-- [          1]  z9\n|-- [       4096]  empty\n"
            "`-- [          3]  x.log\n\n"
            "       12304 bytes used in 3 directories, 4 files\n",
        ),
        (
            TreeFlags(
                gitignore=True, prune=True, dirs_first=True, sort="size"
            ),
            "/r\n|-- b\n|   |-- z10\n|   `-- z9\n`-- a.txt\n\n"
            "2 directories, 3 files\n",
        ),
        (
            TreeFlags(json=True, full_path=True, file_limit=1),
            '[\n  {"type":"directory","name":"/r","contents":[{"error": '
            '"4 entries exceeds filelimit, not opening dir"}\n  ]}\n,\n'
            '  {"type":"report","directories":1,"files":0}\n]\n',
        ),
        (
            TreeFlags(json=True, no_indent=True, no_report=True, max_depth=1),
            '[{"type":"directory","name":"/r","contents":[{"type":"file",'
            '"name":"a.txt"},{"type":"directory","name":"b"},{"type":'
            '"directory","name":"empty"},{"type":"file","name":"x.log"}]}]\n',
        ),
    ],
)
@pytest.mark.asyncio
async def test_tree_lays_out_sizes_orders_and_json(
    flags: TreeFlags, expected: str
):
    readdir, stat = _make_backend(_SIZED)
    output, io = await _tree(
        [_spec("/r")],
        readdir=readdir,
        stat=stat,
        flags=flags,
        read=_read_gitignore,
    )
    assert (output.decode(), io.exit_code) == (expected, 0)


def _line_flags(argv: list[str]) -> TreeFlags | IOResult:
    parsed = parse_line_flags(argv, SPECS["tree"], "tree", "/")
    return parse_flags(parsed.flag_kwargs)


@pytest.mark.asyncio
async def test_tree_sorts_by_status_change_where_a_backend_keeps_one():
    tree_map = {
        "/r": _dir("r"),
        "/r/a": FileStat(
            name="a",
            size=0,
            type=FileType.FILE,
            modified="2001-01-01T00:00:00Z",
            ctime="2003-01-01T00:00:00Z",
        ),
        "/r/b": FileStat(
            name="b",
            size=0,
            type=FileType.FILE,
            modified="2002-01-01T00:00:00Z",
        ),
    }
    readdir, stat = _make_backend(tree_map)
    orders = {}
    for sort in ("mtime", "ctime"):
        output, _ = await _tree(
            [_spec("/r")],
            flags=TreeFlags(sort=sort, no_report=True),
            readdir=readdir,
            stat=stat,
        )
        orders[sort] = output.decode().split()[-1]
    assert orders == {"mtime": "b", "ctime": "a"}


@pytest.mark.parametrize(
    "path,pattern,hit",
    [
        ("a/b", "a/b", True),
        ("a/b", "a/c", False),
        ("a", "a/**", False),
        ("a/b/c", "a/**", True),
        ("a/b/c", "**/c", True),
        ("c", "**/c", True),
        ("a/x/b/y/c", "a/**/b/**/c", True),
        ("a/b", "a/**/b/**/c", False),
        ("b/a", "a/**/b", False),
        ("a/b/x", "**/b", False),
        ("a/b", "**", True),
    ],
)
def test_ignore_paths_fit_their_patterns(path, pattern, hit):
    assert _segments_match(path.split("/"), pattern.split("/")) is hit


def test_many_globstars_over_a_deep_path_end():
    parts = ["a"] * 200
    pattern = ["**"] * 200 + ["absent"]
    assert not _segments_match(parts, pattern)


@pytest.mark.parametrize(
    "argv,sort,limit",
    [
        ([], "name", None),
        (["-t", "--sort=size"], "size", None),
        (["--sort=size", "-U"], "none", None),
        (["-v", "--filelimit", "3"], "version", 3),
        (["--filelimit=0"], "name", None),
    ],
)
def test_tree_order_is_the_last_one_typed(
    argv: list[str], sort: str, limit: int | None
):
    parsed = _line_flags(argv)
    assert isinstance(parsed, TreeFlags)
    assert (parsed.sort, parsed.file_limit) == (sort, limit)


def test_tree_names_the_orders_when_one_is_unknown():
    parsed = _line_flags(["--sort=n"])
    assert isinstance(parsed, IOResult)
    assert (parsed.exit_code, parsed.stdout, parsed.stderr) == (
        1,
        b"name,version,size,mtime,ctime,none\n",
        b"tree: Sort type 'n' not valid, should be one of: ",
    )


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "flags,opened",
    [
        (TreeFlags(), ["/r"]),
        (TreeFlags(json=True), ["/r", "/r/a", "/r/b"]),
    ],
)
async def test_tree_reads_no_further_than_its_reader_when_it_can(
    flags, opened
):
    tree_map = {
        "/r": _dir("r"),
        "/r/a": _dir("a"),
        "/r/a/x": _file("x"),
        "/r/b": _dir("b"),
    }
    readdir, stat = _make_backend(tree_map)
    seen: list[str] = []

    async def noting(p: PathSpec) -> list[str]:
        seen.append(p.virtual)
        return await readdir(p)

    output, _ = await tree(
        [_spec("/r")], readdir=noting, stat=stat, flags=flags
    )
    await anext(output)
    await close_quietly(output)
    assert seen == opened


@pytest.mark.asyncio
async def test_tree_writes_a_flat_directory_a_bounded_run_at_a_time():
    names = {f"/r/{n:04}": _file(f"{n:04}") for n in range(3000)}
    readdir, stat = _make_backend({"/r": _dir("r"), **names})
    output, _ = await tree([_spec("/r")], readdir=readdir, stat=stat)
    first = await anext(output)
    await close_quietly(output)
    assert first.count(b"\n") == _HELD_LINES


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "line,stdout",
    [
        (
            "touch /d/a; tree -u -g --noreport /d",
            "[root     root    ]  /d\n`-- [root     root    ]  a\n",
        ),
        (
            "touch /d/a; tree --inodes --noreport /d",
            "[      ?]  /d\n`-- [      ?]  a\n",
        ),
        (
            "touch /d/a; tree -J -u -g --noreport /d",
            '[\n  {"type":"directory","name":"/d","user":"root","group":"root",'
            '"contents":[\n    {"type":"file","name":"a","user":"root",'
            '"group":"root"}\n  ]}\n\n]\n',
        ),
        (
            "truncate -s 9947 /d/a; tree --si --noreport -L 1 /d | tail -n 1",
            "`-- [9.9k]  a\n",
        ),
        (
            "truncate -s 9948 /d/a; tree --si --noreport -L 1 /d | tail -n 1",
            "`-- [ 10k]  a\n",
        ),
        (
            "truncate -s 10500 /d/a; tree --si --noreport -L 1 /d | tail -n 1",
            "`-- [ 10k]  a\n",
        ),
        (
            "truncate -s 1250 /d/a; tree --si --noreport -L 1 /d | tail -n 1",
            "`-- [1.2k]  a\n",
        ),
        (
            "truncate -s 999500 /d/a; tree --si --noreport -L 1 /d | "
            "tail -n 1",
            "`-- [1000k]  a\n",
        ),
        (
            "truncate -s 1000000 /d/a; tree --si --noreport -L 1 /d | "
            "tail -n 1",
            "`-- [1.0M]  a\n",
        ),
        (
            "touch '/d/x y'; LC_ALL=C.UTF-8 tree --noreport /d | tail -n 1",
            "└── x y\n",
        ),
    ],
)
async def test_tree_host_flags(line, stdout):
    ws = Workspace({"/d": RAMVFS()}, mode=MountMode.WRITE)
    io = await ws.shell(line)
    assert await io.stdout_str() == stdout
    assert await io.stderr_str() == ""


@pytest.mark.asyncio
async def test_tree_lx_stays_out_of_a_mount_below_a_link():
    ws = Workspace(
        {"/d": RAMVFS(), "/d/real/m": RAMVFS()}, mode=MountMode.WRITE
    )
    await ws.shell(
        "mkdir -p /d/root /d/real; printf x > /d/real/f; "
        "printf y > /d/real/m/g; ln -s ../real /d/root/a"
    )
    kept = await ws.shell("tree -lx --noreport /d/root")
    crossed = await ws.shell("tree -l --noreport /d/root")
    assert (
        await kept.stdout_str()
        == "/d/root\n`-- a -> ../real\n    |-- f\n    `-- m\n"
    )
    assert (
        await crossed.stdout_str()
        == "/d/root\n`-- a -> ../real\n    |-- f\n    `-- m\n        `-- g\n"
    )


@pytest.mark.asyncio
async def test_tree_goes_as_deep_as_asked_through_a_mount():
    ws = Workspace({"/d": RAMVFS(), "/d/m": RAMVFS()}, mode=MountMode.WRITE)
    await ws.shell("mkdir -p /d/m/x/y; printf x > /d/m/x/y/f; ln -s m/x /d/to")
    plain = await ws.shell("tree -L 3 --noreport /d")
    linked = await ws.shell("tree -l -L 2 --noreport /d")
    apart = await ws.shell("tree -x -L 3 --noreport /d")
    for io in (plain, linked, apart):
        assert (io.exit_code, await io.stderr_str()) == (0, "")
    assert await plain.stdout_str() == (
        "/d\n|-- m\n|   `-- x\n|       `-- y\n`-- to -> m/x\n"
    )
    assert await linked.stdout_str() == (
        "/d\n|-- m\n|   `-- x\n`-- to -> m/x\n    `-- y\n"
    )
    assert await apart.stdout_str() == "/d\n|-- m\n`-- to -> m/x\n"


@pytest.mark.asyncio
async def test_tree_v_orders_names_by_their_bytes():
    ws = Workspace({"/d": RAMVFS()}, mode=MountMode.WRITE)
    # 0x80 stands before the bytes of an e with an accent, 0xff after any.
    io = await ws.shell(
        "cd /d; : > $'v\\xff'; : > v\u00e9; : > $'v\\x80'; "
        "tree -v -N -i --noreport . | od -An -tx1"
    )
    assert (await io.stdout_str()).split() == (
        "2e 0a 76 80 0a 76 c3 a9 0a 76 ff 0a".split()
    )


@pytest.mark.asyncio
async def test_tree_l_keeps_a_hidden_mount_below_a_link_hidden():
    ws = Workspace(
        {"/d": RAMVFS(), "/d/real/m": RAMVFS()}, mode=MountMode.WRITE
    )
    await ws.shell(
        "mkdir -p /d/root /d/real; printf x > /d/real/f; "
        "printf y > /d/real/m/g; ln -s ../real /d/root/a"
    )
    ws.create_session("agent", profile={"paths": {"hide": ["/d/root/a/m"]}})
    io = await ws.shell("tree -lx --noreport /d/root", session_id="agent")
    assert await io.stdout_str() == "/d/root\n`-- a -> ../real\n    `-- f\n"


@pytest.mark.asyncio
async def test_tree_l_draws_no_mount_added_under_a_link_name():
    ws = Workspace({"/d": RAMVFS()}, mode=MountMode.WRITE)
    await ws.shell(
        "mkdir -p /d/root /d/real; printf x > /d/real/f; "
        "ln -s ../real /d/root/a"
    )
    ws.add_mount("/d/root/a/m", RAMVFS(), mode=MountMode.WRITE)
    io = await ws.shell("tree -l --noreport /d/root")
    assert await io.stdout_str() == "/d/root\n`-- a -> ../real\n    `-- f\n"
    assert io.exit_code == 0


def test_tree_d(env):
    if env.resource_type == "s3":
        pytest.skip("S3 tree cannot stat virtual directories")
    env.create_file("sub/a.txt", b"hi")
    result = env.run("tree -d /data")
    assert "a.txt" not in result
    assert "sub" in result


def test_tree_a(env):
    env.create_file(".hidden", b"secret")
    env.create_file("visible.txt", b"hi")
    result = env.run("tree -a /data")
    assert ".hidden" in result


def test_tree_L(env):
    if env.resource_type == "s3":
        pytest.skip("S3 tree cannot stat virtual directories")
    env.create_file("sub/deep/a.txt", b"hi")
    result = env.run("tree -L 1 /data")
    assert "sub" in result
    assert "a.txt" not in result


def test_tree_P(env):
    env.create_file("hello.txt", b"hi")
    env.create_file("world.txt", b"hi")
    result = env.run("tree -P hello* /data")
    assert "hello" in result


def test_tree_I(env):
    env.create_file("keep.txt", b"hi")
    env.create_file("skip.log", b"hi")
    result = env.run("tree -I '*.log' /data")
    assert "keep.txt" in result
    assert "skip.log" not in result


GNU_TREE = [
    (
        "mkdir -p t/a/b t/c; "
        "printf 12345 > t/a/f.txt; "
        "printf x > t/c/g.py; "
        "touch t/.h; "
        "tree t",
        "t\n"
        "|-- a\n"
        "|   |-- b\n"
        "|   `-- f.txt\n"
        "`-- c\n"
        "    `-- g.py\n"
        "\n"
        "4 directories, 2 files\n",
        "",
        0,
    ),
    (
        "mkdir -p t/a/b t/c; "
        "printf 12345 > t/a/f.txt; "
        "printf x > t/c/g.py; "
        "touch t/.h; "
        "tree -a t",
        "t\n"
        "|-- .h\n"
        "|-- a\n"
        "|   |-- b\n"
        "|   `-- f.txt\n"
        "`-- c\n"
        "    `-- g.py\n"
        "\n"
        "4 directories, 3 files\n",
        "",
        0,
    ),
    (
        "mkdir -p t/a/b t/c; "
        "printf 12345 > t/a/f.txt; "
        "printf x > t/c/g.py; "
        "tree -d t",
        "t\n|-- a\n|   `-- b\n`-- c\n\n4 directories\n",
        "",
        0,
    ),
    (
        "mkdir -p t/a/b t/c; "
        "printf 12345 > t/a/f.txt; "
        "printf x > t/c/g.py; "
        "tree -L 1 t",
        "t\n|-- a\n`-- c\n\n3 directories, 0 files\n",
        "",
        0,
    ),
    (
        "mkdir -p t/a/b t/c; "
        "printf 12345 > t/a/f.txt; "
        "printf x > t/c/g.py; "
        "tree -f t",
        "t\n"
        "|-- t/a\n"
        "|   |-- t/a/b\n"
        "|   `-- t/a/f.txt\n"
        "`-- t/c\n"
        "    `-- t/c/g.py\n"
        "\n"
        "4 directories, 2 files\n",
        "",
        0,
    ),
    (
        "mkdir -p t/a/b t/c; "
        "printf 12345 > t/a/f.txt; "
        "printf x > t/c/g.py; "
        "tree -i t",
        "t\na\nb\nf.txt\nc\ng.py\n\n4 directories, 2 files\n",
        "",
        0,
    ),
    (
        "mkdir -p t/a/b t/c; "
        "printf 12345 > t/a/f.txt; "
        "printf x > t/c/g.py; "
        "tree -s t",
        "[       4096]  t\n"
        "|-- [       4096]  a\n"
        "|   |-- [       4096]  b\n"
        "|   `-- [          5]  f.txt\n"
        "`-- [       4096]  c\n"
        "    `-- [          1]  g.py\n"
        "\n"
        "4 directories, 2 files\n",
        "",
        0,
    ),
    (
        "mkdir -p t/a/b t/c; "
        "printf 12345 > t/a/f.txt; "
        "printf x > t/c/g.py; "
        "tree -F t",
        "t/\n"
        "|-- a/\n"
        "|   |-- b/\n"
        "|   `-- f.txt\n"
        "`-- c/\n"
        "    `-- g.py\n"
        "\n"
        "4 directories, 2 files\n",
        "",
        0,
    ),
    (
        "mkdir -p t/a/b t/c; "
        "printf 12345 > t/a/f.txt; "
        "printf x > t/c/g.py; "
        "tree -P '*.py' t",
        "t\n|-- a\n|   `-- b\n`-- c\n    `-- g.py\n\n4 directories, 1 file\n",
        "",
        0,
    ),
    (
        "mkdir -p t/a/b t/c; "
        "printf 12345 > t/a/f.txt; "
        "printf x > t/c/g.py; "
        "tree -I '*.py' t",
        "t\n|-- a\n|   |-- b\n|   `-- f.txt\n`-- c\n\n4 directories, 1 file\n",
        "",
        0,
    ),
    (
        "mkdir -p t/a/b t/c; "
        "printf 12345 > t/a/f.txt; "
        "printf x > t/c/g.py; "
        "tree -P '*.py' --prune t",
        "t\n`-- c\n    `-- g.py\n\n2 directories, 1 file\n",
        "",
        0,
    ),
    (
        "mkdir -p t/a/b t/c; "
        "printf 12345 > t/a/f.txt; "
        "printf x > t/c/g.py; "
        "tree --noreport t",
        "t\n|-- a\n|   |-- b\n|   `-- f.txt\n`-- c\n    `-- g.py\n",
        "",
        0,
    ),
    (
        "mkdir -p t/a/b t/c; "
        "printf 12345 > t/a/f.txt; "
        "printf x > t/c/g.py; "
        "tree -J t",
        "[\n"
        '  {"type":"directory","name":"t","contents":[\n'
        '    {"type":"directory","name":"a","contents":[\n'
        '      {"type":"directory","name":"b"},\n'
        '      {"type":"file","name":"f.txt"}\n'
        "    ]},\n"
        '    {"type":"directory","name":"c","contents":[\n'
        '      {"type":"file","name":"g.py"}\n'
        "    ]}\n"
        "  ]}\n"
        ",\n"
        '  {"type":"report","directories":4,"files":2}\n'
        "]\n",
        "",
        0,
    ),
    (
        "mkdir -p t/a/b t/c; "
        "printf 12345 > t/a/f.txt; "
        "printf x > t/c/g.py; "
        "tree --du -s t",
        "[      16390]  t\n"
        "|-- [       8197]  a\n"
        "|   |-- [       4096]  b\n"
        "|   `-- [          5]  f.txt\n"
        "`-- [       4097]  c\n"
        "    `-- [          1]  g.py\n"
        "\n"
        "       16390 bytes used in 4 directories, 2 files\n",
        "",
        0,
    ),
    (
        "mkdir -p t/a/b t/c; "
        "printf 12345 > t/a/f.txt; "
        "printf x > t/c/g.py; "
        "tree --filelimit 1 t",
        "t  [2 entries exceeds filelimit, not opening dir]\n"
        "\n"
        "1 directory, 0 files\n",
        "",
        0,
    ),
    (
        "mkdir -p t/a/b t/c; "
        "printf 12345 > t/a/f.txt; "
        "printf x > t/c/g.py; "
        "tree -r t",
        "t\n"
        "|-- c\n"
        "|   `-- g.py\n"
        "`-- a\n"
        "    |-- f.txt\n"
        "    `-- b\n"
        "\n"
        "4 directories, 2 files\n",
        "",
        0,
    ),
    (
        "mkdir -p t/a/b t/c; "
        "printf 12345 > t/a/f.txt; "
        "printf x > t/c/g.py; "
        "tree --dirsfirst t",
        "t\n"
        "|-- a\n"
        "|   |-- b\n"
        "|   `-- f.txt\n"
        "`-- c\n"
        "    `-- g.py\n"
        "\n"
        "4 directories, 2 files\n",
        "",
        0,
    ),
    (
        "mkdir -p t/a/b t/c; "
        "printf 12345 > t/a/f.txt; "
        "printf x > t/c/g.py; "
        "tree -Q t",
        '"t"\n'
        '|-- "a"\n'
        '|   |-- "b"\n'
        '|   `-- "f.txt"\n'
        '`-- "c"\n'
        '    `-- "g.py"\n'
        "\n"
        "4 directories, 2 files\n",
        "",
        0,
    ),
    (
        "mkdir -p t/a/b t/c; "
        "printf 12345 > t/a/f.txt; "
        "printf x > t/c/g.py; "
        "tree -N t",
        "t\n"
        "|-- a\n"
        "|   |-- b\n"
        "|   `-- f.txt\n"
        "`-- c\n"
        "    `-- g.py\n"
        "\n"
        "4 directories, 2 files\n",
        "",
        0,
    ),
    (
        "mkdir -p t/a/b t/c; "
        "printf 12345 > t/a/f.txt; "
        "printf x > t/c/g.py; "
        "tree -L 0 t",
        "",
        "tree: Invalid level, must be greater than 0.\n",
        1,
    ),
    (
        "mkdir -p t/a/b t/c; "
        "printf 12345 > t/a/f.txt; "
        "printf x > t/c/g.py; "
        "tree -L x t",
        "",
        "tree: Invalid level, must be greater than 0.\n",
        1,
    ),
    (
        "mkdir -p t/a/b t/c; "
        "printf 12345 > t/a/f.txt; "
        "printf x > t/c/g.py; "
        "tree --matchdirs -P 'c*' t",
        "t\n|-- a\n|   `-- b\n`-- c\n    `-- g.py\n\n4 directories, 1 file\n",
        "",
        0,
    ),
    (
        "mkdir -p t/a/b t/c; "
        "printf 12345 > t/a/f.txt; "
        "printf x > t/c/g.py; "
        "tree --ignore-case -P '*.PY' t",
        "t\n|-- a\n|   `-- b\n`-- c\n    `-- g.py\n\n4 directories, 1 file\n",
        "",
        0,
    ),
    (
        "mkdir -p t; ln -s nope t/dl; ln -s a t/la; mkdir t/a; tree t",
        "t\n|-- a\n|-- dl -> nope\n`-- la -> a\n\n3 directories, 1 file\n",
        "",
        0,
    ),
    (
        "mkdir -p t; ln -s a t/la; mkdir t/a; touch t/a/z; tree -l t",
        "t\n"
        "|-- a\n"
        "|   `-- z\n"
        "`-- la -> a  [recursive, not followed]\n"
        "\n"
        "3 directories, 1 file\n",
        "",
        0,
    ),
    (
        "tree nope",
        "nope  [error opening dir]\n\n0 directories, 0 files\n",
        "",
        2,
    ),
    (
        "mkdir -p t/a; tree t nope; echo rc=$?",
        "t\n"
        "`-- a\n"
        "nope  [error opening dir]\n"
        "\n"
        "2 directories, 0 files\n"
        "rc=2\n",
        "",
        0,
    ),
    (
        "mkdir -p t/a; tree -o out.txt t; cat out.txt",
        "t\n`-- a\n\n2 directories, 0 files\n",
        "",
        0,
    ),
    (
        "mkdir -p t/a/b t/c; "
        "printf 12345 > t/a/f.txt; "
        "printf x > t/c/g.py; "
        "tree --charset=ascii t",
        "t\n"
        "|-- a\n"
        "|   |-- b\n"
        "|   `-- f.txt\n"
        "`-- c\n"
        "    `-- g.py\n"
        "\n"
        "4 directories, 2 files\n",
        "",
        0,
    ),
    (
        "mkdir -p t/a t/build t/c; "
        "touch t/a/x.log t/a/y.txt t/c/z.log t/build/o t/keep.log; "
        "printf '*.log\\n!keep.log\\nbuild/\\n' > t/.gitignore; "
        "tree --gitignore t",
        "t\n"
        "|-- a\n"
        "|   `-- y.txt\n"
        "|-- c\n"
        "`-- keep.log\n"
        "\n"
        "3 directories, 2 files\n",
        "",
        0,
    ),
    (
        "mkdir -p t/a t/c; "
        "touch t/a/x t/c/x t/x; "
        "printf '/x\\n' > t/.gitignore; "
        "tree --gitignore t",
        "t\n|-- a\n|   `-- x\n`-- c\n    `-- x\n\n3 directories, 2 files\n",
        "",
        0,
    ),
    (
        "mkdir -p t; "
        "touch 't/#h' t/g; "
        "printf '\\\\#h\\n# comment\\n\\n' > t/.gitignore; "
        "tree --gitignore t",
        "t\n`-- g\n\n1 directory, 1 file\n",
        "",
        0,
    ),
    (
        "mkdir -p t; "
        "touch t/a1 t/b1 t/c1 t/d1; "
        "printf '[ab]1\\n' > t/.gitignore; "
        "tree --gitignore t",
        "t\n|-- c1\n`-- d1\n\n1 directory, 2 files\n",
        "",
        0,
    ),
    (
        "mkdir -p t; "
        "touch t/a1 t/b1 t/c1 t/d1; "
        "printf '[a-c]1\\n' > t/.gitignore; "
        "tree --gitignore t",
        "t\n`-- d1\n\n1 directory, 1 file\n",
        "",
        0,
    ),
    (
        "mkdir -p t; "
        "touch t/a1 t/b1; "
        "printf '[^a]1\\n' > t/.gitignore; "
        "tree --gitignore t",
        "t\n`-- a1\n\n1 directory, 1 file\n",
        "",
        0,
    ),
    (
        "mkdir -p t/a/b/c; "
        "touch t/a/b/c/f t/a/f; "
        "printf '**/c\\n' > t/.gitignore; "
        "tree --gitignore t",
        "t\n`-- a\n    |-- b\n    `-- f\n\n3 directories, 1 file\n",
        "",
        0,
    ),
    (
        "mkdir -p t/a/b; "
        "touch t/a/b/f t/a/g; "
        "printf 'a/b\\n' > t/.gitignore; "
        "tree --gitignore t",
        "t\n`-- a\n    `-- g\n\n2 directories, 1 file\n",
        "",
        0,
    ),
    (
        "mkdir -p t/a; "
        "touch t/a/f t/a/g; "
        "printf 'a/*\\n!a/g\\n' > t/.gitignore; "
        "tree --gitignore t",
        "t\n`-- a\n    `-- g\n\n2 directories, 1 file\n",
        "",
        0,
    ),
    (
        "mkdir -p t; "
        "touch 't/a\\b' t/c; "
        "printf 'a\\\\\\\\b\\n' > t/.gitignore; "
        "tree --gitignore t",
        "t\n|-- a\\\\b\n`-- c\n\n1 directory, 2 files\n",
        "",
        0,
    ),
    (
        "mkdir -p t; "
        "touch t/a1 t/a2; "
        "printf 'a[\\\\1]\\n' > t/.gitignore; "
        "tree --gitignore t",
        "t\n`-- a2\n\n1 directory, 1 file\n",
        "",
        0,
    ),
    (
        "mkdir -p t/sub; "
        "touch t/sub/f.o t/sub/g; "
        "printf '*.o\\n' > t/sub/.gitignore; "
        "tree --gitignore t",
        "t\n`-- sub\n    `-- g\n\n2 directories, 1 file\n",
        "",
        0,
    ),
    (
        "mkdir -p t; touch t/fa t/ga t/ha; tree -P '[fg]*' t",
        "t\n|-- fa\n`-- ga\n\n1 directory, 2 files\n",
        "",
        0,
    ),
    (
        "mkdir -p t; touch t/fa t/ga t/ha; tree -P '[^g]*' t",
        "t\n|-- fa\n`-- ha\n\n1 directory, 2 files\n",
        "",
        0,
    ),
    (
        "mkdir -p t; touch t/fa t/ga t/ha; tree -P '[!g]*' t",
        "t\n`-- ga\n\n1 directory, 1 file\n",
        "",
        0,
    ),
    (
        "mkdir -p t; touch 't/*a' t/ba; tree -P '\\*a' t",
        "t\n`-- *a\n\n1 directory, 1 file\n",
        "",
        0,
    ),
    (
        "mkdir -p t; touch t/fa t/ga t/ha; tree -P 'fa|ha' t",
        "t\n|-- fa\n`-- ha\n\n1 directory, 2 files\n",
        "",
        0,
    ),
    (
        "mkdir -p t; touch t/fa t/ga; tree -P '[f' t",
        "t\n|-- fa\n`-- ga\n\n1 directory, 2 files\n",
        "",
        0,
    ),
    (
        "mkdir -p t; touch t/fa t/ga; tree -P '[a-f]a' t",
        "t\n`-- fa\n\n1 directory, 1 file\n",
        "",
        0,
    ),
    (
        "mkdir -p t/d1 t/d2; touch t/d1/f t/d2/g; tree -I 'd1' t",
        "t\n`-- d2\n    `-- g\n\n2 directories, 1 file\n",
        "",
        0,
    ),
    (
        "mkdir -p t/d1 t/d2; touch t/d1/f t/d2/g; tree -I 'd*|g' t",
        "t\n\n0 directories, 0 files\n",
        "",
        0,
    ),
    (
        "mkdir -p t; touch t/f10 t/f9 t/f1; tree -v t",
        "t\n|-- f1\n|-- f9\n`-- f10\n\n1 directory, 3 files\n",
        "",
        0,
    ),
    (
        "mkdir -p t; touch t/f10 t/f9 t/f1; tree --sort=version t",
        "t\n|-- f1\n|-- f9\n`-- f10\n\n1 directory, 3 files\n",
        "",
        0,
    ),
    (
        "mkdir -p t; touch t/b t/a t/c; tree --sort=name -r t",
        "t\n|-- c\n|-- b\n`-- a\n\n1 directory, 3 files\n",
        "",
        0,
    ),
    (
        "mkdir -p t; "
        "printf 333 > t/b; "
        "printf 1 > t/a; "
        "printf 22 > t/c; "
        "tree --sort=size t",
        "t\n|-- b\n|-- c\n`-- a\n\n1 directory, 3 files\n",
        "",
        0,
    ),
    (
        "mkdir -p t; "
        "touch -d 2000-01-01 t/b; "
        "touch -d 2001-01-01 t/a; "
        "touch -d 1999-01-01 t/c; "
        "tree -t t",
        "t\n|-- c\n|-- b\n`-- a\n\n1 directory, 3 files\n",
        "",
        0,
    ),
    (
        "mkdir -p t; "
        "touch -d 2000-01-01 t/b; "
        "touch -d 2001-01-01 t/a; "
        "touch -d 1999-01-01 t/c; "
        "tree --sort=mtime -r t",
        "t\n|-- a\n|-- b\n`-- c\n\n1 directory, 3 files\n",
        "",
        0,
    ),
    (
        "mkdir -p t; touch t/b t/a; tree --sort=bogus t; echo rc=$?",
        "name,version,size,mtime,ctime,none\nrc=1\n",
        "tree: Sort type 'bogus' not valid, should be one of: ",
        0,
    ),
    (
        "mkdir -p t; touch t/f; chmod +x t/f; touch t/g; tree -F t",
        "t/\n|-- f*\n`-- g\n\n1 directory, 2 files\n",
        "",
        0,
    ),
    (
        "mkdir -p t; "
        "printf '%2000s' x > t/big; "
        "printf x > t/small; "
        "tree --si t",
        "[4.1k]  t\n"
        "|-- [2.0k]  big\n"
        "`-- [   1]  small\n"
        "\n"
        "1 directory, 2 files\n",
        "",
        0,
    ),
    (
        "mkdir -p t; printf '%2000000s' x > t/big; tree --si t",
        "[4.1k]  t\n`-- [2.0M]  big\n\n1 directory, 1 file\n",
        "",
        0,
    ),
    (
        "mkdir -p t; touch t/f; chmod 640 t/f; tree -p t",
        "[drwxr-xr-x]  t\n`-- [-rw-r-----]  f\n\n1 directory, 1 file\n",
        "",
        0,
    ),
    (
        "mkdir -p t; touch 't/a b' 't/c\"d' 't/e\\f'; tree t",
        't\n|-- a\\ b\n|-- c"d\n`-- e\\\\f\n\n1 directory, 3 files\n',
        "",
        0,
    ),
    (
        "mkdir -p t; touch 't/a b' 't/c\"d' 't/e\\f'; tree -Q t",
        '"t"\n|-- "a b"\n|-- "c\\"d"\n`-- "e\\\\f"\n\n1 directory, 3 files\n',
        "",
        0,
    ),
    (
        "mkdir -p t; touch 't/a b' 't/c\"d' 't/e\\f'; tree -N t",
        't\n|-- a b\n|-- c"d\n`-- e\\f\n\n1 directory, 3 files\n',
        "",
        0,
    ),
    (
        "mkdir -p t; "
        "touch \"$(printf 't/a\\tb')\" \"$(printf 't/c\\001d')\"; "
        "tree t",
        "t\n|-- a\\tb\n`-- c\\001d\n\n1 directory, 2 files\n",
        "",
        0,
    ),
    (
        "mkdir -p t; "
        "touch \"$(printf 't/a\\tb')\" \"$(printf 't/c\\001d')\"; "
        "tree -q t",
        "t\n|-- a\\tb\n`-- c?d\n\n1 directory, 2 files\n",
        "",
        0,
    ),
    (
        "mkdir -p t; "
        "touch \"$(printf 't/a\\tb')\" \"$(printf 't/c\\001d')\"; "
        "tree -N t",
        "t\n|-- a\tb\n`-- c\u0001d\n\n1 directory, 2 files\n",
        "",
        0,
    ),
    (
        "mkdir -p t; "
        "touch \"$(printf 't/\\303\\251t\\303\\251')\" \"$(printf 't/x\\377y')\"; "
        "tree t",
        "t\n|-- x\\377y\n`-- \\303\\251t\\303\\251\n\n1 directory, 2 files\n",
        "",
        0,
    ),
    (
        "mkdir -p t; "
        "touch \"$(printf 't/\\303\\251t\\303\\251')\" \"$(printf 't/x\\377y')\"; "
        "tree -q t",
        "t\n|-- x?y\n`-- ??t??\n\n1 directory, 2 files\n",
        "",
        0,
    ),
    (
        "mkdir -p t; touch \"$(printf 't/\\302\\205x')\"; tree t",
        "t\n`-- \\302\\205x\n\n1 directory, 1 file\n",
        "",
        0,
    ),
    (
        "mkdir -p t/a; touch t/a/f; tree -A t",
        "t\n"
        "\u001b(0mqq \u001b(Ba\n"
        "\u001b(0    mqq \u001b(Bf\n"
        "\n"
        "2 directories, 1 file\n",
        "",
        0,
    ),
    (
        "mkdir -p t/a; touch t/a/f; tree --charset=utf8 t",
        "t\n"
        "\u2514\u2500\u2500 a\n"
        "    \u2514\u2500\u2500 f\n"
        "\n"
        "2 directories, 1 file\n",
        "",
        0,
    ),
    (
        "mkdir -p t/a; touch t/a/f; ln -s a/f t/l; tree -J t",
        "[\n"
        '  {"type":"directory","name":"t","contents":[\n'
        '    {"type":"directory","name":"a","contents":[\n'
        '      {"type":"file","name":"f"}\n'
        "    ]},\n"
        '    {"type":"link","name":"l","target":"a/f"}\n'
        "  ]}\n"
        ",\n"
        '  {"type":"report","directories":2,"files":2}\n'
        "]\n",
        "",
        0,
    ),
    (
        "mkdir -p t/a; touch t/a/f; chmod 640 t/a/f; tree -J -p t",
        "[\n"
        '  {"type":"directory","name":"t","mode":"0755",'
        '"prot":"drwxr-xr-x","contents":[\n'
        '    {"type":"directory","name":"a","mode":"0755",'
        '"prot":"drwxr-xr-x","contents":[\n'
        '      {"type":"file","name":"f","mode":"0640","prot":"-rw-r-----"}\n'
        "    ]}\n"
        "  ]}\n"
        ",\n"
        '  {"type":"report","directories":2,"files":1}\n'
        "]\n",
        "",
        0,
    ),
    (
        "mkdir -p t/a; printf 12 > t/a/f; tree -J -s t",
        "[\n"
        '  {"type":"directory","name":"t","size":4096,"contents":[\n'
        '    {"type":"directory","name":"a","size":4096,"contents":[\n'
        '      {"type":"file","name":"f","size":2}\n'
        "    ]}\n"
        "  ]}\n"
        ",\n"
        '  {"type":"report","directories":2,"files":1}\n'
        "]\n",
        "",
        0,
    ),
    (
        "mkdir -p t/a; printf 12 > t/a/f; tree -J --du t",
        "[\n"
        '  {"type":"directory","name":"t","size":8194,"contents":[\n'
        '    {"type":"directory","name":"a","size":4098,"contents":[\n'
        '      {"type":"file","name":"f","size":2}\n'
        "    ]}\n"
        "  ]}\n"
        ",\n"
        '  {"type":"report","size":8194,"directories":2,"files":1}\n'
        "]\n",
        "",
        0,
    ),
    (
        "mkdir -p t/a; touch -d 2000-01-01 t/a/f t/a t; "
        "tree -J -D --timefmt=%Y t",
        "[\n"
        '  {"type":"directory","name":"t","time":"2000","contents":[\n'
        '    {"type":"directory","name":"a","time":"2000","contents":[\n'
        '      {"type":"file","name":"f","time":"2000"}\n'
        "    ]}\n"
        "  ]}\n"
        ",\n"
        '  {"type":"report","directories":2,"files":1}\n'
        "]\n",
        "",
        0,
    ),
    (
        "mkdir -p t/a; touch t/a/f; tree -J -d t",
        "[\n"
        '  {"type":"directory","name":"t","contents":[\n'
        '    {"type":"directory","name":"a"}\n'
        "  ]}\n"
        ",\n"
        '  {"type":"report","directories":2}\n'
        "]\n",
        "",
        0,
    ),
    (
        "mkdir -p t/a; touch t/a/f; tree -J --noreport t",
        "[\n"
        '  {"type":"directory","name":"t","contents":[\n'
        '    {"type":"directory","name":"a","contents":[\n'
        '      {"type":"file","name":"f"}\n'
        "    ]}\n"
        "  ]}\n"
        "\n"
        "]\n",
        "",
        0,
    ),
    (
        "mkdir -p t/a; touch t/a/f; ln -s a/f t/l; tree -F t",
        "t/\n|-- a/\n|   `-- f\n`-- l -> a/f\n\n2 directories, 2 files\n",
        "",
        0,
    ),
    (
        "mkdir -p t/a; touch t/a/f; ln -s nope t/l; tree -F t",
        "t/\n|-- a/\n|   `-- f\n`-- l -> nope\n\n2 directories, 2 files\n",
        "",
        0,
    ),
    (
        "mkdir -p t/a; tree -o t/a t; echo rc=$?",
        "rc=1\n",
        "tree: invalid filename 't/a'\n",
        0,
    ),
    (
        "mkdir -p t/a; tree -o nope/x t; echo rc=$?",
        "rc=1\n",
        "tree: invalid filename 'nope/x'\n",
        0,
    ),
    (
        "mkdir -p t/a; printf 12 > t/a/f; tree --du --si t",
        "[8.2k]  t\n"
        "`-- [4.1k]  a\n"
        "    `-- [   2]  f\n"
        "\n"
        " 8.2k used in 2 directories, 1 file\n",
        "",
        0,
    ),
    (
        "mkdir -p t/a t/b; touch t/a/f; tree --prune t",
        "t\n`-- a\n    `-- f\n\n2 directories, 1 file\n",
        "",
        0,
    ),
    (
        "mkdir -p t/a t/b; touch t/a/f; tree --filesfirst t",
        "t\n|-- a\n|   `-- f\n`-- b\n\n3 directories, 1 file\n",
        "",
        0,
    ),
    (
        "mkdir -p t; ln -s . t/self; tree -l t",
        "t\n"
        "`-- self -> .  [recursive, not followed]\n"
        "\n"
        "2 directories, 0 files\n",
        "",
        0,
    ),
    (
        "mkdir -p t/a; touch t/a/f; tree -fi t",
        "t\nt/a\nt/a/f\n\n2 directories, 1 file\n",
        "",
        0,
    ),
    (
        "mkdir -p t/a; touch t/a/f; tree -c t",
        "t\n`-- a\n    `-- f\n\n2 directories, 1 file\n",
        "",
        0,
    ),
    (
        "mkdir -p t/a; touch t/a/f; tree -L 1 --du t",
        "[       8192]  t\n"
        "`-- [       4096]  a\n"
        "\n"
        "        8192 bytes used in 2 directories, 0 files\n",
        "",
        0,
    ),
    (
        "mkdir -p t/a/b; touch t/a/b/f; tree --filelimit=0 t",
        "t\n`-- a\n    `-- b\n        `-- f\n\n3 directories, 1 file\n",
        "",
        0,
    ),
    (
        "mkdir -p t/a; touch t/a/f; tree -a -I '.*' t",
        "t\n`-- a\n    `-- f\n\n2 directories, 1 file\n",
        "",
        0,
    ),
    (
        "mkdir -p t/a; touch t/a/f t/.g; tree -a -P '.g' t",
        "t\n|-- .g\n`-- a\n\n2 directories, 1 file\n",
        "",
        0,
    ),
    (
        "mkdir -p t; printf '%2000s' x > t/big; printf x > t/small; tree -h t",
        "[4.0K]  t\n"
        "|-- [2.0K]  big\n"
        "`-- [   1]  small\n"
        "\n"
        "1 directory, 2 files\n",
        "",
        0,
    ),
    (
        "mkdir -p t; printf '%2000000s' x > t/big; tree -h t",
        "[4.0K]  t\n`-- [1.9M]  big\n\n1 directory, 1 file\n",
        "",
        0,
    ),
    (
        "mkdir -p t/a; printf 12 > t/a/f; tree --du -h t",
        "[8.0K]  t\n"
        "`-- [4.0K]  a\n"
        "    `-- [   2]  f\n"
        "\n"
        " 8.0K used in 2 directories, 1 file\n",
        "",
        0,
    ),
    (
        "mkdir -p t; "
        "printf '%1000s' x > t/a; "
        "printf '%1023s' x > t/b; "
        "printf '%1024s' x > t/c; "
        "printf '%10189s' x > t/d; "
        "printf '%10240s' x > t/e; "
        "printf '%20000s' x > t/f; "
        "tree -h t",
        "[4.0K]  t\n"
        "|-- [1000]  a\n"
        "|-- [1023]  b\n"
        "|-- [1.0K]  c\n"
        "|-- [ 10K]  d\n"
        "|-- [ 10K]  e\n"
        "`-- [ 20K]  f\n"
        "\n"
        "1 directory, 6 files\n",
        "",
        0,
    ),
    (
        "mkdir -p t; printf '%2000s' x > t/big; tree -J -h t",
        "[\n"
        '  {"type":"directory","name":"t","size":"4.0K","contents":[\n'
        '    {"type":"file","name":"big","size":"2.0K"}\n'
        "  ]}\n"
        ",\n"
        '  {"type":"report","directories":1,"files":1}\n'
        "]\n",
        "",
        0,
    ),
    (
        "mkdir -p t; printf '%2000s' x > t/big; tree -h --si t",
        "[4.1k]  t\n`-- [2.0k]  big\n\n1 directory, 1 file\n",
        "",
        0,
    ),
    (
        "mkdir -p t; printf '%2000s' x > t/big; tree --si -h t",
        "[4.1k]  t\n`-- [2.0k]  big\n\n1 directory, 1 file\n",
        "",
        0,
    ),
    (
        "mkdir -p t; printf '%2000s' x > t/big; tree -sh t",
        "[4.0K]  t\n`-- [2.0K]  big\n\n1 directory, 1 file\n",
        "",
        0,
    ),
    (
        "mkdir -p t/a; printf '%3000s' x > t/a/f; tree -h --du -J t",
        "[\n"
        '  {"type":"directory","name":"t","size":"11K","contents":[\n'
        '    {"type":"directory","name":"a","size":"6.9K","contents":[\n'
        '      {"type":"file","name":"f","size":"2.9K"}\n'
        "    ]}\n"
        "  ]}\n"
        ",\n"
        '  {"type":"report","size":11192,"directories":2,"files":1}\n'
        "]\n",
        "",
        0,
    ),
    (
        "mkdir -p t; printf '%2000s' x > t/big; tree -h -D --timefmt=X t",
        "[4.0K X]  t\n`-- [2.0K X]  big\n\n1 directory, 1 file\n",
        "",
        0,
    ),
    (
        "mkdir -p t; "
        "printf '%2000s' x > t/big; "
        "printf ab > t/small; "
        "tree -J --si t",
        "[\n"
        '  {"type":"directory","name":"t","size":"4.1k","contents":[\n'
        '    {"type":"file","name":"big","size":"2.0k"},\n'
        '    {"type":"file","name":"small","size":"2"}\n'
        "  ]}\n"
        ",\n"
        '  {"type":"report","directories":1,"files":2}\n'
        "]\n",
        "",
        0,
    ),
    (
        "mkdir -p t; printf ab > t/small; tree -J -h t",
        "[\n"
        '  {"type":"directory","name":"t","size":"4.0K","contents":[\n'
        '    {"type":"file","name":"small","size":"2"}\n'
        "  ]}\n"
        ",\n"
        '  {"type":"report","directories":1,"files":1}\n'
        "]\n",
        "",
        0,
    ),
    (
        "mkdir -p t/a; printf '%3000s' x > t/a/f; tree --si --du -J t",
        "[\n"
        '  {"type":"directory","name":"t","size":"11k","contents":[\n'
        '    {"type":"directory","name":"a","size":"7.1k","contents":[\n'
        '      {"type":"file","name":"f","size":"3.0k"}\n'
        "    ]}\n"
        "  ]}\n"
        ",\n"
        '  {"type":"report","size":11192,"directories":2,"files":1}\n'
        "]\n",
        "",
        0,
    ),
    (
        "mkdir -p t; printf ab > t/small; tree -J -s t",
        "[\n"
        '  {"type":"directory","name":"t","size":4096,"contents":[\n'
        '    {"type":"file","name":"small","size":2}\n'
        "  ]}\n"
        ",\n"
        '  {"type":"report","directories":1,"files":1}\n'
        "]\n",
        "",
        0,
    ),
    (
        "mkdir -p t; "
        "touch -d '2000-01-02 03:04' t/f t; "
        "tree -D --timefmt='%Y-%m' t",
        "[2000-01]  t\n`-- [2000-01]  f\n\n1 directory, 1 file\n",
        "",
        0,
    ),
    (
        "touch a b c '!' x; "
        "printf '[!a]\\n' > .gitignore; "
        "tree --gitignore --noreport",
        ".\n|-- b\n|-- c\n`-- x\n",
        "",
        0,
    ),
    (
        "touch a b c '!' x; "
        "printf '[^a]\\n' > .gitignore; "
        "tree --gitignore --noreport",
        ".\n`-- a\n",
        "",
        0,
    ),
    (
        "touch a b c '!' x; "
        "printf '[a\\n' > .gitignore; "
        "tree --gitignore --noreport",
        ".\n|-- !\n|-- a\n|-- b\n|-- c\n`-- x\n",
        "",
        0,
    ),
    (
        "touch a b c '[a' x; "
        "printf '[a\\n' > .gitignore; "
        "tree --gitignore --noreport",
        ".\n|-- [a\n|-- a\n|-- b\n|-- c\n`-- x\n",
        "",
        0,
    ),
    (
        "touch a b c x; "
        "printf '[ab]\\n' > .gitignore; "
        "tree --gitignore --noreport",
        ".\n|-- c\n`-- x\n",
        "",
        0,
    ),
    (
        "touch a b c x; "
        "printf '[a-b]\\n' > .gitignore; "
        "tree --gitignore --noreport",
        ".\n|-- c\n`-- x\n",
        "",
        0,
    ),
    (
        "touch a b c x ']'; "
        "printf '[]]\\n' > .gitignore; "
        "tree --gitignore --noreport",
        ".\n|-- ]\n|-- a\n|-- b\n|-- c\n`-- x\n",
        "",
        0,
    ),
    (
        "touch a b c x ']' '!'; "
        "printf '[!]]\\n' > .gitignore; "
        "tree --gitignore --noreport",
        ".\n|-- !\n|-- ]\n|-- a\n|-- b\n|-- c\n`-- x\n",
        "",
        0,
    ),
    (
        "touch a b c x; "
        "printf '[!ab]\\n' > .gitignore; "
        "tree --gitignore --noreport",
        ".\n|-- c\n`-- x\n",
        "",
        0,
    ),
    (
        "touch a b c x; "
        "printf '?\\n' > .gitignore; "
        "tree --gitignore --noreport",
        ".\n",
        "",
        0,
    ),
    (
        "touch ab ac ad x; "
        "printf 'a[!b]\\n' > .gitignore; "
        "tree --gitignore --noreport",
        ".\n|-- ac\n|-- ad\n`-- x\n",
        "",
        0,
    ),
    (
        "touch ab ac ad x; "
        "printf 'a[^b]\\n' > .gitignore; "
        "tree --gitignore --noreport",
        ".\n|-- ab\n`-- x\n",
        "",
        0,
    ),
    (
        "touch ab 'a!' ad x; "
        "printf 'a[!b]\\n' > .gitignore; "
        "tree --gitignore --noreport",
        ".\n|-- ad\n`-- x\n",
        "",
        0,
    ),
    (
        "touch a b c x; "
        "printf '*\\n!a\\n' > .gitignore; "
        "tree --gitignore --noreport",
        ".\n`-- a\n",
        "",
        0,
    ),
    (
        "touch 'a\\' b x; "
        "printf 'a\\\\\\\\\\n' > .gitignore; "
        "tree --gitignore --noreport",
        ".\n|-- a\\\\\n|-- b\n`-- x\n",
        "",
        0,
    ),
    (
        "touch a b c x; tree -I '[!a]' --noreport",
        ".\n|-- b\n|-- c\n`-- x\n",
        "",
        0,
    ),
    (
        "touch a b c x '!'; tree -I '[!a]' --noreport",
        ".\n|-- b\n|-- c\n`-- x\n",
        "",
        0,
    ),
    (
        "touch a b c x '!'; tree -P '[!a]' --noreport",
        ".\n|-- !\n`-- a\n",
        "",
        0,
    ),
    (
        "touch a b c x; tree -I '[^a]' --noreport",
        ".\n`-- a\n",
        "",
        0,
    ),
    (
        "touch a b '[a' x; tree -I '[a' --noreport",
        ".\n",
        "",
        0,
    ),
    (
        "touch a b c '-' ']' x; "
        "printf '[-a]\\n' > .gitignore; "
        "tree --gitignore --noreport",
        ".\n|-- ]\n|-- b\n|-- c\n`-- x\n",
        "",
        0,
    ),
    (
        "touch a b c d x; "
        "printf '[c-a]\\n' > .gitignore; "
        "tree --gitignore --noreport",
        ".\n|-- a\n|-- b\n|-- c\n|-- d\n`-- x\n",
        "",
        0,
    ),
    (
        "touch a b c d x; "
        "printf '[a-c]\\n' > .gitignore; "
        "tree --gitignore --noreport",
        ".\n|-- d\n`-- x\n",
        "",
        0,
    ),
    (
        "touch a b c d x; "
        "printf '[a-cx]\\n' > .gitignore; "
        "tree --gitignore --noreport",
        ".\n`-- d\n",
        "",
        0,
    ),
    (
        "touch a ab b ']b' x; "
        "printf '[a-]b\\n' > .gitignore; "
        "tree --gitignore --noreport",
        ".\n|-- ]b\n|-- a\n|-- ab\n|-- b\n`-- x\n",
        "",
        0,
    ),
    (
        "touch a b c ']' x; "
        "printf '[]a]\\n' > .gitignore; "
        "tree --gitignore --noreport",
        ".\n|-- ]\n|-- a\n|-- b\n|-- c\n`-- x\n",
        "",
        0,
    ),
    (
        "touch a b c ']' x; "
        "printf '[a]]\\n' > .gitignore; "
        "tree --gitignore --noreport",
        ".\n|-- ]\n|-- a\n|-- b\n|-- c\n`-- x\n",
        "",
        0,
    ),
    (
        "touch a b c ']' 'a]' x; "
        "printf '[a]]\\n' > .gitignore; "
        "tree --gitignore --noreport",
        ".\n|-- ]\n|-- a\n|-- b\n|-- c\n`-- x\n",
        "",
        0,
    ),
    (
        "touch a b c x '\\'; "
        "printf '[\\\\]\\n' > .gitignore; "
        "tree --gitignore --noreport",
        ".\n|-- \\\\\n|-- a\n|-- b\n|-- c\n`-- x\n",
        "",
        0,
    ),
    (
        "touch a b c x; "
        "printf '[]\\n' > .gitignore; "
        "tree --gitignore --noreport",
        ".\n|-- a\n|-- b\n|-- c\n`-- x\n",
        "",
        0,
    ),
    (
        "touch a b '[]' x; "
        "printf '[]\\n' > .gitignore; "
        "tree --gitignore --noreport",
        ".\n|-- []\n|-- a\n|-- b\n`-- x\n",
        "",
        0,
    ),
    (
        "touch a b c x; "
        "printf 'a[\\n' > .gitignore; "
        "tree --gitignore --noreport",
        ".\n|-- a\n|-- b\n|-- c\n`-- x\n",
        "",
        0,
    ),
    (
        "touch a 'a[' b x; "
        "printf 'a[\\n' > .gitignore; "
        "tree --gitignore --noreport",
        ".\n|-- a\n|-- a[\n|-- b\n`-- x\n",
        "",
        0,
    ),
    (
        "touch ab abc x; "
        "printf 'a[b\\n' > .gitignore; "
        "tree --gitignore --noreport",
        ".\n|-- ab\n|-- abc\n`-- x\n",
        "",
        0,
    ),
    (
        "touch a b c x '^'; "
        "printf '[a^]\\n' > .gitignore; "
        "tree --gitignore --noreport",
        ".\n|-- b\n|-- c\n`-- x\n",
        "",
        0,
    ),
    (
        "touch a b c x '^'; "
        "printf '[^]\\n' > .gitignore; "
        "tree --gitignore --noreport",
        ".\n",
        "",
        0,
    ),
    (
        "touch a b c x '^'; "
        "printf '[^^]\\n' > .gitignore; "
        "tree --gitignore --noreport",
        ".\n`-- ^\n",
        "",
        0,
    ),
    (
        "touch a b c x; "
        "printf '[a-a]\\n' > .gitignore; "
        "tree --gitignore --noreport",
        ".\n|-- b\n|-- c\n`-- x\n",
        "",
        0,
    ),
    (
        "touch A a b x; "
        "printf '[A-a]\\n' > .gitignore; "
        "tree --gitignore --noreport",
        ".\n|-- b\n`-- x\n",
        "",
        0,
    ),
    (
        "touch a b c x; "
        "printf '*[!a]\\n' > .gitignore; "
        "tree --gitignore --noreport",
        ".\n|-- b\n|-- c\n`-- x\n",
        "",
        0,
    ),
    (
        "touch a b c x '-'; "
        "printf '[a-b-]\\n' > .gitignore; "
        "tree --gitignore --noreport",
        ".\n|-- c\n`-- x\n",
        "",
        0,
    ),
    (
        "touch a b c x '-'; "
        "printf '[-]\\n' > .gitignore; "
        "tree --gitignore --noreport",
        ".\n|-- a\n|-- b\n|-- c\n`-- x\n",
        "",
        0,
    ),
    (
        "touch a b c x; "
        "printf '[\\\\\\\\a]\\n' > .gitignore; "
        "cat .gitignore; "
        "tree --gitignore --noreport",
        "[\\\\a]\n.\n|-- b\n|-- c\n`-- x\n",
        "",
        0,
    ),
    (
        "touch a b c x '-'; tree -I '[a-]' --noreport",
        ".\n",
        "",
        0,
    ),
    (
        "touch a b c x '-'; tree -I '[ab-]' --noreport",
        ".\n",
        "",
        0,
    ),
    (
        "touch a b c x ']'; tree -I '[]]' --noreport",
        ".\n|-- ]\n|-- a\n|-- b\n|-- c\n`-- x\n",
        "",
        0,
    ),
    (
        "touch a b c x ']'; tree -I '[a]]' --noreport",
        ".\n|-- ]\n|-- a\n|-- b\n|-- c\n`-- x\n",
        "",
        0,
    ),
    (
        "tree --bogus; echo rc=$?",
        "rc=1\n",
        "tree: Invalid argument `--bogus'.\n"
        "usage: tree [-acdfghilnpqrstuvxACDFJQNSUX] [-L level [-R]] [-H [-]baseHREF]\n"
        "\t[-T title] [-o filename] [-P pattern] [-I pattern] [--gitignore]\n"
        "\t[--gitfile[=]file] [--matchdirs] [--metafirst] [--ignore-case]\n"
        "\t[--nolinks] [--hintro[=]file] [--houtro[=]file] [--inodes] [--device]\n"
        "\t[--sort[=]name] [--dirsfirst] [--filesfirst] [--filelimit[=]#] [--si]\n"
        "\t[--du] [--prune] [--charset[=]X] [--timefmt[=]format] [--fromfile]\n"
        "\t[--fromtabfile] [--fflinks] [--info] [--infofile[=]file] [--noreport]\n"
        "\t[--hyperlink] [--scheme[=]schema] [--authority[=]host] [--opt-toggle]\n"
        "\t[--version] [--help] [--] [directory ...]\n",
        0,
    ),
    (
        "tree -Z; echo rc=$?",
        "rc=1\n",
        "tree: Invalid argument -`Z'.\n"
        "usage: tree [-acdfghilnpqrstuvxACDFJQNSUX] [-L level [-R]] [-H [-]baseHREF]\n"
        "\t[-T title] [-o filename] [-P pattern] [-I pattern] [--gitignore]\n"
        "\t[--gitfile[=]file] [--matchdirs] [--metafirst] [--ignore-case]\n"
        "\t[--nolinks] [--hintro[=]file] [--houtro[=]file] [--inodes] [--device]\n"
        "\t[--sort[=]name] [--dirsfirst] [--filesfirst] [--filelimit[=]#] [--si]\n"
        "\t[--du] [--prune] [--charset[=]X] [--timefmt[=]format] [--fromfile]\n"
        "\t[--fromtabfile] [--fflinks] [--info] [--infofile[=]file] [--noreport]\n"
        "\t[--hyperlink] [--scheme[=]schema] [--authority[=]host] [--opt-toggle]\n"
        "\t[--version] [--help] [--] [directory ...]\n",
        0,
    ),
    (
        "tree -y; echo rc=$?",
        "rc=1\n",
        "tree: Invalid argument -`y'.\n"
        "usage: tree [-acdfghilnpqrstuvxACDFJQNSUX] [-L level [-R]] [-H [-]baseHREF]\n"
        "\t[-T title] [-o filename] [-P pattern] [-I pattern] [--gitignore]\n"
        "\t[--gitfile[=]file] [--matchdirs] [--metafirst] [--ignore-case]\n"
        "\t[--nolinks] [--hintro[=]file] [--houtro[=]file] [--inodes] [--device]\n"
        "\t[--sort[=]name] [--dirsfirst] [--filesfirst] [--filelimit[=]#] [--si]\n"
        "\t[--du] [--prune] [--charset[=]X] [--timefmt[=]format] [--fromfile]\n"
        "\t[--fromtabfile] [--fflinks] [--info] [--infofile[=]file] [--noreport]\n"
        "\t[--hyperlink] [--scheme[=]schema] [--authority[=]host] [--opt-toggle]\n"
        "\t[--version] [--help] [--] [directory ...]\n",
        0,
    ),
    (
        "tree --nosuch=1; echo rc=$?",
        "rc=1\n",
        "tree: Invalid argument `--nosuch=1'.\n"
        "usage: tree [-acdfghilnpqrstuvxACDFJQNSUX] [-L level [-R]] [-H [-]baseHREF]\n"
        "\t[-T title] [-o filename] [-P pattern] [-I pattern] [--gitignore]\n"
        "\t[--gitfile[=]file] [--matchdirs] [--metafirst] [--ignore-case]\n"
        "\t[--nolinks] [--hintro[=]file] [--houtro[=]file] [--inodes] [--device]\n"
        "\t[--sort[=]name] [--dirsfirst] [--filesfirst] [--filelimit[=]#] [--si]\n"
        "\t[--du] [--prune] [--charset[=]X] [--timefmt[=]format] [--fromfile]\n"
        "\t[--fromtabfile] [--fflinks] [--info] [--infofile[=]file] [--noreport]\n"
        "\t[--hyperlink] [--scheme[=]schema] [--authority[=]host] [--opt-toggle]\n"
        "\t[--version] [--help] [--] [directory ...]\n",
        0,
    ),
    (
        "tree -L; echo rc=$?",
        "rc=1\n",
        "tree: Missing argument to -L option.\n",
        0,
    ),
    (
        "tree -L x; echo rc=$?",
        "rc=1\n",
        "tree: Invalid level, must be greater than 0.\n",
        0,
    ),
    (
        "tree -L 0; echo rc=$?",
        "rc=1\n",
        "tree: Invalid level, must be greater than 0.\n",
        0,
    ),
    (
        "tree --sort=bad; echo rc=$?",
        "name,version,size,mtime,ctime,none\nrc=1\n",
        "tree: Sort type 'bad' not valid, should be one of: ",
        0,
    ),
    (
        "tree --sort; echo rc=$?",
        "rc=1\n",
        "tree: Missing argument to --sort\n",
        0,
    ),
    (
        "tree -P; echo rc=$?",
        "rc=1\n",
        "tree: Missing argument to -P option.\n",
        0,
    ),
    (
        "tree -I; echo rc=$?",
        "rc=1\n",
        "tree: Missing argument to -I option.\n",
        0,
    ),
    (
        "tree --filelimit; echo rc=$?",
        "rc=1\n",
        "tree: Missing argument to --filelimit\n",
        0,
    ),
    (
        "tree --filelimit x; echo rc=$?",
        ".\n\n0 directories, 0 files\nrc=0\n",
        "",
        0,
    ),
    (
        "tree -o; echo rc=$?",
        "rc=1\n",
        "tree: Missing argument to -o option.\n",
        0,
    ),
    (
        "tree --timefmt; echo rc=$?",
        "rc=1\n",
        "tree: Missing argument to --timefmt\n",
        0,
    ),
    (
        "tree --du=x; echo rc=$?",
        "rc=1\n",
        "tree: Invalid argument `--du=x'.\n"
        "usage: tree [-acdfghilnpqrstuvxACDFJQNSUX] [-L level [-R]] [-H [-]baseHREF]\n"
        "\t[-T title] [-o filename] [-P pattern] [-I pattern] [--gitignore]\n"
        "\t[--gitfile[=]file] [--matchdirs] [--metafirst] [--ignore-case]\n"
        "\t[--nolinks] [--hintro[=]file] [--houtro[=]file] [--inodes] [--device]\n"
        "\t[--sort[=]name] [--dirsfirst] [--filesfirst] [--filelimit[=]#] [--si]\n"
        "\t[--du] [--prune] [--charset[=]X] [--timefmt[=]format] [--fromfile]\n"
        "\t[--fromtabfile] [--fflinks] [--info] [--infofile[=]file] [--noreport]\n"
        "\t[--hyperlink] [--scheme[=]schema] [--authority[=]host] [--opt-toggle]\n"
        "\t[--version] [--help] [--] [directory ...]\n",
        0,
    ),
    (
        "tree --noreport=x; echo rc=$?",
        "rc=1\n",
        "tree: Invalid argument `--noreport=x'.\n"
        "usage: tree [-acdfghilnpqrstuvxACDFJQNSUX] [-L level [-R]] [-H [-]baseHREF]\n"
        "\t[-T title] [-o filename] [-P pattern] [-I pattern] [--gitignore]\n"
        "\t[--gitfile[=]file] [--matchdirs] [--metafirst] [--ignore-case]\n"
        "\t[--nolinks] [--hintro[=]file] [--houtro[=]file] [--inodes] [--device]\n"
        "\t[--sort[=]name] [--dirsfirst] [--filesfirst] [--filelimit[=]#] [--si]\n"
        "\t[--du] [--prune] [--charset[=]X] [--timefmt[=]format] [--fromfile]\n"
        "\t[--fromtabfile] [--fflinks] [--info] [--infofile[=]file] [--noreport]\n"
        "\t[--hyperlink] [--scheme[=]schema] [--authority[=]host] [--opt-toggle]\n"
        "\t[--version] [--help] [--] [directory ...]\n",
        0,
    ),
    (
        "tree -ab -Q; echo rc=$?",
        "rc=1\n",
        "tree: Invalid argument -`b'.\n"
        "usage: tree [-acdfghilnpqrstuvxACDFJQNSUX] [-L level [-R]] [-H [-]baseHREF]\n"
        "\t[-T title] [-o filename] [-P pattern] [-I pattern] [--gitignore]\n"
        "\t[--gitfile[=]file] [--matchdirs] [--metafirst] [--ignore-case]\n"
        "\t[--nolinks] [--hintro[=]file] [--houtro[=]file] [--inodes] [--device]\n"
        "\t[--sort[=]name] [--dirsfirst] [--filesfirst] [--filelimit[=]#] [--si]\n"
        "\t[--du] [--prune] [--charset[=]X] [--timefmt[=]format] [--fromfile]\n"
        "\t[--fromtabfile] [--fflinks] [--info] [--infofile[=]file] [--noreport]\n"
        "\t[--hyperlink] [--scheme[=]schema] [--authority[=]host] [--opt-toggle]\n"
        "\t[--version] [--help] [--] [directory ...]\n",
        0,
    ),
    (
        "tree -aZ; echo rc=$?",
        "rc=1\n",
        "tree: Invalid argument -`Z'.\n"
        "usage: tree [-acdfghilnpqrstuvxACDFJQNSUX] [-L level [-R]] [-H [-]baseHREF]\n"
        "\t[-T title] [-o filename] [-P pattern] [-I pattern] [--gitignore]\n"
        "\t[--gitfile[=]file] [--matchdirs] [--metafirst] [--ignore-case]\n"
        "\t[--nolinks] [--hintro[=]file] [--houtro[=]file] [--inodes] [--device]\n"
        "\t[--sort[=]name] [--dirsfirst] [--filesfirst] [--filelimit[=]#] [--si]\n"
        "\t[--du] [--prune] [--charset[=]X] [--timefmt[=]format] [--fromfile]\n"
        "\t[--fromtabfile] [--fflinks] [--info] [--infofile[=]file] [--noreport]\n"
        "\t[--hyperlink] [--scheme[=]schema] [--authority[=]host] [--opt-toggle]\n"
        "\t[--version] [--help] [--] [directory ...]\n",
        0,
    ),
    (
        "tree --help=x | head -3; echo rc=$?",
        "rc=0\n",
        "tree: Invalid argument `--help=x'.\n"
        "usage: tree [-acdfghilnpqrstuvxACDFJQNSUX] [-L level [-R]] [-H [-]baseHREF]\n"
        "\t[-T title] [-o filename] [-P pattern] [-I pattern] [--gitignore]\n"
        "\t[--gitfile[=]file] [--matchdirs] [--metafirst] [--ignore-case]\n"
        "\t[--nolinks] [--hintro[=]file] [--houtro[=]file] [--inodes] [--device]\n"
        "\t[--sort[=]name] [--dirsfirst] [--filesfirst] [--filelimit[=]#] [--si]\n"
        "\t[--du] [--prune] [--charset[=]X] [--timefmt[=]format] [--fromfile]\n"
        "\t[--fromtabfile] [--fflinks] [--info] [--infofile[=]file] [--noreport]\n"
        "\t[--hyperlink] [--scheme[=]schema] [--authority[=]host] [--opt-toggle]\n"
        "\t[--version] [--help] [--] [directory ...]\n",
        0,
    ),
    (
        "tree --dirsfirst=x; echo rc=$?",
        "rc=1\n",
        "tree: Invalid argument `--dirsfirst=x'.\n"
        "usage: tree [-acdfghilnpqrstuvxACDFJQNSUX] [-L level [-R]] [-H [-]baseHREF]\n"
        "\t[-T title] [-o filename] [-P pattern] [-I pattern] [--gitignore]\n"
        "\t[--gitfile[=]file] [--matchdirs] [--metafirst] [--ignore-case]\n"
        "\t[--nolinks] [--hintro[=]file] [--houtro[=]file] [--inodes] [--device]\n"
        "\t[--sort[=]name] [--dirsfirst] [--filesfirst] [--filelimit[=]#] [--si]\n"
        "\t[--du] [--prune] [--charset[=]X] [--timefmt[=]format] [--fromfile]\n"
        "\t[--fromtabfile] [--fflinks] [--info] [--infofile[=]file] [--noreport]\n"
        "\t[--hyperlink] [--scheme[=]schema] [--authority[=]host] [--opt-toggle]\n"
        "\t[--version] [--help] [--] [directory ...]\n",
        0,
    ),
    (
        "tree --sort=n; echo rc=$?",
        "name,version,size,mtime,ctime,none\nrc=1\n",
        "tree: Sort type 'n' not valid, should be one of: ",
        0,
    ),
    (
        "tree --sort=name; echo rc=$?",
        ".\n\n0 directories, 0 files\nrc=0\n",
        "",
        0,
    ),
    (
        "tree -- -x; echo rc=$?",
        "-x  [error opening dir]\n\n0 directories, 0 files\nrc=2\n",
        "",
        0,
    ),
    (
        "tree --ver; echo rc=$?",
        "rc=1\n",
        "tree: Invalid argument `--ver'.\n"
        "usage: tree [-acdfghilnpqrstuvxACDFJQNSUX] [-L level [-R]] [-H [-]baseHREF]\n"
        "\t[-T title] [-o filename] [-P pattern] [-I pattern] [--gitignore]\n"
        "\t[--gitfile[=]file] [--matchdirs] [--metafirst] [--ignore-case]\n"
        "\t[--nolinks] [--hintro[=]file] [--houtro[=]file] [--inodes] [--device]\n"
        "\t[--sort[=]name] [--dirsfirst] [--filesfirst] [--filelimit[=]#] [--si]\n"
        "\t[--du] [--prune] [--charset[=]X] [--timefmt[=]format] [--fromfile]\n"
        "\t[--fromtabfile] [--fflinks] [--info] [--infofile[=]file] [--noreport]\n"
        "\t[--hyperlink] [--scheme[=]schema] [--authority[=]host] [--opt-toggle]\n"
        "\t[--version] [--help] [--] [directory ...]\n",
        0,
    ),
    (
        "tree --v; echo rc=$?",
        "rc=1\n",
        "tree: Invalid argument `--v'.\n"
        "usage: tree [-acdfghilnpqrstuvxACDFJQNSUX] [-L level [-R]] [-H [-]baseHREF]\n"
        "\t[-T title] [-o filename] [-P pattern] [-I pattern] [--gitignore]\n"
        "\t[--gitfile[=]file] [--matchdirs] [--metafirst] [--ignore-case]\n"
        "\t[--nolinks] [--hintro[=]file] [--houtro[=]file] [--inodes] [--device]\n"
        "\t[--sort[=]name] [--dirsfirst] [--filesfirst] [--filelimit[=]#] [--si]\n"
        "\t[--du] [--prune] [--charset[=]X] [--timefmt[=]format] [--fromfile]\n"
        "\t[--fromtabfile] [--fflinks] [--info] [--infofile[=]file] [--noreport]\n"
        "\t[--hyperlink] [--scheme[=]schema] [--authority[=]host] [--opt-toggle]\n"
        "\t[--version] [--help] [--] [directory ...]\n",
        0,
    ),
    (
        "tree --no; echo rc=$?",
        "rc=1\n",
        "tree: Invalid argument `--no'.\n"
        "usage: tree [-acdfghilnpqrstuvxACDFJQNSUX] [-L level [-R]] [-H [-]baseHREF]\n"
        "\t[-T title] [-o filename] [-P pattern] [-I pattern] [--gitignore]\n"
        "\t[--gitfile[=]file] [--matchdirs] [--metafirst] [--ignore-case]\n"
        "\t[--nolinks] [--hintro[=]file] [--houtro[=]file] [--inodes] [--device]\n"
        "\t[--sort[=]name] [--dirsfirst] [--filesfirst] [--filelimit[=]#] [--si]\n"
        "\t[--du] [--prune] [--charset[=]X] [--timefmt[=]format] [--fromfile]\n"
        "\t[--fromtabfile] [--fflinks] [--info] [--infofile[=]file] [--noreport]\n"
        "\t[--hyperlink] [--scheme[=]schema] [--authority[=]host] [--opt-toggle]\n"
        "\t[--version] [--help] [--] [directory ...]\n",
        0,
    ),
    (
        "tree --nore; echo rc=$?",
        "rc=1\n",
        "tree: Invalid argument `--nore'.\n"
        "usage: tree [-acdfghilnpqrstuvxACDFJQNSUX] [-L level [-R]] [-H [-]baseHREF]\n"
        "\t[-T title] [-o filename] [-P pattern] [-I pattern] [--gitignore]\n"
        "\t[--gitfile[=]file] [--matchdirs] [--metafirst] [--ignore-case]\n"
        "\t[--nolinks] [--hintro[=]file] [--houtro[=]file] [--inodes] [--device]\n"
        "\t[--sort[=]name] [--dirsfirst] [--filesfirst] [--filelimit[=]#] [--si]\n"
        "\t[--du] [--prune] [--charset[=]X] [--timefmt[=]format] [--fromfile]\n"
        "\t[--fromtabfile] [--fflinks] [--info] [--infofile[=]file] [--noreport]\n"
        "\t[--hyperlink] [--scheme[=]schema] [--authority[=]host] [--opt-toggle]\n"
        "\t[--version] [--help] [--] [directory ...]\n",
        0,
    ),
    (
        "touch v1.10 v1.9 v1.9~; tree -v -i --noreport",
        ".\nv1.9\nv1.9~\nv1.10\n",
        "",
        0,
    ),
    (
        "touch a; tree -J -i --noreport",
        '[{"type":"directory","name":".","contents":[{"type":"fi'
        'le","name":"a"}]}]\n',
        "",
        0,
    ),
    (
        "mkdir -p d/e; touch a d/1 d/2 d/3; tree -i --filelimit 2; echo $?; "
        "tree -i --filelimit 2 --prune; echo $?; tree -i --filelimit 2 "
        "--matchdirs --noreport; echo $?; tree --filelimit 2 d; echo $?",
        ".\na\nd  [4 entries exceeds filelimit, not opening dir]\n\n2 "
        "directories, 1 file\n2\n.\na\n\n1 directory, 1 file\n0\n.\na\nd  [4 "
        "entries exceeds filelimit, not opening dir]\n0\nd  [4 entries "
        "exceeds filelimit, not opening dir]\n\n1 directory, 0 files\n0\n",
        "",
        0,
    ),
    (
        "mkdir -p x/y e; printf '%0300d' 1 > x/f; printf '%0200d' 1 > x/y/g; "
        "printf '%0500d' 1 > z; tree -i -F -d --noreport; tree -i -F "
        "--noreport x; tree -f -i --du --sort size --noreport | tr -d '0-9[] "
        "'; tree -f -i --sort size -r --noreport",
        ".\ne\nx\ny\nx/\nf\ny/\ng\n.\n./x\n./x/y\n./x/y/g\n./x/f\n./e\n./z\n"
        ".\n./z\n./x\n./x/f\n./x/y\n./x/y/g\n./e\n",
        "",
        0,
    ),
    (
        "mkdir -p x e; touch x/f; ln -s x lx; ln -s e le; tree -i --prune; "
        "tree -i -l --prune --noreport; tree -i --prune --matchdirs -P 'e|lx'",
        ".\nx\nf\n\n2 directories, 1 file\n.\nlx -> x\nf\nx\nf\n.\ne\nlx -> "
        "x\n\n3 directories, 0 files\n",
        "",
        0,
    ),
]


@pytest.mark.asyncio
@pytest.mark.parametrize(("line", "stdout", "stderr", "status"), GNU_TREE)
async def test_tree_answers_as_tree_does(line, stdout, stderr, status):
    # Outputs from tree 2.2.1 (debian:stable-slim), each line in a fresh
    # directory, ASCII lines as it draws them without a UTF-8 locale.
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


GNU_TREE_REFUSALS = [
    (
        [
            ("readdir", "/d", "EACCES"),
            ("read_tree", "/d", "EACCES"),
        ],
        "mkdir d; printf a > d/f; tree --noreport; echo rc=$?",
        ".\n`-- d  [error opening dir]\nrc=2\n",
        "",
        0,
    ),
    (
        [
            ("stat", "/d/f", "EACCES"),
            ("read", "/d/f", "EACCES"),
            ("readdir", "/d", "EACCES"),
            ("read_tree", "/d", "EACCES"),
        ],
        "mkdir d; printf a > d/f; tree --noreport d; echo rc=$?",
        "d  [error opening dir]\nrc=0\n",
        "",
        0,
    ),
    (
        [
            ("stat", "/d/e", "EACCES"),
            ("readdir", "/d", "EACCES"),
            ("read_tree", "/d", "EACCES"),
            ("arm", "/.arm", "ENOENT"),
        ],
        "mkdir d d/e; test -e .arm; tree --noreport d/e; echo rc=$?",
        "d/e  [error opening dir]\nrc=2\n",
        "",
        0,
    ),
]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("faults", "line", "stdout", "stderr", "status"), GNU_TREE_REFUSALS
)
async def test_tree_refusals_answer_as_gnu_does(
    faults, line, stdout, stderr, status
):
    # Outputs from GNU coreutils 9.7 and tree 2.2.1 (debian:stable-slim)
    # run as an unprivileged user, each line in a fresh directory after a
    # chmod that makes its refusals; here the mount refuses the same calls
    # instead.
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
@pytest.mark.parametrize(
    ("line", "code", "out", "err"),
    [
        (
            "tree -J --noreport .",
            0,
            b'[\n  {"type":"directory","name":".","contents":[\n'
            b'    {"type":"file","name":"f"},\n'
            b'    {"type":"file","name":"g\xff"}\n  ]}\n\n]\n',
            b"",
        ),
    ],
)
async def test_a_name_that_is_not_utf8_keeps_its_byte_in_json(
    line: str, code: int, out: bytes, err: bytes
):
    ws = Workspace({"/data": RAMVFS()}, mode=MountMode.EXEC)
    try:
        await ws.shell(
            "cd /data; printf 'b\\na\\n' > f; printf 'a\\nb\\n' > $'g\\xff'"
        )
        io = await ws.shell(line)
        assert (
            io.exit_code,
            await io.materialize_stdout(),
            await io.materialize_stderr(),
        ) == (code, out, err)
    finally:
        await ws.close()
