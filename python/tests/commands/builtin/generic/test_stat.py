import asyncio
from functools import partial

import pytest

from mirage.commands.builtin.generic.stat import stat
from mirage.io.errors import MemoryExhausted
from mirage.io.memory import MemoryBudget, run_with_memory
from mirage.io.types import materialize
from mirage.policy import Action, Deny, Policy, VfsContext
from mirage.types import (
    DEVICE_NUMBERS_KEY,
    LINK_TARGET_KEY,
    CapacityResult,
    CapacityState,
    ContentType,
    FileStat,
    FileType,
    MountMode,
    PathSpec,
)
from mirage.utils.stat_view import DIR_SIZE
from mirage.vfs.ram import RAMVFS
from mirage.view.types import LinkView
from mirage.workspace import Workspace
from tests.fixtures.fault_ram import FaultRAM
from tests.fixtures.vfs_io import OverlayRAM as _OverlayRAMVFS
from tests.fixtures.vfs_io import run_text as _run

_MTIME = "2026-01-02T15:30:45Z"
_MTIME_SHOWN = "2026-01-02 15:30:45.000000000 +0000"
_MTIME_EPOCH = "1767367845"


def _fs(**kw: object) -> FileStat:
    base: dict[str, object] = dict(
        name="f.txt",
        size=6,
        modified=_MTIME,
        type=FileType.FILE,
        content=ContentType.TEXT,
    )
    base.update(kw)
    if base.get("type") is not FileType.FILE and "content" not in kw:
        base.pop("content", None)
    return FileStat(**base)


async def _const_stat(fs: FileStat, _p: PathSpec) -> FileStat:
    return fs


async def _render(fmt: str, fs: FileStat) -> str:
    out, io = await stat(
        [PathSpec.from_str_path("/data/f.txt")],
        stat_fn=partial(_const_stat, fs),
        c=fmt,
    )
    assert io.exit_code == 0
    return (await materialize(out)).decode().rstrip("\n")


async def _render_named(fmt: str, name: str) -> str:
    """Render one directive for an operand typed as ``name``.

    Args:
        fmt (str): the format string.
        name (str): the operand, kept verbatim for %n and %N.
    """
    out, io = await stat(
        [PathSpec.from_str_path(name)],
        stat_fn=partial(_const_stat, _fs()),
        c=fmt,
    )
    assert io.exit_code == 0
    return (await materialize(out)).decode().rstrip("\n")


@pytest.mark.asyncio
async def test_default_record_sizes_a_directory_as_percent_s_does():
    # A directory is DIR_SIZE whatever the backend put in size: None for
    # a synthetic one, a subtree total for a Graph folder. A file keeps
    # its own size, None when unknown.
    cases = [
        (_fs(type=FileType.DIRECTORY, size=None), f"  Size: {DIR_SIZE} "),
        (_fs(type=FileType.DIRECTORY, size=123456), f"  Size: {DIR_SIZE} "),
        (_fs(size=None), "  Size: - "),
        (_fs(type=FileType.FIFO, size=None), "  Size: 0 "),
    ]
    for fs, want in cases:
        out, io = await stat(
            [PathSpec.from_str_path("/data/f.txt")],
            stat_fn=partial(_const_stat, fs),
        )
        assert io.exit_code == 0
        assert want in (await materialize(out)).decode()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "fs,want",
    [
        # No mode is GNU's 0644 file default, as ls -l falls back to.
        (_fs(mode=None), "644 -rw-r--r-- 81a4"),
        # A special bit keeps the high octal digit and renders as s/S/t/T.
        (_fs(mode=0o4644), "4644 -rwSr--r-- 89a4"),
        (
            _fs(type=FileType.DIRECTORY, size=None, mode=None),
            "755 drwxr-xr-x 41ed",
        ),
        # A FIFO carries its own type bits, rw------- by default (GNU:
        # `stat -L -c '%a %A %f' <(true)`).
        (_fs(type=FileType.FIFO, size=None, mode=None), "600 prw------- 1180"),
        (
            _fs(type=FileType.FIFO, size=None, mode=0o4755),
            "4755 prwsr-xr-x 19ed",
        ),
    ],
)
async def test_mode_directives(fs, want):
    assert await _render("%a %A %f", fs) == want


@pytest.mark.asyncio
async def test_printf_flags_width_precision():
    # The flag/width prefix must not be mistaken for the directive char.
    assert await _render("%04a", _fs(mode=0o644)) == "0644"
    assert await _render("%#a", _fs(mode=0o4755)) == "04755"
    assert await _render("%-8a|", _fs(mode=0o4755)) == "4755    |"
    assert await _render("%6s", _fs(size=1)) == "     1"
    assert await _render("%-6s|", _fs(size=1)) == "1     |"
    # width applies to the sentinel too; precision truncates string values.
    assert await _render("%5i", _fs()) == "    ?"
    assert await _render("%.3F", _fs()) == "reg"


