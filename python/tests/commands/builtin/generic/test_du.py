from collections.abc import AsyncIterator
from dataclasses import replace

import pytest

from mirage import MountMode, Workspace
from mirage.commands.builtin.generic.du import (
    DuFlags,
    du,
    du_generic,
    excluded,
    excluded_start,
    inode_count,
    newest_under,
    parse_flags,
    read_flags,
    rollup,
    to_virtual,
)
from mirage.commands.builtin.utils.types import BlockSize
from mirage.commands.spec import SPECS, parse_command, parse_to_kwargs
from mirage.commands.types import Context
from mirage.io.types import IOResult, materialize
from mirage.types import LsTimeKind, PathSpec
from mirage.vfs.ram import RAMVFS
from mirage.view.types import MountView
from mirage.workspace.executor.command.flags import (
    loop_option_error,
)
from mirage.workspace.executor.command.flags import (
    parse_flags as parse_line_flags,
)
from tests.fixtures.fault_ram import FaultRAM


async def _ok(value):
    return value


def _flags(**fields) -> DuFlags:
    """Flags for the fake backends below, which report each file's bytes,
    so a directory counts nothing of its own, as under --apparent-size.

    Args:
        **fields: the fields that differ.
    """
    return DuFlags(**{"apparent": True, **fields})


def _spec(virtual: str, vfs_path: str, raw_path: str | None = None):
    return PathSpec(
        virtual=virtual,
        directory=virtual,
        vfs_path=vfs_path,
        raw_path=raw_path,
    )


def _make_backend(tree: dict[str, int]):
    """Build (compute_size, compute_entries) over an in-memory tree.

    ``tree`` maps mount-relative paths to sizes, which is the domain every
    backend reports in.

    Args:
        tree (dict[str, int]): mount-relative path -> byte size.
    """

    async def compute_size(p: PathSpec) -> int:
        base = p.mount_path.rstrip("/")
        return sum(
            size
            for path, size in tree.items()
            if path == base or path.startswith(base + "/")
        )

    async def compute_entries(
        p: PathSpec,
    ) -> tuple[list[tuple[str, int]], int]:
        base = p.mount_path.rstrip("/")
        found = sorted(
            (path, size)
            for path, size in tree.items()
            if path == base or path.startswith(base + "/")
        )
        return found, sum(size for _, size in found)

    return compute_size, compute_entries


@pytest.mark.asyncio
async def test_backend_error_on_the_content_probe_reads_as_missing():
    """A driver error probing an absent path must not replace GNU's line."""

    async def stat(path):
        raise FileNotFoundError(path.virtual)

    async def compute_size(path):
        raise RuntimeError("Graph API error 404 (itemNotFound)")

    async def compute_entries(path):
        raise RuntimeError("Graph API error 404 (itemNotFound)")

    ctx = Context(flags={"total": True})
    flags = parse_flags(ctx)
    assert not isinstance(flags, IOResult)
    out, io = await du_generic(
        flags,
        [_spec("/data/nosuch", "nosuch")],
        ctx,
        lambda targets: _ok(list(targets)),
        stat,
        compute_size,
        compute_entries,
    )
    assert await materialize(out) == b"0\ttotal\n"
    assert io.stderr == (
        b"du: cannot access '/data/nosuch': No such file or directory\n"
    )
    assert io.exit_code == 1


@pytest.mark.parametrize(
    "stopped,code,err",
    [
        (
            ["/dir: stopped after 1 files (walk_limit); narrow the path"],
            1,
            b"du: /dir: stopped after 1 files (walk_limit); narrow the path\n",
        ),
        ([], 0, b""),
    ],
)
@pytest.mark.asyncio
async def test_a_walk_cut_short_says_where_and_exits_one(stopped, code, err):
    """du prints what it accounted for, says where it stopped, exits 1."""
    compute_size, compute_entries = _make_backend({"/dir/a.txt": 2})
    out = await du(
        [_spec("/dir", "dir")],
        compute_size=compute_size,
        compute_entries=compute_entries,
        flags=_flags(),
        stopped=lambda: stopped,
    )
    assert out.stdout == b"2\t/dir\n"
    assert out.exit_code == code
    assert out.stderr == err


@pytest.mark.asyncio
async def test_du_reports_what_it_measured_unless_it_only_summed():
    compute_size, compute_entries = _make_backend(
        {"/dir/a.txt": 2, "/dir/s/b": 3}
    )
    paths = [_spec("/m/dir", "dir")]
    out = await du(
        paths,
        compute_size=compute_size,
        compute_entries=compute_entries,
        flags=_flags(),
        directories=lambda _: ["/m/dir/e"],
    )
    assert [(r.path.virtual, r.run, r.size) for r in out.records] == [
        ("/m/dir", 0, None),
        ("/m/dir/a.txt", 0, 2),
        ("/m/dir/s/b", 0, 3),
        ("/m/dir/e", 0, None),
    ]
    out = await du(
        paths,
        compute_size=compute_size,
        compute_entries=compute_entries,
        flags=_flags(s=True),
    )
    assert out.records is None


def test_rollup_handles_a_root_mount():
    entries = [("/a.txt", 2), ("/sub/b.txt", 3)]
    assert rollup(entries, "/", a=False, max_depth=None) == [("/sub", 3)]


# An --exclude pattern matches the path as du prints it, or
# the part after any slash, with `*` crossing slashes and case kept
# (pinned on debian:stable-slim). Mirrored in du.test.ts.
def test_an_exclude_matches_the_path_or_a_part_after_a_slash():
    assert excluded(["b"], "d/x/b")
    assert excluded(["x/b"], "d/x/b")
    assert excluded(["d*b"], "d/x/b")
    assert not excluded(["x"], "d/x/b")
    assert not excluded(["B"], "d/x/b")
    assert not excluded([], "d")


def test_a_mount_under_an_excluded_directory_is_no_start():
    operand = _spec("/a", "a")
    assert excluded_start(["skip"], operand, _spec("/a/skip/inner", ""))
    assert excluded_start(["inner"], operand, _spec("/a/skip/inner", ""))
    assert not excluded_start(["skip"], operand, _spec("/a/keep/in", ""))
    assert not excluded_start(["a"], operand, _spec("/a/keep/in", ""))
    assert not excluded_start([], operand, _spec("/a/skip/inner", ""))
    dot = _spec("/data", "data", ".")
    assert excluded_start(["./sub"], dot, _spec("/data/sub/m", ""))
    assert excluded_start(["sub"], _spec("/", ""), _spec("/sub/m", ""))


