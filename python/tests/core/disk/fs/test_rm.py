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
import os
import sys
from pathlib import Path

import pytest

from mirage.core.disk.client import DiskState
from mirage.core.disk.fs.rm import rm_r
from mirage.errors.constants import FS_ERRORS
from mirage.types import PathSpec

UNPRIVILEGED = pytest.mark.skipif(
    os.geteuid() == 0, reason="root ignores the permission bits under test"
)


def _spec(name: str) -> PathSpec:
    virtual = f"/data/{name}"
    return PathSpec(vfs_path=name, virtual=virtual, directory=virtual)


def _grow(root: Path, names: list[str]) -> None:
    for name in names:
        path = root / name
        folder = path if name.endswith("/") else path.parent
        folder.mkdir(parents=True, exist_ok=True)
        if folder != path:
            path.write_text("a")


def _names(root: Path) -> list[str]:
    return sorted(str(path.relative_to(root)) for path in root.rglob("*"))


def _swap(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
    folder: str,
    name: str,
    call: str = "open",
) -> None:
    """Have another process on the host swap a folder for a link to
    ``outside`` as the walk comes to ``name``.

    Args:
        monkeypatch (pytest.MonkeyPatch): undoes the hook after the test.
        tmp_path (Path): holds the mount, ``outside`` and what is ``moved``.
        folder (str): the folder swapped, below the mount.
        name (str): the entry whose turn brings the swap about.
        call (str): the walk's call on it, just before which it comes.
    """
    real = getattr(os, call)
    due = [tmp_path / "mount" / folder]

    def staged(path, *args, **kwargs):
        if path == name and due:
            swapped = due.pop()
            swapped.rename(tmp_path / "moved")
            swapped.symlink_to(tmp_path / "outside")
        return real(path, *args, **kwargs)

    monkeypatch.setattr(os, call, staged)


# Which entries go, stay and are named: measured on debian:stable-slim
# (coreutils 9.7) as an unprivileged user. The order entries are listed in
# is the disk's own, so where two refuse, the error names either.
@UNPRIVILEGED
@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("tree", "modes", "operand", "named", "stays"),
    [
        pytest.param(
            ["d/a", "d/e/f", "d/z"],
            {"d/e": 0o555},
            "d",
            ["/data/d/e/f"],
            ["d", "d/e", "d/e/f"],
            id="a folder refuses its file",
        ),
        pytest.param(
            ["d/a", "d/e/f", "d/g/h", "d/open/o", "d/z"],
            {"d/e": 0o555, "d/g": 0o555},
            "d",
            ["/data/d/e/f", "/data/d/g/h"],
            ["d", "d/e", "d/e/f", "d/g", "d/g/h"],
            id="two folders refuse theirs",
        ),
        pytest.param(
            ["d/a", "d/e/s/f"],
            {"d/e": 0o555},
            "d",
            ["/data/d/e/s"],
            ["d", "d/e", "d/e/s"],
            id="a folder refuses its emptied folder",
        ),
        pytest.param(
            ["d/a", "d/n/f", "d/z"],
            {"d/n": 0},
            "d",
            ["/data/d/n"],
            ["d", "d/n", "d/n/f"],
            id="a folder cannot be listed",
        ),
        pytest.param(
            ["d/a", "d/s/f"],
            {"d": 0o555},
            "d",
            ["/data/d/a", "/data/d/s"],
            ["d", "d/a", "d/s"],
            id="the operand refuses its entries",
        ),
        pytest.param(
            ["p/d/a", "p/d/s/f"],
            {"p": 0o555},
            "p/d",
            ["/data/p/d"],
            ["p", "p/d"],
            id="the operand's folder refuses it",
        ),
    ],
)
async def test_a_refusal_leaves_only_what_it_holds(
    tmp_path, tree, modes, operand, named, stays
):
    _grow(tmp_path, tree)
    for name, mode in modes.items():
        (tmp_path / name).chmod(mode)
    try:
        with pytest.raises(PermissionError) as caught:
            await rm_r(DiskState(tmp_path), _spec(operand))
    finally:
        for name in modes:
            (tmp_path / name).chmod(0o755)
    assert caught.value.filename in named
    assert str(tmp_path) not in str(caught.value)
    assert _names(tmp_path) == stays


