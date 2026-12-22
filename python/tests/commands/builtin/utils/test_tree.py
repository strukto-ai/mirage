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
import posixpath

import pytest

from mirage.cache.index import NULL_INDEX
from mirage.commands.builtin.utils.tree import Nested, depth_first
from mirage.types import MountMode, PathSpec
from mirage.vfs.ram import RAMVFS
from mirage.workspace import Workspace


class GuardedRAM(RAMVFS):
    """A RAM mount that refuses every full walk, keeping its reads."""

    def __init__(self) -> None:
        super().__init__()
        self.scans: list[str] = []
        self.reads: list[str] = []

    async def read(self, path, offset=0, size=None):
        self.reads.append(path.virtual)
        return await super().read(path, offset, size)

    async def before_full_walk(self, path, *, files=None, index=NULL_INDEX):
        self.scans.append(path.virtual)
        raise ValueError(f"{files} files in scope, narrow the path")


async def _guarded(line: str) -> tuple[GuardedRAM, bytes, bytes, int]:
    vfs = GuardedRAM()
    vfs._store.dirs.update({"/d", "/d/sub", "/e"})
    vfs._store.files.update(
        {"/d/a.txt": b"ada\n", "/d/sub/b.txt": b"bob\n", "/e/a.txt": b"x\n"}
    )
    ws = Workspace({"/g/": vfs, "/out/": RAMVFS()}, mode=MountMode.WRITE)
    try:
        result = await ws.shell(line)
        stdout = await result.stdout_str()
        return vfs, stdout.encode(), result.stderr or b"", result.exit_code
    finally:
        await ws.close()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "line",
    [
        "tar -cf /out/a.tar /g/d",
        "tar -cf - /g/d",
        "zip -qr /out/a.zip /g/d",
        "cp -r /g/d /out/c",
        "cp -r /g/d /g/c",
        "mv /g/d /out/m",
        "diff -r /g/d /g/e",
        "rm -r /g/d",
    ],
)
async def test_a_command_reading_a_whole_directory_asks_first(line):
    vfs, _, stderr, code = await _guarded(line)
    name = line.split()[0]
    assert vfs.scans and vfs.reads == []
    assert stderr == f"{name}: 2 files in scope, narrow the path\n".encode()
    assert code != 0


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "line, out",
    [
        (
            "printf x > /out/t; cp -rb -T /g/d /out/t; cat /out/t; ls /out",
            "xt\n",
        ),
        ("mkdir /out/t; mv -T /g/d /out/t; ls -d /out/t", "/out/t\n"),
        ("rm -rf /g/d; ls /g/d", "a.txt\nsub\n"),
    ],
)
async def test_a_refused_tree_copy_leaves_the_destination_alone(line, out):
    _, stdout, stderr, _ = await _guarded(line)
    assert stdout == out.encode()
    assert stderr.endswith(b"2 files in scope, narrow the path\n")


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "line",
    [
        "cat /g/d/a.txt",
        "find /g/d",
        "ls -R /g/d",
        "du -a /g/d",
        "cp /g/d/a.txt /out/a.txt",
        "zip -q /out/a.zip /g/d/a.txt",
        "grep ada /g/d/a.txt",
        "rg --files --sort path /g/d /out",
    ],
)
async def test_a_command_reading_named_files_asks_nothing(line):
    vfs, _, stderr, code = await _guarded(line)
    assert (vfs.scans, stderr, code) == ([], b"", 0)


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "line",
    ["grep -r ada /g/d", "rg ada /g/d", "rg --sort modified ada /g/d /out"],
)
async def test_a_search_stops_at_the_limit_rather_than_asking(line):
    vfs, stdout, stderr, code = await _guarded(line)
    assert (vfs.scans, stdout, stderr, code) == (
        [],
        b"/g/d/a.txt:ada\n",
        b"",
        0,
    )


