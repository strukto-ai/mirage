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

import logging
from dataclasses import replace

import pytest

from mirage import Workspace
from mirage.commands.builtin.generic.crossmount.scopes import (
    mount_starts,
    owned_scopes,
    reached,
)
from mirage.commands.builtin.utils.links import mount_view
from mirage.commands.builtin.utils.tree import WalkBudget
from mirage.errors.fs import eacces
from mirage.errors.types import WalkLimitError
from mirage.types import FileStat, FileType, MountMode, PathSpec
from mirage.vfs.ram import RAMVFS
from mirage.workspace.files import Files
from mirage.workspace.types import MountRow
from tests.fixtures.readers import readers

_DIRS = {"/a": ["/a/d", "/a/f", "/a/m"], "/a/d": ["/a/d/g"], "/a/m": []}
_ROOTS = ["/a", "/a/m"]


@pytest.mark.asyncio
async def test_search_logs_a_cycle_during_owner_discovery(caplog):
    ws = Workspace({"/a": RAMVFS(), "/b": RAMVFS()}, mode=MountMode.WRITE)
    try:
        setup = await ws.shell(
            "mkdir /a/dir; echo hit > /b/ok; ln -s self /a/dir/self"
        )
        assert setup.exit_code == 0
        with caplog.at_level(logging.DEBUG):
            result = await ws.shell("grep -R hit /a/dir/self /a/dir /b/ok")
        assert result.exit_code == 2
        assert result.stdout == b"/b/ok:hit\n"
        assert {
            record.name
            for record in caplog.records
            if "cannot determine search owner for /a/dir/self"
            in record.getMessage()
        } == {
            "mirage.workspace.expand.spec_hints",
            "mirage.commands.builtin.generic.crossmount.scopes",
        }
    finally:
        await ws.close()


async def _nothing(op: str, path: PathSpec, **_):
    return None, None


def _files() -> Files:
    return Files(
        _nothing,
        readers(
            [
                MountRow(
                    prefix=r + "/", resource_type="ram", mode=MountMode.READ
                )
                for r in _ROOTS
            ]
        ),
    )


def _dispatcher(refused: str | None = None):
    listed: list[str] = []

    async def dispatch(op: str, path: PathSpec, **_):
        if path.virtual == refused:
            raise eacces(path)
        if op == "readdir":
            listed.append(path.virtual)
            return _DIRS[path.virtual], None
        kind = FileType.DIRECTORY if path.virtual in _DIRS else FileType.FILE
        return FileStat(name=path.virtual, type=kind), None

    return dispatch, listed


async def _collect(path: str, dispatch, admit=lambda p, s: True):
    return [
        s
        async for s in owned_scopes(
            PathSpec.from_str_path(path), dispatch, _files(), admit
        )
    ]


@pytest.mark.asyncio
async def test_only_a_directory_holding_a_mount_is_expanded():
    dispatch, listed = _dispatcher()
    scopes = await _collect("/a", dispatch)
    assert [(s.path.virtual, s.walked) for s in scopes] == [
        ("/a/d", True),
        ("/a/f", True),
        ("/a/m", True),
    ]
    assert listed == ["/a"]
    single, _ = _dispatcher()
    assert [s.path.virtual for s in await _collect("/a/d", single)] == ["/a/d"]


@pytest.mark.asyncio
async def test_admit_drops_walked_entries_and_a_refusal_is_its_own_scope():
    dispatch, _ = _dispatcher()
    scopes = await _collect(
        "/a", dispatch, lambda p, s: s.type == FileType.DIRECTORY
    )
    assert [s.path.virtual for s in scopes] == ["/a/d", "/a/m"]
    refusing, _ = _dispatcher(refused="/a/f")
    scopes = await _collect("/a", refusing)
    assert [
        (s.path.virtual, type(s.error).__name__ if s.error else None)
        for s in scopes
    ] == [("/a/d", None), ("/a/f", "PermissionError"), ("/a/m", None)]


@pytest.mark.asyncio
async def test_search_scope_stop_skips_owner_metadata_and_keeps_child_mount():
    paths = {"/a": ["/a/first", "/a/over", "/a/unvisited", "/a/m"], "/a/m": []}
    calls = []

    async def dispatch(op: str, path: PathSpec, **_):
        calls.append((op, path.virtual))
        if op == "readdir":
            return paths[path.virtual], None
        kind = FileType.DIRECTORY if path.virtual in paths else FileType.FILE
        return FileStat(name=path.virtual, type=kind), None

    path = PathSpec.from_str_path("/a")
    files = _files()
    mounts = mount_view(files)
    assert mounts is not None
    budget = WalkBudget(path, replace(mounts, walk_limit=lambda _: 1))
    searched = []
    errors = []
    async for scope in owned_scopes(
        path, dispatch, files, lambda _p, _s: True, budget=budget
    ):
        try:
            charge = scope.charge_walk_file
            if charge is None or (
                charge.check_owner(1) and charge.charge_handler(1)
            ):
                searched.append(scope.path.virtual)
        except WalkLimitError as exc:
            errors.append(str(exc))
    assert searched == ["/a/first", "/a/m"]
    assert errors == [
        "/a: stopped after 1 files (walk_limit); narrow the path"
    ]
    assert calls == [
        ("stat", "/a"),
        ("readdir", "/a"),
        ("stat", "/a/first"),
        ("stat", "/a/over"),
        ("stat", "/a/m"),
    ]


def test_mount_starts_are_the_operand_then_each_mount_below_it():
    operand = replace(PathSpec.from_str_path("/a"), raw_path="./a")
    starts = mount_starts(operand, _files())
    assert starts[0] is operand
    assert [(s.virtual, s.raw_path) for s in starts[1:]] == [("/a/m", "./a/m")]
    refused = replace(operand, walk_error="ENOENT")
    assert mount_starts(refused, _files()) == [refused]
    assert mount_starts(operand, None) == [operand]


@pytest.mark.asyncio
async def test_a_start_below_a_failed_part_counts_only_where_it_lists():
    paths = [PathSpec.from_str_path("/a"), PathSpec.from_str_path("/a/d")]
    starts = [
        (0, paths[0]),
        (0, PathSpec.from_str_path("/a/m")),
        (0, PathSpec.from_str_path("/a/d/g")),
        (1, paths[1]),
    ]
    dispatch, listed = _dispatcher(refused="/a/d")
    assert await reached(paths, starts, [False] * 4, dispatch) == [True] * 4
    assert listed == []
    failed = [True, False, False, True]
    assert await reached(paths, starts, failed, dispatch) == [
        True,
        True,
        False,
        True,
    ]
    assert listed == ["/a"]