@pytest.mark.asyncio
async def test_precision_pads_an_id_and_cuts_a_name():
    root = _fs(uid=0, gid=0)
    assert await _render("[%.5u] [%.5g] [%.2U:%.2G]", root) == (
        "[00000] [00000] [ro:ro]"
    )
    assert await _render("[%.0u] [%08u] [%08.3u]", root) == (
        "[] [00000000] [     000]"
    )
    assert await _render("[%.2U] [%.5u]", _fs(uid=1000)) == "[UN] [01000]"


@pytest.mark.asyncio
async def test_precision_and_width_count_bytes():
    assert await _render_named("[%.2n] [%.3n] [%-8n]", "équipe") == (
        "[é] [éq] [équipe ]"
    )
    out, _ = await stat(
        [PathSpec.from_str_path("équipe")],
        stat_fn=partial(_const_stat, _fs()),
        c="[%.1n]",
    )
    assert await materialize(out) == b"[\xc3]\n"


@pytest.mark.asyncio
async def test_a_field_past_int_max_prints_nothing():
    assert await _render("a%.2147483648ub", _fs()) == "ab"
    assert await _render("[%4294967296n] [%.2147483648U]", _fs()) == "[] []"
    assert await _render("a%." + "0" * 5000 + "5ub", _fs(uid=0)) == "a00000b"


# Pinned against GNU coreutils 9.7 on debian:stable-slim under LC_ALL=C.
# Single quotes are the rule; a name whose only awkward character is an
# apostrophe reads better in double quotes and GNU renders that one case
# that way, but any other shell character (or an unprintable one, a byte
# past ASCII included) sends it back to single quotes.
_GNU_QUOTED = [
    ("a'b", '"a\'b"'),
    ("a'b$c", "'a'\\''b$c'"),
    ("a\tb", "'a'$'\\t''b'"),
    # A leading escape keeps the empty quotes; a trailing one does not.
    ("\ta", "''$'\\t''a'"),
    ("café", "'caf'$'\\303\\251'"),
    ("a'béc", "'a'\\''b'$'\\303\\251''c'"),
]


@pytest.mark.asyncio
@pytest.mark.parametrize("name,quoted", _GNU_QUOTED)
async def test_quoted_name_is_shell_safe(name: str, quoted: str):
    assert await _render_named("%N", name) == quoted


@pytest.mark.asyncio
async def test_a_link_target_is_quoted_by_the_same_rule():
    """The target is a second field, so it gets its own quoting."""
    assert (
        await _render("%N", _link_fs("a'b$c"))
        == "'/data/f.txt' -> 'a'\\''b$c'"
    )
    assert await _render("%N", _link_fs("a'b")) == "'/data/f.txt' -> \"a'b\""
    assert (
        await _render("%N", _link_fs("a\tb"))
        == "'/data/f.txt' -> 'a'$'\\t''b'"
    )


@pytest.mark.asyncio
async def test_owner_directives():
    owned = _fs(uid=1000, gid=65534)
    assert await _render("%u", owned) == "1000"
    assert await _render("%U", owned) == "UNKNOWN"
    assert await _render("%g", owned) == "65534"
    assert await _render("%G", owned) == "nogroup"
    # No owner on the entry: the session's, root outside a workspace.
    bare = _fs(uid=None, gid=None)
    assert await _render("%u %U %g %G", bare) == "0 root 0 root"


@pytest.mark.asyncio
async def test_time_directives():
    fs = _fs(modified=_MTIME, ctime=_MTIME, atime="2026-03-04T05:06:07Z")
    assert await _render("%y", fs) == _MTIME_SHOWN
    assert await _render("%Y", fs) == _MTIME_EPOCH
    assert await _render("%z", fs) == _MTIME_SHOWN
    assert await _render("%Z", fs) == _MTIME_EPOCH
    assert await _render("%x", fs) == "2026-03-04 05:06:07.000000000 +0000"
    assert await _render("%X", fs) == "1772600767"


@pytest.mark.asyncio
async def test_atime_falls_back_to_mtime():
    fs = _fs(modified=_MTIME, atime=None)
    assert await _render("%x", fs) == _MTIME_SHOWN
    assert await _render("%X", fs) == _MTIME_EPOCH


@pytest.mark.asyncio
async def test_structural_constants():
    fs = _fs()
    assert await _render("%B", fs) == "512"
    # A regular file has no device identity.
    assert await _render("%r %R %t %T", fs) == "0 0 0 0"


@pytest.mark.asyncio
async def test_character_device_number_directives():
    fs = _fs(type=FileType.CHAR_DEVICE, extra={DEVICE_NUMBERS_KEY: (1, 3)})
    assert await _render("%r %R %t %T %Hr %Lr", fs) == "259 103 1 3 1 3"


