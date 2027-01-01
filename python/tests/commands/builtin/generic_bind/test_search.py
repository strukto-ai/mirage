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
import posixpath
import re
from collections.abc import AsyncIterator, Awaitable, Callable

import pytest

from mirage.cache.file.config import CacheConfig
from mirage.cache.index import NULL_INDEX
from mirage.commands.builtin.constants import OPERAND_CONCURRENCY
from mirage.commands.builtin.generic_bind.search import (
    ChargedReads,
    capped_reads,
)
from mirage.commands.cli.builtin.git import GIT
from mirage.errors.fs import eacces
from mirage.policy.errors import PolicyDenied
from mirage.types import (
    FileEntry,
    FileRead,
    FileStat,
    FileType,
    MountMode,
    PathSpec,
)
from mirage.utils.key_prefix import mounted_path
from mirage.vfs.ram import RAMVFS
from mirage.view.types import MountView
from mirage.workspace import Workspace
from mirage.workspace.planner.constants import WALK_ROWS
from tests.sim.loop import run as run_in_virtual_time

TREE = {
    "/d/a.txt": b"ada here\nnothing\n",
    "/d/b.txt": b"conn was refused\nbob\n",
    "/d/c.txt": b"nothing\n",
    "/d/sub/d.txt": b"ADA upper\nada lovelace\n",
    "/d/w.bin": b"ada in a blob\n",
    "/d/z.txt": b"\0noise\n",
}


def _on_hit(
    monkeypatch, ws: Workspace, act: Callable[[str], Awaitable[None]]
) -> None:
    """Run ``act`` on the path of each hit a search serves, just before."""
    judge = ws._dispatcher._cached.judge_held

    async def judged(call, *args, **kwargs):
        answer = await judge(call, *args, **kwargs)
        await act(call.path.virtual)
        return answer

    monkeypatch.setattr(ws._dispatcher._cached, "judge_held", judged)


async def _no_answer(path, query, index=NULL_INDEX):
    return None


class SearchRAM(RAMVFS):
    """A RAM mount whose search answers by substring, counting reads.

    Like a real index it never covers a binary-extension file, unless
    ``index_binary``, which also declares it covers every name. ``lines``
    answers as "bytes", "stream" or "decline" (None for every file), or
    is None for no line search; ``upper`` spells hits in another case,
    and ``resource`` adds the ``search`` command's search, which grep and
    rg never ask.
    """

    def __init__(
        self,
        files: bool = True,
        lines: str | None = "bytes",
        upper: bool = False,
        resource: bool = False,
        index_binary: bool = False,
    ) -> None:
        super().__init__()
        self.lines, self.upper = lines, upper
        self.index_binary = index_binary
        if index_binary:
            self.unsearchable = ()
        self.reads: list[str] = []
        self.asked: list[tuple[str, bool]] = []
        self.pulled: list[bytes] = []
        self.open = 0
        self.streams: list[AsyncIterator[bytes]] = []
        if not files:
            self.files_containing = None  # type: ignore[assignment]
        if lines is None:
            self.lines_containing = None  # type: ignore[assignment]
        if resource:
            self.search = _no_answer  # type: ignore[method-assign]

    async def read(self, path, offset=0, size=None):
        self.reads.append(path.vfs_path)
        return await super().read(path, offset, size)

    async def files_containing(
        self, path, text, *, whole_word, ignore_case, index=NULL_INDEX
    ):
        self.asked.append((text, whole_word))
        return [
            mounted_path(path, key.upper() if self.upper else key)
            for key, data in self._store.files.items()
            if _holds(data, text, ignore_case)
            and (self.index_binary or not key.endswith(".bin"))
        ]

    async def lines_containing(
        self, path, text, *, ignore_case, index=NULL_INDEX
    ):
        if self.lines == "decline":
            return None
        data = self._store.files["/" + path.vfs_path]
        found = [
            line
            for line in data.splitlines(keepends=True)
            if _holds(line, text, ignore_case)
        ]
        if self.lines == "bytes":
            return b"".join(found)
        self.streams.append(self._pull(found))
        return self.streams[-1]

    async def _pull(self, found: list[bytes]) -> AsyncIterator[bytes]:
        self.open += 1
        try:
            for line in found:
                self.pulled.append(line)
                yield line
        finally:
            self.open -= 1


def _holds(data: bytes, text: str, ignore_case: bool) -> bool:
    needle = text.encode()
    if ignore_case:
        return needle.lower() in data.lower()
    return needle in data


def _run(
    vfs: RAMVFS,
    line: str,
    hide: tuple[str, ...] = (),
    pins: dict[str, str] | None = None,
    deny: tuple[str, ...] = (),
    max_memory: int | None = None,
    virtual_time: bool = False,
) -> tuple[bytes, bytes, int]:
    async def run() -> tuple[bytes, bytes, int]:
        vfs._store.dirs.update({"/d", "/d/sub"})
        vfs._store.files.update(TREE)
        ws = Workspace(
            {"/": (vfs, MountMode.WRITE)},
            mode=MountMode.WRITE,
            cache=CacheConfig(),
            **({} if max_memory is None else {"max_memory": max_memory}),
        )
        ws.mount("/").revisions = pins or {}
        try:
            session = None
            if hide or deny:
                session = "agent"
                sealed = {
                    "decision": "deny",
                    "reason": "sealed",
                    "paths": list(deny),
                }
                ws.create_session(
                    session,
                    profile={
                        "paths": {"hide": list(hide)},
                        **({"commands": {"*": sealed}} if deny else {}),
                    },
                )
            result = await ws.shell(line, session_id=session)
            return result.stdout, result.stderr or b"", result.exit_code
        finally:
            await ws.close()

    if virtual_time:
        result, _ = run_in_virtual_time(run())
        return result
    return asyncio.run(run())


class PagedRAM(RAMVFS):
    def __init__(self, *, refuse=False):
        super().__init__()
        self.refuse = refuse
        self.calls = []
        self.closed = 0

    async def walk_tree(self, path, limit=None):
        self.calls.append((path.virtual, limit))
        try:
            rows = await super().read_tree(path)
            assert rows
            for key in sorted(rows):
                yield [(key, rows[key])]
                if self.refuse:
                    raise eacces(path)
        finally:
            self.closed += 1


class RefusedPageRAM(PagedRAM):
    def read(self, path, offset=0, size=None):
        if path.virtual == "/tree/z/locked":
            raise eacces(path)
        return super().read(path, offset, size)


def test_rg_keeps_unread_pages_until_a_closed_pipe_settles():
    vfs = RefusedPageRAM()
    vfs._store.dirs.update({"/tree", "/tree/z"})
    vfs._store.files["/tree/a"] = b"ada" + b"x" * 65536 + b"\n"
    # Hidden entries fill lookahead without producing a second write.
    vfs._store.files.update({f"/tree/z/.{i}": b"" for i in range(WALK_ROWS)})
    vfs._store.files["/tree/z/locked"] = b"ada\n"
    assert _run(
        vfs, 'rg -j1 ada /tree | head -c 1; echo "${PIPESTATUS[*]}"'
    ) == (
        b"/2 0\n",
        b"rg: /tree/z/locked: Permission denied (os error 13)\n",
        0,
    )
    assert vfs.closed == 1


class BatchedPagedRAM(PagedRAM):
    def __init__(self):
        super().__init__()
        self.batches = []
        self.singles = 0

    def read(self, path, offset=0, size=None):
        self.singles += 1
        return super().read(path, offset, size)


class ReadManyRAM(BatchedPagedRAM):
    async def read_many(self, paths, *, first_lines=None, last_lines=None):
        if first_lines is not None or last_lines is not None:
            return
        self.batches.append(len(paths))
        for path in paths:
            yield FileRead(
                path, self._store.files[path.virtual], await super().stat(path)
            )


class BatchReadRAM(BatchedPagedRAM):
    async def batch_read(self, paths, limit):
        self.batches.append(len(paths))
        return {
            path.virtual: self._store.files[path.virtual] for path in paths
        }


@pytest.mark.parametrize("command", ["grep -r", "rg"])
@pytest.mark.parametrize("store", [ReadManyRAM, BatchReadRAM])
def test_recursive_search_batches_whole_files_across_folders(command, store):
    vfs = store()
    vfs._store.dirs.add("/corpus")
    expected = []
    for i in range(20):
        folder = f"/corpus/{i:02}"
        vfs._store.dirs.add(folder)
        for j in range(10):
            name = f"{folder}/{j}.txt"
            vfs._store.files[name] = b"ada\n"
            expected.append(f"{name}:ada\n")
    assert _run(vfs, f"{command} ada /corpus") == (
        "".join(expected).encode(),
        b"",
        0,
    )
    assert vfs.singles == 0
    assert sum(vfs.batches) == 200
    assert len(vfs.batches) <= 4


