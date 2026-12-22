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

from mirage.cache.file.config import CacheConfig
from mirage.cache.index import NULL_INDEX, IndexCacheStore
from mirage.cache.index.scope import command_scope, command_started
from mirage.cache.manager import CacheManager
from mirage.commands.builtin.generic_bind.adapter import GenericCommand
from mirage.commands.builtin.generic_bind.dispatch import run_dispatch
from mirage.commands.config import command
from mirage.commands.spec import SPECS
from mirage.errors.fs import eacces, enoent
from mirage.io import IOResult
from mirage.policy import Policy
from mirage.policy.builtin.output_cap import ALL_COMMANDS
from mirage.policy.mixin import SessionScopedMixin
from mirage.types import (
    FileRead,
    FileStat,
    FileType,
    Limit,
    MetadataFields,
    MountMode,
    PathSpec,
)
from mirage.vfs.base import BaseVFS
from mirage.vfs.ram import RAMVFS
from mirage.vfs.types import ReadDirOptions
from mirage.workspace import Workspace
from tests.fixtures.vfs_io import install, replaces


@pytest.mark.asyncio
async def test_output_is_read_inside_the_running_command():
    # A fresh mount trusts only the listings the running command made, so
    # a walk read lazily after the command ended was served stale ones.
    seen: list[int | None] = []

    async def fn(accessor, paths, texts, ctx):
        async def walk():
            seen.append(command_started())
            yield b"hit\n"

        return walk(), IOResult()

    async def dispatch(op, path, **kwargs):
        raise AssertionError(op)

    async with command_scope():
        started = command_started()
        stdout, _ = await run_dispatch(
            GenericCommand("grep", fn), [], [], {}, dispatch, "/"
        )
    assert (stdout, seen) == (b"hit\n", [started])


@pytest.mark.asyncio
@pytest.mark.parametrize("overwrite", [False, True])
async def test_relay_sort_caches_inputs_and_replacements(overwrite):
    left, right = RAMVFS(), RAMVFS()
    left.caches_reads = right.caches_reads = True
    left.load_state({"files": {"/input": b"z\na\n"}})
    right.load_state({"files": {"/input": b"m\n"}})
    ws = Workspace(
        {"/a": left, "/b": right}, mode=MountMode.WRITE, cache=CacheConfig()
    )
    command = "sort /a/input /b/input"
    try:
        result = await ws.shell(
            command + (" -o /a/input" if overwrite else "")
        )
        assert result.exit_code == 0
        assert await result.materialize_stdout() == (
            b"" if overwrite else b"a\nm\nz\n"
        )
        assert await ws.cache.get("/a/input") == (
            b"a\nm\nz\n" if overwrite else b"z\na\n"
        )
        assert await ws.cache.get("/b/input") == b"m\n"
        left.load_state({"files": {"/input": b"changed\n"}})
        again = await ws.shell("cat /a/input" if overwrite else command)
        assert await again.materialize_stdout() == b"a\nm\nz\n"
    finally:
        await ws.close()


@command("du", vfs="ram", spec=SPECS["du"])
async def _unmeasured_du(accessor, paths, texts, opts):
    return b"0\t" + paths[0].raw_path.encode() + b"\n", IOResult()


