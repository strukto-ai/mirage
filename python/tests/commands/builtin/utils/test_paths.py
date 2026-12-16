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

import errno
from dataclasses import replace
from typing import Any

import pytest

from mirage.commands.builtin.utils.paths import (
    default_paths,
    dispatch_stat,
    dot_refusal,
    followed_target,
    link_follow,
    link_target,
    read_hit_a_dir,
    resolve_path_stat,
    walk_spelling,
)
from mirage.errors.fs import confirm_missing
from mirage.io import IOResult
from mirage.types import FileStat, FileType, PathSpec
from mirage.utils.path import CycleError


class _Dispatch:
    """Fake op dispatcher answering stat and readdir independently.

    Args:
        stat (FileStat | Exception): what stat returns, or raises.
        readdir (list[str] | Exception): what readdir returns, or raises.
    """

    def __init__(self, stat: Any, readdir: Any) -> None:
        self.stat = stat
        self.readdir = readdir
        self.ops: list[str] = []

    async def __call__(
        self, op: str, scope: PathSpec, **kwargs: Any
    ) -> tuple[Any, IOResult]:
        self.ops.append(op)
        answer = self.stat if op == "stat" else self.readdir
        if isinstance(answer, Exception):
            raise answer
        return answer, IOResult()


def _spec(virtual: str) -> PathSpec:
    return PathSpec(
        virtual=virtual, directory=virtual, vfs_path=virtual.strip("/")
    )


def test_non_empty_paths_pass_through():
    operands = [_spec("/mnt/a"), _spec("/mnt/b")]
    assert default_paths(operands, _spec("/cwd")) == operands


def test_empty_paths_fall_back_to_cwd():
    cwd = _spec("/cwd")
    assert default_paths([], cwd) == [cwd]


def test_empty_paths_without_cwd_default_to_root():
    result = default_paths([], None)
    assert len(result) == 1
    assert result[0].virtual == "/"
    assert result[0].vfs_path == ""


@pytest.mark.asyncio
async def test_stat_answers_without_a_listing():
    """A backend whose stat can see the path is asked once."""
    stat = FileStat(name="sub", type=FileType.DIRECTORY)
    dispatch = _Dispatch(stat, AssertionError("readdir must not be reached"))
    assert await resolve_path_stat(dispatch, _spec("/data/sub")) is stat
    assert dispatch.ops == ["stat"]


@pytest.mark.asyncio
async def test_implicit_directory_answers_through_readdir():
    """A directory that exists only as its children still resolves.

    On a prefix store a directory is not an object, so the point lookup
    misses what the listing would show. Measured on every integ target:
    s3, gridfs, hf, nextcloud and the Graph backends all answer here.
    """
    dispatch = _Dispatch(FileNotFoundError("/data/sub"), ["/data/sub/a.txt"])
    stat = await resolve_path_stat(dispatch, _spec("/data/sub"))
    assert stat is not None
    assert stat.type == FileType.DIRECTORY
    assert stat.name == "sub"
    assert dispatch.ops == ["stat", "readdir"]


@pytest.mark.asyncio
async def test_absence_takes_both_channels_coming_back_empty():
    """Nothing there is the only case that resolves to None.

    A prefix store answers a missing path with an empty listing rather
    than raising, so the listing being empty is what separates absence
    from an implicit directory.
    """
    dispatch = _Dispatch(FileNotFoundError("/data/nope"), [])
    assert await resolve_path_stat(dispatch, _spec("/data/nope")) is None


@pytest.mark.asyncio
async def test_a_confirmed_miss_needs_no_listing():
    """A miss the dispatcher confirmed is absence on its own: the store
    said the key holds no directory either, so the listing a plain miss
    needs is not asked."""
    path = _spec("/data/nope")
    dispatch = _Dispatch(
        confirm_missing(path, lambda: True),
        AssertionError("readdir must not be reached"),
    )
    assert await resolve_path_stat(dispatch, path) is None
    assert dispatch.ops == ["stat"]