@pytest.mark.asyncio
async def test_device_directives_split_the_mount_device():
    # glibc's major(3) and minor(3) split, with high bits in both halves.
    fs = _fs(dev=0x123456789ABC)
    assert (
        await _render("%d %D %Hd %Ld %08Ld", fs)
        == "20015998343868 123456789abc 6298 591751100 591751100"
    )
    assert (await _default(fs))[2] == (
        "Device: 6298,591751100\tInode: ?           Links: 1"
    )


@pytest.mark.asyncio
async def test_unbacked_directives_render_question_mark():
    fs = _fs()
    for spec in ("%i", "%d", "%D", "%m", "%C"):
        assert await _render(spec, fs) == "?", spec


@pytest.mark.asyncio
async def test_links_and_blocks_follow_what_ext4_allocates():
    assert await _render("%h %b %B %o", _fs(size=6)) == "1 8 512 4096"
    assert await _render("%h %b", _fs(size=0)) == "1 0"
    assert await _render("%h %b", _fs(size=6, nlink=3, blocks=24)) == "3 24"
    assert await _render("%h %b", _link_fs("t")) == "1 0"
    assert await _render("%b", _link_fs("t" * 60)) == "8"
    assert await _render("%s %b", _fs(size=None)) == "- ?"


@pytest.mark.asyncio
async def test_literal_percent_and_unknown_and_text():
    assert await _render("100%%", _fs()) == "100%"
    assert await _render("%q", _fs()) == "?"
    assert (
        await _render("size=%s type=%F", _fs(size=6))
        == "size=6 type=regular file"
    )


@pytest.mark.asyncio
async def test_long_incomplete_directive_is_linear():
    fmt = "%" + "0" * 10_000 + "!"
    assert await _render(fmt, _fs()) == "?"


@pytest.mark.asyncio
async def test_missing_operand_raises():
    with pytest.raises(ValueError, match="missing operand"):
        await stat([], stat_fn=partial(_const_stat, _fs()), c="%n")


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "f,refusal",
    [
        (False, "cannot statx '/data/gone'"),
        (True, "cannot read file system information for '/data/gone'"),
    ],
    ids=["stat", "file_system"],
)
async def test_stat_asks_for_its_operands_together(f, refusal):
    # The first operand's answer comes last; the report still follows
    # the operands, the missing one's line in its place.
    names = ["/data/a", "/data/gone", "/data/c"]
    flight = {"now": 0, "peak": 0}

    async def slow_stat(p: PathSpec) -> FileStat:
        flight["now"] += 1
        flight["peak"] = max(flight["peak"], flight["now"])
        for _ in range(len(names) - names.index(p.virtual)):
            await asyncio.sleep(0)
        flight["now"] -= 1
        if p.virtual == "/data/gone":
            raise FileNotFoundError(p.virtual)
        return _fs(name=p.virtual.rsplit("/", 1)[-1])

    out, io = await stat(
        [PathSpec.from_str_path(name) for name in names],
        stat_fn=slow_stat,
        c="%n",
        f=f,
    )
    assert await materialize(out) == b"/data/a\n/data/c\n"
    assert (io.exit_code, io.stderr) == (
        1,
        f"stat: {refusal}: No such file or directory\n".encode(),
    )
    assert flight["peak"] == len(names)


async def _quota_fs(_p: PathSpec) -> tuple[str, CapacityResult]:
    return "disk", CapacityResult(
        state=CapacityState.QUOTA,
        total=40960,
        used=16384,
        available=12288,
        inodes=100,
        inodes_used=40,
        inodes_free=50,
    )


@pytest.mark.asyncio
async def test_f_counts_a_quota_in_1k_blocks():
    out, io = await stat(
        [PathSpec.from_str_path("/data/f.txt")],
        stat_fn=partial(_const_stat, _fs()),
        c="%T %S %b %f %a %c %d %i %5l|",
        f=True,
        statfs=_quota_fs,
    )
    assert io.exit_code == 0
    assert (
        await materialize(out)
    ).decode() == "disk 1024 40 24 12 100 60 ?     ?|\n"


@pytest.mark.asyncio
async def test_f_without_a_workspace_knows_no_file_system():
    out, io = await stat(
        [PathSpec.from_str_path("/data/f.txt")],
        stat_fn=partial(_const_stat, _fs()),
        c="%n %T %b %05c",
        f=True,
    )
    assert (await materialize(out)).decode() == "/data/f.txt - -     -\n"


