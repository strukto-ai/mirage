import sys

import pytest

from mirage.types import MountMode, PathSpec
from mirage.vfs.ram import RAMVFS
from mirage.workspace import Workspace
from tests.fixtures.vfs_io import metadata_workspace as _make_ws
from tests.fixtures.vfs_io import overlay_workspace as _make_overlay_ws
from tests.fixtures.vfs_io import run_text as _run


async def _stat_mode(ws: Workspace, path: str) -> int | None:
    st, _ = await ws.dispatch("stat", PathSpec.from_str_path(path))
    return st.mode


@pytest.mark.asyncio
async def test_chmod_renders_in_ls_long():
    ws = _make_ws()
    code, _, _ = await _run(ws, "chmod 601 /data/f.txt")
    assert code == 0
    _, out, _ = await _run(ws, "ls -l /data")
    assert "-rw------x" in out


@pytest.mark.asyncio
async def test_chmod_symbolic_uses_current_mode():
    ws = _make_ws()
    await _run(ws, "chmod 644 /data/f.txt")
    await _run(ws, "chmod u+x /data/f.txt")
    _, out, _ = await _run(ws, "ls -l /data")
    assert "-rwxr--r--" in out


@pytest.mark.asyncio
async def test_chmod_bad_mode_fails_without_touching_files():
    ws = _make_ws()
    code, _, err = await _run(ws, "chmod zz /data/f.txt")
    assert code == 1
    assert "invalid mode" in err


@pytest.mark.asyncio
async def test_chmod_reads_a_dashed_word_as_a_mode():
    """GNU chmod 9.7 takes ``-x`` as a mode, joins two dashed modes with
    a comma, refuses a word mixing in an option letter as one invalid
    mode and a dashed mode beside --reference, and reads every other
    word as a file. The first letter that is not an option decides:
    ``-cx`` is a mode, ``-qx`` an invalid option. The word after
    ``--reference``, abbreviated or not, is its file."""
    ws = _make_ws()
    hint = "Try 'chmod --help' for more information.\n"
    await _run(ws, "chmod 755 /data/f.txt")
    assert await _run(ws, "chmod -x /data/f.txt") == (0, "", "")
    assert await _stat_mode(ws, "/data/f.txt") == 0o644
    assert await _run(ws, "chmod -w -x /data/f.txt") == (0, "", "")
    assert await _stat_mode(ws, "/data/f.txt") == 0o444
    assert await _run(ws, "chmod -w,+x /data/f.txt") == (0, "", "")
    assert await _stat_mode(ws, "/data/f.txt") == 0o555
    await _run(ws, "chmod 600 /data/f.txt")
    assert await _run(ws, "chmod -w+x /data/f.txt") == (0, "", "")
    assert await _stat_mode(ws, "/data/f.txt") == 0o511
    assert await _run(ws, "chmod -xc /data/f.txt") == (
        1,
        "",
        f"chmod: invalid mode: '-xc'\n{hint}",
    )
    assert await _run(ws, "chmod -cx /data/f.txt") == (
        1,
        "",
        f"chmod: invalid mode: '-cx'\n{hint}",
    )
    assert await _run(ws, "chmod -qx /data/f.txt") == (
        1,
        "",
        f"chmod: invalid option -- 'q'\n{hint}",
    )
    await _run(ws, "touch /data/-x && chmod 640 /data/-x")
    for option in ("--reference", "--ref"):
        await _run(ws, "chmod 600 /data/f.txt")
        assert await _run(
            ws, f"cd /data && chmod {option} -x /data/f.txt"
        ) == (0, "", "")
        assert await _stat_mode(ws, "/data/f.txt") == 0o640
    await _run(ws, "chmod 555 /data/f.txt")
    assert await _run(ws, "chmod -x --reference=/data/f.txt /data/f.txt") == (
        1,
        "",
        f"chmod: cannot combine mode and --reference options\n{hint}",
    )
    assert await _run(ws, "chmod -x") == (
        1,
        "",
        f"chmod: missing operand\n{hint}",
    )
    assert await _run(ws, "chmod u+w -x /data/f.txt") == (
        1,
        "",
        "chmod: cannot access 'u+w': No such file or directory\n",
    )
    assert await _stat_mode(ws, "/data/f.txt") == 0o444