@UNPRIVILEGED
@pytest.mark.asyncio
@pytest.mark.parametrize("operand", ["d", "d/n"])
async def test_an_empty_folder_goes_though_it_cannot_be_listed(
    tmp_path, operand
):
    _grow(tmp_path, ["d/n/"])
    unlisted = tmp_path / "d" / "n"
    unlisted.chmod(0)
    try:
        await rm_r(DiskState(tmp_path), _spec(operand))
    finally:
        if unlisted.exists():
            unlisted.chmod(0o755)
    assert _names(tmp_path) == ([] if operand == "d" else ["d"])


@pytest.mark.asyncio
async def test_a_link_in_a_listed_folders_place_goes_as_a_link(
    tmp_path, monkeypatch
):
    _grow(tmp_path, ["mount/d/a", "mount/d/e/f", "outside/f"])
    _swap(monkeypatch, tmp_path, "d/e", "e")
    await rm_r(DiskState(tmp_path / "mount"), _spec("d"))
    kept = ["mount", "moved", "moved/f", "outside", "outside/f"]
    assert _names(tmp_path) == kept


@UNPRIVILEGED
@pytest.mark.asyncio
async def test_an_unlisted_folder_is_not_reached_through_a_link(
    tmp_path, monkeypatch
):
    # An empty namesake outside the mount would go in its place.
    _grow(tmp_path, ["mount/d/a", "mount/d/e/n/", "outside/n/"])
    (tmp_path / "mount/d/e/n").chmod(0)
    _swap(monkeypatch, tmp_path, "d/e", "n")
    with pytest.raises(PermissionError) as caught:
        await rm_r(DiskState(tmp_path / "mount"), _spec("d"))
    (tmp_path / "moved/n").chmod(0o755)
    assert caught.value.filename == "/data/d/e/n"
    kept = ["mount", "mount/d", "mount/d/e", "moved", "moved/n"]
    assert _names(tmp_path) == [*kept, "outside", "outside/n"]


@UNPRIVILEGED
@pytest.mark.asyncio
@pytest.mark.parametrize("name", ["d", "n"])
async def test_a_swap_above_the_operand_leads_nowhere(
    tmp_path, monkeypatch, name
):
    # The folder above is held open, so the operand itself goes wherever
    # it was moved to, the empty folder that cannot be listed included.
    _grow(tmp_path, ["mount/a/d/f", "mount/a/d/n/"])
    _grow(tmp_path, ["outside/d/f", "outside/d/n/"])
    (tmp_path / "mount/a/d/n").chmod(0)
    _swap(monkeypatch, tmp_path, "a", name)
    await rm_r(DiskState(tmp_path / "mount"), _spec("a/d"))
    kept = ["mount", "mount/a", "moved", "outside", "outside/d"]
    assert _names(tmp_path) == [*kept, "outside/d/f", "outside/d/n"]


@pytest.mark.asyncio
async def test_a_folder_swapped_on_the_way_to_the_operand_is_refused(
    tmp_path, monkeypatch
):
    _grow(tmp_path, ["mount/a/d/f", "outside/d/f"])
    _swap(monkeypatch, tmp_path, "a", "a")
    with pytest.raises(FS_ERRORS) as caught:
        await rm_r(DiskState(tmp_path / "mount"), _spec("a/d"))
    assert caught.value.filename == "/data/a/d"
    kept = ["mount", "mount/a", "moved", "moved/d", "moved/d/f"]
    assert _names(tmp_path) == [*kept, "outside", "outside/d", "outside/d/f"]


@pytest.mark.asyncio
@pytest.mark.parametrize(("call", "name"), [("unlink", "f"), ("rmdir", "e")])
@pytest.mark.parametrize("folder", ["a", "a/d/e"])
async def test_a_swap_just_before_a_removal_leads_nowhere(
    tmp_path, monkeypatch, call, name, folder
):
    # The folder goes on being the one it was, and its name is a link.
    kept = ["d", "d/e", "d/e/f"] if folder == "a" else ["f"]
    _grow(tmp_path, ["mount/a/d/e/f", f"outside/{kept[-1]}"])
    _swap(monkeypatch, tmp_path, folder, name, call)
    removal = rm_r(DiskState(tmp_path / "mount"), _spec("a/d"))
    if folder == "a":
        await removal
    else:
        with pytest.raises(NotADirectoryError) as caught:
            await removal
        assert caught.value.filename == "/data/a/d/e"
    assert _names(tmp_path / "moved") == []
    assert _names(tmp_path / "outside") == kept