@pytest.mark.asyncio
async def test_stat_reflects_overlay_chmod_chown():
    vfs = _OverlayRAMVFS()
    vfs._store.files["/f.txt"] = b"hello"
    ws = Workspace({"/data/": (vfs, MountMode.WRITE)}, mode=MountMode.WRITE)
    await _run(ws, "chmod 600 /data/f.txt")
    await _run(ws, "chown 501:nogroup /data/f.txt")
    code, out, _ = await _run(ws, 'stat -c "%a %u %g %G" /data/f.txt')
    assert code == 0
    assert out == "600 501 65534 nogroup\n"


@pytest.mark.asyncio
async def test_owner_defaults_to_the_profile():
    vfs = RAMVFS()
    vfs._store.files["/f.txt"] = b"hello"
    ws = Workspace(
        {"/data/": (vfs, MountMode.WRITE)},
        mode=MountMode.WRITE,
        profiles={"agent7": {}},
        profile="agent7",
    )
    code, out, _ = await _run(ws, 'stat -c "%U:%G" /data/f.txt')
    assert code == 0
    # The session's profile is both its user and its group.
    assert out == "agent7:agent7\n"


@pytest.mark.asyncio
async def test_owner_without_a_profile_is_root():
    vfs = RAMVFS()
    vfs._store.files["/f.txt"] = b"hello"
    ws = Workspace({"/data/": (vfs, MountMode.WRITE)}, mode=MountMode.WRITE)
    code, out, _ = await _run(ws, 'stat -c "%U:%G" /data/f.txt')
    assert code == 0
    assert out == "root:root\n"


def _link_fs(target: str = "/data/f.txt") -> FileStat:
    return FileStat(
        name="link",
        size=len(target.encode()),
        modified=_MTIME,
        type=FileType.SYMLINK,
        extra={LINK_TARGET_KEY: target},
    )


def _link_lookup(virtual: str) -> FileStat | None:
    return _link_fs() if virtual.endswith("link") else None


async def _always_exists(virtual: str) -> bool:
    return True


async def _no_target(virtual: str) -> FileStat | None:
    return None


_LINKS = LinkView(
    stat_at=_link_lookup,
    subtree=lambda directory: [],
    resolve=lambda virtual: virtual,
    exists=_always_exists,
    target_stat=_no_target,
)


@pytest.mark.asyncio
async def test_dash_l_dereferences_instead_of_reporting_the_link():
    out, io = await stat(
        [PathSpec.from_str_path("/data/link")],
        stat_fn=partial(_const_stat, _fs()),
        links=_LINKS,
        L=True,
    )
    assert io.exit_code == 0
    text = (await materialize(out)).decode()
    assert "  File: /data/link\n" in text
    assert "regular file" in text


@pytest.mark.asyncio
async def test_format_directives_describe_a_link_as_gnu_does():
    """%F names the type, %A the mode string, %f the type bits."""
    assert await _render("%F", _link_fs()) == "symbolic link"
    assert await _render("%A", _link_fs()) == "lrwxrwxrwx"
    assert (await _render("%f", _link_fs())) == "a1ff"


@pytest.mark.asyncio
async def test_link_size_is_the_target_string_length():
    assert await _render("%s", _link_fs("/a/very/long/target")) == str(
        len("/a/very/long/target")
    )


@pytest.mark.asyncio
async def test_default_stat_layout_and_unknown_metadata():
    info = _fs(size=None, modified=None, ctime=None)
    out, io = await stat(
        [PathSpec.from_str_path("/data/f.txt")],
        stat_fn=partial(_const_stat, info),
    )
    assert io.exit_code == 0
    assert (await materialize(out)).decode() == (
        "  File: /data/f.txt\n"
        "  Size: -         \tBlocks: ?          "
        "IO Block: 4096   regular file\n"
        "Device: ?\tInode: ?           Links: 1\n"
        "Access: (0644/-rw-r--r--)  Uid: (    0/    root)   "
        "Gid: (    0/    root)\n"
        "Access: -\nModify: -\nChange: -\n Birth: -\n"
    )
    assert await _render("%z %Z %w %W", info) == "- 0 - 0"
    info = _fs(ctime="2026-03-04T05:06:07Z", birthtime=_MTIME)
    assert (
        await _render("%z %Z %w %W", info)
        == "2026-03-04 05:06:07.000000000 +0000 1772600767 "
        f"{_MTIME_SHOWN} {_MTIME_EPOCH}"
    )


async def _default(fs: FileStat) -> list[str]:
    out, io = await stat(
        [PathSpec.from_str_path("/data/f.txt")],
        stat_fn=partial(_const_stat, fs),
    )
    assert io.exit_code == 0
    return (await materialize(out)).decode().splitlines()