@pytest.mark.parametrize(
    "line",
    [
        "rg --files --hidden /d",
        "rg -ac --include-zero ada /d",
        "rg --files-without-match ada /d",
        "grep -rL ada /d",
        "grep -rc ada /d",
    ],
)
@pytest.mark.parametrize("refuse", [False, True])
def test_streamed_search_preserves_rows_and_recovers_after_a_page(
    line, refuse
):
    vfs = PagedRAM(refuse=refuse)
    assert _run(vfs, line) == _run(RAMVFS(), line)
    assert vfs.calls == [("/d", vfs.walk_limit + 1)]
    assert vfs.closed == 1


@pytest.mark.parametrize(
    "line",
    [
        "rg -q ada /d",
        "grep -rq ada /d",
        "rg --files /d",
        "rg --files --hidden --max-depth 1 /d",
        "grep -r --exclude-dir=sub ada /d",
    ],
)
def test_early_and_pruned_search_skip_the_stream(line):
    vfs = PagedRAM()
    assert _run(vfs, line) == _run(RAMVFS(), line)
    assert vfs.calls == []


class RemotePagedRAM(PagedRAM):
    """A paged mount whose every listing is a request."""

    local = False

    def __init__(self):
        super().__init__()
        self.rows = 0

    async def walk_tree(self, path, limit=None):
        async for batch in super().walk_tree(path, limit):
            self.rows += len(batch)
            yield batch


def _tree(vfs, skipped):
    """``vfs`` holding more than WALK_ROWS files at ``skipped``, and
    /tree/z/a."""
    vfs._store.dirs.update({"/tree", posixpath.dirname(skipped), skipped})
    vfs._store.dirs.add("/tree/z")
    vfs._store.files.update(
        {f"{skipped}/{i:05}": b"" for i in range(WALK_ROWS + 100)}
    )
    vfs._store.files["/tree/z/a"] = b"ada\n"
    return vfs


@pytest.mark.parametrize(
    ("line", "passed_over"),
    [
        ("rg --files /tree", True),
        ("rg --files -g '!.cache' --hidden /tree", True),
        ("grep -r --exclude-dir=.cache ada /tree", True),
        ("ls -R /tree", True),
        ("ls -RA -I .cache /tree", True),
        ("ln -s a /tree/z/link; ls -R /tree; rg --files -L /tree", False),
        ("chmod 700 /tree/z/a; ls -lR /tree/z | cut -c 1-10", False),
    ],
)
def test_a_walk_reads_no_further_into_a_folder_it_passes_over(
    line, passed_over
):
    vfs = _tree(RemotePagedRAM(), "/tree/.cache")
    assert _run(vfs, line) == _run(_tree(RAMVFS(), "/tree/.cache"), line)
    if passed_over:
        # The hidden folder is given up on, then only z is read.
        assert WALK_ROWS < vfs.rows < WALK_ROWS + 10
        assert vfs.closed == len(vfs.calls)


@pytest.mark.parametrize(
    ("line", "last"),
    [
        (
            "rg --files --no-ignore --hidden /tree | tail -n 1",
            b"/tree/z/a\n",
        ),
        ("ls -RA /tree | tail -n 1", b"a\n"),
    ],
)
def test_a_walk_reads_past_a_large_folder_it_enters(line, last):
    vfs = _tree(RemotePagedRAM(), "/tree/.cache")
    assert _run(vfs, line) == (last, b"", 0)


def test_rg_reads_no_further_into_a_folder_an_ignore_file_above_names():
    line = "rg --files /tree"
    found = []
    vfs = RemotePagedRAM()
    for mount in (vfs, RAMVFS()):
        _tree(mount, "/tree/src/modules")
        mount._store.files["/tree/.ignore"] = b"modules/\n"
        found.append(_run(mount, line))
    assert found[0] == found[1] == (b"/tree/z/a\n", b"", 0)
    # /tree and /tree/src each stop there; z is read to its end.
    assert 2 * WALK_ROWS < vfs.rows < 2 * WALK_ROWS + 20


def test_hidden_search_rows_never_enter_a_stream():
    vfs = PagedRAM()
    hidden = ["/d/sub"]
    assert _run(vfs, "rg --files --hidden /d", hide=hidden) == _run(
        RAMVFS(), "rg --files --hidden /d", hide=hidden
    )
    assert vfs.calls == []


LINES = [
    "grep -r ada /d",
    "grep -rc ada /d",
    "grep -rL ada /d",
    "grep -rlw ada /d",
    "grep -rn ada /d",
    "grep -ri ADA /d",
    "grep -rx 'ada lovelace' /d",
    "grep -r -e ada -e bob /d",
    "grep -rE 'conn.*refused' /d",
    "grep -r --exclude-dir=sub ada /d",
    "grep -r -C1 ada /d",
    "grep -rP 'ada\\s' /d",
    "grep -rv ada /d",
    "grep -ra ada /d",
    "grep -rh ada /d /d/w.bin",
    "grep -rq ada /d",
    "rg ada /d",
    "rg -c ada /d",
    "rg --files-without-match ada /d",
    "rg -q --files-without-match ada /d",
    "rg -c --include-zero ada /d",
    "rg -g '*.txt' -i ADA /d",
    "rg -n ada /d",
    "rg -w -e ada -e nothing /d",
    "rg --files /d",
    "echo 'x ada' | grep ada - /d/c.txt",
    "echo 'x ada' | rg ada - /d",
    "ln -s a.txt /d/la.txt && ln -s sub /d/ls && grep -R ada /d",
    "ln -s a.txt /d/la.txt && ln -s sub /d/ls && rg -L ada /d",
]

MOUNTS = {
    "files": {"lines": None},
    "lines": {"files": False},
    "both": {},
    "stream": {"files": False, "lines": "stream"},
    "decline": {"files": False, "lines": "decline"},
    "upper": {"lines": None, "upper": True},
    "resource": {"lines": None, "resource": True},
    "decline-resource": {"files": False, "lines": "decline", "resource": True},
}


@pytest.mark.parametrize("mount", MOUNTS)
@pytest.mark.parametrize("line", LINES)
def test_a_search_never_changes_what_grep_and_rg_print(line, mount):
    assert _run(SearchRAM(**MOUNTS[mount]), line) == _run(RAMVFS(), line)


@pytest.mark.parametrize(
    "line,queries,walk",
    [
        ("grep -rwl ada /d", [("ada", True)], False),
        ("grep -rxl bob /d", [("bob", True)], False),
        (
            "grep -rlF -e ada -e nothing /d",
            [("ada", False), ("nothing", False)],
            False,
        ),
        (
            "grep -rm1 -e ada -e bob /d",
            [("ada", False), ("bob", False)],
            False,
        ),
        (
            "grep -rF -e missing -e absent /d",
            [("missing", False), ("absent", False)],
            False,
        ),
        ("grep -rc -e ada -e bob /d", [("ada", False), ("bob", False)], True),
        ("grep -raF ada /d", [("ada", False)], True),
    ],
)
def test_complete_containing_index_preserves_the_walk_answer(
    line, queries, walk
):
    vfs = SearchRAM(lines=None, index_binary=True)
    vfs.search_covers_tree = True
    listed = []
    original = vfs.read_tree

    async def counted(path, limit=None):
        listed.append(path.virtual)
        return await original(path, limit)

    vfs.read_tree = counted
    assert _run(vfs, line) == _run(RAMVFS(), line)
    assert sorted(vfs.asked) == sorted(queries)
    assert bool(listed) == walk


class ContainingBatchRAM(SearchRAM):
    search_covers_tree = True
    local = False

    def __init__(self, ordered=False, *, bounded=True):
        super().__init__(lines=None, index_binary=True)
        self.search_in_walk_order = ordered
        self.bounded_read_ahead = bounded
        self.batches = []
        self.stats = []
        self.listed = []
        self.readdirs = []

    async def stat(self, path):
        self.stats.append(path.virtual)
        return await super().stat(path)

    async def read_tree(self, path, limit=None):
        self.listed.append(path.virtual)
        return await super().read_tree(path, limit)

    async def readdir(self, path):
        self.readdirs.append(path.virtual)
        return await super().readdir(path)

    async def read_many(
        self, paths, *, first_lines=None, last_lines=None, inline_bytes=None
    ):
        if first_lines is not None or last_lines is not None:
            return
        left = inline_bytes if self.bounded_read_ahead else None
        self.batches.append([path.virtual for path in paths])
        for path in paths:
            data = self._store.files.get(path.virtual)
            if data is None:
                continue
            if left is not None:
                if len(data) > left:
                    continue
                left -= len(data)
            yield FileRead(path, data, await super().stat(path))


@pytest.mark.parametrize(
    "line,ordered",
    [
        ("grep -ril ada /d", False),
        ("rg --no-ignore -il ada /d", False),
        ("rg -il ada /d", True),
    ],
)
def test_containing_hits_batch_across_folders_without_child_probes(
    line, ordered
):
    vfs = ContainingBatchRAM(ordered)
    if not ordered:
        vfs._store.files["/d/.ignore"] = b"sub/\n"
    assert _run(vfs, line) == _run(RAMVFS(), line)
    assert vfs.asked == [("ada", False)]
    assert [p for p in vfs.stats if p.startswith("/d")] == ["/d"]
    assert not vfs.listed and not vfs.reads
    assert vfs.batches == [["/d/a.txt", "/d/sub/d.txt", "/d/w.bin"]]


