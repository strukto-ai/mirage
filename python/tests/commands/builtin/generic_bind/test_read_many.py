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
from collections import Counter
from collections.abc import AsyncIterator, Sequence

import pytest

from mirage import MissingPathError
from mirage.errors.fs import enoent
from mirage.policy import Policy, VfsContext, VfsResultContext
from mirage.types import (
    FileRead,
    FileSearchQuery,
    FileStat,
    FileType,
    MountMode,
    PathSpec,
)
from mirage.utils.errors import MirageAbortError
from mirage.vfs.base import VFS
from mirage.vfs.ram import RAMVFS
from mirage.vfs.types import FileSearchControls
from mirage.workspace import Workspace

pytestmark = pytest.mark.asyncio

FILES = {"a": b"one\ntwo\n", "b": b"three\nfour", "empty": b""}


class GroupedVFS(VFS):
    name = "documents"

    def __init__(self, issue: str = "") -> None:
        super().__init__()
        self.issue = issue
        self.files = FILES.copy()
        self.reads: list[str] = []
        self.stats: list[str] = []
        self.listings: list[str] = []
        self.groups: list[tuple[list[str], int | None, int | None]] = []
        self.budgets: list[int | None] = []
        self.closed = 0

    async def stat(self, path: PathSpec) -> FileStat:
        key = path.vfs_path
        self.stats.append(key)
        if not key:
            return FileStat(name="/", type=FileType.DIRECTORY)
        if key not in self.files:
            raise enoent(path)
        return FileStat(
            name=key, type=FileType.FILE, size=len(self.files[key])
        )

    async def readdir(self, path: PathSpec) -> list[FileStat]:
        self.listings.append(path.vfs_path)
        if path.vfs_path:
            raise enoent(path)
        return [
            FileStat(name=key, type=FileType.FILE, size=len(data))
            for key, data in self.files.items()
        ]

    async def read(
        self, path: PathSpec, offset: int = 0, size: int | None = None
    ) -> bytes:
        self.reads.append(path.vfs_path)
        return self.files[path.vfs_path][offset:][:size]

    async def read_many(
        self,
        paths: Sequence[PathSpec],
        *,
        first_lines: int | None = None,
        last_lines: int | None = None,
        inline_bytes: int | None = None,
    ) -> AsyncIterator[FileRead | MissingPathError] | None:
        self.budgets.append(inline_bytes)
        self.groups.append(
            ([p.vfs_path for p in paths], first_lines, last_lines)
        )
        if self.issue == "decline":
            return None

        async def rows() -> AsyncIterator[FileRead | MissingPathError]:
            try:
                left = inline_bytes
                for path in reversed(paths):
                    key = path.vfs_path
                    if key not in self.files:
                        if self.issue == "missing":
                            yield MissingPathError(path)
                        elif self.issue == "duplicate_missing":
                            yield MissingPathError(path)
                            yield FileRead(path, b"")
                        elif self.issue == "wrong_missing":
                            yield MissingPathError(
                                PathSpec.from_str_path(path.virtual, "wrong")
                            )
                        elif self.issue == "partial_missing":
                            yield MissingPathError(path)
                            raise enoent(path)
                        continue
                    data = self.files[key]
                    if self.bounded_read_ahead and left is not None:
                        if len(data) > left:
                            yield FileRead(
                                path,
                                b"",
                                FileStat(
                                    name=key,
                                    type=FileType.FILE,
                                    size=len(data),
                                ),
                            )
                            continue
                        left -= len(data)
                    lines = data.splitlines(keepends=True)
                    if first_lines is not None:
                        data = b"".join(lines[:first_lines])
                    if last_lines is not None:
                        data = b"".join(lines[-last_lines:])
                    if self.issue == "bulky":
                        yield FileRead(
                            path,
                            data,
                            FileStat(
                                name=key,
                                type=FileType.FILE,
                                size=len(self.files[key]),
                                fingerprint="f" * (64 * 1024),
                            ),
                        )
                        continue
                    if key == "b":
                        if self.issue == "omit":
                            continue
                        if self.issue == "duplicate":
                            yield FileRead(path, b"wrong")
                        if self.issue == "fail":
                            raise enoent(path)
                        if self.issue == "oversize":
                            data = b"x" * ((1 << 20) + 1)
                        yield FileRead(path, data)
                    else:
                        stat = FileStat(
                            name=key,
                            type=FileType.FILE,
                            size=len(self.files[key]),
                        )
                        yield FileRead(path, data, stat)
            finally:
                self.closed += 1

        return rows()


class BoundedVFS(GroupedVFS):
    bounded_read_ahead = True


class ListedPastBudgetVFS(GroupedVFS):
    async def readdir(self, path: PathSpec) -> list[FileStat]:
        rows = await super().readdir(path)
        return [
            *rows,
            FileStat(name="big", type=FileType.FILE, size=2 << 20),
            FileStat(name="dir", type=FileType.DIRECTORY),
        ]

    async def read(
        self, path: PathSpec, offset: int = 0, size: int | None = None
    ) -> bytes:
        if path.vfs_path != "big":
            return await super().read(path, offset, size)
        self.reads.append("big")
        return b"big\n"[offset:][:size]