@pytest.mark.asyncio
async def test_a_time_format_keeps_the_stamp_nanoseconds():
    compute_size, compute_entries = _make_backend({"/dir/f": 1})
    parsed = parse_flags(
        Context(
            flags={"time": True, "apparent_size": True},
            env={"TIME_STYLE": "+%s.%N"},
        )
    )
    assert isinstance(parsed, DuFlags)
    out = await du(
        [_spec("/dir", "dir")],
        compute_size=compute_size,
        compute_entries=compute_entries,
        flags=parsed,
        times=lambda: {"/dir/f": "1970-01-01T00:00:01.123456789+00:00"},
    )
    assert out.stdout.decode() == "1\t1.123456789\t/dir\n"


@pytest.mark.asyncio
async def test_a_directory_counts_a_block_beside_the_blocks_its_files_hold():
    compute_size, compute_entries = _make_backend(
        {"/dir/a": 4096, "/dir/s/b": 8192}
    )
    blocks = _flags(apparent=False, block_size=BlockSize(1024, "", None))

    async def run(**over) -> bytes:
        out = await du(
            [_spec("/dir", "dir")],
            compute_size=compute_size,
            compute_entries=compute_entries,
            flags=replace(blocks, **over),
            directories=lambda _: ["/dir", "/dir/s"],
        )
        return out.stdout

    assert await run() == b"12\t/dir/s\n20\t/dir\n"
    assert await run(S=True) == b"12\t/dir/s\n8\t/dir\n"
    assert await run(s=True) == b"20\t/dir\n"
    assert await run(apparent=True) == b"8\t/dir/s\n12\t/dir\n"


def test_inodes_count_each_directory_and_under_s_its_own_files():
    leaves = [("/d/a", 1), ("/d/x/b", 1), ("/d/x/bb", 1)]
    dirs = ["/d/x/z"]
    assert rollup(
        leaves, "/d", a=False, max_depth=None, dirs=dirs, inodes=True
    ) == [("/d/x/z", 1), ("/d/x", 4)]
    assert rollup(
        leaves,
        "/d",
        a=False,
        max_depth=None,
        dirs=dirs,
        separate_dirs=True,
        inodes=True,
    ) == [("/d/x/z", 1), ("/d/x", 3)]
    assert inode_count(leaves, "/d", dirs) == 6


def test_a_directory_shows_the_newest_time_in_its_tree():
    late = "2024-03-04T05:06:07.5"
    newest = newest_under(
        {
            "/d": "2023-01-01T00:00:00",
            "/d/x/b": late,
            "/d/a": "2024-01-02T03:04:05",
            "/e/f": "2030-01-01T00:00:00",
        },
        "/d",
    )
    assert newest["/d"][1] == newest["/d/x"][1] == late
    assert "/e/f" not in newest


def test_to_virtual_is_a_no_op_at_the_root_mount():
    spec = _spec("/dir", "dir")
    assert to_virtual([("/dir/a.txt", 1)], spec) == [("/dir/a.txt", 1)]


def _mounts_view(descendants: tuple[str, ...]) -> MountView:
    visible = [d for d in descendants if not d.endswith("/hidden")]
    return MountView(
        descendants=lambda p: [
            d for d in descendants if d.startswith(p.rstrip("/") + "/")
        ],
        visible_descendants=lambda p: [
            d for d in visible if d.startswith(p.rstrip("/") + "/")
        ],
        is_root=lambda p: False,
        root_of=lambda p: "/",
    )


# The nested-mount behavior is pinned against GNU coreutils 9.7 on
# debian:stable-slim (du --apparent-size -B1 over a tmpfs mounted inside
# the operand): a file shadowed by a mount appears nowhere and counts
# nowhere. The parent mount's own rows are GNU's `du -x` report; the
# descendant mount's block is appended by the executor fan-out.
@pytest.mark.parametrize(
    "tree,flags,expected",
    [
        (
            {"/top.txt": 10, "/inner/leftover.txt": 1000},
            _flags(),
            b"10\t/base\n",
        ),
        (
            {"/top.txt": 10, "/inner/leftover.txt": 1000},
            _flags(a=True),
            b"10\t/base/top.txt\n10\t/base\n",
        ),
        (
            {"/top.txt": 10, "/inner/leftover.txt": 1000},
            _flags(s=True),
            b"10\t/base\n",
        ),
        ({"/inner/leftover.txt": 1000}, _flags(), b"0\t/base\n"),
    ],
)
@pytest.mark.asyncio
async def test_descendant_mount_is_excluded(tree, flags, expected):
    compute_size, compute_entries = _make_backend(tree)
    out = await du(
        [_spec("/base", "")],
        compute_size=compute_size,
        compute_entries=compute_entries,
        flags=flags,
        mounts=_mounts_view(("/base/inner",)),
    )
    assert out.stdout == expected


@pytest.mark.asyncio
async def test_without_a_mount_view_shadowed_keys_still_count():
    """The opt-in is the mechanism: a caller that offers no view cannot
    know where the boundaries are, so the backend's keys all count."""
    tree = {"/top.txt": 10, "/inner/leftover.txt": 1000}
    compute_size, compute_entries = _make_backend(tree)
    out = await du(
        [_spec("/base", "")],
        compute_size=compute_size,
        compute_entries=compute_entries,
        flags=_flags(),
    )
    assert out.stdout == b"1000\t/base/inner\n1010\t/base\n"


@pytest.mark.asyncio
async def test_du_on_a_directory_implied_only_by_a_link_below_it():
    """The same false absence, with no descendant mount in sight.

    ``namespace_names`` synthesizes a directory for a link's ancestors
    too, so the mount table alone is not enough evidence; the probe that
    answers here is the one that asks the namespace as a whole. ``ln``
    refuses a link under an absent directory, so the link is seeded the
    way a node table restored from an older snapshot holds one.
    """
    ws = Workspace({"/": RAMVFS()}, mode=MountMode.WRITE)
    ws.create_session("s")
    await ws.shell("mkdir -p /real", session_id="s")
    await ws.shell("echo hi > /real/f.txt", session_id="s")
    await ws.namespace.symlink("/ghost/deep/lnk", "/real/f.txt", 0.0)
    result = await ws.shell("du /ghost", session_id="s")
    assert await result.stderr_str() == ""
    assert result.exit_code == 0
    assert "/ghost" in await result.stdout_str()
    await ws.close()