@pytest.mark.parametrize("command", ["grep -rl", "rg -l"])
@pytest.mark.parametrize("walk_limit", [-1, 0, 1000])
def test_containing_search_caps_reads_and_prefetch(command, walk_limit):
    vfs = ContainingBatchRAM(ordered=True)
    vfs.search_limit = 2
    vfs.walk_limit = walk_limit
    name = command.split()[0]
    assert _run(vfs, f"{command} ada /d") == (
        b"/d/a.txt\n/d/sub/d.txt\n",
        f"{name}: /d: stopped after 2 files (search_limit); narrow the path\n".encode(),
        2,
    )
    assert vfs.batches == [["/d/a.txt", "/d/sub/d.txt"]]
    assert not vfs.listed and not vfs.reads


@pytest.mark.parametrize("command", ["grep -rl", "rg -l"])
def test_zero_containing_search_limit_reads_no_file(command):
    vfs = ContainingBatchRAM(ordered=True)
    vfs.search_limit = 0
    out, err, code = _run(vfs, f"{command} ada /d")
    assert not out and code == 2 and b"search_limit" in err
    assert not vfs.batches and not vfs.reads


@pytest.mark.parametrize(
    "line", ["grep -rnT ada /d", "grep -rb --initial-tab ada /d"]
)
def test_containing_grep_sizes_initial_tabs_to_each_file(line):
    vfs = ContainingBatchRAM()
    assert _run(vfs, line) == _run(RAMVFS(), line)
    assert not vfs.listed and not vfs.reads


def test_multiline_rg_keeps_the_listing_sizes_for_its_buffer():
    vfs = ContainingBatchRAM()
    line = "rg -U --no-ignore ada /d"
    assert _run(vfs, line) == _run(RAMVFS(), line)
    assert vfs.listed == ["/d"] and not vfs.reads
    assert vfs.batches == [["/d/a.txt", "/d/sub/d.txt", "/d/w.bin"]]


@pytest.mark.parametrize(
    "line", ["grep -rl ada /d", "rg --no-ignore -l ada /d"]
)
def test_containing_read_ahead_limits_the_whole_batch(line):
    vfs = ContainingBatchRAM()
    vfs._store.files["/d/x"] = vfs._store.files["/d/y"] = b"ada\n" * 150_000
    assert _run(vfs, line) == (
        b"/d/a.txt\n/d/sub/d.txt\n/d/w.bin\n/d/x\n/d/y\n",
        b"",
        0,
    )
    assert not vfs.listed and vfs.reads == ["d/y"]
    assert len(vfs.batches) == 1


class DualBatchRAM(ContainingBatchRAM):
    async def batch_read(self, paths, limit):
        self.batches.append([path.virtual for path in paths])
        return {
            path.virtual: data
            for path in paths
            if (data := self._store.files.get(path.virtual)) is not None
            and len(data) <= limit
        }


@pytest.mark.parametrize(
    "line", ["grep -rl ada /d", "rg --no-ignore -l ada /d"]
)
def test_containing_read_ahead_checks_the_hook_it_will_use(line):
    vfs = DualBatchRAM()
    vfs._store.files["/d/x"] = vfs._store.files["/d/y"] = b"ada\n" * 150_000
    assert _run(vfs, line) == (
        b"/d/a.txt\n/d/sub/d.txt\n/d/w.bin\n/d/x\n/d/y\n",
        b"",
        0,
    )
    sent = [name for batch in vfs.batches for name in batch]
    sent.extend(f"/{key}" for key in vfs.reads)
    assert sorted(sent) == [
        "/d/a.txt",
        "/d/sub/d.txt",
        "/d/w.bin",
        "/d/x",
        "/d/y",
    ]


@pytest.mark.parametrize("whole", [True, False])
def test_containing_grep_without_a_bounded_batch_reads_each_hit_once(whole):
    vfs = ContainingBatchRAM(bounded=False)
    if not whole:
        vfs.read_tree = None  # type: ignore[assignment]
    vfs._store.files["/d/x"] = b"ada\n" * ((1 << 18) + 1)
    assert _run(vfs, "grep -rl ada /d") == (
        b"/d/a.txt\n/d/sub/d.txt\n/d/w.bin\n/d/x\n",
        b"",
        0,
    )
    assert not vfs.listed and not vfs.readdirs and not vfs.batches
    assert vfs.reads == ["d/a.txt", "d/sub/d.txt", "d/w.bin", "d/x"]


@pytest.mark.parametrize("pipe", ["", " | cat"])
def test_containing_rg_keeps_listing_sizes_for_an_unbounded_batch(pipe):
    vfs = ContainingBatchRAM(bounded=False)
    vfs._store.files["/d/x"] = b"ada\n" * ((1 << 18) + 1)
    assert _run(vfs, f"rg --no-ignore -l ada /d{pipe}") == (
        b"/d/a.txt\n/d/sub/d.txt\n/d/w.bin\n/d/x\n",
        b"",
        0,
    )
    assert vfs.listed == ["/d"] and vfs.reads == ["d/x"]
    assert vfs.batches == [["/d/a.txt", "/d/sub/d.txt", "/d/w.bin"]]


def test_containing_rg_discovers_unindexed_ignore_files():
    vfs = ContainingBatchRAM()
    vfs._store.files["/d/.ignore"] = b"sub/\n"
    assert _run(vfs, "rg -il ada /d") == (b"/d/a.txt\n/d/w.bin\n", b"", 0)
    assert vfs.listed == ["/d"]


def test_containing_rg_honors_an_explicit_ignore_file_before_read_ahead():
    vfs = ContainingBatchRAM()
    vfs._store.files["/d/.ignore"] = b"sub/\n"
    assert _run(vfs, "rg --no-ignore --ignore-file /d/.ignore -il ada /d") == (
        b"/d/a.txt\n/d/w.bin\n",
        b"",
        0,
    )
    assert not vfs.batches and "d/sub/d.txt" not in vfs.reads


def test_containing_read_ahead_respects_hidden_files_and_quiet_searches():
    vfs = ContainingBatchRAM()
    vfs._store.files["/d/.ada"] = b"ada\n"
    assert _run(vfs, "rg --no-ignore -il ada /d") == (
        b"/d/a.txt\n/d/sub/d.txt\n/d/w.bin\n",
        b"",
        0,
    )
    assert vfs.batches == [["/d/a.txt", "/d/sub/d.txt", "/d/w.bin"]]
    vfs = ContainingBatchRAM()
    assert _run(vfs, "grep -rq ada /d") == (b"", b"", 0)
    assert not vfs.batches and vfs.reads == ["d/a.txt"]


def test_a_declined_alternative_cannot_hide_an_unindexed_match():
    vfs = SearchRAM(lines=None, index_binary=True)
    vfs.search_covers_tree = True
    original = vfs.files_containing

    async def partial(path, text, **options):
        if text == "bob":
            return None
        return await original(path, text, **options)

    vfs.files_containing = partial
    line = "grep -rlF -e ada -e bob /d"
    assert _run(vfs, line) == _run(RAMVFS(), line)
    assert "d/b.txt" in vfs.reads


@pytest.mark.parametrize(
    "line", ["grep -rcm0 ada /d", "rg -a -m 0 ada /d", "grep -rLm0 ada /d"]
)
def test_zero_count_needs_no_content_search(line):
    vfs = SearchRAM(lines=None)
    searches = []

    async def grouped(path, query, *, controls):
        searches.append(path.virtual)
        return None

    vfs.search_files = grouped
    assert _run(vfs, line) == _run(RAMVFS(), line)
    assert not searches and not vfs.reads and not vfs.asked


@pytest.mark.parametrize(
    "line,descends",
    [
        ("grep -rq ada /d", False),
        ("rg -q ada /d", False),
        ("grep -rq lovelace /d", True),
        ("rg -q absent /d", True),
        ("grep -rm1 ada /d", True),
        ("rg -m1 ada /d", True),
    ],
)
def test_quiet_search_can_finish_in_the_first_directory(line, descends):
    vfs = RAMVFS()
    vfs.index_ttl = 60
    subtrees = []
    original = vfs.read_tree

    async def counted(path, limit=None):
        subtrees.append(path.virtual)
        return await original(path, limit)

    vfs.read_tree = counted
    assert _run(vfs, line) == _run(RAMVFS(), line)
    assert bool(subtrees) == descends