@pytest.mark.asyncio
async def test_default_times_are_the_directives_times_in_gnu_layout():
    # The Access line is %x, which falls back to the mtime; a naive stamp
    # is UTC and an offset one is moved to UTC; the fraction is the digits
    # the stamp carries, so both hosts print the same line.
    lines = await _default(
        _fs(
            modified="2026-03-04T05:06:07.123456789",
            ctime="2026-03-04T07:06:07.5+02:00",
            birthtime="2026-03-04T05:06:07Z",
        )
    )
    assert lines[4:] == [
        "Access: 2026-03-04 05:06:07.123456789 +0000",
        "Modify: 2026-03-04 05:06:07.123456789 +0000",
        "Change: 2026-03-04 05:06:07.500000000 +0000",
        " Birth: 2026-03-04 05:06:07.000000000 +0000",
    ]
    assert (await _default(_fs(modified="not a time")))[5] == "Modify: -"


@pytest.mark.asyncio
async def test_default_layout_names_a_device_type():
    lines = await _default(
        _fs(
            type=FileType.CHAR_DEVICE,
            size=None,
            extra={DEVICE_NUMBERS_KEY: [1, 3]},
        )
    )
    assert lines[1].endswith("character special file")
    assert lines[2] == (
        "Device: ?\tInode: ?           Links: 1     Device type: 1,3"
    )


def test_stat_c(env):
    env.create_file("f.txt", b"hello")
    result = env.run("stat -c '%s' /data/f.txt")
    assert result.strip() == "5"


def test_stat_f(env):
    env.create_file("f.txt", b"hello")
    result = env.run("stat -f -c '%n %T' /data/f.txt")
    assert result.strip() == f"/data/f.txt {env.resource_type}"


GNU_STAT = [
    (
        "printf a > f; mkdir d; stat -c '%n %s %F %a' f d",
        "f 1 regular file 644\nd 4096 directory 755\n",
        "",
        0,
    ),
    (
        "printf a > f; ln -s f l; stat -c '%N' l",
        "'l' -> 'f'\n",
        "",
        0,
    ),
    (
        "printf a > f; ln -s f l; stat -L -c '%n %F' l",
        "l regular file\n",
        "",
        0,
    ),
    (
        "stat nope; echo rc=$?",
        "rc=1\n",
        "stat: cannot statx 'nope': No such file or directory\n",
        0,
    ),
    (
        "printf abc > f; stat --printf='%n:%s\\n' f",
        "f:3\n",
        "",
        0,
    ),
    (
        "printf a > f; chmod 640 f; stat -c '%A %a' f",
        "-rw-r----- 640\n",
        "",
        0,
    ),
    (
        "printf 'abc' > f; stat -c '%s %n' f",
        "3 f\n",
        "",
        0,
    ),
    (
        "printf 'abc' > f; stat -c '%F' f; mkdir d; stat -c '%F' d",
        "regular file\ndirectory\n",
        "",
        0,
    ),
    (
        ": > e; stat -c '%F %s' e; stat -c %F - < e; stat e | sed -n 2p; "
        "printf x > e; stat -c %F e",
        "regular empty file 0\nregular empty file\n"
        "  Size: 0         \tBlocks: 0          IO Block: 4096   "
        "regular empty file\nregular file\n",
        "",
        0,
    ),
    (
        "printf 'abc' > f; chmod 640 f; stat -c '%a %A' f",
        "640 -rw-r-----\n",
        "",
        0,
    ),
    (
        "printf 'abc' > f; stat -c '%U %G %u %g' f",
        "root root 0 0\n",
        "",
        0,
    ),
    (
        "printf 'abc' > f; "
        "touch -d '2000-01-02 03:04:05' f; "
        "TZ=UTC stat -c '%y' f",
        "2000-01-02 03:04:05.000000000 +0000\n",
        "",
        0,
    ),
    (
        "printf 'abc' > f; "
        "touch -d '2000-01-02 03:04:05' f; "
        "stat -c '%Y %X' f | cut -d' ' -f1",
        "946782245\n",
        "",
        0,
    ),
    (
        "printf 'abc' > f; stat --printf='%s\\n' f",
        "3\n",
        "",
        0,
    ),
    (
        "printf 'abc' > f; stat --printf='%s\\t%n\\\\n' f",
        "3\tf\\n",
        "",
        0,
    ),
    (
        "printf 'abc' > f; stat -c '%%' f",
        "%\n",
        "",
        0,
    ),
    (
        "printf 'abc' > f; stat -c '%q' f",
        "?\n",
        "",
        0,
    ),
    (
        "printf 'abc' > f; ln -s f l; stat -c '%N' l",
        "'l' -> 'f'\n",
        "",
        0,
    ),
    (
        "printf 'abc' > f; ln -s f l; stat -L -c '%F' l",
        "regular file\n",
        "",
        0,
    ),
    (
        "printf 'abc' > f; ln -s f l; stat -c '%F' l",
        "symbolic link\n",
        "",
        0,
    ),
    (
        "stat nope; echo rc=$?",
        "rc=1\n",
        "stat: cannot statx 'nope': No such file or directory\n",
        0,
    ),
    (
        "printf 'abc' > f; stat -c '%s' f nope; echo rc=$?",
        "3\nrc=1\n",
        "stat: cannot statx 'nope': No such file or directory\n",
        0,
    ),
    (
        "printf 'abc' > f; stat -t f | cut -d' ' -f1,2",
        "f 3\n",
        "",
        0,
    ),
    (
        "printf 'abc' > f; stat -c '%b %B' f",
        "8 512\n",
        "",
        0,
    ),
    (
        "printf 'abc' > f; stat -c '%h' f",
        "1\n",
        "",
        0,
    ),
    (
        "printf 'abc' > f; stat -c '%n' --terse f; echo rc=$?",
        "f\nrc=0\n",
        "",
        0,
    ),
]