@pytest.mark.asyncio
async def test_du_names_a_directory_the_walk_could_not_open():
    # GNU: "du: cannot read directory 'X': Permission denied", the rest
    # still counted, exit 1; spelled as the operand was typed, after the
    # unreadable-operand lines, which are known before any walk.
    compute_size, compute_entries = _make_backend({"/t/open/o": 2})
    out = await du(
        [_spec("/d/t", "t", raw_path="t")],
        compute_size=compute_size,
        compute_entries=compute_entries,
        flags=_flags(),
        missing=(("gone", "No such file or directory", 0),),
        unreadable=lambda: ["/d/t/sealed"],
    )
    assert out.stdout == b"2\tt/open\n2\tt\n"
    assert out.stderr == (
        b"du: cannot access 'gone': No such file or directory\n"
        b"du: cannot read directory 't/sealed': Permission denied\n"
    )
    assert out.exit_code == 1


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "options,expected",
    [
        ("", "4"),
        ("-b", "6"),
        ("--bytes", "6"),
        ("--apparent-size", "1"),
        ("-k", "4"),
        ("-m", "1"),
        ("-B1", "4096"),
        ("--block-size=K", "4K"),
        ("-BKB", "5kB"),
        ("-BKiB", "4KiB"),
        ("-b -k", "1"),
        ("-k -b", "6"),
        ("-k -b -k", "1"),
        ("-bkb", "6"),
        ("-B1 -h -B1024", "4"),
        ("-k --human-readable", "4.0K"),
        ("--summarize --bytes", "6"),
        ("--dereference --no-dereference --bytes", "6"),
    ],
)
async def test_du_gnu_units_and_long_aliases(options, expected):
    ws = Workspace({"/data": RAMVFS()}, mode=MountMode.WRITE)
    try:
        await ws.shell("printf abcdef > /data/f")
        result = await ws.shell(f"du {options} /data/f")
        assert result.exit_code == 0
        assert await result.stderr_str() == ""
        assert await result.stdout_str() == f"{expected}\t/data/f\n"
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_du_rounds_rows_after_summing_and_keeps_byte_records():
    ws = Workspace({"/data": RAMVFS()}, mode=MountMode.WRITE)
    try:
        await ws.shell(
            "mkdir /data/d; printf a > /data/d/a; printf b > /data/d/b"
        )
        result = await ws.shell("du --all --total -B4 --apparent-size /data/d")
        assert result.exit_code == 0
        assert await result.stdout_str() == (
            "1\t/data/d/a\n1\t/data/d/b\n1\t/data/d\n1\ttotal\n"
        )
        blocks = await ws.shell("du --all --total -B4 /data/d")
        assert await blocks.stdout_str() == (
            "1024\t/data/d/a\n1024\t/data/d/b\n3072\t/data/d\n3072\ttotal\n"
        )
        for size, count in [(0, 0), (1024, 1), (1025, 2)]:
            await ws.shell(
                f"printf '%{size}s' x > /data/f" if size else ": > /data/f"
            )
            result = await ws.shell("du -k --apparent-size /data/f")
            assert await result.stdout_str() == f"{count}\t/data/f\n"
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_du_orders_human_units_and_validates_each_block_size():
    ws = Workspace({"/data": RAMVFS()}, mode=MountMode.WRITE)
    try:
        await ws.shell("printf '%1025s' x > /data/f")
        for options, expected in [
            ("-k -h", "1.1K"),
            ("-h -k", "2"),
            ("-B0x10", "65"),
            ("-B010", "129"),
        ]:
            result = await ws.shell(f"du --apparent-size {options} /data/f")
            assert result.exit_code == 0
            assert await result.stdout_str() == f"{expected}\t/data/f\n"
        result = await ws.shell("du -B0 -b /data/f")
        assert result.exit_code == 1
        assert await result.stderr_str() == "du: invalid -B argument '0'\n"
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_du_long_link_aliases_keep_last_option_order():
    ws = Workspace({"/data": RAMVFS()}, mode=MountMode.WRITE)
    try:
        await ws.shell(
            "printf abcdef > /data/target; ln -s /data/target /data/link"
        )
        for options, expected in [
            ("--no-dereference --dereference", "6"),
            ("--dereference --no-dereference", "12"),
            ("-L --no-dereference --dereference", "6"),
        ]:
            result = await ws.shell(f"du --bytes {options} /data/link")
            assert result.exit_code == 0
            assert await result.stdout_str() == f"{expected}\t/data/link\n"
    finally:
        await ws.close()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "unit,expected",
    [("3", "6004799503160662"), ("18014398509481983", "2")],
)
async def test_du_large_byte_totals_keep_exact_units(unit, expected):
    total = 18014398509481984
    compute_size, compute_entries = _make_backend({"/dir/f": total})
    parsed = parse_flags(
        Context(
            flags={
                "block_size": unit,
                "all": True,
                "total": True,
                "apparent_size": True,
            }
        )
    )
    assert isinstance(parsed, DuFlags)
    out = await du(
        [_spec("/dir", "dir")],
        compute_size=compute_size,
        compute_entries=compute_entries,
        flags=parsed,
    )
    assert out.stdout.decode() == (
        f"{expected}\t/dir/f\n{expected}\t/dir\n{expected}\ttotal\n"
    )
    assert out.stderr == b""
    assert out.exit_code == 0
    assert out.records is not None
    assert [record.size for record in out.records] == [None, total]


@pytest.mark.asyncio
async def test_an_earlier_operand_leaves_no_time_in_a_later_one():
    ws = Workspace({"/d": RAMVFS()}, mode=MountMode.WRITE)
    try:
        await ws.shell(
            "printf x > /d/skip; touch -d '2030-01-01' /d/skip;"
            " printf y > /d/keep; touch -d '2020-01-01' /d/keep"
        )
        result = await ws.shell(
            "cd /; du --time --time-style=+%Y --exclude=/d/skip d/skip /d"
        )
        rows = (await result.stdout_str()).splitlines()
        assert rows[0].split("\t")[1:] == ["2030", "d/skip"]
        assert rows[-1].endswith("\t/d")
        assert "2030" not in rows[-1]
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_du_listed_name_a_profile_hides_and_denies_stays_missing():
    ws = Workspace({"/d": RAMVFS()}, mode=MountMode.WRITE)
    try:
        await ws.shell("printf x > /d/s; printf '/d/s\\0' > /d/l")
        ws.create_session(
            "agent",
            profile={
                "paths": {"hide": ["/d/s"]},
                "commands": {
                    "*": {
                        "decision": "deny",
                        "reason": "no",
                        "paths": ["/d/s"],
                    }
                },
            },
        )
        io = await ws.shell("du --files0-from=/d/l", session_id="agent")
        assert io.exit_code == 1
        assert (
            await io.stderr_str()
            == "du: cannot access '/d/s': No such file or directory\n"
        )
    finally:
        await ws.close()


def test_du_c(env):
    env.create_file("a.txt", b"hello")
    env.create_file("b.txt", b"world")
    result = env.run("du -c /data")
    lines = result.strip().splitlines()
    assert lines[-1].endswith("total") or lines[-1].split()[-1] == "total"


def test_du_max_depth(env):
    env.create_file("sub/a.txt", b"hello")
    result = env.run("du --max-depth 0 /data")
    lines = result.strip().splitlines()
    assert len(lines) == 1


def test_du_max_depth_1(env):
    env.create_file("sub/deep/a.txt", b"hello")
    result = env.run("du --max-depth 1 /data")
    lines = result.strip().splitlines()
    assert not any("deep" in ln for ln in lines)