class _IndexedRAM(SearchRAM):
    renderers = {".tally": "read_tally"}
    active = 0
    peak = 0

    async def read_tally(self, path, **kwargs):
        return b"rendered\n"

    async def files_containing(
        self, path, text, *, whole_word, ignore_case, index=NULL_INDEX
    ):
        self.active += 1
        self.peak = max(self.peak, self.active)
        try:
            await asyncio.sleep(0)
            return await super().files_containing(
                path, text, whole_word=whole_word, ignore_case=ignore_case
            )
        finally:
            self.active -= 1


def test_repeated_operands_share_bounded_searches_but_print_each_result():
    vfs = _IndexedRAM(lines=None)
    line = "grep -rwF -e cat -e dog -e fox -e owl -e ada /d /d"
    assert _run(vfs, line) == _run(RAMVFS(), line)
    assert len(vfs.asked) == 5
    assert vfs.peak <= OPERAND_CONCURRENCY


@pytest.mark.asyncio
async def test_git_grep_searches_rendered_files_omitted_by_the_index():
    vfs = _IndexedRAM(lines=None)
    ws = Workspace({"/repo": vfs}, mode=MountMode.WRITE)
    ws.register_cli("git", GIT)
    try:
        setup = await ws.shell(
            "cd /repo && git init -q && echo stored > books.tally"
            " && git add books.tally"
        )
        assert setup.exit_code == 0
        result = await ws.shell("git -C /repo grep rendered")
        assert vfs.asked == [("rendered", False)]
        assert result.exit_code == 0
        assert result.stdout == b"books.tally:rendered\n"
    finally:
        await ws.close()


# rg drops a byte-order mark only where a file starts, which a line answer
# cannot say it does, so an answer that starts with one is not used, and the
# file is read as one no search answered.
MARKED = {
    "/m/mid.txt": b"skip\n\xef\xbb\xbfada\n",
    "/m/top.txt": b"\xef\xbb\xbfada\n",
}


def _marked(vfs: RAMVFS) -> RAMVFS:
    vfs._store.dirs.add("/m")
    vfs._store.files.update(MARKED)
    return vfs


@pytest.mark.parametrize("lines", ["bytes", "stream"])
def test_rg_reads_a_file_whose_line_answer_starts_with_a_mark(lines):
    line = "rg -x ada /m"
    vfs = SearchRAM(files=False, lines=lines)
    searched = _run(_marked(vfs), line)
    assert searched == _run(_marked(RAMVFS()), line)
    assert searched[0] == b"/m/top.txt:ada\n"


# Under -E none rg keeps the mark, so the answer stands and nothing is read.
@pytest.mark.parametrize("lines", ["bytes", "stream"])
def test_rg_keeps_a_marked_line_answer_under_no_encoding(lines):
    line = "rg -E none ada /m"
    vfs = SearchRAM(files=False, lines=lines)
    searched = _run(_marked(vfs), line)
    assert searched == _run(_marked(RAMVFS()), line)
    assert vfs.reads == []


# Every file: where grep and rg read each text file, the read-ahead reads
# w.bin, which they pass over, with z.txt after it, as it reads a batch on a
# mount that holds its data locally.
EVERY = "a.txt b.txt c.txt sub/d.txt w.bin z.txt"


@pytest.mark.parametrize(
    "line, mount, reads, asked",
    [
        # Only the files holding the text are read; -c and -L still print
        # the rest from the walk. A regex asks the text every match holds.
        ("grep -rc ada /d", "files", "a.txt sub/d.txt w.bin", "ada"),
        ("rg -lw ada /d", "files", "a.txt sub/d.txt w.bin", "ada -w"),
        ("rg -x bob /d", "files", "b.txt w.bin", "bob -w"),
        ("grep -rE 'conn.*refused' /d", "files", "b.txt w.bin", "refused"),
        ("grep -rP 'conn.*refused' /d", "files", "b.txt w.bin", "refused"),
        # A caseless -P line keeps its literals' hints past a \s.
        ("grep -riP 'WAS\\s+REFUSED' /d", "files", "b.txt w.bin", "refused"),
        ("rg -iP 'CONN\\s+WA' /d", "files", "b.txt w.bin", "conn"),
        # --engine auto running the default engine asks what it would.
        (
            "rg --engine auto -w '(?i:ADA)' /d",
            "files",
            "a.txt sub/d.txt w.bin",
            "ada -w",
        ),
        ("rg --engine auto café /d", "files", "w.bin", "café"),
        # A file the search leaves out (``unsearchable``) is read whatever
        # it answered, -a or not, and a named file is read whatever the
        # search said (twice, as GNU does).
        (
            "grep -ra ada /d",
            "files",
            "a.txt sub/d.txt w.bin",
            "ada",
        ),
        (
            "grep -r ada /d /d/c.txt",
            "files",
            "a.txt c.txt c.txt sub/d.txt w.bin",
            "ada",
        ),
        ("grep -r ada /d", "upper", "a.txt sub/d.txt w.bin", "ada"),
        ("grep -r ada /d", "resource", "a.txt sub/d.txt w.bin", "ada"),
        # Lines stand in for a file; -n reads a file holding one.
        ("grep -r ada /d", "lines", "", ""),
        ("grep -rn ada /d", "lines", "a.txt sub/d.txt w.bin", ""),
        ("grep -rn ada /d", "stream", "a.txt sub/d.txt w.bin", ""),
        ("grep -r ada /d", "decline", EVERY, ""),
        ("grep -rn ada /d", "decline", EVERY, ""),
        ("grep -rv ada /d", "both", None, ""),
        ("rg --passthru ada /d", "both", None, ""),
        ("grep -r 'a.b' /d", "both", None, ""),
        ("rg -L ada /d", "both", None, ""),
        (
            "rg --files-without-match ada /d",
            "both",
            None,
            "",
        ),
        (
            "rg -c --include-zero ada /d",
            "both",
            None,
            "",
        ),
        ("rg -q --files-without-match ada /d", "files", None, "ada"),
        ("rg --stats ada /d | grep -v second", "both", EVERY, ""),
        ("rg -z ada /d", "both", EVERY, ""),
        (
            "rg -U 'ada here\\nnothing' /d",
            "both",
            EVERY,
            "",
        ),
        ("rg -U ada /d", "lines", "a.txt sub/d.txt w.bin", ""),
        ("rg --files /d", "both", "", ""),
    ],
)
def test_what_a_search_reads_and_asks(line, mount, reads, asked):
    vfs = SearchRAM(**MOUNTS[mount])
    assert _run(vfs, line) == _run(RAMVFS(), line)
    text, _, word = asked.partition(" ")
    assert vfs.asked == ([(text, bool(word))] if text else [])
    if reads is not None:
        assert sorted(vfs.reads) == [f"d/{key}" for key in reads.split()]


@pytest.mark.parametrize(
    "searchable, reads",
    [
        (
            ("d/sub",),
            [
                "d/a.txt",
                "d/b.txt",
                "d/c.txt",
                "d/sub/d.txt",
                "d/w.bin",
                "d/z.txt",
            ],
        ),
        (("d/*.txt",), ["d/a.txt", "d/sub/d.txt", "d/w.bin"]),
    ],
)
def test_a_file_the_search_does_not_cover_is_always_read(searchable, reads):
    # A glob naming a directory covers what is below it, and `*` stays
    # within one segment, so d/*.txt leaves d/sub/d.txt uncovered. Where
    # every text file is read, the read-ahead reads w.bin with them.
    vfs = SearchRAM(lines=None)
    vfs.searchable = searchable
    line = "grep -r ada /d"
    assert _run(vfs, line) == _run(RAMVFS(), line)
    assert sorted(vfs.reads) == reads


def test_a_path_pinned_to_a_revision_is_always_read():
    # A search sees the current content, so a pinned file is read
    # whatever it answers: its saved bytes may hold the text.
    vfs = SearchRAM(lines=None)
    line = "grep -r ada /d"
    assert _run(vfs, line, pins={"/d/c.txt": "r1"}) == _run(RAMVFS(), line)
    # w.bin, a name the search leaves out, is read too; z.txt, which it
    # rules out, is not, since the read-ahead takes only what the walk reads.
    assert sorted(vfs.reads) == [
        "d/a.txt",
        "d/c.txt",
        "d/sub/d.txt",
        "d/w.bin",
    ]


class LiveSearchRAM(SearchRAM):
    local = False
    concurrent_reads = 4

    def __init__(self) -> None:
        super().__init__(lines=None)
        self.running = 0
        self.most = 0

    async def read(self, path, offset=0, size=None):
        self.running += 1
        self.most = max(self.most, self.running)
        try:
            await asyncio.sleep(0)
            return await super().read(path, offset, size)
        finally:
            self.running -= 1


def test_a_live_source_reads_ahead_only_the_files_its_search_leaves_in():
    # A mount that reads neither a batch nor named files together has the
    # files its search leaves in read ahead, each by its own read, as many
    # at once as it reads at once; the files the search rules out are not.
    vfs = LiveSearchRAM()
    line = "grep -r ada /d"
    assert _run(vfs, line) == _run(RAMVFS(), line)
    assert sorted(vfs.reads) == ["d/a.txt", "d/sub/d.txt", "d/w.bin"]
    assert vfs.most > 1