@pytest.mark.asyncio
async def test_chmod_missing_file_reports_enoent():
    ws = _make_ws()
    code, _, err = await _run(ws, "chmod 644 /data/nope.txt")
    assert code == 1
    assert "nope.txt" in err


@pytest.mark.asyncio
async def test_chmod_follows_symlink():
    ws = _make_ws()
    await _run(ws, "ln -s /data/f.txt /data/link")
    await _run(ws, "chmod 640 /data/link")
    _, out, _ = await _run(ws, "ls -l /data")
    # The mode lands on the target, not the link. The link's own row is
    # listed too and is wider, so the size column pads f.txt's 5.
    assert "-rw-r----- 1 root root  5 - f.txt" in out
    assert "lrwxrwxrwx" in out


@pytest.mark.asyncio
async def test_chmod_symbolic_directory_base_is_755():
    ws, _ = _make_overlay_ws({})
    await _run(ws, "mkdir /data/sub")
    code, _, err = await _run(ws, "chmod g+w /data/sub")
    assert code == 0, err
    assert await _stat_mode(ws, "/data/sub") == 0o775


@pytest.mark.asyncio
async def test_chmod_recursive_covers_the_whole_subtree():
    ws = _make_ws()
    await _run(ws, "mkdir -p /data/tree/sub")
    await _run(ws, "echo aaa > /data/tree/a.txt")
    await _run(ws, "echo bbb > /data/tree/sub/b.txt")
    code, _, err = await _run(ws, "chmod -R 700 /data/tree")
    assert code == 0, err
    _, out, _ = await _run(
        ws,
        "stat -c '%A %n' /data/tree /data/tree/a.txt "
        "/data/tree/sub /data/tree/sub/b.txt",
    )
    assert out.splitlines() == [
        "drwx------ /data/tree",
        "-rwx------ /data/tree/a.txt",
        "drwx------ /data/tree/sub",
        "-rwx------ /data/tree/sub/b.txt",
    ]


@pytest.mark.asyncio
async def test_chmod_recursive_skips_a_traversed_link():
    ws = _make_ws()
    await _run(ws, "mkdir -p /data/tree")
    await _run(ws, "echo aaa > /data/outside.txt")
    await _run(ws, "chmod 600 /data/outside.txt")
    await _run(ws, "ln -s /data/outside.txt /data/tree/link.txt")
    code, _, err = await _run(ws, "chmod -R 777 /data/tree")
    assert code == 0, err
    # GNU changes neither the traversed link nor its referent.
    _, out, _ = await _run(
        ws, "stat -c '%A %n' /data/outside.txt /data/tree/link.txt"
    )
    assert out.splitlines() == [
        "-rw------- /data/outside.txt",
        "lrwxrwxrwx /data/tree/link.txt",
    ]


@pytest.mark.asyncio
async def test_chmod_recursive_follows_a_command_line_dir_link():
    ws = _make_ws()
    await _run(ws, "mkdir -p /data/tree/sub")
    await _run(ws, "echo bbb > /data/tree/sub/b.txt")
    await _run(ws, "ln -s /data/tree/sub /data/dirlink")
    code, _, err = await _run(ws, "chmod -R 700 /data/dirlink")
    assert code == 0, err
    _, out, _ = await _run(ws, "stat -c '%A %n' /data/tree/sub/b.txt")
    assert out == "-rwx------ /data/tree/sub/b.txt\n"


@pytest.mark.asyncio
async def test_chmod_recursive_reports_a_missing_operand():
    ws = _make_ws()
    code, _, err = await _run(ws, "chmod -R 700 /data/nope")
    assert code == 1
    assert err == (
        "chmod: cannot access '/data/nope': No such file or directory\n"
    )


@pytest.mark.asyncio
async def test_chmod_r_walks_a_tree_deeper_than_the_recursion_limit():
    ws = Workspace({"/data": RAMVFS()}, mode=MountMode.WRITE)
    deep = "/data" + "/d" * (sys.getrecursionlimit() + 100)
    await ws.shell(f"mkdir -p {deep} && touch {deep}/f")
    assert await _run(ws, f"chmod -R 700 /data/d && stat -c %a {deep}/f") == (
        0,
        "700\n",
        "",
    )
