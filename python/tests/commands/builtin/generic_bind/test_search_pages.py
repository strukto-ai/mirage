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

import pytest

import mirage.workspace.dispatcher.search_batch as search_batch
from mirage.errors.fs import eacces
from mirage.policy import Deny, Policy
from mirage.policy.errors import PolicyDenied, PolicyError
from mirage.types import (
    FileEntry,
    FileStat,
    FileType,
    HiddenPaths,
    Limit,
    MountMode,
    PathSpec,
    Visibility,
)
from mirage.utils.errors import MirageAbortError
from mirage.utils.key_prefix import mounted_path
from mirage.vfs.ram import RAMVFS
from mirage.workspace import Workspace

NAMES = [
    "a/1",
    "a/2",
    "a/sub/3",
    "a/sub/4",
    "a/sub/5",
    "a.txt",
    "b/6",
    "b/7",
    "b/8",
    "c/9",
    "d",
    "e",
]
# The walk visits a folder before a file whose name goes on from the folder's.
WALKED = sorted(NAMES, key=lambda name: name.split("/"))

pytestmark = [
    pytest.mark.asyncio,
    pytest.mark.parametrize("command", ["grep -rl", "rg -l"]),
]


@pytest.fixture(autouse=True)
def four_rows_a_page(monkeypatch):
    """A few files reach the later pages of an index's answer."""
    monkeypatch.setattr(search_batch, "WALK_ROWS", 4)


class DriverError(Exception):
    """An index driver's own error class."""


class PagedRAM(RAMVFS):
    """An index in walk order, whose rows a test can add to, stop or follow
    with a change."""

    search_covers_tree = True
    search_in_walk_order = True

    def __init__(self) -> None:
        super().__init__()
        self.asked: list[str] = []
        self.listed: list[str] = []
        self.opened: list[str] = []
        self.open = self.most_open = self.sent = 0
        self.reading: str | None = None
        # Whether rows carry their file's bytes while the allowance lasts.
        self.inlines = False
        self.declines = False
        # A folder whose answer begins with a row that is none.
        self.broken: str | None = None
        self.first: list[FileEntry] = []
        self.extra: list[FileEntry] = []

    def on_ask(self, folder: str) -> None:
        return None

    async def on_row(self, row: int) -> None:
        return None

    async def readdir(self, path):
        self.listed.append(path.virtual)
        return await super().readdir(path)

    def read(self, path, offset=0, size=None):
        self.opened.append(path.virtual)
        return super().read(path, offset, size)

    def search_files(self, scope, query, *, controls):
        self.asked.append(scope.virtual)
        self.on_ask(scope.virtual)
        if self.declines:
            return None
        return self._hits(scope, controls.inline_bytes if self.inlines else 0)

    async def _hits(self, scope, left):
        self.open += 1
        self.most_open = max(self.most_open, self.open)
        try:
            below = f"/{scope.vfs_path}/" if scope.vfs_path else "/"
            files = [
                key
                for key, data in self._store.files.items()
                if key.startswith(below) and data[:1] == b"n"
            ]
            if scope.virtual == self.broken:
                yield None
            for entry in self.first:
                yield entry
            files.sort(key=lambda key: key.split("/"))
            for row, key in enumerate(files, 1):
                self.reading = scope.virtual
                await self.on_row(row)
                self.sent += 1
                content = self._store.files[key]
                found = _entry(
                    mounted_path(scope, key), FileType.FILE, len(content)
                )
                if len(content) <= left:
                    left -= len(content)
                    found = FileEntry(found.path, found.stat, bytes(content))
                yield found
            for entry in self.extra:
                yield entry
        finally:
            self.open -= 1


def _entry(
    path: PathSpec, kind: FileType = FileType.FILE, size: int = 7
) -> FileEntry:
    known = size if kind is FileType.FILE else None
    name = path.virtual.rsplit("/", 1)[-1]
    return FileEntry(path, FileStat(name=name, type=kind, size=known))


def _row(key: str, kind: FileType = FileType.FILE) -> FileEntry:
    path = f"/db/{key}"
    return _entry(PathSpec(virtual=path, directory=path, vfs_path=key), kind)


def _lines(names: list[str]) -> str:
    return "".join(f"/db/{name}\n" for name in names)