async def _run(vfs: GroupedVFS, line: str) -> tuple[str, str, int]:
    workspace = Workspace(
        {"/": (RAMVFS(), MountMode.WRITE), "/db": (vfs, MountMode.READ)}
    )
    try:
        result = await workspace.shell(line)
        return (
            await result.stdout_str(),
            await result.stderr_str(),
            result.exit_code,
        )
    finally:
        await workspace.close()


@pytest.mark.parametrize(
    ("command", "first", "last", "output"),
    [
        ("cat", None, None, "one\ntwo\nthree\nfourone\ntwo\n"),
        ("head -qn 1", 1, None, "one\nthree\none\n"),
        ("tail -qn 1", None, 1, "two\nfourtwo\n"),
        ("wc -l", None, None, " 2 /db/a\n 1 /db/b\n 2 /db/a\n 5 total\n"),
        ("grep -c one", None, None, "/db/a:1\n/db/b:0\n/db/a:1\n"),
        ("rg -c one", None, None, "/db/a:1\n/db/a:1\n"),
        ("rg --count-matches e", None, None, "/db/a:1\n/db/b:2\n/db/a:1\n"),
    ],
)
async def test_grouped_reads(
    command: str, first: int | None, last: int | None, output: str
) -> None:
    vfs = BoundedVFS()
    result = await _run(vfs, f"{command} /db/a /db/b /db/a")
    assert result == (output, "", 0)
    assert vfs.groups == [(["a", "b"], first, last)]
    assert not vfs.reads and not vfs.stats and vfs.closed == 1
    assert vfs.budgets == [1 << 20]


@pytest.mark.parametrize(
    "line",
    [
        "rg -c -q one /db/a /db/b",
        "rg -c -m0 one /db/a /db/b",
        "rg --files /db/a /db/b",
        "rg -c '[' /db/a /db/b",
    ],
)
async def test_rg_skips_unneeded_batches(line: str) -> None:
    vfs = BoundedVFS()
    await _run(vfs, line)
    assert not vfs.groups


@pytest.mark.parametrize("command", ["fmt", "fold", "expand", "unexpand"])
async def test_closed_pipe_leaves_later_operands_untouched(
    command: str,
) -> None:
    vfs = BoundedVFS()
    vfs.files["a"] = b"first\n\n" + (b"x" * 70 + b"\n\n") * 16384
    result = await _run(vfs, f"{command} /db/a /db/b | head -n 1")
    assert result == ("first\n", "", 0)
    assert "b" not in vfs.stats and "b" not in vfs.reads
    assert not vfs.groups


async def test_rg_count_feeding_a_pipe_keeps_streaming() -> None:
    vfs = BoundedVFS()
    assert await _run(vfs, "rg -c e /db/a /db/b | head -n1") == (
        "/db/a:1\n",
        "",
        0,
    )
    assert vfs.reads[0] == "a"
    assert all("a" not in keys for keys, _, _ in vfs.groups)


async def test_rg_count_without_opt_in_still_stats_before_reading() -> None:
    vfs = GroupedVFS()
    assert await _run(vfs, "rg -c e /db/a /db/b") == (
        "/db/a:1\n/db/b:1\n",
        "",
        0,
    )
    assert vfs.stats == ["a", "b"]
    assert vfs.reads[0] == "a"
    assert all("a" not in keys for keys, _, _ in vfs.groups)


async def test_rg_streams_oversized_files_using_their_batched_stats() -> None:
    vfs = BoundedVFS()
    vfs.files["a"] = vfs.files["b"] = b"one\n" * ((1 << 18) + 1)
    assert await _run(vfs, "rg -c one /db/a /db/b") == (
        "/db/a:262145\n/db/b:262145\n",
        "",
        0,
    )
    assert vfs.groups == [(["a", "b"], None, None)]
    assert not vfs.stats
    assert vfs.reads == ["a", "b"]


async def test_rg_preserves_aliases_of_a_named_file() -> None:
    vfs = BoundedVFS()
    ws = Workspace({"/db": (vfs, MountMode.WRITE)})
    try:
        await ws.vfs.symlink("/db/link", "/db/a")
        result = await ws.shell("rg -c one /db/a /db/link")
        assert await result.stdout_str() == "/db/a:1\n/db/link:1\n"
        assert result.exit_code == 0
        assert vfs.groups == [(["a"], None, None)]
        assert not vfs.reads
    finally:
        await ws.close()


@pytest.mark.parametrize(
    "issue", ["omit", "duplicate", "oversize", "decline", "fail"]
)
async def test_dropped_rows_fall_back(issue: str) -> None:
    vfs = GroupedVFS(issue)
    result = await _run(vfs, "cat /db/b /db/a /db/empty")
    assert result == ("three\nfourone\ntwo\n", "", 0)
    assert "b" in vfs.reads
    # After a failed batch the read-ahead asks again for the files left to
    # their own reads, and its batch answers a.
    assert ("a" in vfs.reads) == (issue == "decline")
    assert vfs.closed == {"decline": 0, "fail": 2}.get(issue, 1)