@pytest.mark.asyncio
@pytest.mark.parametrize(("line", "stdout", "stderr", "status"), GNU_STAT)
async def test_stat_answers_as_gnu_coreutils_does(
    line, stdout, stderr, status
):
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


GNU_STAT_REFUSALS = [
    (
        [
            ("stat", "/d/f", "EACCES"),
            ("read", "/d/f", "EACCES"),
            ("readdir", "/d", "EACCES"),
            ("read_tree", "/d", "EACCES"),
        ],
        "mkdir d; printf a > d/f; stat -c %n d/f; echo rc=$?",
        "rc=1\n",
        "stat: cannot statx 'd/f': Permission denied\n",
        0,
    ),
    (
        [
            ("stat", "/d/e", "EACCES"),
            ("readdir", "/d", "EACCES"),
            ("read_tree", "/d", "EACCES"),
            ("arm", "/.arm", "ENOENT"),
        ],
        "mkdir d d/e; test -e .arm; stat -c %n d/e; echo rc=$?",
        "rc=1\n",
        "stat: cannot statx 'd/e': Permission denied\n",
        0,
    ),
]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("faults", "line", "stdout", "stderr", "status"), GNU_STAT_REFUSALS
)
async def test_stat_refusals_answer_as_gnu_does(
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


GNU_STDIN_LINKS = [
    (
        "stat -c '%N %F' /dev/stdin; echo rc=$?",
        "'/dev/stdin' -> '/proc/self/fd/0' symbolic link\nrc=0\n",
        "",
        0,
    ),
    (
        "stat -c '%N %F' /dev/fd/0 < /dev/null; echo rc=$?",
        "'/dev/fd/0' -> '/dev/null' symbolic link\nrc=0\n",
        "",
        0,
    ),
    (
        "echo hi > f; stat -c '%N %F' /dev/fd/0 < f; echo rc=$?",
        "'/dev/fd/0' -> '/data/f' symbolic link\nrc=0\n",
        "",
        0,
    ),
    (
        "stat -c '%N %F' /dev/fd/0 <&-; echo rc=$?",
        "rc=1\n",
        "stat: cannot statx '/dev/fd/0': No such file or directory\n",
        0,
    ),
]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("line", "stdout", "stderr", "status"), GNU_STDIN_LINKS
)
async def test_stat_sees_the_stdin_names_as_linux_links(
    line, stdout, stderr, status
):
    # Outputs from GNU coreutils 9.7 (debian:stable-slim), each line in a
    # fresh directory: /dev/stdin is root's link to /proc/self/fd/0, and
    # /dev/fd/0 the owner's link to what the descriptor has open, gone
    # with none open.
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