def test_du_h(env):
    env.create_file("f.txt", b"x" * 1024)
    result = env.run("du -h /data/f.txt")
    assert result == "4.0K\t/data/f.txt\n"


def test_du_s(env):
    env.create_file("sub/a.txt", b"hello")
    result = env.run("du -s /data")
    lines = result.strip().splitlines()
    assert len(lines) == 1


def test_du_a(env):
    env.create_file("a.txt", b"hello")
    env.create_file("b.txt", b"world")
    result = env.run("du -a /data")
    assert "a.txt" in result and "b.txt" in result


GNU_DU = [
    (
        "printf 12345 > f; du -b f",
        "5\tf\n",
        "",
        0,
    ),
    (
        "printf 12345 > f; du --apparent-size --block-size=1 f",
        "5\tf\n",
        "",
        0,
    ),
    (
        "mkdir -p d/e; printf 12345 > d/e/f; du -ab d/e/f",
        "5\td/e/f\n",
        "",
        0,
    ),
    (
        "printf 12345 > f; printf 123 > g; du -cb f g",
        "5\tf\n3\tg\n8\ttotal\n",
        "",
        0,
    ),
    (
        "du nope; echo rc=$?",
        "rc=1\n",
        "du: cannot access 'nope': No such file or directory\n",
        0,
    ),
    (
        "printf 12345 > f; du -bh f",
        "5\tf\n",
        "",
        0,
    ),
    (
        "mkdir -p d/e; printf 12345 > d/e/f; du -b --max-depth=0 d/e/f",
        "5\td/e/f\n",
        "",
        0,
    ),
    (
        "printf 12345 > f; ln -s f l; du -bL l",
        "5\tl\n",
        "",
        0,
    ),
    (
        "printf 12345 > f; du -sb f",
        "5\tf\n",
        "",
        0,
    ),
    (
        "printf 12345 > f; du -b --exclude=f f; echo rc=$?",
        "rc=0\n",
        "",
        0,
    ),
    (
        "printf 12345 > f; du -b0 f | od -c | head -1",
        "0000000   5  \\t   f  \\0\n",
        "",
        0,
    ),
    (
        "printf 12345 > f; du --bogus f; echo rc=$?",
        "rc=1\n",
        "du: unrecognized option '--bogus'\n"
        "Try 'du --help' for more information.\n",
        0,
    ),
    (
        "printf 12345 > f; du -b --max-depth=x f; echo rc=$?",
        "rc=1\n",
        "du: invalid maximum depth 'x'\n"
        "Try 'du --help' for more information.\n",
        0,
    ),
    (
        "mkdir -p d/e; "
        "printf 12345 > d/e/f; "
        "printf 1 > d/g; "
        "du -ab d | sort -k2",
        "6\td\n5\td/e\n5\td/e/f\n1\td/g\n",
        "",
        0,
    ),
    (
        "mkdir -p d/e; "
        "printf 12345 > d/e/f; "
        "printf 1 > d/g; "
        "du -b d | sort -k2",
        "6\td\n5\td/e\n",
        "",
        0,
    ),
    (
        "mkdir -p d/e; printf 12345 > d/e/f; printf 1 > d/g; du -sb d",
        "6\td\n",
        "",
        0,
    ),
    (
        "mkdir -p d/e; "
        "printf 12345 > d/e/f; "
        "printf 1 > d/g; "
        "du -b --max-depth=1 d | sort -k2",
        "6\td\n5\td/e\n",
        "",
        0,
    ),
    (
        "mkdir -p d/e; printf 12345 > d/e/f; printf 1 > d/g; du -bd 0 d",
        "6\td\n",
        "",
        0,
    ),
    (
        "mkdir -p d/e; "
        "printf 12345 > d/e/f; "
        "printf 1 > d/g; "
        "du -ab --exclude=g d | sort -k2",
        "5\td\n5\td/e\n5\td/e/f\n",
        "",
        0,
    ),
    (
        "mkdir -p d/e; "
        "printf 12345 > d/e/f; "
        "printf 1 > d/g; "
        "printf 'g\\n' > ex; "
        "du -ab --exclude-from=ex d | sort -k2",
        "5\td\n5\td/e\n5\td/e/f\n",
        "",
        0,
    ),
    (
        "mkdir -p d/e; "
        "printf 12345 > d/e/f; "
        "printf 1 > d/g; "
        "du -ab -X nope d; "
        "echo rc=$?",
        "rc=1\n",
        "du: nope: No such file or directory\n"
        "Try 'du --help' for more information.\n",
        0,
    ),
    (
        "mkdir -p d/e; "
        "printf 12345 > d/e/f; "
        "printf 1 > d/g; "
        "du -Sb d | sort -k2",
        "1\td\n5\td/e\n",
        "",
        0,
    ),
    (
        "mkdir -p d/e; "
        "printf 12345 > d/e/f; "
        "printf 1 > d/g; "
        "du -ab --threshold=2 d | sort -k2",
        "6\td\n5\td/e\n5\td/e/f\n",
        "",
        0,
    ),
    (
        "mkdir -p d/e; "
        "printf 12345 > d/e/f; "
        "printf 1 > d/g; "
        "du -ab --threshold=-2 d | sort -k2",
        "1\td/g\n",
        "",
        0,
    ),
    (
        "mkdir -p d/e; "
        "printf 12345 > d/e/f; "
        "printf 1 > d/g; "
        "du -ab -t x d; "
        "echo rc=$?",
        "rc=1\n",
        "du: invalid -t argument 'x'\n",
        0,
    ),
    (
        "mkdir -p d/e; "
        "printf 12345 > d/e/f; "
        "printf 1 > d/g; "
        "du --inodes d | sort -k2",
        "4\td\n2\td/e\n",
        "",
        0,
    ),
    (
        "mkdir -p d/e; "
        "printf 12345 > d/e/f; "
        "printf 1 > d/g; "
        "du --inodes -a d | sort -k2",
        "4\td\n2\td/e\n1\td/e/f\n1\td/g\n",
        "",
        0,
    ),
    (
        "mkdir -p d/e; printf 12345 > d/e/f; printf 1 > d/g; du --inodes -s d",
        "4\td\n",
        "",
        0,
    ),
    (
        "mkdir -p d/e; printf 12345 > d/e/f; printf 1 > d/g; du -cb d/g d/e/f",
        "1\td/g\n5\td/e/f\n6\ttotal\n",
        "",
        0,
    ),
    (
        "mkdir -p d/e; "
        "printf 12345 > d/e/f; "
        "printf 1 > d/g; "
        "du -bc d d | sort -k2",
        "6\td\n5\td/e\n6\ttotal\n",
        "",
        0,
    ),
    (
        "mkdir -p d/e; "
        "printf 12345 > d/e/f; "
        "printf 1 > d/g; "
        "du -bl d d | sort -k2",
        "6\td\n6\td\n5\td/e\n5\td/e\n",
        "",
        0,
    ),
    (
        "mkdir -p d/e; "
        "printf 12345 > d/e/f; "
        "printf 1 > d/g; "
        "du -b d d/e | sort -k2",
        "6\td\n5\td/e\n",
        "",
        0,
    ),
    (
        "mkdir -p d/e; "
        "printf 12345 > d/e/f; "
        "printf 1 > d/g; "
        "printf 'd/g\\0d/e/f\\0' > list; "
        "du -b --files0-from=list",
        "1\td/g\n5\td/e/f\n",
        "",
        0,
    ),
    (
        "mkdir -p d/e; "
        "printf 12345 > d/e/f; "
        "printf 1 > d/g; "
        "printf 'd/g\\0\\0' > list; "
        "du -b --files0-from=list; "
        "echo rc=$?",
        "1\td/g\nrc=1\n",
        "du: list:2: invalid zero-length file name\n",
        0,
    ),
    (
        "mkdir -p d/e; "
        "printf 12345 > d/e/f; "
        "printf 1 > d/g; "
        "printf -- '-\\0' | du -b --files0-from=-; "
        "echo rc=$?",
        "rc=1\n",
        "du: when reading file names from stdin, no file name of '-' allowed\n",
        0,
    ),
    (
        "mkdir -p d/e; "
        "printf 12345 > d/e/f; "
        "printf 1 > d/g; "
        "du -b --files0-from=nope; "
        "echo rc=$?",
        "rc=1\n",
        "du: cannot open 'nope' for reading: No such file or directory\n",
        0,
    ),
    (
        "mkdir -p d/e; "
        "printf 12345 > d/e/f; "
        "printf 1 > d/g; "
        "printf 'd/g\\0' > list; "
        "du -b --files0-from=list d; "
        "echo rc=$?",
        "rc=1\n",
        "du: extra operand 'd'\n"
        "file operands cannot be combined with --files0-from\n"
        "Try 'du --help' for more information.\n",
        0,
    ),
    (
        "mkdir -p d/e; "
        "printf 12345 > d/e/f; "
        "printf 1 > d/g; "
        "du -b --files0-from=d; "
        "echo rc=$?",
        "rc=1\n",
        "du: d: read error: Is a directory\n",
        0,
    ),
    (
        "mkdir -p d/e; "
        "printf 12345 > d/e/f; "
        "printf 1 > d/g; "
        "du -bs --max-depth=1 d; "
        "echo rc=$?",
        "rc=1\n",
        "du: warning: summarizing conflicts with --max-depth=1\n"
        "Try 'du --help' for more information.\n",
        0,
    ),
    (
        "mkdir -p d/e; "
        "printf 12345 > d/e/f; "
        "printf 1 > d/g; "
        "du -b nope d/g; "
        "echo rc=$?",
        "1\td/g\nrc=1\n",
        "du: cannot access 'nope': No such file or directory\n",
        0,
    ),
    (
        "mkdir -p d/e; "
        "printf 12345 > d/e/f; "
        "printf 1 > d/g; "
        "du -B1 -a d | sort -k2",
        "16384\td\n8192\td/e\n4096\td/e/f\n4096\td/g\n",
        "",
        0,
    ),
    (
        "mkdir -p d/e; "
        "printf 12345 > d/e/f; "
        "printf 1 > d/g; "
        "du -B K -s --apparent-size d",
        "1K\td\n",
        "",
        0,
    ),
    (
        "mkdir -p d/e; "
        "printf 12345 > d/e/f; "
        "printf 1 > d/g; "
        "du -B x d; "
        "echo rc=$?",
        "rc=1\n",
        "du: invalid -B argument 'x'\n",
        0,
    ),
    (
        "mkdir -p d/e; "
        "printf 12345 > d/e/f; "
        "printf 1 > d/g; "
        "du -k --apparent-size -s d",
        "1\td\n",
        "",
        0,
    ),
    (
        "mkdir -p d/e; "
        "printf 12345 > d/e/f; "
        "printf 1 > d/g; "
        "du -m --apparent-size -s d",
        "1\td\n",
        "",
        0,
    ),
    (
        "mkdir -p d/e; "
        "printf 12345 > d/e/f; "
        "printf 1 > d/g; "
        "du --si --apparent-size -s d",
        "6\td\n",
        "",
        0,
    ),
    (
        "mkdir -p d/e; "
        "printf 12345 > d/e/f; "
        "printf 1 > d/g; "
        "du -h --apparent-size -s d",
        "6\td\n",
        "",
        0,
    ),
    (
        "mkdir -p d/e; "
        "printf 12345 > d/e/f; "
        "touch -d '2000-01-02 03:04' d/e/f d/e d/g d; "
        "du -ab --time d | sort -k3",
        "5\t2000-01-02 03:04\td\n"
        "5\t2000-01-02 03:04\td/e\n"
        "5\t2000-01-02 03:04\td/e/f\n"
        "0\t2000-01-02 03:04\td/g\n",
        "",
        0,
    ),
    (
        "mkdir -p d/e; "
        "printf 12345 > d/e/f; "
        "touch -d '2000-01-02 03:04' d/e/f d/e d/g d; "
        "du -sb --time --time-style=+%Y d",
        "5\t2000\td\n",
        "",
        0,
    ),
    (
        "mkdir -p d/e; "
        "printf 12345 > d/e/f; "
        "touch -d '2000-01-02 03:04' d/e/f d/e d/g d; "
        "du -sb --time --time-style=full-iso d",
        "5\t2000-01-02 03:04:00.000000000 +0000\td\n",
        "",
        0,
    ),
    (
        "mkdir -p d/e; "
        "printf 12345 > d/e/f; "
        "touch -d '2000-01-02 03:04' d/e/f d/e d/g d; "
        "du -sb --time --time-style=iso d",
        "5\t2000-01-02\td\n",
        "",
        0,
    ),
    (
        "mkdir -p d/e; "
        "printf 12345 > d/e/f; "
        "touch -d '2000-01-02 03:04' d/e/f d/e d/g d; "
        "du -sb --time --time-style=long-iso d",
        "5\t2000-01-02 03:04\td\n",
        "",
        0,
    ),
    (
        "mkdir -p d/e; printf 12345 > d/e/f; du -sb --time=atime d | cut -f1",
        "5\n",
        "",
        0,
    ),
    (
        "mkdir -p d/e; "
        "printf 12345 > d/e/f; "
        "du -sb --time=bogus d; "
        "echo rc=$?",
        "rc=1\n",
        "du: invalid argument 'bogus' for '--time'\n"
        "Valid arguments are:\n"
        "  - 'atime', 'access', 'use'\n"
        "  - 'ctime', 'status'\n"
        "Try 'du --help' for more information.\n",
        0,
    ),
    (
        "mkdir -p d/e; "
        "printf 12345 > d/e/f; "
        "du -sb --time-style=bogus --time d; "
        "echo rc=$?",
        "rc=1\n",
        "du: invalid argument 'bogus' for 'time style'\n"
        "Valid arguments are:\n"
        "  - 'full-iso'\n"
        "  - 'long-iso'\n"
        "  - 'iso'\n"
        "Try 'du --help' for more information.\n",
        0,
    ),
    (
        "mkdir -p d/e; printf 12345 > d/e/f; du -b -x d | sort -k2",
        "5\td\n5\td/e\n",
        "",
        0,
    ),
    (
        "mkdir -p d/e; "
        "printf 12345 > d/e/f; "
        "ln -s e d/l; "
        "du -abP d | sort -k2",
        "6\td\n5\td/e\n5\td/e/f\n1\td/l\n",
        "",
        0,
    ),
    (
        "mkdir -p d/e; printf 12345 > d/e/f; ln -s d l; du -bH l",
        "5\tl/e\n5\tl\n",
        "",
        0,
    ),
    (
        "mkdir -p d/e; printf 12345 > d/e/f; ln -s d l; du -bD l",
        "5\tl/e\n5\tl\n",
        "",
        0,
    ),
    (
        "mkdir -p d/e; printf 12345 > d/e/f; du -b d/e/f d/e/f",
        "5\td/e/f\n",
        "",
        0,
    ),
    (
        "mkdir -p d/e; printf 12345 > d/e/f; du -bl d/e/f d/e/f",
        "5\td/e/f\n5\td/e/f\n",
        "",
        0,
    ),
    (
        "mkdir -p d/e; printf 12345 > d/e/f; du -s -a d; echo rc=$?",
        "rc=1\n",
        "du: cannot both summarize and show all entries\n"
        "Try 'du --help' for more information.\n",
        0,
    ),
    (
        "mkdir -p d/e; "
        "printf 12345 > d/e/f; "
        "du -ab --null d | od -c | tail -2 | head -1",
        "0000020   d  \\0\n",
        "",
        0,
    ),
    (
        "mkdir -p d/e; printf 12345 > d/e/f; cd d; du -ab | sort -k2",
        "5\t.\n5\t./e\n5\t./e/f\n",
        "",
        0,
    ),
    (
        "mkdir -p d/e; printf 12345 > d/e/f; du -ab d/ | sort -k2",
        "5\td/\n5\td/e\n5\td/e/f\n",
        "",
        0,
    ),
    (
        "mkdir -p d/e; printf 12345 > d/e/f; du -ab ./d | sort -k2",
        "5\t./d\n5\t./d/e\n5\t./d/e/f\n",
        "",
        0,
    ),
    (
        "mkdir -p d/e; printf 12345 > d/e/f; du -b --summarize --total d d/e",
        "5\td\n5\ttotal\n",
        "",
        0,
    ),
    (
        "mkdir -p d/e; printf 12345 > d/e/f; du --apparent-size --inodes -s d",
        "3\td\n",
        "du: warning: options --apparent-size and -b are ineffective with --inodes\n",
        0,
    ),
    (
        "printf abc > f; du -bL /dev/stdin < f; echo rc=$?",
        "3\t/dev/stdin\nrc=0\n",
        "",
        0,
    ),
    (
        "printf abc > f; du -bD /dev/stdin < f; echo rc=$?",
        "3\t/dev/stdin\nrc=0\n",
        "",
        0,
    ),
    # du's option loop goes on past each word getopt refuses: each is
    # reported in turn with a bad depth, a bad -t, -B or --time ends the
    # loop, and the hint follows.
    (
        "du --all=x --nope",
        "",
        "du: option '--all' doesn't allow an argument\n"
        "du: unrecognized option '--nope'\n"
        "Try 'du --help' for more information.\n",
        1,
    ),
    (
        "du --ex --nope",
        "",
        "du: option '--ex' is ambiguous; possibilities: '--exclude' "
        "'--exclude-from'\n"
        "du: unrecognized option '--nope'\n"
        "Try 'du --help' for more information.\n",
        1,
    ),
    (
        "du --exclude",
        "",
        "du: option '--exclude' requires an argument\n"
        "Try 'du --help' for more information.\n",
        1,
    ),
    (
        "du --max-depth=1 --nope",
        "",
        "du: unrecognized option '--nope'\n"
        "Try 'du --help' for more information.\n",
        1,
    ),
    (
        "du --max-depth=x --nope",
        "",
        "du: invalid maximum depth 'x'\n"
        "du: unrecognized option '--nope'\n"
        "Try 'du --help' for more information.\n",
        1,
    ),
    (
        "du --nope --bogus",
        "",
        "du: unrecognized option '--nope'\n"
        "du: unrecognized option '--bogus'\n"
        "Try 'du --help' for more information.\n",
        1,
    ),
    (
        "du --nope --exclude",
        "",
        "du: unrecognized option '--nope'\n"
        "du: option '--exclude' requires an argument\n"
        "Try 'du --help' for more information.\n",
        1,
    ),
    (
        "du --nope --time=bogus",
        "",
        "du: unrecognized option '--nope'\n"
        "du: invalid argument 'bogus' for '--time'\n"
        "Valid arguments are:\n"
        "  - 'atime', 'access', 'use'\n"
        "  - 'ctime', 'status'\n"
        "Try 'du --help' for more information.\n",
        1,
    ),
    (
        "du --nope -B x",
        "",
        "du: unrecognized option '--nope'\ndu: invalid -B argument 'x'\n",
        1,
    ),
    (
        "du --nope -d",
        "",
        "du: unrecognized option '--nope'\n"
        "du: option requires an argument -- 'd'\n"
        "Try 'du --help' for more information.\n",
        1,
    ),
    (
        "du --nope -d x",
        "",
        "du: unrecognized option '--nope'\n"
        "du: invalid maximum depth 'x'\n"
        "Try 'du --help' for more information.\n",
        1,
    ),
    (
        "du --nope -s -a",
        "",
        "du: unrecognized option '--nope'\n"
        "Try 'du --help' for more information.\n",
        1,
    ),
    (
        "du --time-style=bogus --nope",
        "",
        "du: unrecognized option '--nope'\n"
        "Try 'du --help' for more information.\n",
        1,
    ),
    (
        "du --time-style=bogus --time --nope",
        "",
        "du: unrecognized option '--nope'\n"
        "Try 'du --help' for more information.\n",
        1,
    ),
    (
        "du --time=atime --nope",
        "",
        "du: unrecognized option '--nope'\n"
        "Try 'du --help' for more information.\n",
        1,
    ),
    (
        "du --time=bogus --nope",
        "",
        "du: invalid argument 'bogus' for '--time'\n"
        "Valid arguments are:\n"
        "  - 'atime', 'access', 'use'\n"
        "  - 'ctime', 'status'\n"
        "Try 'du --help' for more information.\n",
        1,
    ),
    (
        "du --time=bogus -d",
        "",
        "du: invalid argument 'bogus' for '--time'\n"
        "Valid arguments are:\n"
        "  - 'atime', 'access', 'use'\n"
        "  - 'ctime', 'status'\n"
        "Try 'du --help' for more information.\n",
        1,
    ),
    (
        "du -B x --nope",
        "",
        "du: invalid -B argument 'x'\n",
        1,
    ),
    (
        "du -d",
        "",
        "du: option requires an argument -- 'd'\n"
        "Try 'du --help' for more information.\n",
        1,
    ),
    (
        "du -d x --exclude",
        "",
        "du: invalid maximum depth 'x'\n"
        "du: option '--exclude' requires an argument\n"
        "Try 'du --help' for more information.\n",
        1,
    ),
    (
        "du -d x --nope",
        "",
        "du: invalid maximum depth 'x'\n"
        "du: unrecognized option '--nope'\n"
        "Try 'du --help' for more information.\n",
        1,
    ),
    (
        "du -d x --nope --time=bogus",
        "",
        "du: invalid maximum depth 'x'\n"
        "du: unrecognized option '--nope'\n"
        "du: invalid argument 'bogus' for '--time'\n"
        "Valid arguments are:\n"
        "  - 'atime', 'access', 'use'\n"
        "  - 'ctime', 'status'\n"
        "Try 'du --help' for more information.\n",
        1,
    ),
    (
        "du -d x --nope a",
        "",
        "du: invalid maximum depth 'x'\n"
        "du: unrecognized option '--nope'\n"
        "Try 'du --help' for more information.\n",
        1,
    ),
    (
        "du -d x --time=bogus",
        "",
        "du: invalid maximum depth 'x'\n"
        "du: invalid argument 'bogus' for '--time'\n"
        "Valid arguments are:\n"
        "  - 'atime', 'access', 'use'\n"
        "  - 'ctime', 'status'\n"
        "Try 'du --help' for more information.\n",
        1,
    ),
    (
        "du -d x -d y --nope",
        "",
        "du: invalid maximum depth 'x'\n"
        "du: invalid maximum depth 'y'\n"
        "du: unrecognized option '--nope'\n"
        "Try 'du --help' for more information.\n",
        1,
    ),
    (
        "du -d x -t y --nope",
        "",
        "du: invalid maximum depth 'x'\ndu: invalid -t argument 'y'\n",
        1,
    ),
    (
        "du -d x -y",
        "",
        "du: invalid maximum depth 'x'\n"
        "du: invalid option -- 'y'\n"
        "Try 'du --help' for more information.\n",
        1,
    ),
    (
        "du -s -a --nope",
        "",
        "du: unrecognized option '--nope'\n"
        "Try 'du --help' for more information.\n",
        1,
    ),
    (
        "du -t x --nope",
        "",
        "du: invalid -t argument 'x'\n",
        1,
    ),
    (
        "du -y",
        "",
        "du: invalid option -- 'y'\nTry 'du --help' for more information.\n",
        1,
    ),
    (
        "du -X missing --nope",
        "",
        "du: missing: No such file or directory\n"
        "du: unrecognized option '--nope'\n"
        "Try 'du --help' for more information.\n",
        1,
    ),
    (
        "du --nope -X missing",
        "",
        "du: unrecognized option '--nope'\n"
        "du: missing: No such file or directory\n"
        "Try 'du --help' for more information.\n",
        1,
    ),
    (
        "du -X missing -d x",
        "",
        "du: missing: No such file or directory\n"
        "du: invalid maximum depth 'x'\n"
        "Try 'du --help' for more information.\n",
        1,
    ),
    (
        "printf 'x\\n' > p; du --nope -X missing -X p --bogus -X m2",
        "",
        "du: unrecognized option '--nope'\n"
        "du: missing: No such file or directory\n"
        "du: unrecognized option '--bogus'\n"
        "du: m2: No such file or directory\n"
        "Try 'du --help' for more information.\n",
        1,
    ),
    (
        "du -X missing -t y",
        "",
        "du: missing: No such file or directory\n"
        "du: invalid -t argument 'y'\n",
        1,
    ),
    (
        "du -ydx",
        "",
        "du: invalid option -- 'y'\n"
        "du: invalid maximum depth 'x'\n"
        "Try 'du --help' for more information.\n",
        1,
    ),
    (
        "du -yz",
        "",
        "du: invalid option -- 'y'\n"
        "du: invalid option -- 'z'\n"
        "Try 'du --help' for more information.\n",
        1,
    ),
    (
        "du -yd",
        "",
        "du: invalid option -- 'y'\n"
        "du: option requires an argument -- 'd'\n"
        "Try 'du --help' for more information.\n",
        1,
    ),
    (
        "du -ydxz",
        "",
        "du: invalid option -- 'y'\n"
        "du: invalid maximum depth 'xz'\n"
        "Try 'du --help' for more information.\n",
        1,
    ),
    (
        "du -y- --bogus",
        "",
        "du: invalid option -- 'y'\n"
        "du: invalid option -- '-'\n"
        "du: unrecognized option '--bogus'\n"
        "Try 'du --help' for more information.\n",
        1,
    ),
    (
        "du -y-d x",
        "",
        "du: invalid option -- 'y'\n"
        "du: invalid option -- '-'\n"
        "du: invalid maximum depth 'x'\n"
        "Try 'du --help' for more information.\n",
        1,
    ),
    (
        "du -y-",
        "",
        "du: invalid option -- 'y'\n"
        "du: invalid option -- '-'\n"
        "Try 'du --help' for more information.\n",
        1,
    ),
    (
        "printf 'x\\n' | du -B bogus -X -",
        "",
        "du: invalid -B argument 'bogus'\n",
        1,
    ),
    (
        "mkdir dd; du -X - -X missing < dd",
        "",
        "du: -: Is a directory\n"
        "du: missing: No such file or directory\n"
        "Try 'du --help' for more information.\n",
        1,
    ),
    (
        "printf 'x\\n' | du -X - -B bogus",
        "",
        "du: invalid -B argument 'bogus'\n",
        1,
    ),
    (
        "du -X missing -B bogus -X m2",
        "",
        "du: missing: No such file or directory\n"
        "du: invalid -B argument 'bogus'\n",
        1,
    ),
    (
        "du -X missing -d x -X m2 -t y -X m3",
        "",
        "du: missing: No such file or directory\n"
        "du: invalid maximum depth 'x'\n"
        "du: m2: No such file or directory\n"
        "du: invalid -t argument 'y'\n",
        1,
    ),
    (
        "mkdir -p d/s; printf '%0100d' 1 > d/f; printf '%0100d' 1 > d/s/g; "
        "du -b --apparent-size -a d/s d; du --inodes -s d/s d; du -s -b d d/s",
        "100\td/s/g\n100\td/s\n100\td/f\n100\td\n2\td/s\n2\td\n200\td\n",
        "",
        0,
    ),
    (
        "mkdir d; touch d/f; du --inodes --apparent-size -a d; du -d 0 "
        "--inodes -h d",
        "1\td/f\n2\td\n2\td\n",
        "du: warning: options --apparent-size and -b are ineffective with "
        "--inodes\n",
        0,
    ),
]