@pytest.mark.parametrize(
    ("line", "output", "groups"),
    [
        ("cat /db/a /db/b", "one\ntwo\nthree\nfour", 2),
        ("wc -c /db/a /db/b", " 8 /db/a\n10 /db/b\n18 total\n", 1),
        ("rg -c e /db/a /db/b", "/db/a:1\n/db/b:1\n", 2),
    ],
)
async def test_a_batch_past_max_memory_falls_back(
    line: str, output: str, groups: int
) -> None:
    """A batch whose rows do not fit in what the workspace has left is
    declined, and so is the read-ahead's for the files a read then reads
    whole, so each file is read on its own as without one."""
    vfs = BoundedVFS("bulky")
    workspace = Workspace({"/db": vfs}, max_memory=32 * 1024)
    try:
        result = await workspace.shell(line)
        assert (
            await result.stdout_str(),
            await result.stderr_str(),
            result.exit_code,
        ) == (output, "", 0)
    finally:
        await workspace.close()
    assert len(vfs.groups) == groups
    assert vfs.budgets[0] is not None and vfs.budgets[0] <= 32 * 1024


async def test_missing_path_and_declined_window() -> None:
    vfs = GroupedVFS("omit")
    result = await _run(vfs, "head -qn 1 /db/a /db/missing /db/b")
    assert result[0] == "one\nthree\n"
    assert "/db/missing" in result[1] and result[2] == 1
    assert vfs.reads == ["b"]


async def test_only_line_windows_use_the_group() -> None:
    vfs = GroupedVFS()
    result = await _run(
        vfs, "head -n 1 /db/a; tail -n +1 /db/a; head -c 2 /db/a; cat /db/a"
    )
    assert result == ("one\none\ntwo\nonone\ntwo\n", "", 0)
    assert vfs.groups == [(["a"], 1, None), (["a"], None, None)]
    assert vfs.reads == ["a", "a"]


class CountingVFS(GroupedVFS):
    async def line_count(self, path: PathSpec) -> int:
        return self.files[path.vfs_path].count(b"\n")


@pytest.mark.parametrize(
    ("command", "output", "code"),
    [
        ("wc -l /db/a", "2 /db/a\n", 0),
        ("wc -c /db/a", "8 /db/a\n", 0),
        ("wc --total=BAD /db/a", "", 1),
        ("wc --files0-from=/db/a /db/b", "", 1),
    ],
)
async def test_wc_uses_no_file_bodies(
    command: str, output: str, code: int
) -> None:
    vfs = CountingVFS()
    result = await _run(vfs, command)
    assert (result[0], result[2]) == (output, code)
    assert not vfs.groups and not vfs.reads


@pytest.mark.parametrize("with_file", [True, False])
async def test_missing_batch_needs_no_followup(with_file: bool) -> None:
    vfs = GroupedVFS("missing")
    operands = "/db/a /db/missing /db/missing" if with_file else "/db/missing"
    stdout, stderr, status = await _run(vfs, f"cat {operands}")
    assert stdout == ("one\ntwo\n" if with_file else "")
    assert stderr == "cat: /db/missing: No such file or directory\n" * (
        2 if with_file else 1
    )
    assert status == 1
    keys = ["a", "missing"] if with_file else ["missing"]
    assert vfs.groups == [(keys, None, None)]
    assert not vfs.reads and not vfs.stats and not vfs.listings


class StatsTogetherVFS(GroupedVFS):
    """A mount whose batch leaves missing files out, as ``read_many``
    may, and whose stat of one waits, a bounded number of scheduler
    turns, until the stats of all three have been in flight at once."""

    def __init__(self) -> None:
        super().__init__()
        self.in_flight = 0
        self.most = 0
        self.alone: list[str] = []

    async def stat(self, path: PathSpec) -> FileStat:
        self.in_flight += 1
        self.most = max(self.most, self.in_flight)
        try:
            for _ in range(100):
                if self.most == 3:
                    break
                await asyncio.sleep(0)
            else:
                self.alone.append(path.vfs_path)
            return await super().stat(path)
        finally:
            self.in_flight -= 1


@pytest.mark.parametrize(
    ("command", "name", "stdout", "code"),
    [
        ("cat", "cat", "", 1),
        ("jq .", "jq: error: Could not open file", "", 2),
        ("grep -c x", "grep", "", 2),
        ("md5sum", "md5sum", "", 1),
        ("wc -l", "wc", "0 total\n", 1),
    ],
)
async def test_files_a_batch_leaves_out_are_checked_together(
    command: str, name: str, stdout: str, code: int
) -> None:
    """Missing files the batch left out are stat'ed in one round and
    never read, rather than read or stat'ed one after another."""
    vfs = StatsTogetherVFS()
    operands = ["/db/m1", "/db/m2", "/db/m3"]
    out = await _run(vfs, f"{command} {' '.join(operands)}")
    assert out == (
        stdout,
        "".join(
            f"{name} {path}: No such file or directory\n"
            if name.startswith("jq")
            else f"{name}: {path}: No such file or directory\n"
            for path in operands
        ),
        code,
    )
    assert vfs.groups == [(["m1", "m2", "m3"], None, None)]
    assert sorted(vfs.stats) == ["m1", "m2", "m3"]
    assert vfs.alone == []
    assert not vfs.reads and not vfs.listings