@pytest.mark.asyncio
async def test_du_walk_charges_each_mount_its_own_limit():
    # A du that reports no measurement leaves the line to this walk.
    outer, inner = RAMVFS(), RAMVFS()
    outer.load_state({"files": {f"/f{i}": b"x" for i in range(4)}})
    inner.load_state({"files": {f"/g{i}": b"y" for i in range(3)}})
    ws = Workspace(
        {
            "/a": (
                outer,
                MountMode.WRITE,
                {ALL_COMMANDS: Limit(walk_limit=-1)},
            ),
            "/a/b": (
                inner,
                MountMode.WRITE,
                {ALL_COMMANDS: Limit(walk_limit=2)},
            ),
        },
        mode=MountMode.WRITE,
    )
    install(ws.mount("/a/b"), [_unmeasured_du])
    try:
        result = await ws.shell("du -a -b /a")
        rows = (await result.materialize_stdout()).decode().splitlines()
        assert [r for r in rows if "/a/f" in r] == [
            f"1\t/a/f{i}" for i in range(4)
        ]
        assert len([r for r in rows if "/a/b/g" in r]) == 2
        assert result.stderr == (
            b"du: /a/b: stopped after 2 files (walk_limit); narrow the path\n"
        )
        assert result.exit_code == 1
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_du_x_never_lists_a_mount_below_the_operand():
    @replaces("readdir")
    async def refusing(accessor, path, **kwargs):
        raise eacces(path)

    ws = Workspace(
        {"/a": RAMVFS(), "/a/b": RAMVFS(), "/c": RAMVFS()},
        mode=MountMode.WRITE,
    )
    try:
        await ws.shell("echo aa > /a/f; echo ccc > /a/b/g; echo d > /c/h")
        install(ws.mount("/a/b"), [refusing])
        result = await ws.shell("du -x /a /c")
        assert await result.materialize_stdout() == b"8\t/a\n8\t/c\n"
        assert not result.stderr
        assert result.exit_code == 0
    finally:
        await ws.close()


class _Lines(RAMVFS):
    """A RAM mount that answers the read stand-ins on its own."""

    def __init__(self) -> None:
        super().__init__()
        self.asked: list[str] = []

    async def first_lines(
        self, path: PathSpec, n: int, index: IndexCacheStore = NULL_INDEX
    ) -> bytes | None:
        self.asked.append(f"first_lines {n}")
        return b"first\n" * n

    async def last_lines(
        self, path: PathSpec, n: int, index: IndexCacheStore = NULL_INDEX
    ) -> bytes | None:
        self.asked.append(f"last_lines {n}")
        return b"last\n" * n

    async def line_count(
        self, path: PathSpec, index: IndexCacheStore = NULL_INDEX
    ) -> int | None:
        self.asked.append("line_count")
        return 42


@pytest.mark.asyncio
async def test_head_tail_and_wc_ask_the_mount_through_the_dispatcher():
    vfs = _Lines()
    vfs.load_state({"files": {"/f": b"a\nb\nc\n"}})
    ws = Workspace({"/m/": vfs})
    try:
        head = await ws.shell("head -n 2 /m/f")
        tail = await ws.shell("tail -n 1 /m/f")
        count = await ws.shell("wc -l /m/f")
        assert (head.stdout, tail.stdout, count.stdout) == (
            b"first\nfirst\n",
            b"last\n",
            b"42 /m/f\n",
        )
        assert vfs.asked == ["first_lines 2", "last_lines 1", "line_count"]
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_path_rule_refuses_the_stand_ins_through_a_link():
    vfs = _Lines()
    vfs.load_state({"files": {"/f": b"a\nb\nc\n"}})
    ws = Workspace({"/m/": vfs}, mode=MountMode.WRITE)
    try:
        assert (await ws.shell("ln -s /m/f /m/l")).exit_code == 0
        await ws.set_session_profile(
            ws.default_session_id,
            {
                "commands": {
                    "*": {
                        "decision": "deny",
                        "reason": "sealed",
                        "paths": ["/m/f"],
                    }
                }
            },
        )
        for line in ("head -n 2 /m/l", "tail -n 1 /m/l", "wc -l /m/l"):
            refused = await ws.shell(line)
            assert refused.exit_code == 1
            assert b"Permission denied" in (refused.stderr or b"")
        assert vfs.asked == []
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_cached_file_is_read_from_the_cache_instead():
    vfs = _Lines()
    vfs.caches_reads = True
    vfs.load_state({"files": {"/f": b"a\nb\nc\n"}})
    ws = Workspace({"/m/": vfs}, cache=CacheConfig())
    try:
        await ws.shell("cat /m/f")
        head = await ws.shell("head -n 2 /m/f")
        tail = await ws.shell("tail -n 1 /m/f")
        count = await ws.shell("wc -l /m/f")
        assert (head.stdout, tail.stdout, count.stdout) == (
            b"a\nb\n",
            b"c\n",
            b"3 /m/f\n",
        )
        assert vfs.asked == []
    finally:
        await ws.close()