@pytest.mark.asyncio
@pytest.mark.parametrize(("line", "stdout", "stderr", "status"), GNU_DU)
async def test_du_answers_as_gnu_coreutils_does(line, stdout, stderr, status):
    # Outputs from GNU coreutils 9.7 (debian:stable-slim), each line in a
    # fresh directory.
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


GNU_DU_REFUSALS = [
    (
        [
            ("readdir", "/d", "EACCES"),
            ("read_tree", "/d", "EACCES"),
        ],
        "mkdir d; printf a > d/f; du -a | sort; echo rc=$?",
        "4\t./d\n8\t.\nrc=0\n",
        "du: cannot read directory './d': Permission denied\n",
        0,
    ),
    (
        [
            ("stat", "/d/f", "EACCES"),
            ("read", "/d/f", "EACCES"),
            ("readdir", "/d", "EACCES"),
            ("read_tree", "/d", "EACCES"),
        ],
        "mkdir d; printf a > d/f; du d; echo rc=$?",
        "4\td\nrc=1\n",
        "du: cannot read directory 'd': Permission denied\n",
        0,
    ),
    (
        [
            ("stat", "/d/f", "EACCES"),
            ("read", "/d/f", "EACCES"),
            ("readdir", "/d", "EACCES"),
            ("read_tree", "/d", "EACCES"),
        ],
        "mkdir d; printf a > d/f; du -s d; echo rc=$?",
        "4\td\nrc=1\n",
        "du: cannot read directory 'd': Permission denied\n",
        0,
    ),
    (
        [
            ("stat", "/d/e", "EACCES"),
            ("readdir", "/d", "EACCES"),
            ("read_tree", "/d", "EACCES"),
            ("arm", "/.arm", "ENOENT"),
        ],
        "mkdir d d/e; test -e .arm; du d/e; echo rc=$?",
        "rc=1\n",
        "du: cannot access 'd/e': Permission denied\n",
        0,
    ),
]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("faults", "line", "stdout", "stderr", "status"), GNU_DU_REFUSALS
)
async def test_du_refusals_answer_as_gnu_does(
    faults, line, stdout, stderr, status
):
    # Outputs from GNU coreutils 9.7 (debian:stable-slim) run as an unprivileged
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