class FlakyStatVFS(GroupedVFS):
    """A mount whose first stat of a path fails with an error that names
    no file condition, as a store's client may, and answers after."""

    def __init__(self) -> None:
        super().__init__()
        self.failed: set[str] = set()

    async def stat(self, path: PathSpec) -> FileStat:
        if path.vfs_path not in self.failed:
            self.failed.add(path.vfs_path)
            self.stats.append(path.vfs_path)
            raise RuntimeError("store hiccup")
        return await super().stat(path)


async def test_a_left_out_file_whose_stat_fails_is_left_to_its_own_read() -> (
    None
):
    """The batch keeps what it answered, and a file whose check failed is
    asked again when the command reaches it."""
    vfs = FlakyStatVFS()
    assert await _run(vfs, "cat /db/a /db/m1") == (
        "one\ntwo\n",
        "cat: /db/m1: No such file or directory\n",
        1,
    )
    assert vfs.groups == [(["a", "m1"], None, None)]
    assert vfs.stats == ["m1", "m1"]
    assert not vfs.reads


async def test_misses_count_toward_the_batch_memory() -> None:
    """A batch whose misses outgrow what the workspace has left is
    dropped, as one whose own rows do, and each file is then checked on
    its own."""
    deep = "/".join(["d" * 200] * 40)
    keys = [f"{name}/{deep}" for name in ("x", "y", "z")]
    vfs = GroupedVFS()
    workspace = Workspace({"/db": vfs}, max_memory=32 * 1024)
    try:
        result = await workspace.shell(
            "cat " + " ".join(f"/db/{key}" for key in keys)
        )
        assert result.exit_code == 1
        assert await result.stdout_str() == ""
        assert await result.stderr_str() == "".join(
            f"cat: /db/{key}: No such file or directory\n" for key in keys
        )
    finally:
        await workspace.close()
    assert vfs.groups == [(keys, None, None)]
    assert sorted(vfs.stats) == sorted(keys * 2)


class GrownVFS(BoundedVFS):
    """A mount whose root listing also names a folder ``dir``, and whose
    file ``a`` grows to 20 bytes once ``grown`` is set."""

    def __init__(self) -> None:
        super().__init__()
        self.grown = False

    async def stat(self, path: PathSpec) -> FileStat:
        if path.vfs_path == "a" and self.grown:
            self.stats.append("a")
            return FileStat(name="a", type=FileType.FILE, size=20)
        if path.vfs_path == "dir":
            self.stats.append("dir")
            return FileStat(name="dir", type=FileType.DIRECTORY)
        return await super().stat(path)

    async def read(
        self, path: PathSpec, offset: int = 0, size: int | None = None
    ) -> bytes:
        if path.vfs_path == "a" and self.grown:
            self.reads.append("a")
            return (b"x" * 20)[offset:][:size]
        return await super().read(path, offset, size)

    async def readdir(self, path: PathSpec) -> list[FileStat]:
        rows = await super().readdir(path)
        if path.vfs_path:
            return rows
        return [*rows, FileStat(name="dir", type=FileType.DIRECTORY)]


async def test_rg_counts_report_a_failed_listing_beside_batched_files() -> (
    None
):
    vfs = GrownVFS()
    assert await _run(vfs, "rg -c one /db/dir /db/a /db/b") == (
        "/db/a:1\n",
        "rg: /db/dir: No such file or directory (os error 2)\n",
        2,
    )
    assert vfs.stats == ["dir"]
    assert "dir" in vfs.listings
    assert not vfs.reads


@pytest.mark.parametrize(
    "line", ["rg -l one /db/dir /db/dir", "rg -c one /db/dir/ /db/dir/"]
)
async def test_rg_directory_walks_skip_the_operand_batch(line: str) -> None:
    vfs = GrownVFS()
    await _run(vfs, line)
    assert "dir" in vfs.listings
    assert not vfs.groups


async def test_a_listed_file_keeps_its_fresh_size_beside_a_miss() -> None:
    """A batch for stats alone gains no row of its own: a file the stored
    listing sizes still meets its own fresh check beside a miss, so a
    file grown since the listing is counted whole."""
    vfs = GrownVFS()
    workspace = Workspace({"/db": vfs})
    try:
        await workspace.shell("ls /db > /dev/null")
        vfs.grown = True
        vfs.stats.clear()
        vfs.groups.clear()
        result = await workspace.shell("wc -c /db/a /db/dir/m")
        assert (
            await result.stdout_str(),
            await result.stderr_str(),
            result.exit_code,
        ) == (
            "20 /db/a\n20 total\n",
            "wc: /db/dir/m: No such file or directory\n",
            1,
        )
    finally:
        await workspace.close()
    assert vfs.groups == [(["dir/m"], 0, None)]


@pytest.mark.parametrize(
    "issue", ["duplicate_missing", "wrong_missing", "partial_missing"]
)
async def test_ambiguous_missing_batch_falls_back(issue: str) -> None:
    vfs = GroupedVFS(issue)
    assert await _run(vfs, "cat /db/missing") == (
        "",
        "cat: /db/missing: No such file or directory\n",
        1,
    )
    assert vfs.stats == ["missing"]
    assert vfs.listings == []