class _SparseVFS(BaseVFS):
    """Uncached stat/readdir only. One file has no measured size or date."""

    index_ttl = 0
    sizes = {"empty": 0, "large": 12, "unknown": None}

    def __init__(self):
        super().__init__(name="sparse")
        self.listings: list[MetadataFields] = []
        self.stats: list[tuple[str, MetadataFields]] = []

    @property
    def supports_metadata_projection(self) -> bool:
        return True

    def _file(self, key: str, fields: MetadataFields) -> FileStat:
        return FileStat(
            name=key,
            type=FileType.FILE,
            size=self.sizes[key] if fields & MetadataFields.SIZE else None,
            modified=(
                "2020-01-01T00:00:00Z"
                if key == "empty" and fields & MetadataFields.MODIFIED
                else None
            ),
            nlink=3
            if key == "empty" and fields & MetadataFields.NLINK
            else None,
            blocks=2
            if key == "large" and fields & MetadataFields.BLOCKS
            else None,
        )

    async def stat(
        self,
        path: PathSpec,
        *,
        metadata_fields: MetadataFields = MetadataFields.ALL,
    ) -> FileStat:
        key = path.vfs_path
        if not key:
            return FileStat(name="/", type=FileType.DIRECTORY)
        if key not in self.sizes:
            raise enoent(path)
        self.stats.append((key, metadata_fields))
        return self._file(key, metadata_fields)

    async def readdir(
        self, path: PathSpec, *, options: ReadDirOptions = ReadDirOptions()
    ) -> list[FileStat]:
        if path.vfs_path:
            raise enoent(path)
        self.listings.append(options.metadata_fields)
        return [self._file(k, options.metadata_fields) for k in self.sizes]


_BASIC = MetadataFields.BASIC
_SIZED = _BASIC | MetadataFields.SIZE
_NAMES = b"/m/empty\n/m/large\n/m/unknown\n"


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "line,fields,stdout",
    [
        ("find /m -type f", _BASIC, _NAMES),
        ("find /m -size +0c -type f", _SIZED, b"/m/large\n"),
        ("find /m -type f -empty", _SIZED, b"/m/empty\n"),
        (
            r"find /m -type f \( -size +0c -o -mtime +1 \)",
            _SIZED | MetadataFields.MODIFIED,
            b"/m/empty\n/m/large\n",
        ),
        ("find /m -type f -print", MetadataFields.ALL, _NAMES),
        ("ls -1 /m", _BASIC, b"empty\nlarge\nunknown\n"),
        (
            "tree -i --noreport /m",
            _BASIC | MetadataFields.EXTRA,
            b"/m\nempty\nlarge\nunknown\n",
        ),
        ("du -sb /m", _SIZED, b"12\t/m\n"),
        ("du -s /m", _SIZED | MetadataFields.BLOCKS, b"5\t/m\n"),
        ("rg --files --no-ignore --sort path /m", _BASIC, _NAMES),
        (
            "rg --files --no-ignore --max-filesize 1 /m",
            _SIZED,
            b"/m/empty\n/m/unknown\n",
        ),
    ],
)
async def test_uncached_walk_projects_metadata(line, fields, stdout):
    vfs = _SparseVFS()
    ws = Workspace({"/m": vfs})
    try:
        result = await ws.shell(line)
        assert (result.exit_code, result.stdout, result.stderr or b"") == (
            0,
            stdout,
            b"",
        )
        assert vfs.listings == [fields]
        # An unknown size is a valid answer, so -empty must neither match
        # it nor retry with a full stat.
        if line == "find /m -type f -empty":
            assert vfs.stats == [(key, fields) for key in vfs.sizes]
    finally:
        await ws.close()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "args,fields,stdout",
    [
        ("-c %s /m/large", _SIZED, b"12\n"),
        (
            "-c '%n %s' /m/empty /m/unknown",
            _SIZED,
            b"/m/empty 0\n/m/unknown -\n",
        ),
        ("-c %h /m/empty", _BASIC | MetadataFields.NLINK, b"3\n"),
        ("-c %Y /m/empty", _BASIC | MetadataFields.MODIFIED, b"1577836800\n"),
        ("-c %06s /m/large", MetadataFields.ALL, b"000012\n"),
        ("-c '%s %q' /m/large", MetadataFields.ALL, b"12 ?\n"),
        ("--printf %s /m/large", MetadataFields.ALL, b"12"),
        ("-L -c %s /m/large", MetadataFields.ALL, b"12\n"),
        ("-f -c %s /m/large", MetadataFields.ALL, b"?\n"),
    ],
)
async def test_stat_projects_only_simple_formats(args, fields, stdout):
    vfs = _SparseVFS()
    ws = Workspace({"/m": vfs})
    try:
        result = await ws.shell(f"stat {args}")
        assert (result.exit_code, result.stdout, result.stderr or b"") == (
            0,
            stdout,
            b"",
        )
        assert {mask for _, mask in vfs.stats} == {fields}
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_policy_installed_during_cache_sizing_sees_full_stat(
    monkeypatch,
):
    vfs = _SparseVFS()
    vfs.caches_reads = True
    ws = Workspace({"/m": vfs}, cache=CacheConfig())
    seen = []

    class Observe(Policy):
        async def post_vfs(self, ctx):
            if ctx.call.name == "stat" and ctx.path.virtual == "/m/empty":
                seen.append(ctx.result.nlink)

    async def lookup(manager, paths):
        ws.policies.add(Observe())
        return [None] * len(paths)

    monkeypatch.setattr(CacheManager, "cached_sizes", lookup)
    try:
        result = await ws.shell("stat -c %n /m/empty")
        assert (result.exit_code, result.stdout) == (0, b"/m/empty\n")
        assert seen == [3]
        assert vfs.stats == [("empty", _BASIC), ("empty", MetadataFields.ALL)]
    finally:
        await ws.close()