async def _grep_after_edit(vfs: RAMVFS) -> tuple[bytes, list[str]]:
    vfs.caches_reads = True
    vfs._store.dirs.update({"/d", "/d/sub"})
    vfs._store.files.update(TREE | {"/d/c.txt": b"ada cached\n"})
    ws = Workspace({"/": vfs}, cache=CacheConfig())
    try:
        await ws.shell("cat /d/c.txt")
        vfs._store.files["/d/c.txt"] = b"nothing\n"
        reads = getattr(vfs, "reads", [])
        reads.clear()
        result = await ws.shell("grep -rl ada /d")
        return result.stdout, sorted(reads)
    finally:
        await ws.close()


def test_a_cached_file_is_always_read():
    # A search sees the current content and a read serves the cached
    # copy, so a file edited since it was cached is read, not ruled out.
    narrowed, reads = asyncio.run(_grep_after_edit(SearchRAM(lines=None)))
    scanned, _ = asyncio.run(_grep_after_edit(RAMVFS()))
    assert (
        narrowed == scanned == b"/d/a.txt\n/d/c.txt\n/d/sub/d.txt\n/d/w.bin\n"
    )
    assert reads == ["d/a.txt", "d/sub/d.txt", "d/w.bin"]


def test_a_hidden_path_keeps_the_search_and_loses_its_hits():
    # The dispatcher drops the hidden d.txt from the answer, so the
    # search still narrows and the hidden file is never read.
    vfs, hide = SearchRAM(), ("/d/sub",)
    line = "grep -r ada /d"
    assert _run(vfs, line, hide) == _run(RAMVFS(), line, hide)
    assert vfs.asked == [("ada", False)]
    assert "d/sub/d.txt" not in vfs.reads


@pytest.mark.parametrize("line", ["grep -r ada", "rg ada"])
def test_a_hidden_operand_beside_a_visible_one_keeps_its_match(line):
    # The hidden operand reaches no directory, so the walk reports it as
    # absent.
    out, err, _ = _run(RAMVFS(), f"{line} /d/a.txt /d/b.txt", ("/d/b.txt",))
    assert out == b"/d/a.txt:ada here\n"
    assert b"/d/b.txt" in err


@pytest.mark.parametrize(
    "line",
    ["grep -r ada /d", "grep -rc ada /d", "grep -rl ada /d", "rg ada /d"],
)
def test_a_deny_rule_on_a_file_keeps_the_search_on(line):
    # The search still narrows under the rule. The refused c.txt holds no
    # match, so the search rules it out, and that answer meets the rule as
    # the read it stands in for: it reports Permission denied, exit 2, as a
    # full scan does, and only the files holding the text are read, with
    # w.bin, a name the search leaves out.
    vfs, deny = SearchRAM(lines=None), ("/d/c.txt",)
    out, err, code = _run(vfs, line, deny=deny)
    assert (out, err, code) == _run(RAMVFS(), line, deny=deny)
    assert (b"/d/c.txt: Permission denied" in err, code) == (True, 2)
    assert vfs.asked == [("ada", False)]
    assert sorted(vfs.reads) == ["d/a.txt", "d/sub/d.txt", "d/w.bin"]


@pytest.mark.parametrize(
    "line", ["grep -r ada /d", "grep -rn ada /d", "grep -rl ada /d"]
)
def test_a_path_rule_below_the_walk_keeps_greps_answer(line):
    # The dispatcher asks no search below the rule and judges each line
    # search as a read of its file, so a sealed file is reported as the
    # plain walk reports it.
    deny = ("/d/sub/*",)
    assert _run(SearchRAM(), line, deny=deny) == _run(
        RAMVFS(), line, deny=deny
    )


@pytest.mark.parametrize(
    "line, pulls_every_line",
    [
        ("grep -ri ada /d", True),
        ("grep -rin ada /d", False),
        ("grep -ril ada /d", False),
        ("grep -riq ada /d", False),
        ("rg -i ada /d", True),
        ("rg -iq ada /d", False),
    ],
)
def test_a_streamed_answer_is_pulled_as_far_as_needed(line, pulls_every_line):
    # Lines that stand in for the file are all pulled; -n only asks
    # whether to read it, and -l and -q stop early. Closed either way.
    vfs = SearchRAM(files=False, lines="stream")

    async def run() -> tuple[bool, int]:
        ws = Workspace({"/": vfs})
        vfs._store.dirs.update({"/d", "/d/sub"})
        vfs._store.files.update(TREE)
        try:
            await ws.shell(line)
            return b"ada lovelace\n" in vfs.pulled, vfs.open
        finally:
            await ws.close()

    assert asyncio.run(run()) == (pulls_every_line, 0)


# rg -q stops on a long first line of a streamed answer, which it closes all
# the same.
def test_rg_closes_a_streamed_answer_it_stops_inside():
    vfs = SearchRAM(files=False, lines="stream")

    async def run() -> tuple[int, int]:
        ws = Workspace({"/": vfs})
        vfs._store.dirs.add("/big")
        vfs._store.files["/big/x.txt"] = b"ada" * 50_000 + b"\nada\n" * 9
        try:
            await ws.shell("rg -q ada /big/x.txt")
            return len(vfs.pulled), vfs.open
        finally:
            await ws.close()

    assert asyncio.run(run()) == (1, 0)


@pytest.mark.parametrize(
    "limit, out",
    [
        # The search leaves a.txt and sub/d.txt, and w.bin, a name it leaves
        # out: the only files read, so a limit of three lets the walk finish
        # and one stops it at sub/d.txt.
        (3, None),
        (
            1,
            (
                b"/d/a.txt:ada here\n",
                b"grep: /d: stopped after 1 files (walk_limit); "
                b"narrow the path\n",
                2,
            ),
        ),
    ],
)
def test_only_the_files_a_search_leaves_count_to_the_limit(limit, out):
    vfs = SearchRAM(lines=None)
    vfs.walk_limit = limit
    line = "grep -r ada /d"
    assert _run(vfs, line) == (_run(RAMVFS(), line) if out is None else out)
    assert sorted(vfs.reads) == ["d/a.txt", "d/sub/d.txt", "d/w.bin"][:limit]


@pytest.mark.parametrize(
    "line, terms",
    [
        ("rg -w -e ada -e bob /d", ["ada", "bob"]),
        ("rg -w 'ada|bob' /d", ["ada", "bob"]),
        ("rg -w xy /d", ["xy"]),
        ("rg -x xy /d", ["xy"]),
    ],
)
def test_rg_complete_literal_words_ask_the_search(line, terms):
    vfs = SearchRAM(lines=None)
    vfs._store.files["/d/short.txt"] = b"xy\n"
    plain = RAMVFS()
    plain._store.files["/d/short.txt"] = b"xy\n"
    assert _run(vfs, line) == _run(plain, line)
    assert vfs.asked == [(term, True) for term in terms]


@pytest.mark.parametrize(
    "line, terms, output",
    [
        ("rg -iw alpha /d", ["alpha"], ["ALPHA", "Alpha"]),
        ("rg -Sw alpha /d", ["alpha"], ["ALPHA", "Alpha"]),
        ("rg -w '(?i:alpha)' /d", ["alpha"], ["ALPHA", "Alpha"]),
        ("rg -ix alpha /d", ["alpha"], ["ALPHA", "Alpha"]),
        (
            "rg -iw 'alpha|bravo' /d",
            ["alpha", "bravo"],
            ["ALPHA", "Alpha", "BrAvO"],
        ),
        (
            "rg -iw -e alpha -e bravo /d",
            ["alpha", "bravo"],
            ["ALPHA", "Alpha", "BrAvO"],
        ),
        ("rg -iw -e foo -e bar /d", ["foo", "bar"], ["FOO", "bar"]),
        (
            "rg -w '(?i:alpha)|bravo' /d",
            ["alpha", "bravo"],
            ["ALPHA", "Alpha"],
        ),
    ],
)
def test_rg_caseless_literal_words_ask_the_search(line, terms, output):
    vfs = SearchRAM(lines=None)
    vfs._store.files["/d/caseless.txt"] = (
        b"ALPHA\nAlpha\nBrAvO\nFOO\nbar\nalphabet\n"
    )
    queries = []
    original = vfs.files_containing

    async def indexed(
        path, text, *, whole_word, ignore_case, index=NULL_INDEX
    ):
        queries.append((text, whole_word, ignore_case))
        return await original(
            path,
            text,
            whole_word=whole_word,
            ignore_case=ignore_case,
            index=index,
        )

    vfs.files_containing = indexed
    expected = "".join(f"/d/caseless.txt:{text}\n" for text in output).encode()
    assert _run(vfs, line) == (expected, b"", 0)
    assert queries == [(term, True, True) for term in terms]