class ConfirmedVFS(BoundedVFS):
    async def stat(self, path: PathSpec) -> FileStat:
        try:
            return await super().stat(path)
        except FileNotFoundError:
            raise MissingPathError(path) from None

    async def read(
        self, path: PathSpec, offset: int = 0, size: int | None = None
    ) -> bytes:
        if path.vfs_path in self.files:
            return await super().read(path, offset, size)
        self.reads.append(path.vfs_path)
        if path.vfs_path == "value":
            return b"1\n"
        raise MissingPathError(path)

    async def search_files(
        self,
        scope: PathSpec,
        query: FileSearchQuery,
        *,
        controls: FileSearchControls,
    ) -> None:
        pytest.fail(f"unexpected search of {scope}")


@pytest.mark.parametrize("issue", ["missing", "omit", "oversize", "fail"])
async def test_rg_counts_keep_missing_errors_and_read_omitted_files(
    issue: str,
) -> None:
    vfs = ConfirmedVFS(issue)
    assert await _run(vfs, "rg -c e /db/a /db/nope /db/b") == (
        "/db/a:1\n/db/b:1\n",
        "rg: /db/nope: No such file or directory (os error 2)\n",
        2,
    )
    assert vfs.groups[0] == (["a", "nope", "b"], None, None)
    if issue == "missing":
        assert not vfs.stats and not vfs.reads
    else:
        assert "b" in vfs.reads


async def test_unconfirmed_miss_preserves_the_link_target() -> None:
    ws = Workspace({"/db": (ConfirmedVFS(), MountMode.WRITE)})
    try:
        await ws.vfs.symlink("/db/link", "/db/missing")
        with pytest.raises(FileNotFoundError) as error:
            await ws.stat("/db/link")
        assert error.value.filename == "/db/missing"
    finally:
        await ws.close()


@pytest.mark.parametrize(
    ("issue", "stats"), [("missing", []), ("", ["p/a", "q/b", "r/c"])]
)
async def test_wc_uses_definitive_stat_without_listing_parents(
    issue: str, stats: list[str]
) -> None:
    vfs = ConfirmedVFS(issue)
    names = ["p/a", "q/b", "r/c"]
    paths = " ".join(f"/db/{n}" for n in names)
    out = await _run(vfs, f"wc -c {paths}")
    assert out == (
        "0 total\n",
        "".join(f"wc: /db/{n}: No such file or directory\n" for n in names),
        1,
    )
    assert vfs.groups == [(names, 0, None)]
    assert vfs.stats == stats
    assert not vfs.reads and not vfs.listings


async def test_wc_takes_sizes_from_the_stat_batch() -> None:
    vfs = GroupedVFS()
    result = await _run(vfs, "wc -c /db/a /db/b /db/empty")
    assert result == (
        " 8 /db/a\n10 /db/b\n 0 /db/empty\n18 total\n",
        "",
        0,
    )
    assert vfs.groups == [(["a", "b", "empty"], 0, None)]
    assert vfs.stats == ["b", "b"]
    assert not vfs.reads and not vfs.listings


@pytest.mark.parametrize(
    ("command", "output", "error", "code"),
    [
        (
            "stat -c '%n %s' /db/a /db/missing /db/empty",
            "/db/a 8\n/db/empty 0\n",
            "stat: cannot statx '/db/missing': No such file or directory\n",
            1,
        ),
        (
            "ls /db/a /db/missing /db/empty",
            "/db/a\n/db/empty\n",
            "ls: cannot access '/db/missing': No such file or directory\n",
            2,
        ),
        (
            "ls -d /db/a /db/missing /db/empty",
            "/db/a\n/db/empty\n",
            "ls: cannot access '/db/missing': No such file or directory\n",
            2,
        ),
    ],
)
async def test_several_operands_share_one_stat_batch(
    command: str, output: str, error: str, code: int
) -> None:
    vfs = ConfirmedVFS("missing")
    assert await _run(vfs, command) == (output, error, code)
    assert vfs.groups == [(["a", "missing", "empty"], 0, None)]
    assert not vfs.stats and not vfs.listings and not vfs.reads


@pytest.mark.parametrize(
    ("command", "error", "code"),
    [("cat", "cat:", 1), ("jq .", "jq: error: Could not open file", 2)],
)
async def test_glob_proves_misses_without_a_batch(
    command: str, error: str, code: int
) -> None:
    vfs = GroupedVFS()
    result = await _run(vfs, f"{command} /db/gone* /db/missing")
    first = "'/db/gone*'" if command == "cat" else "/db/gone*"
    assert result == (
        "",
        f"{error} {first}: No such file or directory\n"
        f"{error} /db/missing: No such file or directory\n",
        code,
    )
    assert vfs.listings == [""]
    assert not vfs.groups and not vfs.stats and not vfs.reads


async def test_glob_leaves_only_files_in_the_batch() -> None:
    vfs = GroupedVFS()
    assert await _run(vfs, "cat /db/missing /db/a*") == (
        "one\ntwo\n",
        "cat: /db/missing: No such file or directory\n",
        1,
    )
    assert vfs.groups == [(["a"], None, None)]
    assert not vfs.stats and not vfs.reads


@pytest.mark.parametrize("handed", [False, True])
async def test_an_old_listing_cannot_hide_a_new_file_from_a_batch(
    handed: bool,
) -> None:
    vfs = ProvenListingVFS() if handed else GroupedVFS()
    ws = Workspace({"/db": vfs})
    try:
        await ws.shell("ls /db >/dev/null")
        vfs.files["added"] = b"new\n"
        result = await ws.shell("cat /db/added")
        assert await result.stdout_str() == "new\n"
        assert result.exit_code == 0
        assert vfs.groups == [(["added"], None, None)]
    finally:
        await ws.close()