@pytest.mark.asyncio
@pytest.mark.parametrize("install", [False, True])
async def test_projected_stat_checks_the_session_once(install):
    vfs = _SparseVFS()
    ws = Workspace({"/m": vfs})
    seen = []
    checks = 0

    class Observe(Policy):
        async def post_vfs(self, ctx):
            if ctx.call.name == "stat" and ctx.path.virtual == "/m/empty":
                seen.append(ctx.result.nlink)

    class Dormant(Policy, SessionScopedMixin):
        async def wants_for(self, method, session_id):
            nonlocal checks
            if (
                method == "post_vfs"
                and vfs.stats
                and vfs.stats[-1][1] == _BASIC
            ):
                checks += 1
                if install and checks == 1:
                    # Add an observer while this scope check is suspended.
                    asyncio.get_running_loop().call_soon(
                        ws.policies.add, Observe()
                    )
                    await asyncio.sleep(0)
            return False

        async def post_vfs(self, ctx):
            return None

    ws.policies.add(Dormant())
    try:
        result = await ws.shell("stat -c %n /m/empty")
        assert (result.exit_code, result.stdout) == (0, b"/m/empty\n")
        assert checks == 1
        assert seen == ([3] if install else [])
        expected = [("empty", _BASIC)]
        if install:
            expected.append(("empty", MetadataFields.ALL))
        assert vfs.stats == expected
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_metadata_batch_falls_back_only_for_an_omitted_path():
    batches = []

    class Batched(_SparseVFS):
        async def read_many(
            self,
            paths,
            *,
            first_lines=None,
            last_lines=None,
            metadata_fields=MetadataFields.ALL,
        ):
            batches.append((first_lines, metadata_fields))
            for path in reversed(paths):
                if path.vfs_path != "large":
                    yield FileRead(
                        path, b"", self._file(path.vfs_path, metadata_fields)
                    )

    vfs = Batched()
    ws = Workspace({"/m": vfs})
    try:
        result = await ws.shell(
            "stat -c %s /m/empty /m/large /m/unknown /m/empty"
        )
        assert (result.exit_code, result.stdout) == (0, b"0\n12\n-\n0\n")
        assert batches == [(0, _SIZED)]
        assert vfs.stats == [("large", _SIZED)]
    finally:
        await ws.close()


class _Counted(RAMVFS):
    """A RAM mount that counts its listings."""

    def __init__(self) -> None:
        super().__init__()
        self.trees = 0
        self.listings = 0

    async def read_tree(self, path):
        self.trees += 1
        return await super().read_tree(path)

    async def readdir(self, path):
        self.listings += 1
        return await super().readdir(path)