def test_an_integer_depth_reaches_the_scan_as_its_digits():
    """A caller's flags may hold a depth as an integer, which du's scan
    reads as the digits a line would have typed."""
    parsed = parse_flags(Context(flags={"max_depth": 1}))
    assert isinstance(parsed, DuFlags)
    assert parsed.max_depth == 1


def test_a_bare_time_after_a_word_shows_the_modification_time():
    """GNU du sets the clock at each --time, one with no word to the
    modification time (coreutils 9.7: `du --time=atime --time f` shows f's
    mtime), and still checks the word before it."""
    parsed = parse_flags(
        Context(
            flags=parse_to_kwargs(
                parse_command(SPECS["du"], ["--time=atime", "--time"], "/")
            )
        )
    )
    assert isinstance(parsed, DuFlags)
    assert parsed.time is LsTimeKind.MTIME
    refused = parse_flags(
        Context(
            flags=parse_to_kwargs(
                parse_command(SPECS["du"], ["--time=bogus", "--time"], "/")
            )
        )
    )
    assert isinstance(refused, IOResult)
    assert refused.exit_code == 1


@pytest.mark.asyncio
async def test_a_bad_block_size_is_refused_before_stdin_is_read():
    """GNU du's loop stops at a bad -B before it comes to a later `-X -`,
    so an open pipe never holds up the refusal (coreutils 9.7)."""

    def unread(path: PathSpec) -> AsyncIterator[bytes]:
        raise AssertionError(f"read {path.raw_path}")

    refused = await read_flags(
        Context(
            flags=parse_line_flags(
                ["-B", "bogus", "-X", "-"], SPECS["du"], "du", "/"
            ).flag_kwargs
        ),
        unread,
    )
    assert isinstance(refused, IOResult)
    assert (refused.stderr, refused.exit_code) == (
        b"du: invalid -B argument 'bogus'\n",
        1,
    )