@pytest.mark.asyncio
async def test_printf_option_orders_escapes_nul_and_merged_2_to_1_order():
    ws = Workspace({"/data": RAMVFS()}, mode=MountMode.WRITE)
    try:
        await ws.shell("cd /data")
        await ws.shell("head -c 42 /dev/zero > a && printf hi > b")

        # File a size 42 with --printf vs -c literal backslashes and newline.
        io = await ws.shell("stat --printf='%n %s\\n' a")
        assert (
            await materialize(io.stdout),
            await materialize(io.stderr),
            io.exit_code,
        ) == (
            b"a 42\n",
            b"",
            0,
        )
        io = await ws.shell("stat -c '%n %s\\n' a")
        assert (
            await materialize(io.stdout),
            await materialize(io.stderr),
            io.exit_code,
        ) == (
            b"a 42\\n\n",
            b"",
            0,
        )

        # Both option orders (-c then --printf vs --printf then -c),
        # -t, repeated operands, no trailing newline.
        io = await ws.shell("stat -t -c '%n' --printf='%s' a a")
        assert (await materialize(io.stdout), io.exit_code) == (b"4242", 0)
        io = await ws.shell("stat --printf='%s' -c '%n' -t a a")
        assert (await materialize(io.stdout), io.exit_code) == (b"a\na\n", 0)

        # Octal, hex, NUL, and malformed escapes + adversarial scanner inputs.
        io = await ws.shell(
            "stat --printf='\\x00\\0\\101\\377\\400\\xb\\45n%\\n' a"
        )
        assert (
            await materialize(io.stdout),
            await materialize(io.stderr),
            io.exit_code,
        ) == (
            b"\x00\x00A\xff\x00\x0b%n?n",
            b"",
            0,
        )
        io = await ws.shell("stat --printf='a\\xz\\' a")
        assert (
            await materialize(io.stdout),
            await materialize(io.stderr),
            io.exit_code,
        ) == (
            b"axz\\",
            b"stat: warning: unrecognized escape '\\x'\n"
            b"stat: warning: backslash at end of format\n",
            0,
        )

        # Multibyte warning and failed operand between successes:
        # separate streams AND merged 2>&1.
        io = await ws.shell("stat --printf='é%n\\q' a missing b")
        assert (
            await materialize(io.stdout),
            await materialize(io.stderr),
            io.exit_code,
        ) == (
            "éaqébq".encode(),
            b"stat: warning: unrecognized escape '\\q'\n"
            b"stat: cannot statx 'missing': No such file or directory\n"
            b"stat: warning: unrecognized escape '\\q'\n",
            1,
        )
        io = await ws.shell("stat --printf='é%n\\q' a missing b 2>&1")
        assert (
            await materialize(io.stdout),
            await materialize(io.stderr),
            io.exit_code,
        ) == (
            "éa".encode()
            + b"stat: warning: unrecognized escape '\\q'\nq"
            + b"stat: cannot statx 'missing': No such file or directory\n"
            + "éb".encode()
            + b"stat: warning: unrecognized escape '\\q'\nq",
            b"",
            1,
        )

        # Empty --printf record + missing operand keeps empty-record stderr ordering.
        io = await ws.shell("stat --printf='' a missing")
        assert (
            await materialize(io.stdout),
            await materialize(io.stderr),
            io.exit_code,
        ) == (
            b"",
            b"stat: cannot statx 'missing': No such file or directory\n",
            1,
        )
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_edge_directives_types_quoting_times_and_fs_i128():
    # Bare dot precision, placeholder-before-truncation, incomplete directive, non-BMP.
    assert await _render_named("[%.n] [%05.1n] [%05", "-abc") == (
        "[] [0000-] [%05"
    )
    assert await _render("[%😀]", _fs()) == "[?]"
    out, io = await stat(
        [PathSpec.from_str_path("/data/a")],
        stat_fn=partial(_const_stat, _fs()),
        c="\\😀",
        printf=True,
    )
    assert (await materialize(out), io.stderr, io.exit_code) == (
        "😀".encode(),
        "stat: warning: unrecognized escape '\\😀'\n".encode(),
        0,
    )

    # %N quoting including <ctrl>', empty name, flagged %N.
    assert await _render_named("%N", "a\x01'b") == "'a'$'\\001'\\''b'"
    assert await _render_named("%N", "") == "''"
    assert await _render("%-4N", _link_fs("t")) == "/data/f.txt -> t   "

    # Block device and socket map to regular [empty] file.
    for kind in (FileType.BLOCK_DEVICE, FileType.SOCKET):
        assert await _render("%F", _fs(type=kind, size=10)) == "regular file"
        assert (
            await _render("%F", _fs(type=kind, size=0)) == "regular empty file"
        )

    # Year-9999 exact floor and -05:00 agreement between default and -c.
    assert (
        await _render("%Y", _fs(modified="9999-12-31T23:59:59.999999Z"))
        == "253402300799"
    )
    y9999 = _fs(modified="9999-12-31T23:59:59-05:00")
    assert await _render("%y", y9999) == "10000-01-01 04:59:59.000000000 +0000"
    assert (await _default(y9999))[5] == (
        "Modify: 10000-01-01 04:59:59.000000000 +0000"
    )

    # Default layout byte padding for non-ASCII owner/group.
    non_ascii = _fs(uid="é", gid="é")
    assert (
        "Uid: (    ?/      é)   Gid: (    ?/      é)"
        in (await _default(non_ascii))[3]
    )

    # Split-feed past 96 KiB WASM input window.
    huge_name = "x" * 100_000
    assert await _render_named("%n", huge_name) == huge_name

    # -f mode with u64::MAX, used > total, past_field_max, and %#a.
    async def huge_fs(_p: PathSpec) -> tuple[str, CapacityResult]:
        return "gdrive", CapacityResult(
            state=CapacityState.QUOTA,
            total=(1 << 64) - 1,
            used=(1 << 64) + 1024,
            available=1 << 76,
            inodes=(1 << 64) - 1,
            inodes_used=15,
        )

    out, io = await stat(
        [PathSpec.from_str_path("/data/f")],
        stat_fn=partial(_const_stat, _fs()),
        c="%b|%f|%a|%c|%d|%#a|[%2147483648n]|[%.2147483648b]",
        f=True,
        printf=True,
        statfs=huge_fs,
    )
    assert (await materialize(out), io.exit_code) == (
        b"18014398509481984|-1|73786976294838206464|"
        b"18446744073709551615|18446744073709551600|"
        b"73786976294838206464|[]|[]",
        0,
    )

    # -f --printf with missing capacity.
    out, io = await stat(
        [PathSpec.from_str_path("/data/f")],
        stat_fn=partial(_const_stat, _fs()),
        c="%n %T %b %f %a %c %d\\n",
        f=True,
        printf=True,
    )
    assert (await materialize(out), io.exit_code) == (
        b"/data/f - - - - - -\n",
        0,
    )