class _Untreed(RAMVFS):
    """A RAM mount without read_tree: every walk lists each directory."""

    read_tree = BaseVFS.read_tree


_WALKS = (
    "find /m",
    "find /m -maxdepth 1",
    "find /m -type d",
    "find /m -empty",
    "du -a /m",
    "du -s /m/a",
    "ls -R /m",
    "ls -lR /m/a",
    "tree /m",
    "tree -L 1 /m",
    "grep -r ada /m",
    "rg ada /m",
    "cp -r /m/a /m/copy && find /m/copy",
)


_DIRS = ("/a", "/a/b", "/a/b/c", "/a/empty")


async def _walks(vfs: RAMVFS) -> list[tuple[int, bytes, bytes]]:
    vfs.load_state(
        {
            "files": {
                "/a/x.txt": b"ada\n",
                "/a/b/y.py": b"print(1)\n",
                "/a/b/c/z.md": b"ada lovelace\n",
                "/top": b"t\n",
            },
            # A folder no write dated shows when its store was made, and
            # the two stores compared are made a walk apart, which may be
            # a minute apart.
            "modified": dict.fromkeys(_DIRS, "2024-01-15T10:00:00+00:00"),
        }
    )
    vfs._store.dirs.update(_DIRS)
    ws = Workspace({"/m/": vfs}, mode=MountMode.WRITE)
    try:
        out = []
        for line in _WALKS:
            r = await ws.shell(line)
            out.append((r.exit_code, r.stdout, r.stderr or b""))
        return out
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_walk_reads_the_tree_in_one_call_and_prints_the_same():
    counted = _Counted()
    assert await _walks(counted) == await _walks(_Untreed())
    assert counted.trees > 0
    # find -maxdepth 1 and tree -L 1 each list their one level.
    assert counted.listings == 2


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "line,stdout",
    [
        ("find /repo -name x.txt", b"/repo/dev/x.txt\n/repo/main/x.txt\n"),
        (
            "find /repo",
            b"/repo\n/repo/dev\n/repo/dev/x.txt\n/repo/main\n/repo/main/x.txt\n",
        ),
        (
            "du -a /repo",
            b"4\t/repo/dev/x.txt\n8\t/repo/dev\n4\t/repo/main/x.txt\n"
            b"8\t/repo/main\n20\t/repo\n",
        ),
    ],
)
async def test_a_walk_reaches_mounts_without_read_tree_under_a_synthetic_dir(
    line, stdout
):
    # The operand's own part runs on the implicit root RAM, which answers
    # read_tree, and its walk reaches the mounts below through the
    # dispatcher's listing; those answer none, so each is walked rather
    # than refused ENOTSUP.
    mounts = {}
    for name in ("main", "dev"):
        vfs = _Untreed()
        vfs.load_state({"files": {"/x.txt": b"ada\n"}})
        mounts[f"/repo/{name}/"] = vfs
    ws = Workspace(mounts, mode=MountMode.WRITE)
    try:
        r = await ws.shell(line)
        assert (r.stdout, r.stderr or b"", r.exit_code) == (stdout, b"", 0)
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_walk_following_a_link_onto_a_mount_without_read_tree_walks_it():
    # A link above the subtree leads the dispatcher onto another mount, so
    # the walk asks that mount, not the one at the path as spelled:
    # /repo/a/sub stands on the root RAM by name and on the mount at
    # /data/dev by its links.
    main = _Untreed()
    main.load_state({"files": {"/x.txt": b"ada\n"}})
    dev = _Untreed()
    dev.load_state({"files": {}, "dirs": ["/", "/sub"]})
    ws = Workspace(
        {"/repo/main/": main, "/data/dev/": dev}, mode=MountMode.WRITE
    )
    try:
        await ws.shell("ln -s /data/dev /repo/a")
        r = await ws.shell("du -aL /repo")
        assert (r.stdout, r.stderr or b"", r.exit_code) == (
            b"4\t/repo/a/sub\n8\t/repo/a\n4\t/repo/main/x.txt\n"
            b"8\t/repo/main\n20\t/repo\n",
            b"",
            0,
        )
    finally:
        await ws.close()