# GNU du's loop reads each -X file where it was typed and ends at a bad -B,
# so a file typed after it is never opened (a FIFO there would hold up the
# refusal) and one typed before it is (coreutils 9.7).
BLOCK_SIZE_ORDERS = [
    (["-B", "bogus", "-X", "p"], []),
    (["-X", "p", "-B", "bogus"], ["p"]),
]


@pytest.mark.asyncio
@pytest.mark.parametrize(("argv", "opened"), BLOCK_SIZE_ORDERS)
async def test_a_bad_block_size_ends_the_exclude_reads_after_it(argv, opened):
    read: list[str] = []

    async def reader(path: PathSpec) -> AsyncIterator[bytes]:
        read.append(path.raw_path)
        yield b"x\n"

    refused = await read_flags(
        Context(
            flags=parse_line_flags(argv, SPECS["du"], "du", "/").flag_kwargs
        ),
        reader,
    )
    assert isinstance(refused, IOResult)
    assert (refused.stderr, refused.exit_code, read) == (
        b"du: invalid -B argument 'bogus'\n",
        1,
        opened,
    )


@pytest.mark.asyncio
@pytest.mark.parametrize(("argv", "opened"), BLOCK_SIZE_ORDERS)
async def test_a_bad_block_size_ends_the_exclude_reads_before_a_refused_word(
    argv, opened
):
    read: list[str] = []

    class SessionFiles:
        async def read(self, path: PathSpec) -> bytes:
            read.append(path.raw_path)
            return b"x\n"

    async def unexpanded(path: PathSpec) -> list[PathSpec]:
        raise AssertionError(f"expanded {path.raw_path}")

    refused = await loop_option_error(
        "du",
        parse_line_flags([*argv, "--nope"], SPECS["du"], "du", "/"),
        Context(vfs=SessionFiles()),  # type: ignore[arg-type]
        unexpanded,
    )
    assert (refused, read) == (
        (b"du: invalid -B argument 'bogus'\n", 1),
        opened,
    )