async def _searched(
    line, prepare=None, cancel=None, max_memory=None, **limits
):
    db = PagedRAM()
    # A mount's limits are read when it is mounted.
    for name, limit in limits.items():
        setattr(db, name, limit)
    ws = Workspace(
        {"/db": db},
        mode=MountMode.WRITE,
        command_limits={"@all": Limit(max_lines=None, max_bytes=None)},
        **({} if max_memory is None else {"max_memory": max_memory}),
    )
    try:
        await ws.shell("mkdir -p /db/a/sub /db/b /db/c")
        for name in NAMES:
            db._store.files[f"/{name}"] = b"needle\n"
        if prepare is not None:
            prepare(db, ws)
        try:
            result = await ws.shell(line, cancel=cancel)
        finally:
            assert db.open == 0
        return db, (
            (result.stdout or b"").decode(),
            (result.stderr or b"").decode(),
            result.exit_code,
        )
    finally:
        await ws.close()


async def test_finds_what_each_page_names_in_order(command):
    db, said = await _searched(f"{command} needle /db")
    assert said == (_lines(WALKED), "", 0)
    assert db.asked == ["/db"]


@pytest.mark.parametrize(
    "key,message",
    [
        ("e", "search index named 'e' twice"),
        ("b/7", "search index named 'b/7' out of walk order"),
        ("../f", "search index named an invalid path"),
    ],
)
async def test_fails_on_a_row_that_breaks_the_promise(command, key, message):
    def prepare(db, ws):
        db.extra = [_row(key)]

    _, (out, err, code) = await _searched(f"{command} needle /db", prepare)
    assert out and _lines(WALKED).startswith(out)
    assert f"{command.split()[0]}: /db: {message}" in err
    assert code == 2


FAILURES = [
    (RuntimeError("index went away"), "index went away"),
    (DriverError("connection reset"), "connection reset"),
    (TypeError("fetch failed"), "fetch failed"),
    (eacces("/db/a"), "Permission denied"),
    (PolicyDenied(errno.EACCES, "denied", "/db/a"), "Permission denied"),
]


@pytest.mark.parametrize("error,words", FAILURES)
async def test_keeps_what_came_before_a_failure_between_pages(
    command, error, words
):
    def prepare(db, ws):
        async def fail(row):
            if row == 9:
                raise error

        db.on_row = fail

    _, said = await _searched(f"{command} needle /db", prepare)
    name = command.split()[0]
    assert said == (_lines(WALKED[:8]), f"{name}: /db: {words}\n", 2)


@pytest.mark.parametrize("error,words", FAILURES)
@pytest.mark.parametrize(
    "at,found", [(0, []), (1, []), (5, ["a/1", "a/2", "a/sub/3", "a/sub/4"])]
)
async def test_goes_on_to_the_next_folder_when_the_index_of_one_fails(
    command, error, words, at, found
):
    def prepare(db, ws):
        # Row 0 fails when asked, before any row.
        def fail_ask(folder):
            if at == 0 and folder == "/db/a":
                raise error

        async def fail_row(row):
            if row == at and db.reading == "/db/a":
                raise error

        db.on_ask = fail_ask
        db.on_row = fail_row

    db, said = await _searched(f"{command} needle /db/c /db/a /db/b", prepare)
    out = _lines(["c/9", *found, "b/6", "b/7", "b/8"])
    assert said == (out, f"{command.split()[0]}: /db/a: {words}\n", 2)
    assert db.most_open == 1


@pytest.mark.parametrize("error,words", FAILURES)
@pytest.mark.parametrize("at", [0, 1, 5])
async def test_goes_on_when_an_index_in_no_order_fails_in_one_folder(
    command, error, words, at
):
    # Such an index answers whole, so a folder that fails names nothing.
    def prepare(db, ws):
        def fail_ask(folder):
            if at == 0 and folder == "/db/a":
                raise error

        async def fail_row(row):
            if row == at and db.reading == "/db/a":
                raise error

        db.on_ask = fail_ask
        db.on_row = fail_row

    _, said = await _searched(
        f"{command} needle /db/c /db/a /db/b",
        prepare,
        search_in_walk_order=False,
    )
    out = _lines(["c/9", "b/6", "b/7", "b/8"])
    assert said == (out, f"{command.split()[0]}: /db/a: {words}\n", 2)