@pytest.mark.parametrize(
    "line, terms, output",
    [
        ("rg -il needle /m", ["needle"], "/m/needle.txt\n/m/variants.txt\n"),
        ("rg -il needles /m", ["needle"], "/m/variants.txt\n"),
        ("rg -il needled /m", ["needled"], "/m/variants.txt\n"),
        (
            "rg -i 'transcript|reconciliation' /m",
            ["cript", "reconciliation"],
            "/m/variants.txt:TRANſCRIPT\n/m/variants.txt:ReCoNcIlIaTiOn\n",
        ),
        ("rg -il kilo /m", ["ilo"], "/m/variants.txt\n"),
        (
            "rg -i '^needles$' /m",
            ["needle"],
            "/m/variants.txt:NEEDLEſ\n",
        ),
    ],
)
@pytest.mark.asyncio
async def test_rg_caseless_hints_cut_at_s_and_k(line, terms, output):
    vfs = SearchRAM(lines=None)
    vfs._store.files.update(
        {
            "/needle.txt": b"NEEDLE\ntransaction\nrecord\n",
            "/variants.txt": (
                "NEEDLEſ\nNEEDLED\npreNEEDLEſsuffix\nTRANſCRIPT\nReCoNcIlIaTiOn\nKILO\n"
            ).encode(),
        }
    )
    ws = Workspace({"/m": vfs}, cache=CacheConfig())
    try:
        result = await ws.shell(line)
        assert (result.stdout, result.stderr or b"", result.exit_code) == (
            output.encode(),
            b"",
            0,
        )
        assert vfs.asked == [(term, False) for term in terms]
    finally:
        await ws.close()


def test_rg_truncated_literal_prefix_never_requests_a_whole_word():
    vfs = SearchRAM(lines=None)
    word = "a" * 101
    vfs._store.files["/d/long.txt"] = (word + "\n").encode()
    original = vfs.files_containing

    async def indexed(
        path, text, *, whole_word, ignore_case, index=NULL_INDEX
    ):
        candidates = await original(
            path,
            text,
            whole_word=whole_word,
            ignore_case=ignore_case,
            index=index,
        )
        return [
            found
            for found in candidates
            if not whole_word
            or re.search(
                r"\b" + re.escape(text) + r"\b",
                vfs._store.files["/" + found.vfs_path].decode(),
            )
        ]

    vfs.files_containing = indexed
    assert _run(vfs, f"rg -w '{word}' /d") == (
        f"/d/long.txt:{word}\n".encode(),
        b"",
        0,
    )


class DeniedAndFailingRAM(RAMVFS):
    """A rule denies the search of ``/d/a`` and the index fails for
    ``/d/b``. The folder in ``late`` answers a second after the other. In
    virtual time that second passes once nothing else can run, so a walk
    that did not wait has ended by then."""

    def __init__(self, late: str) -> None:
        super().__init__()
        self.late = late

    async def files_containing(self, path, text, *, whole_word, ignore_case):
        if path.virtual == self.late:
            await asyncio.sleep(1)
        if path.virtual == "/d/a":
            raise PolicyDenied(errno.EACCES, "Permission denied", path.virtual)
        raise RuntimeError("index went away")


@pytest.mark.parametrize("late", ["/d/a", "/d/b"])
@pytest.mark.parametrize("command", ["grep -r", "rg"])
def test_a_denied_folder_waits_for_the_others_to_settle(command, late):
    vfs = DeniedAndFailingRAM(late)
    for name in "ab":
        vfs._store.dirs.add(f"/d/{name}")
        vfs._store.files[f"/d/{name}/1.txt"] = b"ada\n"
    program = command.split()[0]
    assert _run(vfs, f"{command} ada /d/a /d/b", virtual_time=True) == (
        b"/d/a/1.txt:ada\n",
        f"{program}: /d/b: index went away\n".encode(),
        2,
    )


async def _no_bytes(path: PathSpec) -> AsyncIterator[bytes]:
    yield b""


def test_capped_reads_answers_the_files_the_walk_may_still_read() -> None:
    mounts = MountView(
        descendants=lambda _: [],
        visible_descendants=lambda _: [],
        is_root=lambda _: False,
        root_of=lambda _: "/db/",
        walk_limit=lambda _: 3,
    )
    walked = PathSpec.from_str_path("/db")
    a, b = (PathSpec.from_str_path(f"/db/{key}") for key in "ab")
    charge = capped_reads(_no_bytes, [walked], mounts).charge
    assert charge(a, None) == 2
    assert charge(a, None) == 2
    assert charge(b, None) == 1
    # A file the line names costs nothing, and may bring along what is left.
    charge = capped_reads(_no_bytes, [walked, a], mounts).charge
    assert charge(b, None) == 2
    assert charge(a, None) == 2
    shared: list[tuple[PathSpec, int, int, bool]] = []
    charge = capped_reads(
        _no_bytes,
        [walked],
        mounts,
        charge_walk_read=lambda d, limit, count, separate: shared.append(
            (d, limit, count, separate)
        ),
    ).charge
    # What is left of an allowance other walks share is not known here.
    assert charge(a, None) == 0
    assert shared == [(walked, 3, 0, False)]


class RefusingRAM(RAMVFS):
    """A RAM mount whose search refuses a query it cannot narrow by a
    text, as a mount that will not read every file does, counting reads
    and the queries it is asked.
    """

    def __init__(self) -> None:
        super().__init__()
        self.reads: list[str] = []
        self.queries: list[tuple[tuple[str, ...], tuple[str, ...] | None]] = []

    async def read(self, path, offset=0, size=None):
        self.reads.append(path.vfs_path)
        return await super().read(path, offset, size)

    def search_files(self, scope, query, *, controls):
        self.queries.append((query.texts, query.patterns))
        if not query.texts:
            raise ValueError("search a word of 3 or more letters")
        return None


@pytest.mark.parametrize(
    "line, queries",
    [
        ("rg -lv ada /d", [((), None)]),
        ("rg -l ad /d", [((), ("ad",))]),
        ("grep -rlv ada /d", [((), None)]),
        ("grep -rl ad /d", [((), ("ad",))]),
        ("rg -lv ada /d/.", [((), None)]),
        ("rg -l ad /d/.", [((), ("ad",))]),
        ("grep -rlv ada /d/.", [((), None)]),
        ("grep -rl ad /d/.", [((), ("ad",))]),
    ],
)
def test_a_mount_refuses_a_search_it_cannot_narrow(line, queries):
    # A search no text narrows asks the mount first, without the patterns
    # when no index could use them (-v), and its refusal is the operand's
    # error, as grep and rg report a directory they cannot read. A dotted
    # spelling of the folder is asked too, though no answer stands in for
    # its walk.
    vfs = RefusingRAM()
    name, operand = line.split()[0], line.split()[-1]
    assert _run(vfs, line) == (
        b"",
        f"{name}: {operand}: search a word of 3 or more letters\n".encode(),
        2,
    )
    assert vfs.queries == queries
    assert vfs.reads == []


@pytest.mark.parametrize("name", ["rg -lv", "grep -rlv"])
def test_a_refused_folder_leaves_the_other_operands_searched(name):
    vfs = RefusingRAM()
    assert _run(vfs, f"{name} ada /d /d/c.txt") == (
        b"/d/c.txt\n",
        f"{name.split()[0]}: /d: search a word of 3 or more letters\n".encode(),
        2,
    )
    assert vfs.reads == ["d/c.txt"]


@pytest.mark.parametrize("name", ["rg -qv", "grep -rqv"])
def test_a_quiet_match_beside_a_refused_folder_exits_0(name):
    vfs = RefusingRAM()
    assert _run(vfs, f"{name} ada /d /d/c.txt") == (
        b"",
        f"{name.split()[0]}: /d: search a word of 3 or more letters\n".encode(),
        0,
    )


class FailingSearchRAM(RAMVFS):
    """A RAM mount whose search hook fails with a file-system error."""

    def search_files(self, scope, query, *, controls):
        raise eacces(scope)


@pytest.mark.parametrize(
    "line", ["rg -lv ada /d", "grep -rlv ada /d", "rg -l ad /d/."]
)
def test_a_failed_refusal_ask_leaves_the_folder_to_the_walk(line):
    # The ask is advisory: a file-system error from the hook is no refusal,
    # so the line answers as it does on a mount with no search hook.
    assert _run(FailingSearchRAM(), line) == _run(RAMVFS(), line)


class AnsweringRAM(RAMVFS):
    """A RAM mount whose search answers with a long list: the first file
    below the folder, named 200 times over."""

    def search_files(self, scope, query, *, controls):
        return self._rows(scope)

    async def _rows(self, scope):
        base = scope.virtual.rstrip("/")
        key = min(k for k in self._store.files if k.startswith(base + "/"))
        row = FileStat(
            name=key.rsplit("/", 1)[-1],
            type=FileType.FILE,
            size=len(self._store.files[key]),
        )
        for _ in range(200):
            yield FileEntry(mounted_path(scope, key[len(base) :]), row)