@pytest.mark.asyncio
async def test_a_mount_behind_a_link_is_held_too(tmp_path):
    _grow(tmp_path, ["real/a/d/f", "real/a/g"])
    (tmp_path / "root").symlink_to(tmp_path / "real")
    await rm_r(DiskState(tmp_path / "root"), _spec("a/d"))
    assert _names(tmp_path / "real") == ["a", "a/g"]


@UNPRIVILEGED
@pytest.mark.asyncio
async def test_a_mounts_own_root_goes_as_any_folder(tmp_path):
    _grow(tmp_path, ["in/root/a", "in/root/e/f", "in/root/n/"])
    for name, mode in (("e", 0o555), ("n", 0)):
        (tmp_path / "in/root" / name).chmod(mode)
    # What the root stands in need not be readable, only searchable.
    (tmp_path / "in").chmod(0o311)
    client = DiskState(tmp_path / "in/root")
    try:
        with pytest.raises(PermissionError) as caught:
            await rm_r(client, _spec(""))
        (tmp_path / "in/root/e").chmod(0o755)
        kept = _names(tmp_path / "in/root")
        await rm_r(client, _spec(""))
    finally:
        (tmp_path / "in").chmod(0o755)
    assert caught.value.filename == "/data/e/f"
    assert kept == ["e", "e/f"]
    assert _names(tmp_path) == ["in"]


@UNPRIVILEGED
@pytest.mark.asyncio
async def test_windows_goes_by_the_path(tmp_path, monkeypatch):
    _grow(tmp_path, ["d/a", "d/e/f"])
    (tmp_path / "d/e").chmod(0o555)
    monkeypatch.setattr(sys, "platform", "win32")
    with pytest.raises(PermissionError) as caught:
        await rm_r(DiskState(tmp_path), _spec("d"))
    monkeypatch.undo()
    (tmp_path / "d/e").chmod(0o755)
    assert caught.value.filename == "/data/d/e/f"
    assert _names(tmp_path) == ["d", "d/e", "d/e/f"]


@pytest.mark.asyncio
async def test_a_swapped_link_that_stays_says_why(tmp_path, monkeypatch):
    def refuse(name, *, dir_fd=None):
        raise OSError(errno.EROFS, os.strerror(errno.EROFS), name)

    _grow(tmp_path, ["mount/d/e/f", "outside/f"])
    _swap(monkeypatch, tmp_path, "d/e", "e")
    monkeypatch.setattr(os, "unlink", refuse)
    with pytest.raises(FS_ERRORS) as caught:
        await rm_r(DiskState(tmp_path / "mount"), _spec("d"))
    assert caught.value.errno == errno.EROFS
    assert caught.value.filename == "/data/d/e"


@UNPRIVILEGED
@pytest.mark.asyncio
async def test_a_folder_another_removal_takes_first_is_no_failure(
    tmp_path, monkeypatch
):
    real = os.rmdir

    def late(name, *, dir_fd=None):
        real(name, dir_fd=dir_fd)
        real(name, dir_fd=dir_fd)

    _grow(tmp_path, ["d/a", "d/e/", "d/n/"])
    (tmp_path / "d/n").chmod(0)
    monkeypatch.setattr(os, "rmdir", late)
    await rm_r(DiskState(tmp_path), _spec("d"))
    assert _names(tmp_path) == []


@pytest.mark.asyncio
@pytest.mark.parametrize("operand", ["x", "missing"])
async def test_a_file_goes_and_a_missing_path_is_no_failure(tmp_path, operand):
    _grow(tmp_path, ["x"])
    await rm_r(DiskState(tmp_path), _spec(operand))
    assert _names(tmp_path) == ([] if operand == "x" else ["x"])


@pytest.mark.asyncio
async def test_two_removals_of_one_tree_take_it_together(tmp_path):
    # Each finds entries the other has taken, which is no failure.
    _grow(tmp_path, [f"d/s{i}/f{j}" for i in range(8) for j in range(25)])
    client = DiskState(tmp_path)
    await asyncio.gather(rm_r(client, _spec("d")), rm_r(client, _spec("d")))
    assert _names(tmp_path) == []
