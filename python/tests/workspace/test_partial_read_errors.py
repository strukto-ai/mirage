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

import pytest

from mirage.types import MountMode
from mirage.vfs.ram import RAMVFS
from mirage.workspace import Workspace
from tests.fixtures.vfs_io import run_text

pytestmark = pytest.mark.asyncio


def _make_ws():
    ram1 = RAMVFS()
    ram2 = RAMVFS()
    ram1._store.files["/f.txt"] = b"aaa\n"
    return Workspace(
        {"/a/": (ram1, MountMode.WRITE), "/b/": (ram2, MountMode.WRITE)},
    )


def _make_numbered_ws():
    ram = RAMVFS()
    ram._store.files["/f.txt"] = b"1\n2\n"
    ram._store.files["/g.txt"] = b"3\n4\n"
    ram._store.files["/h.txt"] = b"hello\n"
    return Workspace(
        {"/a/": (ram, MountMode.WRITE)},
    )


def _make_cross_numbered_ws():
    ram1 = RAMVFS()
    ram2 = RAMVFS()
    ram1._store.files["/f.txt"] = b"1\n2\n"
    return Workspace(
        {"/a/": (ram1, MountMode.WRITE), "/b/": (ram2, MountMode.WRITE)},
    )


@pytest.mark.parametrize("missing", ["/a/missing.txt", "/b/missing.txt"])
@pytest.mark.parametrize(
    ("command", "stdout", "error"),
    [
        ("cat", "aaa\n", "cat: {}"),
        ("wc -l", "1 /a/f.txt\n1 total\n", "wc: {}"),
        (
            "head -n 1",
            "==> /a/f.txt <==\naaa\n",
            "head: cannot open '{}' for reading",
        ),
        (
            "tail -n 1",
            "==> /a/f.txt <==\naaa\n",
            "tail: cannot open '{}' for reading",
        ),
    ],
)
async def test_good_then_missing_keeps_output(command, stdout, error, missing):
    assert await run_text(_make_ws(), f"{command} /a/f.txt {missing}") == (
        1,
        stdout,
        f"{error.format(missing)}: No such file or directory\n",
    )


async def test_cat_missing_then_good():
    code, out, err = await run_text(_make_ws(), "cat /a/missing.txt /a/f.txt")
    assert out == "aaa\n"
    assert err == "cat: /a/missing.txt: No such file or directory\n"
    assert code == 1


async def test_head_missing_first_no_leading_blank():
    code, out, err = await run_text(
        _make_ws(), "head -n 1 /a/missing.txt /a/f.txt"
    )
    assert out == "==> /a/f.txt <==\naaa\n"
    assert err == (
        "head: cannot open '/a/missing.txt' for reading: "
        "No such file or directory\n"
    )
    assert code == 1


async def test_single_missing_operand_unchanged():
    code, out, err = await run_text(_make_ws(), "cat /a/missing.txt")
    assert out == ""
    assert err == "cat: /a/missing.txt: No such file or directory\n"
    assert code == 1


@pytest.mark.parametrize(
    ("make_ws", "command", "name", "stdout"),
    [
        (_make_ws, "cat", "cat", ""),
        (_make_ws, "wc -l", "wc", "0 total\n"),
        (_make_numbered_ws, "nl", "nl", ""),
    ],
)
async def test_all_missing_reports_each(make_ws, command, name, stdout):
    assert await run_text(make_ws(), f"{command} /a/m1.txt /a/m2.txt") == (
        1,
        stdout,
        f"{name}: /a/m1.txt: No such file or directory\n"
        f"{name}: /a/m2.txt: No such file or directory\n",
    )


@pytest.mark.parametrize(
    ("command", "stdout"),
    [
        ("cut -c1", "1\n2\n3\n4\n"),
        ("tac", "2\n1\n4\n3\n"),
        ("nl", "     1\t1\n     2\t2\n     3\t3\n     4\t4\n"),
    ],
)
async def test_processes_all_operands(command, stdout):
    assert await run_text(
        _make_numbered_ws(), f"{command} /a/f.txt /a/g.txt"
    ) == (0, stdout, "")