def test_a_dropped_answer_holds_none_of_the_kept_answers_allowance():
    # The dotted folder's answer is asked only whether the mount refuses
    # and then dropped, so the folder beside it has the whole allowance.
    line = "rg -l ada /d/. /d/sub"
    assert _run(AnsweringRAM(), line, max_memory=75_000) == _run(
        RAMVFS(), line, max_memory=75_000
    )


class OrderedRAM(RAMVFS):
    search_covers_tree = True
    search_in_walk_order = True
    search_limit = 1

    def __init__(self):
        super().__init__()
        self.yielded = []

    async def search_files(self, scope, query, *, controls):
        for key, data in sorted(self._store.files.items()):
            path = mounted_path(scope, key)
            row = FileStat(name=key[1:], type=FileType.FILE, size=len(data))
            self.yielded.append(key)
            yield FileEntry(path, row, data)


@pytest.mark.asyncio
@pytest.mark.parametrize("command", ["rg -l", "grep -rl"])
@pytest.mark.parametrize("paged", [False, True])
async def test_a_search_tells_the_index_of_its_hits_together(
    command, paged, monkeypatch
):
    db = OrderedRAM()
    db.search_limit = 100
    db.search_in_walk_order = paged
    names = [f"/f{at:02}" for at in range(30)]
    db._store.files.update(dict.fromkeys(names[:-1], b"needle\n"))
    db.local = False
    ws = Workspace({"/db": db}, mode=MountMode.WRITE)
    try:
        assert (await ws.shell("ls /db")).exit_code == 0
        db._store.files[names[-1]] = b"needle\n"
        index = ws.mount("/db").index_store
        observe, told = index.invalidate_missing, []

        async def observed(paths):
            told.append(set(paths))
            return await observe(paths)

        monkeypatch.setattr(index, "invalidate_missing", observed)
        result = await ws.shell(f"{command} needle /db | sort")
        printed = (await result.stdout_str()).split()
        assert printed == [f"/db{name}" for name in names]
        assert told[0] >= set(printed)
        # Not one call a hit, whatever else the walk looks at.
        assert len(told) < 4
        # The listing left the new file out.
        listed = await ws.shell("ls /db")
        assert (await listed.stdout_str()).split()[-1] == names[-1][1:]
    finally:
        await ws.close()


@pytest.mark.asyncio
@pytest.mark.parametrize("command", ["rg -q", "grep -rq"])
@pytest.mark.parametrize(
    "write,sibling,expected",
    [
        ("echo absent > /db/a", b"needle\n", 0),
        ("echo absent > /db/a", b"absent\n", 1),
        ("rm /db/a", b"needle\n", 0),
        ("rm /db/a", b"absent\n", 2),
    ],
)
async def test_quiet_search_rechecks_siblings_when_the_first_hit_changes(
    command, write, sibling, expected, monkeypatch
):
    db = OrderedRAM()
    db.search_limit = 2
    db._store.files.update({"/a": b"needle\n", "/b": sibling})
    ws = Workspace({"/db": db}, mode=MountMode.WRITE)
    changed = False

    async def replace_match(path: str) -> None:
        nonlocal changed
        if not changed and path == "/db/a":
            changed = True
            assert db.yielded[0] == "/a"
            assert (await ws.shell(write)).exit_code == 0

    _on_hit(monkeypatch, ws, replace_match)
    try:
        result = await ws.shell(f"{command} --no-messages needle /db")
        assert changed
        assert (result.stdout, result.stderr or b"", result.exit_code) == (
            b"",
            b"",
            expected,
        )
    finally:
        await ws.close()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "line,expected",
    [
        ("rg -q needle /parent", b""),
        ("rg -l needle /parent", b"/parent/db/c.txt\n"),
    ],
)
async def test_rg_honors_parent_ignore_before_stopping_nested_search(
    line, expected
):
    parent = RAMVFS()
    parent._store.files["/.ignore"] = b"a.txt\nb.txt\n"
    child = OrderedRAM()
    for key in ("/a.txt", "/b.txt", "/c.txt"):
        child._store.files[key] = b"needle\n"
    ws = Workspace({"/parent": parent, "/parent/db": child})
    try:
        result = await ws.shell(line)
        assert (result.stdout, result.stderr or b"", result.exit_code) == (
            expected,
            b"",
            0,
        )
        assert child.yielded == ["/a.txt", "/b.txt", "/c.txt"]
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_rg_asks_the_index_for_a_subtree_beside_a_nested_mount():
    parent = SearchRAM(lines=None)
    parent._store.dirs.update({"/other", "/skip", "/team"})
    parent._store.files.update(
        {
            "/.ignore": b"other/gone.txt\nskip/\n",
            "/other/gone.txt": b"needle\n",
            "/other/kept.txt": b"needle\n",
            "/other/plain.txt": b"nothing\n",
            "/skip/s.txt": b"needle\n",
        }
    )
    child = RAMVFS()
    child._store.files["/z.txt"] = b"needle\n"
    ws = Workspace({"/db": parent, "/db/team/old": child})
    try:
        result = await ws.shell("rg -l needle /db")
        assert (result.stdout, result.stderr or b"", result.exit_code) == (
            b"/db/other/kept.txt\n/db/team/old/z.txt\n",
            b"",
            0,
        )
        assert parent.asked == [("needle", False)]
        assert not {"other/plain.txt", "skip/s.txt"} & set(parent.reads)
    finally:
        await ws.close()


class NamedRAM(RAMVFS):
    """An index that names every file, ignore files included, in walk
    order."""

    search_covers_tree = True
    search_in_walk_order = True

    def __init__(self) -> None:
        super().__init__()
        self.listings = 0

    async def readdir(self, path):
        self.listings += 1
        return await super().readdir(path)

    async def search_files(self, scope, query, *, controls):
        for key, data in sorted(
            self._store.files.items(), key=lambda item: item[0].split("/")
        ):
            name = key.rsplit("/", 1)[-1]
            stat = FileStat(name=name, type=FileType.FILE, size=len(data))
            yield FileEntry(mounted_path(scope, key), stat)


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "files",
    [
        {"#a.log": "needle", ".ignore": "*.log", "c.txt": "needle"},
        {"!a.log": "needle", ".rgignore": "*.log", "c.txt": "needle"},
        {"#a.log": "needle", ".git/HEAD": "", ".gitignore": "*.log"},
        {"+d/a.log": "needle", "+d/b": "needle", ".ignore": "*.log"},
        {"d/#a.log": "needle", "d/.ignore": "*.log", "d/z": "needle"},
        {".a.log": "needle", ".git2/b.log": "needle", ".ignore": "*.log"},
    ],
    ids=[
        "ignore",
        "rgignore",
        "repository",
        "parent",
        "subfolder",
        "hidden",
    ],
)
@pytest.mark.parametrize(
    "line", ["rg -l needle /db", "rg --hidden -l needle /db"]
)
async def test_a_paged_search_applies_ignore_files_to_the_whole_folder(
    line, files
):
    answers = []
    for db in (RAMVFS(), NamedRAM()):
        db.walk_limit = -1
        ws = Workspace({"/db": db}, mode=MountMode.WRITE)
        try:
            for name, text in files.items():
                if "/" in name:
                    folder = name.rsplit("/", 1)[0]
                    await ws.shell(f"mkdir -p '/db/{folder}'")
                db._store.files[f"/{name}"] = f"{text}\n".encode()
            if isinstance(db, NamedRAM):
                db.listings = 0
            result = await ws.shell(line)
            answers.append((result.stdout, result.stderr, result.exit_code))
            if isinstance(db, NamedRAM):
                assert db.listings == 0
        finally:
            await ws.close()
    assert answers[1] == answers[0]
    assert b".log" not in (answers[1][0] or b"")


@pytest.mark.asyncio
async def test_a_paged_search_lists_no_folder_for_a_later_ignore_file():
    db = NamedRAM()
    db.walk_limit, db.search_limit = 0, 5000
    ws = Workspace({"/db": db}, mode=MountMode.WRITE)
    try:
        for i in range(4200):
            db._store.files[f"/#{i:04}.log"] = b"needle\n"
        db._store.files["/.ignore"] = b"*.log\n"
        result = await ws.shell("rg -l needle /db | wc -l")
        assert (result.stdout.strip(), result.stderr or b"") == (b"4200", b"")
        assert db.listings == 0
    finally:
        await ws.close()