async def test_stat_batch_leaves_out_listed_paths() -> None:
    vfs = GroupedVFS()
    result = await _run(vfs, "ls /db >/dev/null; stat -c %s /db/a /db/empty")
    assert result == ("8\n0\n", "", 0)
    assert vfs.listings == [""]
    assert not vfs.groups and not vfs.stats


@pytest.mark.asyncio
async def test_whole_batch_leaves_out_files_listed_past_the_budget() -> None:
    vfs = ListedPastBudgetVFS()
    result = await _run(
        vfs, "ls /db >/dev/null; cat /db/a /db/big /db/gone /db/b"
    )
    assert result == (
        "one\ntwo\nbig\nthree\nfour",
        "cat: /db/gone: No such file or directory\n",
        1,
    )
    [(batched, _, _)] = vfs.groups
    assert {"a", "b"} <= set(batched) and "big" not in batched
    assert "big" in vfs.reads


class ProvenListingVFS(ListedPastBudgetVFS):
    """A VFS whose stat takes the stored row, so the stored listing proves a
    name it leaves out absent even outside the command that fetched it."""

    async def stat(
        self, path: PathSpec, entry: FileStat | None = None
    ) -> FileStat:
        return await super().stat(path)


class UnlistedVFS(GroupedVFS):
    """A batch-reading VFS that cannot list, so its mount keeps no
    listings."""

    def supports(self, name: str) -> bool:
        return name != "readdir" and super().supports(name)


# Called outside a command, so no memory budget lowers the limit.
@pytest.mark.asyncio
async def test_mount_whole_batch_skips_listed_folders_and_large_files() -> (
    None
):
    vfs = ProvenListingVFS()
    workspace = Workspace({"/db": vfs})
    try:
        await workspace.shell("ls /db >/dev/null")
        paths = ["/db/a", "/db/gone", "/db/big", "/db/dir"]
        assert (
            await workspace.mount("/db/").read_many(paths, 1 << 20, None, None)
            is not None
        )
        assert vfs.groups == [(["a", "gone"], None, None)]
    finally:
        await workspace.close()


@pytest.mark.asyncio
async def test_mount_sends_no_stat_batch_the_listings_answer() -> None:
    vfs = ProvenListingVFS()
    workspace = Workspace({"/db": vfs})
    try:
        await workspace.shell("ls /db >/dev/null")
        paths = ["/db/a", "/db/gone"]
        assert (
            await workspace.mount("/db/").read_many(paths, 1 << 20, 0, None)
            is None
        )
        assert vfs.groups == []
    finally:
        await workspace.close()


@pytest.mark.asyncio
async def test_mount_without_listings_sends_every_path() -> None:
    vfs = UnlistedVFS()
    workspace = Workspace({"/db": vfs})
    try:
        mount = workspace.mount("/db/")
        paths = ["/db/a", "/db/b"]
        assert await mount.read_many(paths, 1 << 20, None, None) is not None
        assert await mount.read_many(paths, 1 << 20, 0, None) is not None
        assert vfs.groups == [(["a", "b"], None, None), (["a", "b"], 0, None)]
    finally:
        await workspace.close()


@pytest.mark.parametrize(
    ("issue", "command", "reads", "stats", "batched"),
    [
        (
            "",
            "jq . /db/p/a /db/q/b /db/r/c",
            [],
            ["p/a", "q/b", "r/c"],
            True,
        ),
        ("missing", "jq . /db/p/a /db/q/b /db/r/c", [], [], True),
        ("missing", "jq -n 1 /db/missing", [], [], False),
        (
            "",
            "jq -n 'first(inputs)' /db/value /db/missing",
            ["value"],
            [],
            False,
        ),
    ],
)
async def test_jq_learns_absence_only_of_inputs_it_asks_for(
    issue: str,
    command: str,
    reads: list[str],
    stats: list[str],
    batched: bool,
) -> None:
    """jq's batch asks for every input, and the files it leaves out are
    stat'ed together, so three missing inputs cost one round, not a read
    each in turn; under -n there is no batch, and an input the program
    never reads is never asked for."""
    vfs = ConfirmedVFS(issue)
    out = await _run(vfs, command)
    if command.startswith("jq . "):
        assert out[0] == "" and out[2] == 2
        assert out[1] == "".join(
            f"jq: error: Could not open file /db/{n}: No such file or directory\n"
            for n in ["p/a", "q/b", "r/c"]
        )
    else:
        assert out == ("1\n", "", 0)
    assert vfs.reads == reads
    assert sorted(vfs.stats) == stats
    assert bool(vfs.groups) == batched
    assert not vfs.listings


async def test_file_test_uses_definitive_stat() -> None:
    vfs = ConfirmedVFS()
    assert await _run(vfs, "test -e /db/missing; echo $?") == ("1\n", "", 0)
    assert vfs.stats == ["missing"]
    assert not vfs.listings and not vfs.reads and not vfs.groups


