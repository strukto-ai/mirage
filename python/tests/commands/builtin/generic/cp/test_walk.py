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

import pytest

from mirage.commands.builtin.generic.cp.walk import walk
from mirage.types import FileStat, FileType, PathSpec


@pytest.mark.asyncio
async def test_a_walk_lists_no_more_together_than_each_folders_mount_reads():
    # /t/n is a mount below /t whose store reads one folder at a time.
    folders = {
        "/t": ["/t/a/", "/t/b/", "/t/c/", "/t/n/"],
        "/t/n": ["/t/n/x/", "/t/n/y/", "/t/n/z/"],
    }
    rounds: list[list[str]] = [[]]

    async def readdir(path: PathSpec) -> list[str]:
        rounds[-1].append(path.virtual)
        for _ in range(3):
            await asyncio.sleep(0)
        if rounds[-1]:
            rounds.append([])
        return folders.get(path.virtual, [])

    async def stat(path: PathSpec) -> FileStat:
        return FileStat(
            name=path.virtual.rpartition("/")[2], type=FileType.DIRECTORY
        )

    entries = await walk(
        readdir,
        stat,
        PathSpec.from_str_path("/t"),
        concurrent_reads=lambda path: 1 if path.startswith("/t/n") else 8,
    )
    assert len(entries) == 8
    assert rounds[:-1] == [
        ["/t"],
        ["/t/a", "/t/b", "/t/c"],
        ["/t/n"],
        ["/t/n/x"],
        ["/t/n/y"],
        ["/t/n/z"],
    ]


@pytest.mark.asyncio
async def test_a_walk_reports_a_failed_folder_without_waiting_for_later_ones():
    stalled: list[str] = []

    async def readdir(path: PathSpec) -> list[str]:
        if path.virtual == "/t":
            return ["/t/a/", "/t/b/", "/t/c/"]
        if path.virtual == "/t/a":
            raise OSError(5, "Input/output error")
        if path.virtual == "/t/b":
            raise OSError(5, "a later folder's error")
        try:
            await asyncio.Event().wait()
        except asyncio.CancelledError:
            stalled.append(path.virtual)
            raise
        return []

    async def stat(path: PathSpec) -> FileStat:
        return FileStat(
            name=path.virtual.rpartition("/")[2], type=FileType.DIRECTORY
        )

    with pytest.raises(OSError, match="Input/output error"):
        await asyncio.wait_for(
            walk(
                readdir,
                stat,
                PathSpec.from_str_path("/t"),
                concurrent_reads=lambda _: 8,
            ),
            5,
        )
    assert stalled == ["/t/c"]


@pytest.mark.asyncio
async def test_a_walk_goes_on_past_a_refused_folder_in_order():
    async def readdir(path: PathSpec) -> list[str]:
        if path.virtual == "/t":
            return ["/t/a/", "/t/b/", "/t/c/"]
        if path.virtual == "/t/b":
            raise PermissionError(13, "Permission denied")
        return [f"{path.virtual}/f"] if path.virtual.count("/") == 2 else []

    async def stat(path: PathSpec) -> FileStat:
        kind = FileType.FILE if path.virtual[-1] == "f" else FileType.DIRECTORY
        return FileStat(name=path.virtual.rpartition("/")[2], type=kind)

    errors: list[str] = []
    entries = await walk(
        readdir,
        stat,
        PathSpec.from_str_path("/t"),
        errors=errors,
        concurrent_reads=lambda _: 8,
    )
    assert [path.virtual for path, _ in entries] == [
        "/t",
        "/t/a",
        "/t/b",
        "/t/c",
        "/t/a/f",
        "/t/c/f",
    ]
    assert errors == ["cp: cannot access '/t/b': Permission denied"]