@pytest.mark.parametrize("over", ["/db", "/db/a /db/b"])
async def test_finds_more_than_fits_in_memory_at_once(command, over):
    files = [
        f"{folder}/{i:03}{'x' * 200}" for folder in "ab" for i in range(200)
    ]

    def fill(db, ws):
        db._store.files.clear()
        db._store.files.update({f"/{file}": b"needle\n" for file in files})

    line = f"{command} needle {over}"
    _, said = await _searched(line, fill, max_memory=64 * 1024)
    assert said == (_lines(files), "", 0)
    # The same rows held whole do not fit.
    _, said = await _searched(
        line, fill, max_memory=64 * 1024, search_in_walk_order=False
    )
    assert said[1:] == (f"{command.split()[0]}: memory exhausted\n", 2)


# With -a the mount answers whole, though its index is in walk order.
@pytest.mark.parametrize("flag", ["", " -a"])
async def test_lets_each_folder_go_before_it_needs_its_memory(command, flag):
    folders = [f"f{i:02}" for i in range(12)]
    over = " ".join(f"/db/{folder}" for folder in folders)
    line = f"{command}{flag} needle {over}"

    def fill(db, files, text):
        db._store.files.clear()
        db._store.dirs.update(f"/{folder}" for folder in folders)
        db._store.files.update({f"/{file}": text for file in files})

    names = [
        f"{folder}/{i + 10}{'x' * 200}"
        for folder in folders
        for i in range(30)
    ]
    _, said = await _searched(
        line,
        lambda db, ws: fill(db, names, b"needle\n"),
        max_memory=64 * 1024,
    )
    assert said == (_lines(names), "", 0)

    # Two folders' files would not fit beside each other in what is left.
    size = 100 * 1024
    texts = [f"{folder}/1" for folder in folders]

    def inline(db, ws):
        db.inlines = True
        fill(db, texts, b"needle\n" + b"x" * size)

    _, said = await _searched(line, inline, max_memory=size * 27 // 2)
    assert said == (_lines(texts), "", 0)


@pytest.mark.parametrize("in_order", [True, False])
async def test_goes_on_after_a_row_that_is_none(command, in_order):
    def prepare(db, ws):
        db.broken = "/db/a"

    _, (out, err, code) = await _searched(
        f"{command} needle /db/c /db/a /db/b",
        prepare,
        search_in_walk_order=in_order,
    )
    assert (out, code) == (_lines(["c/9", "b/6", "b/7", "b/8"]), 2)
    assert err.startswith(f"{command.split()[0]}: /db/a: ")
    assert err.count("\n") == 1


async def test_names_nothing_on_a_later_page_hidden_meanwhile(command):
    def prepare(db, ws):
        async def hide(row):
            if row == 5:
                manager = ws._session_mgr
                manager.get(manager.default_id).visibility = Visibility(
                    paths=HiddenPaths(paths=("/db/b",))
                )

        db.on_row = hide

    _, said = await _searched(f"{command} needle /db", prepare)
    seen = [name for name in WALKED if not name.startswith("b/")]
    assert said == (_lines(seen), "", 0)


async def test_reads_a_folder_the_index_declines_before_the_next(command):
    opened: list[str] = []

    def prepare(db, ws):
        def note(folder):
            if folder == "/db/b":
                opened.extend(db.opened)

        db.declines = True
        db.on_ask = note

    _, said = await _searched(f"{command} needle /db/a /db/b", prepare)
    found = [name for name in WALKED if name.startswith(("a/", "b/"))]
    assert said == (_lines(found), "", 0)
    assert "/db/a/sub/5" in opened


async def test_searches_a_page_before_it_asks_for_the_next(command):
    early = ["!1", "!2", "!3", "!4", "!5"]

    def prepare(db, ws):
        async def fail(row):
            if row == 5:
                raise DriverError("index went away")

        for name in early:
            db._store.files[f"/{name}"] = b"needle\n"
        db.on_row = fail

    _, said = await _searched(f"{command} needle /db", prepare)
    err = f"{command.split()[0]}: /db: index went away\n"
    assert said == (_lines(early[:4]), err, 2)


class NoIndex(Policy):
    async def post_vfs(self, ctx):
        if ctx.call.name == "search_files":
            return Deny("no index")
        return None


async def test_lets_go_of_an_answer_a_policy_added_meanwhile_refuses(command):
    db = PagedRAM()
    ws = Workspace({"/db": db}, mode=MountMode.WRITE)
    await ws.shell("mkdir /db/a /db/b")
    await ws.shell("echo needle > /db/a/1; echo needle > /db/b/2")
    refuse = NoIndex()

    def add(folder):
        if len(db.asked) == 1:
            ws.policies.add(refuse)

    db.on_ask = add
    result = await ws.shell(f"{command} needle /db/a /db/b")
    assert result.stderr == (
        f"{command.split()[0]}: /db/a: Permission denied\n".encode()
    )
    # The mount declines once the policy is there, so the walk reads the next
    # folder.
    assert result.stdout == b"/db/b/2\n"
    assert (result.exit_code, db.sent) == (2, 0)
    # An unmount waits for the store's open answers.
    await asyncio.wait_for(ws.unmount("/db"), 5)
    await ws.close()


@pytest.mark.parametrize("at", [0, 1, 5])
async def test_ends_the_command_on_a_broken_policy(command, at):
    broken = PolicyError("rule went wrong")

    def prepare(db, ws):
        def fail_ask(folder):
            if at == 0 and folder == "/db/a":
                raise broken

        async def fail_row(row):
            if row == at and db.reading == "/db/a":
                raise broken

        db.on_ask = fail_ask
        db.on_row = fail_row

    _, (out, err, code) = await _searched(
        f"{command} needle /db/c /db/a /db/b", prepare
    )
    assert "/db/b" not in out
    assert (err, code) == (f"{command.split()[0]}: rule went wrong\n", 2)


@pytest.mark.parametrize(
    "folder,key,kind",
    [
        ("/db", "", FileType.DIRECTORY),
        ("/db/a", "a", FileType.DIRECTORY),
        ("/db/a", "a", FileType.FILE),
        ("/db/a", "a", None),
    ],
)
async def test_passes_over_the_row_of_the_searched_folder(
    command, folder, key, kind
):
    own = _row(key, kind or FileType.FILE)

    def prepare(db, ws):
        db.first = [FileEntry(own.path) if kind is None else own]

    _, said = await _searched(f"{command} needle {folder}", prepare)
    below = [name for name in WALKED if not key or name.startswith(f"{key}/")]
    assert said == (_lines(below), "", 0)


async def test_passes_over_rows_from_beside_the_searched_folder(command):
    def prepare(db, ws):
        db.first = [_row("a/1"), _row("c/9")]

    _, said = await _searched(f"{command} needle /db/b", prepare)
    assert said == (_lines(["b/6", "b/7", "b/8"]), "", 0)


@pytest.mark.parametrize("at", [1, 5, 9, 12])
async def test_leaves_a_file_written_meanwhile_to_the_next_search(command, at):
    # The index's answer is a snapshot, so no write sends the walk to a
    # listing.
    def prepare(db, ws):
        db._store.files["/dd"] = b"plain\n"

        async def write(row):
            if row != at:
                return
            await ws.vfs.write("/db/0", b"needle\n")
            await ws.vfs.write("/db/zz", b"needle\n")
            # The index named this one: its text is read as it is now.
            await ws.vfs.write("/db/e", b"plain\n")

        db.on_row = write

    db, said = await _searched(
        f"{command} needle /db", prepare, walk_limit=0, search_limit=100
    )
    assert said == (_lines([name for name in WALKED if name != "e"]), "", 0)
    assert db.asked == ["/db"]
    assert db.listed == []


async def test_goes_on_while_a_loop_edits_the_files_it_finds(command):
    line = (
        f"{command} needle /db | while read f; do echo plain > $f; "
        "echo $f; done"
    )
    db, said = await _searched(line, walk_limit=0, search_limit=100)
    assert said == (_lines(WALKED), "", 0)
    assert db.listed == []


@pytest.mark.parametrize("other", ["e", "gone"])
async def test_pages_one_folder_beside_another_path(command, other):
    def prepare(db, ws):
        for i in range(1000):
            db._store.files[f"/a/f{i}{'x' * 200}"] = b"needle\n"

    db, _ = await _searched(
        f"{command} needle /db/a /db/{other} | head -n 1", prepare
    )
    assert db.sent < 1000


@pytest.mark.parametrize("limit,code", [(12, 0), (11, 2)])
async def test_counts_each_file_once_toward_a_search_limit(
    command, limit, code
):
    _, said = await _searched(f"{command} needle /db", search_limit=limit)
    assert (said[0], said[2]) == (_lines(WALKED[:limit]), code)


@pytest.mark.parametrize("at", [5, 6, 9, 12])
async def test_goes_on_with_its_answer_after_a_link_is_made(command, at):
    def prepare(db, ws):
        async def link(row):
            if row == at:
                await ws.shell("ln -s /db/a /link")
                await ws.vfs.write("/db/zz", b"needle\n")

        db.on_row = link

    _, said = await _searched(f"{command} needle /db", prepare)
    assert said == (_lines(WALKED), "", 0)


async def test_reports_a_store_unmounted_between_pages(command):
    unmounts = []

    def prepare(db, ws):
        async def unmount(row):
            if row != 6:
                return
            # The unmount ends only once this search has let go of the store.
            unmounts.append(asyncio.create_task(ws.unmount("/db")))
            while any(mount.prefix == "/db/" for mount in ws.mounts()):
                await asyncio.sleep(0)

        db.on_row = unmount

    _, said = await _searched(f"{command} needle /db", prepare)
    await asyncio.gather(*unmounts)
    out, err, code = said
    # The walk asks for a page while the files of the one before are read, so
    # each of those is found or reported.
    assert all(f"/db/{name}" in out + err for name in WALKED[:4])
    assert f"{command.split()[0]}: /db: No such file or directory\n" in err
    assert code == 2


async def test_closes_the_index_when_its_reader_leaves(command):
    # Names long enough to fill the pipe, so the search waits on its reader.
    def prepare(db, ws):
        for i in range(1000):
            db._store.files[f"/f{i}{'x' * 200}"] = b"needle\n"

    db, said = await _searched(f"{command} needle /db | head -n 1", prepare)
    assert said == (_lines(WALKED[:1]), "", 0)
    assert db.sent < 1000


async def test_closes_the_index_when_the_command_is_cancelled(command):
    stop = asyncio.Event()

    def prepare(db, ws):
        async def cancel(row):
            if row == 6:
                stop.set()

        db.on_row = cancel

    with pytest.raises(MirageAbortError):
        await _searched(f"{command} needle /db", prepare, cancel=stop)


async def test_lets_go_of_a_folder_deleted_after_it_was_asked_for(
    command, monkeypatch
):
    asked = asyncio.Event()

    def prepare(db, ws):
        async def note(row):
            if db.asked[-1] == "/db/a":
                asked.set()

        db.on_row = note
        judge = ws._dispatcher._cached.judge_held
        deleted = False

        async def delete(*args, **kwargs):
            nonlocal deleted
            answer = await judge(*args, **kwargs)
            if not deleted:
                deleted = True
                await asked.wait()
                await ws.shell("rm -r /db/a")
            return answer

        monkeypatch.setattr(ws._dispatcher._cached, "judge_held", delete)

    db, said = await _searched(f"{command} needle /db/c /db/a /db/b", prepare)
    assert said[0] == _lines(["c/9", "b/6", "b/7", "b/8"])
    assert "/db/a" in said[1] and "No such file or directory" in said[1]
    assert db.most_open == 1


# These print files without a match, so the walk reads every file and the index
# is asked only whether it refuses.
WITHOUT_MATCH = {"grep -rl": "grep -rlv", "rg -l": "rg --files-without-match"}


@pytest.mark.parametrize(
    "error,refused",
    [
        (eacces("/db/a"), False),
        (PolicyDenied(errno.EACCES, "denied", "/db/a"), False),
        (DriverError("connection reset"), True),
        (ConnectionResetError("connection reset"), True),
    ],
)
async def test_an_index_asked_only_to_refuse_leaves_a_file_error_to_the_walk(
    command, error, refused
):
    def prepare(db, ws):
        def fail(folder):
            if folder == "/db/a":
                raise error

        db.on_ask = fail

    _, said = await _searched(
        f"{WITHOUT_MATCH[command]} other /db/a /db/b", prepare
    )
    left = _lines([name for name in WALKED if name.startswith(("a/", "b/"))])
    if refused:
        name = command.split()[0]
        assert said == (
            _lines(["b/6", "b/7", "b/8"]),
            f"{name}: /db/a: connection reset\n",
            2,
        )
    else:
        assert said == (left, "", 0)