@pytest.mark.asyncio
async def test_a_confirmed_probe_miss_ends_the_read_probe():
    """A read probe whose stat the dispatcher confirmed missing lists no
    parent: the listing could only find a directory that is not there."""
    path = _spec("/data/d/f")
    listed: list[str] = []

    async def stat(probed: PathSpec) -> FileStat:
        raise confirm_missing(probed, lambda: True)

    async def readdir(parent: PathSpec) -> list[str]:
        listed.append(parent.virtual)
        return [path.virtual]

    missed = FileNotFoundError(path.virtual)
    assert await read_hit_a_dir(stat, readdir, path, missed) is False
    assert listed == []


@pytest.mark.asyncio
async def test_a_raising_readdir_is_absence_too():
    """A backend that raises rather than listing empty agrees."""
    dispatch = _Dispatch(
        FileNotFoundError("/data/nope"), FileNotFoundError("/data/nope")
    )
    assert await resolve_path_stat(dispatch, _spec("/data/nope")) is None


@pytest.mark.asyncio
async def test_a_permission_error_is_not_absence():
    """Only miss errors resolve to None.

    Mapping a permission or capability failure to "not there" would
    report a path that exists as missing, so it propagates instead.
    """
    dispatch = _Dispatch(PermissionError("/data/locked"), [])
    with pytest.raises(PermissionError):
        await resolve_path_stat(dispatch, _spec("/data/locked"))


def _looping(path: str) -> str:
    raise CycleError(path)


@pytest.mark.asyncio
async def test_a_stat_that_answers_nothing_is_a_miss():
    # A dispatcher answering nothing for a stat is a miss to a probe
    # written against a stat that raises.
    async def dispatch(name: str, path: PathSpec, /, **kwargs: Any):
        return None, IOResult()

    with pytest.raises(FileNotFoundError):
        await dispatch_stat(dispatch, _spec("/data/f"))


@pytest.mark.asyncio
async def test_a_failed_listing_probe_is_no_directory():
    # A probe after a failed read never surfaces its own failure: a parent
    # listing that fails proves no directory, and the read's error stands.
    async def stat(path: PathSpec) -> FileStat:
        raise FileNotFoundError(path.virtual)

    async def readdir(path: PathSpec) -> list[str]:
        raise PermissionError(path.virtual)

    missing = FileNotFoundError("/data/d/f")
    assert not await read_hit_a_dir(stat, readdir, _spec("/data/d/f"), missing)


def test_no_link_is_followed_or_read_without_a_link_view():
    assert (link_follow(None), link_target(None)) == (None, None)


def test_the_typed_spelling_is_kept_only_while_it_names_the_path():
    # The typed spelling names the path while its dots simplify to it; a
    # path derived from it carries the spelling but is shown as itself, and
    # a loop met while following its links spells nothing.
    typed = PathSpec.from_str_path("/data/a/../f", cwd="/")
    assert typed.dotted == "/data/a/../f"
    assert walk_spelling(typed, None) == "/data/a/../f"
    derived = replace(
        _spec("/data/x/f"), dotted="/data/a/../f", vfs_path="x/f"
    )
    assert walk_spelling(derived, None) == "/data/x/f"
    assert walk_spelling(derived, _looping) == "/data/x/f"


def test_a_target_names_the_file_its_links_lead_to():
    # Read as typed, links before `..`, as the open walked it: `l/..`
    # through a link to /data/d/e is /data/d, not /data; with no link
    # view the target is itself, and a loop of links names itself.
    typed = PathSpec.from_str_path("/data/l/..", cwd="/")

    def follow(path: str) -> str:
        return path.replace("/data/l", "/data/d/e", 1)

    assert followed_target(typed, follow) == "/data/d"
    assert followed_target(typed, None) == typed.virtual
    assert followed_target(typed, _looping) == typed.virtual


@pytest.mark.asyncio
async def test_a_dot_walk_through_a_link_loop_is_eloop():
    typed = PathSpec.from_str_path("/data/lnk/../f", cwd="/")

    async def stat(path: PathSpec) -> FileStat:
        return FileStat(name="d", type=FileType.DIRECTORY)

    refused = await dot_refusal(stat, typed, _looping)
    assert refused is not None and refused.errno == errno.ELOOP