class SealedRAM(RAMVFS):
    """A RAM mount whose ``locked`` directory cannot be listed, as mode 000
    seals it from its owner, and which reads no subtree in one call."""

    async def read_tree(self, path, limit=None, index=NULL_INDEX):
        return None

    async def readdir(self, path: PathSpec, index=NULL_INDEX):
        if posixpath.basename(path.virtual.rstrip("/")) == "locked":
            raise PermissionError(
                errno.EACCES, "Permission denied", path.virtual
            )
        return await super().readdir(path)


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "line, said, code",
    [
        (
            "cd /s && tar -cf /out/t.tar locked",
            "tar: locked: Cannot open: Permission denied\n"
            "tar: Exiting with failure status due to previous errors\n",
            2,
        ),
        (
            "cd /s && cp -r locked /out/c",
            "cp: cannot access 'locked': Permission denied\n",
            1,
        ),
        (
            "mkdir /out/c && cd /s && mv -T locked /out/c",
            "mv: cannot access 'locked': Permission denied\n",
            1,
        ),
        (
            "mkdir /out/c && cd /s && mv locked /out/c",
            "mv: cannot access 'locked': Permission denied\n",
            1,
        ),
    ],
)
async def test_a_directory_the_mount_cannot_list_is_the_walks_to_report(
    line, said, code
):
    # The guard leaves a directory it cannot list to the command's own walk,
    # which names it in GNU's words (tar 1.35 and coreutils 9.7 over a mode
    # 000 directory on debian:stable-slim). A move across mounts lists the
    # tree before it touches the destination, so the empty directory there
    # and the source both stay.
    vfs = SealedRAM()
    vfs._store.dirs.update({"/locked"})
    vfs._store.files.update({"/locked/x.txt": b"x\n"})
    ws = Workspace({"/s/": vfs, "/out/": RAMVFS()}, mode=MountMode.WRITE)
    try:
        result = await ws.shell(line)
        assert (result.stderr or b"", result.exit_code) == (
            said.encode(),
            code,
        )
        if line.startswith("mkdir"):
            kept = await ws.shell("ls -A /out /out/c /s/locked/x.txt")
            assert await kept.stdout_str() == (
                "/s/locked/x.txt\n\n/out:\nc\n\n/out/c:\n"
            )
    finally:
        await ws.close()


async def nested(
    level: int, depth: int, closed: list[int], fails: int | None = None
) -> Nested[str]:
    try:
        yield f"in {level}"
        if level == fails:
            raise ValueError(level)
        if level < depth:
            yield nested(level + 1, depth, closed, fails)
        yield f"out {level}"
    finally:
        closed.append(level)


@pytest.mark.asyncio
async def test_depth_first_runs_each_walk_where_it_stands():
    closed: list[int] = []
    found = [item async for item in depth_first(nested(0, 2, closed))]
    assert found == ["in 0", "in 1", "in 2", "out 2", "out 1", "out 0"]
    assert closed == [2, 1, 0]


@pytest.mark.asyncio
async def test_depth_first_goes_deeper_than_the_stack():
    closed: list[int] = []
    found = [item async for item in depth_first(nested(0, 20000, closed))]
    assert found[20000:20002] == ["in 20000", "out 20000"]
    assert len(found) == 40002


@pytest.mark.asyncio
async def test_depth_first_left_early_closes_every_open_walk():
    closed: list[int] = []
    walk = depth_first(nested(0, 5, closed))
    async for item in walk:
        if item == "in 3":
            break
    await walk.aclose()
    assert closed == [3, 2, 1, 0]


@pytest.mark.asyncio
async def test_depth_first_closes_the_walks_above_one_that_fails():
    closed: list[int] = []
    with pytest.raises(ValueError):
        async for _ in depth_first(nested(0, 5, closed, fails=3)):
            pass
    assert closed == [3, 2, 1, 0]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("line", "said"),
    [
        ("grep -Rl needle deep | wc -l", "1\n"),
        ("rg -Ll needle deep | wc -l", "1\n"),
        ("ls -LR deep | wc -l", "3302\n"),
        ("tree -Ji --noreport deep | tail -c 14", "]}]}]}]}]}]}]\n"),
        ("gzip -r deep; find deep -name '*.gz' | wc -l", "1\n"),
    ],
)
async def test_a_walk_goes_deeper_than_the_stack(line, said):
    vfs = RAMVFS()
    folder = "/deep"
    vfs._store.dirs.add(folder)
    for _ in range(1100):
        folder += "/d"
        vfs._store.dirs.add(folder)
    vfs._store.files[f"{folder}/f.txt"] = b"needle\n"
    ws = Workspace({"/m": vfs}, mode=MountMode.WRITE)
    try:
        result = await ws.shell(f"cd /m; {line}")
        assert (await result.stdout_str(), result.stderr or b"") == (
            said,
            b"",
        )
    finally:
        await ws.close()