@pytest.mark.asyncio
async def test_memory_room_and_field_room_refusals():
    # Single field past FIELD_ROOM refuses without workspace budget.
    with pytest.raises(MemoryExhausted):
        await stat(
            [PathSpec.from_str_path("/data/a")],
            stat_fn=partial(_const_stat, _fs()),
            c="%536870889n",
        )

    # Combined fields past workspace memory_room refuse cleanly.
    budget = MemoryBudget(4096, lambda: 0)
    with pytest.raises(MemoryExhausted):
        await run_with_memory(
            budget,
            stat(
                [PathSpec.from_str_path("/data/a")],
                stat_fn=partial(_const_stat, _fs()),
                c="%3000n%3000n",
            ),
        )

    # Zero room refuses plain default output too.
    zero = MemoryBudget(0, lambda: 0)
    with pytest.raises(MemoryExhausted):
        await run_with_memory(
            zero,
            stat(
                [PathSpec.from_str_path("/data/a")],
                stat_fn=partial(_const_stat, _fs()),
            ),
        )


@pytest.mark.asyncio
async def test_formatting_adds_no_extra_dispatcher_requests():
    ops: list[tuple[str, str]] = []

    class RecordAndDeny(Policy):
        async def pre_vfs(self, ctx: VfsContext) -> Action | None:
            ops.append((ctx.call.name, ctx.path.virtual))
            if ctx.path.virtual == "/data/denied":
                return Deny("blocked")
            return None

    ws = Workspace(
        {"/data": RAMVFS()},
        mode=MountMode.WRITE,
        policies=[RecordAndDeny()],
    )
    try:
        await ws.shell("cd /data && printf hello > a && ln -s a l")

        ops.clear()
        io = await ws.shell("stat --printf='%n %s\\n' a")
        assert io.exit_code == 0
        short_ops = list(ops)

        ops.clear()
        io = await ws.shell(
            "stat -c '%n %N %s %b %B %o %F %a %A %f %u %U %g %G %h "
            "%d %D %Hd %Ld %r %R %t %T %Hr %Lr %x %X %y %Y %z %Z %w %W "
            "%i %%' a"
        )
        assert io.exit_code == 0
        heavy_ops = list(ops)

        ops.clear()
        io = await ws.shell("stat a")
        assert io.exit_code == 0
        default_ops = list(ops)

        assert heavy_ops == short_ops
        assert default_ops == short_ops

        ops.clear()
        io = await ws.shell("stat -f --printf='%n %T %b %f %a %c %d\\n' a")
        assert io.exit_code == 0
        assert [op for op, _ in ops].count("stat") == 1
        assert [op for op, _ in ops].count("statfs") == 1

        ops.clear()
        io = await ws.shell("stat --printf='%n %s\\n' /data/denied")
        assert io.exit_code == 1
        assert (
            await io.stderr_str()
            == "stat: cannot statx '/data/denied': Permission denied\n"
        )
        assert ops == [("stat", "/data/denied")]
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_batched_warnings_and_multi_batch_threshold():
    ws = Workspace({"/data": RAMVFS()}, mode=MountMode.WRITE)
    try:
        await ws.shell("cd /data && printf x > a && printf yy > bb")
        io = await ws.shell("stat --printf='é%n\\q' a bb missing a bb 2>&1")
        assert io.exit_code == 1
        warn = "stat: warning: unrecognized escape '\\q'\n"
        missing = "stat: cannot statx 'missing': No such file or directory\n"
        assert (
            await io.stdout_str()
            == f"éa{warn}qébb{warn}q{missing}éa{warn}qébb{warn}q"
        )

        # 300 operands (~17,400 chars) push the NDJSON payload past the
        # 16,384-char batch threshold so multiple flushes execute with
        # warnings on every record.
        names = " ".join(["bb"] * 300)
        io = await ws.shell(f"stat --printf='é%n\\q\\n' {names} 2>&1")
        assert io.exit_code == 0
        assert await io.stdout_str() == f"ébb{warn}q\n" * 300
    finally:
        await ws.close()
