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
import os
from pathlib import Path

import pytest

from mirage.core.disk.client import DiskState
from mirage.core.disk.fs.rm import rm_r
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
async def test_an_empty_folder_goes_though_it_cannot_be_listed(tmp_path):
    _grow(tmp_path, ["d/a", "d/n/"])
    unlisted = tmp_path / "d" / "n"
    unlisted.chmod(0)
    try:
        await rm_r(DiskState(tmp_path), _spec("d"))
    finally:
        if unlisted.exists():
            unlisted.chmod(0o755)
    assert _names(tmp_path) == []


@pytest.mark.asyncio
async def test_two_removals_of_one_tree_take_it_together(tmp_path):
    # Each finds entries the other has taken, which is no failure.
    _grow(tmp_path, [f"d/s{i}/f{j}" for i in range(8) for j in range(25)])
    client = DiskState(tmp_path)
    await asyncio.gather(rm_r(client, _spec("d")), rm_r(client, _spec("d")))
    assert _names(tmp_path) == []