class FoldersRAM(RAMVFS):
    """An index in walk order that keeps note of the folders it is asked
    for."""

    search_covers_tree = True
    search_in_walk_order = True

    def __init__(self) -> None:
        super().__init__()
        self.asked: list[str] = []
        self.open = self.most_open = 0
        self.refuses: str | None = None
        self.declines: str | None = None

    async def on_ask(self, folder: str) -> None:
        return None

    def search_files(self, scope, query, *, controls):
        self.asked.append(scope.virtual)
        if scope.virtual == self.refuses:
            raise ValueError("search a longer word")
        return None if scope.virtual == self.declines else self._hits(scope)

    async def _hits(self, scope):
        self.open += 1
        self.most_open = max(self.most_open, self.open)
        try:
            await self.on_ask(scope.virtual)
            below = f"/{scope.vfs_path}/" if scope.vfs_path else "/"
            for key, data in sorted(
                self._store.files.items(), key=lambda item: item[0].split("/")
            ):
                if not key.startswith(below):
                    continue
                name = key.rsplit("/", 1)[-1]
                stat = FileStat(name=name, type=FileType.FILE, size=len(data))
                yield FileEntry(mounted_path(scope, key), stat, data)
        finally:
            self.open -= 1


async def _folder_answers(line, prepare=None, files=None):
    """What a line answers without an index and with one."""
    answers = []
    indexed = FoldersRAM()
    if prepare is not None:
        prepare(indexed)
    for db in (RAMVFS(), indexed):
        ws = Workspace({"/db": db}, mode=MountMode.WRITE)
        try:
            await ws.shell("mkdir -p /db/a/sub /db/b /db/c/sub")
            names = files or ["a/1", "a/sub/2", "b/3", "b/4", "c/5", "c/sub/5"]
            for name in names:
                db._store.files[f"/{name}"] = b"needle\n"
            db._store.files["/c/.ignore"] = b"5\n"
            result = await ws.shell(line)
            answers.append(
                (
                    result.stdout or b"",
                    result.stderr or b"",
                    result.exit_code,
                )
            )
        finally:
            await ws.close()
    assert indexed.open == 0
    return answers[0], answers[1], indexed


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "line",
    [
        "grep -rl needle /db/b /db/a /db/c",
        "grep -rn needle /db/a /db/nosuch /db/c",
        "grep -rl needle /db/a /db/b/3 /db/c",
        "rg -l needle /db/b /db/a /db/c",
        "rg --sort path -n needle /db/c /db/a",
        "rg -l needle /db/a /db/b/3 /db/c",
    ],
)
async def test_a_search_asks_for_each_folder_when_it_gets_there(line):
    plain, indexed, db = await _folder_answers(line)
    assert indexed == plain
    assert db.asked == [
        word for word in line.split() if re.fullmatch("/db/[abc]", word)
    ]
    assert db.most_open == 1


async def _two_folders(
    monkeypatch, command, on_hit, on_second_ask=None, first=(b"needle\n",)
):
    """Search two folders, the first of the files given, the second of one.
    ``on_hit`` runs once the first folder's last file is read, with an event
    set when the index is asked for the second folder."""
    db = FoldersRAM()
    ws = Workspace({"/db": db}, mode=MountMode.WRITE)
    asked = asyncio.Event()

    async def note(folder):
        if folder == "/db/b":
            asked.set()
            if on_second_ask is not None:
                await on_second_ask()

    db.on_ask = note

    async def served(path):
        if path == f"/db/a/{len(first)}":
            await on_hit(ws, asked)

    _on_hit(monkeypatch, ws, served)
    try:
        await ws.shell("mkdir -p /db/a /db/b")
        for at, content in enumerate(first, 1):
            db._store.files[f"/a/{at}"] = content
        db._store.files["/b/2"] = b"needle\n"
        result = await ws.shell(f"{command} needle /db/a /db/b")
        return db, result
    finally:
        await ws.close()


@pytest.mark.asyncio
@pytest.mark.parametrize("command", ["grep -rl", "rg -l"])
@pytest.mark.parametrize("written", [False, True])
async def test_a_search_asks_for_the_next_folder_while_it_ends_one(
    command, written, monkeypatch
):
    async def on_first_hit(ws, asked):
        await asked.wait()
        if written:
            # The next search finds this one.
            await ws.vfs.write("/db/b/1", b"needle\n")

    db, result = await _two_folders(monkeypatch, command, on_first_hit)
    assert result.stdout == b"/db/a/1\n/db/b/2\n"
    assert (db.open, db.most_open) == (0, 1)


@pytest.mark.asyncio
@pytest.mark.parametrize("command", ["grep -rqw", "rg -qw"])
async def test_a_search_closes_a_folder_asked_early_it_never_reaches(
    command, monkeypatch
):
    async def on_hit(ws, asked):
        await asked.wait()

    async def on_second_ask():
        # Only the search that asked can end this, as it closes.
        await asyncio.Event().wait()

    # The third page, two files at most, ends the first folder's answer.
    db, result = await _two_folders(
        monkeypatch,
        command,
        on_hit,
        on_second_ask,
        first=(b"needlework\n", b"needlework\n", b"needle\n"),
    )
    assert (result.exit_code, db.asked, db.open) == (0, ["/db/a", "/db/b"], 0)


@pytest.mark.asyncio
@pytest.mark.parametrize("command", ["grep -rq", "rg -q"])
async def test_a_quiet_search_asks_for_no_folder_past_its_match(
    command, monkeypatch
):
    async def on_hit(ws, asked):
        pass

    db, result = await _two_folders(monkeypatch, command, on_hit)
    assert (result.exit_code, db.asked, db.open) == (0, ["/db/a"], 0)


@pytest.mark.asyncio
@pytest.mark.parametrize("folders", ["/db/a /db/b /db/c", "/db/b /db/a /db/c"])
@pytest.mark.parametrize(
    "command,last", [("grep -rl", b"/db/c/5\n/db/c/sub/5\n"), ("rg -l", b"")]
)
async def test_a_search_refuses_only_the_folder_its_index_declines(
    command, last, folders
):
    def prepare(db):
        db.declines = "/db/b"
        db.walk_limit = 0
        db.search_limit = 100

    _, indexed, _ = await _folder_answers(
        f"{command} needle {folders}", prepare
    )
    said = "stopped after 0 files (walk_limit); narrow the path"
    assert indexed == (
        b"/db/a/1\n/db/a/sub/2\n" + last,
        f"{command.split()[0]}: /db/b: {said}\n".encode(),
        2,
    )


@pytest.mark.asyncio
@pytest.mark.parametrize("command", ["grep -rq", "rg -q"])
async def test_a_search_closes_the_index_at_the_first_match(command):
    # More than a page of files, so the index is still open there.
    _, indexed, db = await _folder_answers(
        f"{command} needle /db/a /db/b",
        files=[f"a/{i:04}" for i in range(4200)],
    )
    assert indexed == (b"", b"", 0)
    assert db.asked == ["/db/a"]


@pytest.mark.asyncio
@pytest.mark.parametrize("command", ["grep -rl", "rg -l"])
async def test_a_search_walks_a_folder_the_index_declines(command):
    def prepare(db):
        db.declines = "/db/b"

    plain, indexed, _ = await _folder_answers(
        f"{command} needle /db/a /db/b /db/c", prepare
    )
    assert indexed == plain


@pytest.mark.asyncio
@pytest.mark.parametrize("command", ["grep -rl", "rg -l"])
async def test_a_search_counts_each_file_of_a_declined_folder_as_listed(
    command,
):
    def prepare(db):
        listed = db.readdir

        async def readdir(path):
            return (await listed(path))[::-1]

        async def read_tree(path, limit=None):
            return None

        db.declines = "/db/b"
        db.walk_limit = 1
        db.search_limit = 100
        db.readdir, db.read_tree = readdir, read_tree

    _, indexed, _ = await _folder_answers(
        f"{command} needle /db/a /db/b", prepare
    )
    said = "stopped after 1 files (walk_limit); narrow the path"
    assert indexed == (
        b"/db/a/1\n/db/a/sub/2\n/db/b/4\n",
        f"{command.split()[0]}: /db/b: {said}\n".encode(),
        2,
    )


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "line,last",
    [
        (
            "grep -rl needle /db/a /db/b /db/b /db/c",
            b"/db/c/5\n/db/c/sub/5\n",
        ),
        # The rules above the folder after the refused one still apply to it.
        ("rg -l needle /db/a /db/b /db/b /db/c/sub", b""),
    ],
)
async def test_a_search_reports_a_refused_folder_and_goes_on(line, last):
    def prepare(db):
        db.refuses = "/db/b"

    _, indexed, _ = await _folder_answers(line, prepare)
    said = f"{line.split()[0]}: /db/b: search a longer word\n".encode()
    assert indexed == (b"/db/a/1\n/db/a/sub/2\n" + last, said * 2, 2)


def test_remembers_counted_files_by_their_place_in_walk_order():
    charged = ChargedReads()
    charged.add("/early", "/early/z")
    charged.in_walk_order("/db")
    assert charged.has("/early", "/early/z")
    files = ["/db/a/1", "/db/a.txt", "/db/b"]
    for path in files:
        assert not charged.has("/db", path)
        charged.add("/db", path)
    assert all(charged.has("/db", path) for path in files)
    assert not charged.has("/db", "/db/b/1")
    assert not charged.has("/other", "/other/a")