@pytest.mark.parametrize("command", ["rg needle", "grep -r needle"])
async def test_search_reuses_definitive_stat(command: str) -> None:
    vfs = ConfirmedVFS()
    stdout, stderr, code = await _run(vfs, f"{command} /db/missing")
    assert stdout == ""
    assert "/db/missing: No such file or directory" in stderr
    assert code == 2
    assert vfs.stats == ["missing"]
    assert not vfs.reads and not vfs.groups and not vfs.listings


async def _observe_vfs(
    self: Policy, ctx: VfsContext | VfsResultContext
) -> None:
    return None


@pytest.mark.parametrize("hook", ["pre_vfs", "post_vfs"])
async def test_missing_batch_defers_to_live_vfs_policy(hook: str) -> None:
    vfs = ConfirmedVFS("missing")
    policy = type("ObservingPolicy", (Policy,), {hook: _observe_vfs})
    ws = Workspace({"/db": vfs})
    ws.policies.add(policy())
    try:
        result = await ws.shell("cat /db/missing")
        assert (
            await result.stderr_str()
            == "cat: /db/missing: No such file or directory\n"
        )
        assert result.exit_code == 1
        assert not vfs.groups
        assert vfs.stats == ["missing"]
        assert vfs.listings == []
    finally:
        await ws.close()


class WholeVFS(GroupedVFS):
    """A mount that sends each file whole, and counts the most stats and the
    most reads it was asked for at once."""

    def __init__(self, issue: str = "") -> None:
        super().__init__(issue)
        self.asking = Counter[str]()
        self.together = Counter[str]()

    async def _asked(self, kind: str) -> None:
        self.asking[kind] += 1
        self.together[kind] = max(self.together[kind], self.asking[kind])
        for _ in range(10):
            await asyncio.sleep(0)
        self.asking[kind] -= 1

    async def stat(self, path: PathSpec) -> FileStat:
        await self._asked("stat")
        return await super().stat(path)

    async def read(self, path: PathSpec) -> bytes:
        await self._asked("read")
        return await super().read(path)

    async def read_many(
        self,
        paths: Sequence[PathSpec],
        *,
        first_lines: int | None = None,
        last_lines: int | None = None,
        inline_bytes: int | None = None,
    ) -> AsyncIterator[FileRead | MissingPathError] | None:
        await self._asked("read")
        return await super().read_many(
            paths,
            first_lines=first_lines,
            last_lines=last_lines,
            inline_bytes=inline_bytes,
        )


@pytest.mark.parametrize(
    "line",
    [
        "column /db/a /db/b",
        "iconv -f utf-8 -t latin1 /db/a /db/b",
        "od -c /db/a /db/b",
        "hexdump -C /db/a /db/b",
        "tac /db/a /db/b",
        "file /db/a /db/b",
        "cmp /db/a /db/b",
        "join /db/a /db/b",
        "zgrep -n o /db/a /db/b",
        "zcat -f /db/a /db/b",
        "gzip -v -c /db/a /db/b > /out",
        "bzip2 -c /db/a /db/b > /out",
        "zcmp /db/a /db/b",
    ],
)
async def test_a_command_reads_its_files_in_one_batch(line: str) -> None:
    alone = WholeVFS("decline")
    expected = await _run(alone, line)
    vfs = WholeVFS()
    assert await _run(vfs, line) == expected
    assert [group[0] for group in vfs.groups] == [["a", "b"]]
    assert not vfs.reads and not vfs.stats


@pytest.mark.parametrize(
    "line",
    [
        "tac /db/a /db/b",
        "cmp -l /db/a /db/b",
        "zcmp -l /db/a /db/b",
        "rg o /db/a /db/b",
    ],
)
async def test_a_pipe_its_reader_may_close_gets_no_batch(line: str) -> None:
    vfs = WholeVFS()
    out, _, code = await _run(vfs, f"{line} | head -n 1")
    assert out.count("\n") == 1 and code == 0
    assert ["a", "b"] not in [group[0] for group in vfs.groups]
    assert vfs.together["read"] == 1


async def test_cmp_s_reads_nothing_where_the_sizes_differ() -> None:
    vfs = WholeVFS()
    assert await _run(vfs, "cmp -s /db/a /db/empty") == ("", "", 1)
    assert not vfs.reads and not vfs.groups


@pytest.mark.parametrize(
    "line",
    [
        "od -N 3 /db/a /db/b",
        "hexdump -n 3 /db/a /db/b",
        "cd /db; od --traditional a 2",
        "cd /db; od a +2",
        "cmp -n 2 /db/a /db/b",
        "zcmp -n 2 /db/a /db/b",
        "zgrep -q o /db/a /db/b",
    ],
)
async def test_a_read_cut_short_starts_with_its_first_file(line: str) -> None:
    vfs = WholeVFS()
    await _run(vfs, line)
    assert vfs.reads[0] == "a"


@pytest.mark.parametrize(
    "line",
    [
        "cp /db/a /db/b /db/empty /",
        "tar -cf /x.tar /db/a /db/b /db/empty",
        "zip -q /x.zip /db/a /db/b /db/empty",
        "rg o /db/a /db/b /db/empty",
    ],
)
async def test_a_command_asks_what_its_files_are_together(line: str) -> None:
    vfs = WholeVFS()
    result = await _run(vfs, line)
    assert result[2] == 0
    assert len(vfs.stats) == vfs.together["stat"] == 3
    # The first file goes out beside the batch of the others.
    assert vfs.reads[0] == "a" and vfs.together["read"] == 2