async def test_strings_scans_all_operands():
    ws = _make_numbered_ws()
    await run_text(ws, "printf 'worlds\\n' > /a/h2.txt")
    code, out, err = await run_text(ws, "strings /a/h.txt /a/h2.txt")
    assert out == "hello\nworlds\n"
    assert err == ""
    assert code == 0


async def test_zcat_concatenates_all_operands():
    ws = _make_numbered_ws()
    await run_text(
        ws,
        "printf 'z\\n' > /a/z1.txt && printf 'y\\n' > /a/z2.txt"
        " && gzip /a/z1.txt /a/z2.txt",
    )
    code, out, err = await run_text(ws, "zcat /a/z1.txt.gz /a/z2.txt.gz")
    assert out == "z\ny\n"
    assert err == ""
    assert code == 0


@pytest.mark.parametrize(
    ("make_ws", "missing"),
    [
        (_make_numbered_ws, "/a/missing.txt"),
        (_make_cross_numbered_ws, "/b/missing.txt"),
    ],
)
@pytest.mark.parametrize(
    ("command", "stdout", "error", "status"),
    [
        ("nl", "     1\t1\n     2\t2\n", "nl: {}", 1),
        (
            "md5",
            "6ddb4095eb719e2a9f0a3f95677d24e0  /a/f.txt\n",
            "md5: {}",
            1,
        ),
        ("sed s/1/X/", "X\n2\n", "sed: can't read {}", 2),
        ("sort", "", "sort: cannot read: {}", 2),
    ],
)
async def test_missing_operand_preserves_command_error_across_mounts(
    make_ws, missing, command, stdout, error, status
):
    # The cross-mount fetch uses cat. Its name and exit code must not
    # replace the command's own. GNU sed and sort exit 2 on an open error.
    assert await run_text(make_ws(), f"{command} /a/f.txt {missing}") == (
        status,
        stdout,
        f"{error.format(missing)}: No such file or directory\n",
    )


@pytest.mark.parametrize(
    ("command", "stdout", "error"),
    [
        (
            "sha256sum",
            "a6e2b7a040683432de03a18fd8a1939a2fdf8258"
            "5b364bfc874bdd4095c4cae1  /a/f.txt\n",
            "sha256sum: /a/missing.txt",
        ),
        ("tac", "2\n1\n", "tac: failed to open '/a/missing.txt' for reading"),
        ("rev", "1\n2\n", "rev: cannot open /a/missing.txt"),
        ("cut -c1", "1\n2\n", "cut: /a/missing.txt"),
        ("expand", "1\n2\n", "expand: /a/missing.txt"),
        ("unexpand", "1\n2\n", "unexpand: /a/missing.txt"),
        ("fold", "1\n2\n", "fold: /a/missing.txt"),
        ("fmt", "1 2\n", "fmt: cannot open '/a/missing.txt' for reading"),
    ],
)
async def test_good_then_missing_keeps_numbered_output(command, stdout, error):
    assert await run_text(
        _make_numbered_ws(), f"{command} /a/f.txt /a/missing.txt"
    ) == (1, stdout, f"{error}: No such file or directory\n")


async def test_strings_good_then_missing():
    code, out, err = await run_text(
        _make_numbered_ws(), "strings /a/h.txt /a/missing.txt"
    )
    assert out == "hello\n"
    assert err == "strings: '/a/missing.txt': No such file\n"
    assert code == 1


async def test_zcat_good_then_missing():
    ws = _make_numbered_ws()
    await run_text(ws, "printf 'z\\n' > /a/z1.txt && gzip /a/z1.txt")
    code, out, err = await run_text(ws, "zcat /a/z1.txt.gz /a/missing.gz")
    assert out == "z\n"
    assert err == "gzip: /a/missing.gz: No such file or directory\n"
    assert code == 1


async def test_stat_good_then_missing_keeps_row():
    code, out, err = await run_text(_make_ws(), "stat /a/f.txt /a/missing.txt")
    assert "File: /a/f.txt" in out
    assert err == (
        "stat: cannot statx '/a/missing.txt': No such file or directory\n"
    )
    assert code == 1