async def test_cp_asks_for_a_source_in_the_destination_in_its_turn() -> None:
    workspace = Workspace({"/": RAMVFS()}, mode=MountMode.WRITE)
    try:
        await workspace.shell("mkdir /s /d; echo hi > /s/x")
        result = await workspace.shell("cp /s/x /d/x /d; cat /d/x")
        assert await result.stdout_str() == "hi\n"
        assert (
            await result.stderr_str()
            == "cp: '/d/x' and '/d/x' are the same file\n"
        )
    finally:
        await workspace.close()


@pytest.mark.parametrize(
    ("line", "made"),
    [
        (
            "echo old > /d/x; ln -s /d/x~ /alias;"
            " cp -L --backup=simple /s/x /alias /d; cat /d/alias",
            "old\n",
        ),
        ("cp -r --parents /s/x /d/s /d; cat /d/d/s/x", "hi\n"),
        ("mkdir /s/n; cp /s/x /s/n/f; cp -r /s/. /n/f /; cat /f", "hi\n"),
        ("echo f > /f; cp -r /s /d/s/../../f /d; cat /d/f", "f\n"),
    ],
)
async def test_cp_finds_a_source_the_line_made_beside_its_targets(
    line: str, made: str
) -> None:
    workspace = Workspace({"/": RAMVFS()}, mode=MountMode.WRITE)
    try:
        await workspace.shell("mkdir /s /d; echo hi > /s/x")
        result = await workspace.shell(line)
        assert await result.stdout_str() == made
        assert await result.stderr_str() == ""
    finally:
        await workspace.close()


class FoldersVFS(WholeVFS):
    """The files, kept in folders."""

    def __init__(self) -> None:
        super().__init__()
        self.files = {
            "x/a": b"one\n",
            "x/b": b"two\n",
            "x/only": b"three\n",
            "y/a": b"one\n",
            "y/b": b"four\n",
        }

    async def stat(self, path: PathSpec) -> FileStat:
        if path.vfs_path in ("x", "y"):
            return FileStat(name=path.vfs_path, type=FileType.DIRECTORY)
        return await super().stat(path)

    async def readdir(self, path: PathSpec) -> list[FileStat]:
        await self._asked("list")
        self.listings.append(path.vfs_path)
        if not path.vfs_path:
            return [
                FileStat(name=name, type=FileType.DIRECTORY)
                for name in ("x", "y")
            ]
        return [
            FileStat(
                name=key.rpartition("/")[2],
                type=FileType.FILE,
                size=len(data),
            )
            for key, data in self.files.items()
            if key.startswith(f"{path.vfs_path}/")
        ]


@pytest.mark.parametrize(
    ("option", "read", "output"),
    [
        (
            "-r",
            ["x/a", "x/b", "y/a", "y/b"],
            "diff -r /db/x/b /db/y/b\n1c1\n< two\n---\n> four\n"
            "Only in /db/x: only\n",
        ),
        (
            "-rq",
            ["x/a", "y/a"],
            "Files /db/x/b and /db/y/b differ\nOnly in /db/x: only\n",
        ),
    ],
)
async def test_diff_reads_two_folders_files_together(
    option: str, read: list[str], output: str
) -> None:
    vfs = FoldersVFS()
    assert await _run(vfs, f"diff {option} /db/x /db/y") == (output, "", 1)
    assert [sorted(group[0]) for group in vfs.groups] == [read]
    assert not vfs.reads


class LiveVFS(FoldersVFS):
    """Folders whose listings are not kept, so each entry is stat'ed."""

    index_ttl = 0


async def test_diff_asks_once_for_an_entry_on_both_sides() -> None:
    vfs = LiveVFS()
    assert (await _run(vfs, "diff -y /db/x /db/x"))[2] == 0
    named = [name for name in vfs.stats if "/" in name]
    assert sorted(named) == ["x/a", "x/b", "x/only"]


@pytest.mark.parametrize("width", [1, 2])
async def test_diff_asks_for_no_more_at_once_than_its_mount_takes(
    width: int,
) -> None:
    class NarrowVFS(LiveVFS):
        concurrent_reads = width

    vfs = NarrowVFS()
    assert (await _run(vfs, "diff -ru /db/x /db/y"))[2] == 1
    assert vfs.together["list"] == vfs.together["stat"] == width


async def test_a_stat_that_never_answers_keeps_no_cancelled_diff() -> None:
    stalled = asyncio.Event()

    class StalledVFS(LiveVFS):
        async def stat(self, path: PathSpec) -> FileStat:
            if path.vfs_path == "y/b":
                stalled.set()
                await asyncio.Event().wait()
            return await super().stat(path)

    workspace = Workspace({"/db": (StalledVFS(), MountMode.READ)})
    cancel = asyncio.Event()
    try:
        line = asyncio.ensure_future(
            workspace.shell("diff -r /db/x /db/y", cancel=cancel)
        )
        await stalled.wait()
        cancel.set()
        with pytest.raises(MirageAbortError):
            await asyncio.wait_for(line, 5)
    finally:
        await workspace.close()
