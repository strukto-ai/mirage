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
from collections.abc import AsyncIterator, Awaitable, Callable
from dataclasses import dataclass

import pytest
import pytest_asyncio

import mirage.core.box.fs.read as box_read
from mirage import Mount, MountMode, Workspace, WritePolicy
from mirage.cache.file.config import CacheConfig
from mirage.errors.types import StaleWriteError
from mirage.policy import Deny, Policy
from mirage.policy.types import VfsResultContext
from mirage.types import ReadPolicy, ReadSpec
from mirage.vfs.registry import build_vfs
from tests.core.box.conftest import TOKEN, BoxAccount
from tests.core.dropbox.conftest import DropboxAccount

STALE = "changed since it was read; read it again before writing"
SEED = {"f": b"one\n", "g": b"gee\n", "d/a": b"a\n", "d/b": b"b\n"}
BOX = pytest.mark.parametrize("drive", ["box"], indirect=True)
DROPBOX = pytest.mark.parametrize("drive", ["dropbox"], indirect=True)
# The routes each kind of request reaches, as each fake declares them.
ROUTES = {
    "box": {
        "content": [("GET", "/2.0/files/:file_id/content")],
        "upload": [
            ("POST", "/2.0/files/content"),
            ("POST", "/2.0/files/:file_id/content"),
        ],
        "delete": [
            ("DELETE", "/2.0/files/:file_id"),
            ("DELETE", "/2.0/folders/:folder_id"),
            ("DELETE", "/2.0/web_links/:web_link_id"),
        ],
        "update": [
            ("PUT", "/2.0/files/:file_id"),
            ("PUT", "/2.0/folders/:folder_id"),
        ],
        "copy": [
            ("POST", "/2.0/files/:file_id/copy"),
            ("POST", "/2.0/folders/:folder_id/copy"),
        ],
    },
    "dropbox": {
        "download": [("POST", "/2/files/download")],
        "upload": [("POST", "/2/files/upload")],
        "delete": [("POST", "/2/files/delete_v2")],
        "move": [("POST", "/2/files/move_v2")],
        "copy": [("POST", "/2/files/copy_v2")],
    },
}


@dataclass
class Drive:
    account: BoxAccount | DropboxAccount
    kind: str
    root: str
    config: dict[str, str]
    move: str
    download: str

    @property
    def box(self) -> BoxAccount:
        assert isinstance(self.account, BoxAccount)
        return self.account

    @property
    def dropbox(self) -> DropboxAccount:
        assert isinstance(self.account, DropboxAccount)
        return self.account

    async def put(self, key: str, data: bytes) -> None:
        if isinstance(self.account, BoxAccount):
            await self.account.write(key, data)
        else:
            await self.account.put(f"/{key}", data)

    async def drop(self, key: str) -> None:
        if isinstance(self.account, BoxAccount):
            await self.account.remove(key)
        else:
            await self.account.remove(f"/{key}")

    async def read(self, key: str) -> bytes | None:
        if isinstance(self.account, BoxAccount):
            return await self.account.content(key)
        return await self.account.content(f"/{key}")

    async def names(self) -> list[str]:
        """What the drive's root holds, by name."""
        if isinstance(self.account, BoxAccount):
            return await self.account.names("0")
        return await self.account.names()

    async def aside(self, key: str) -> str:
        """The staged name what held ``key`` waits under."""
        (name,) = [n for n in await self.names() if n.startswith(f"{key}.")]
        assert ".mirage-" in name
        return name

    async def count(self, kind: str) -> int:
        """How many requests of ``kind`` Mirage has made."""
        listed = await self.account.run.call("GET", "/_world/requests")
        routes = set(ROUTES[self.kind][kind])
        return sum(
            (r["method"], r["route"]) in routes for r in listed["requests"]
        )

    async def before(
        self,
        kind: str,
        change: Callable[[], Awaitable[None] | None],
        status: int | None = None,
    ) -> None:
        """Run ``change`` when Mirage's next request of ``kind`` arrives,
        before it acts: another writer landing between Mirage's lookup and
        its request. With ``status`` the request is answered with it."""
        await self.account.run.before_next(
            ROUTES[self.kind][kind], change, status
        )

    async def fail_next(self, kind: str) -> None:
        """Answer Mirage's next request of ``kind`` with a server error."""
        ((method, route),) = ROUTES[self.kind][kind]
        await self.account.run.answer_next(method, route, 500)


@pytest_asyncio.fixture(params=["box", "dropbox"])
async def drive(request: pytest.FixtureRequest) -> AsyncIterator[Drive]:
    made: Drive
    if request.param == "box":
        box = BoxAccount(request.getfixturevalue("box_origin"))
        config = {"access_token": TOKEN, "endpoint": box.run.url}
        made = Drive(box, "box", "/box", config, "update", "content")
    else:
        dbx = DropboxAccount(request.getfixturevalue("dropbox_origin"))
        config = {
            "client_id": "i",
            "client_secret": "s",
            "refresh_token": TOKEN,
            "endpoint": dbx.run.url,
        }
        made = Drive(dbx, "dropbox", "/dbx", config, "move", "download")
    for key, data in SEED.items():
        await made.put(key, data)
    await made.account.run.record_requests()
    yield made
    await made.account.run.close()


@pytest_asyncio.fixture
async def workspace(drive: Drive) -> AsyncIterator[Callable[..., Workspace]]:
    built: list[Workspace] = []

    def make(
        write: WritePolicy = WritePolicy.CONDITIONAL,
        read: ReadSpec | None = None,
    ) -> Workspace:
        vfs = build_vfs(drive.kind, drive.config)
        mount = (
            Mount(vfs, mode=MountMode.WRITE, write=write)
            if read is None
            else Mount(vfs, mode=MountMode.WRITE, write=write, read=read)
        )
        ws = Workspace({drive.root: mount}, cache=CacheConfig())
        built.append(ws)
        return ws

    yield make
    for ws in built:
        await ws.close()


async def _run(ws: Workspace, line: str) -> tuple[int, str, str]:
    r = await ws.shell(line)
    return r.exit_code, await r.stdout_str(), await r.stderr_str()


def _refusal(drive: Drive, verb: str) -> str:
    r = drive.root
    if verb == "cp":
        return f"cp: cannot create regular file '{r}/g': {STALE}\n"
    return f"mv: cannot move '{r}/f' to '{r}/g': '{r}/g' {STALE}\n"


# Which request moves what holds g aside, and which lands the source on g
# once it is free: a kind of request, and which one of that kind it is. A
# Dropbox op tries g's name once before anything moves.
SET_ASIDE = {
    ("box", "cp"): ("update", 1),
    ("box", "mv"): ("update", 1),
    ("dropbox", "cp"): ("move", 1),
    ("dropbox", "mv"): ("move", 2),
}
LANDING = {
    ("box", "cp"): ("copy", 1),
    ("box", "mv"): ("update", 2),
    ("dropbox", "cp"): ("copy", 2),
    ("dropbox", "mv"): ("move", 3),
}


async def _before(
    drive: Drive,
    step: dict[tuple[str, str], tuple[str, int]],
    verb: str,
    change: Callable[[], Awaitable[None] | None],
) -> None:
    """Run ``change`` just before ``verb``'s request for ``step`` acts."""
    kind, nth = step[(drive.kind, verb)]

    async def arm(left: int) -> None:
        if left == 1:
            await drive.before(kind, change)
        else:
            await drive.before(kind, lambda: arm(left - 1))

    await arm(nth)


async def _refused_until_read(ws: Workspace, path: str) -> None:
    code, _, err = await _run(ws, f"echo y > {path}")
    assert (code, STALE in err) == (1, True), err
    await _run(ws, f"cat {path}")
    assert await _run(ws, f"echo y > {path}") == (0, "", "")


@pytest.mark.asyncio
async def test_a_changed_file_is_refused_before_any_upload(drive, workspace):
    ws = workspace()
    await _run(ws, f"cat {drive.root}/f")
    await drive.put("f", b"theirs\n")
    uploads = await drive.count("upload")
    code, _, err = await _run(ws, f"echo mine > {drive.root}/f")
    assert (code, err) == (1, f"bash: line 1: {drive.root}/f: {STALE}\n")
    assert await drive.count("upload") == uploads
    assert await drive.read("f") == b"theirs\n"


@pytest.mark.asyncio
async def test_a_write_landing_after_the_lookup_is_refused(drive, workspace):
    ws = workspace()
    await _run(ws, f"cat {drive.root}/f")
    await drive.before("upload", lambda: drive.put("f", b"theirs\n"))
    code, _, err = await _run(ws, f"echo mine > {drive.root}/f")
    assert (code, err) == (1, f"bash: line 1: {drive.root}/f: {STALE}\n")
    assert await drive.read("f") == b"theirs\n"


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "line",
    ["echo x >> {r}/f", "truncate -s 2 {r}/f"],
    ids=["append", "resize"],
)
async def test_a_rewrite_carries_its_own_reads_version(drive, workspace, line):
    ws = workspace()
    await drive.before("upload", lambda: drive.put("f", b"theirs\n"))
    code, _, err = await _run(ws, line.format(r=drive.root))
    assert code == 1 and STALE in err
    assert await drive.read("f") == b"theirs\n"


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "policy",
    [WritePolicy.UNCONDITIONAL, WritePolicy.CONDITIONAL],
    ids=["unconditional", "conditional"],
)
async def test_an_empty_resize_reads_nothing(drive, workspace, policy):
    ws = workspace(policy)
    assert await _run(ws, f"truncate -s 0 {drive.root}/f") == (0, "", "")
    assert await drive.count(drive.download) == 0
    assert await drive.read("f") == b""


@pytest.mark.asyncio
async def test_a_streamed_ops_read_through_an_outdated_listing_holds_its_bytes(
    drive, workspace
):
    ws = workspace()
    await ws.vfs.readdir(drive.root)
    await drive.put("f", b"B\n")
    stream = await ws.vfs.read(f"{drive.root}/f", stream=True)
    assert b"".join([chunk async for chunk in stream]) == b"B\n"
    await drive.put("f", b"C\n")
    with pytest.raises(StaleWriteError):
        await ws.vfs.write(f"{drive.root}/f", b"mine\n")
    assert await drive.read("f") == b"C\n"


@pytest.mark.asyncio
async def test_rm_of_an_unread_file_is_pinned_to_its_lookup(drive, workspace):
    ws = workspace()
    await drive.before("delete", lambda: drive.put("f", b"theirs\n"))
    code, _, err = await _run(ws, f"rm {drive.root}/f")
    assert (code, err) == (1, f"rm: cannot remove '{drive.root}/f': {STALE}\n")
    assert await drive.read("f") == b"theirs\n"


@pytest.mark.asyncio
async def test_rm_r_of_an_unchanged_folder_removes_it(drive, workspace):
    await drive.put("d/s/x", b"x\n")
    ws = workspace()
    r = drive.root
    assert await _run(ws, f"rm -r {r}/d; ls {r}") == (0, "f\ng\n", "")


@pytest.mark.asyncio
async def test_rm_r_lets_the_lines_next_write_through(drive, workspace):
    ws = workspace()
    r = drive.root
    mkdir = f" mkdir {r}/d;" if drive.kind == "box" else ""
    line = f"cat {r}/d/a > /dev/null; rm -r {r}/d;{mkdir} echo x > {r}/d/a"
    assert await _run(ws, line) == (0, "", "")
    assert await drive.read("d/a") == b"x\n"


@pytest.mark.asyncio
async def test_rm_r_keeps_a_file_changed_during_the_walk(drive, workspace):
    ws = workspace()
    await drive.before("delete", lambda: drive.put("d/b", b"theirs\n"))
    code, _, err = await _run(ws, f"rm -r {drive.root}/d")
    assert (code, err) == (
        1,
        f"rm: cannot remove '{drive.root}/d/b': {STALE}\n",
    )
    assert (await drive.read("d/a"), await drive.read("d/b")) == (
        None,
        b"theirs\n",
    )


@pytest.mark.asyncio
async def test_rm_r_names_the_first_changed_file_and_keeps_both(
    drive, workspace
):
    ws = workspace()
    r = drive.root
    await _run(ws, f"cat {r}/d/a {r}/d/b")
    await drive.put("d/a", b"theirs\n")
    await drive.put("d/b", b"theirs\n")
    code, _, err = await _run(ws, f"rm -r {r}/d")
    assert (code, err) == (1, f"rm: cannot remove '{r}/d/a': {STALE}\n")
    code, _, err = await _run(ws, f"echo x > {r}/d/b")
    assert (code, err) == (1, f"bash: line 1: {r}/d/b: {STALE}\n")


@pytest.mark.asyncio
async def test_rm_r_stopped_partway_keeps_the_changed_files_version(
    drive, workspace
):
    for key in ("d/a", "d/b"):
        await drive.drop(key)
    await drive.put("d/s/x", b"x\n")
    await drive.put("d/t/y", b"y\n")
    ws = workspace()
    r = drive.root
    await _run(ws, f"cat {r}/d/s/x")
    await drive.put("d/s/x", b"theirs\n")
    await drive.before("delete", lambda: drive.put("d/t/late", b"late\n"))
    code, _, err = await _run(ws, f"rm -r {r}/d")
    assert code == 1 and "Directory not empty" in err
    code, _, err = await _run(ws, f"echo z > {r}/d/s/x")
    assert (code, err) == (1, f"bash: line 1: {r}/d/s/x: {STALE}\n")
    assert await drive.read("d/s/x") == b"theirs\n"


@pytest.mark.asyncio
@pytest.mark.parametrize("verb", ["cp", "mv"])
async def test_a_destination_changed_before_it_moves_aside_is_refused(
    drive, workspace, verb
):
    # Box moves g aside held to the version read; Dropbox checks what it
    # moved against it, and moves it back.
    ws = workspace()
    r = drive.root
    await _run(ws, f"cat {r}/g")
    await _before(drive, SET_ASIDE, verb, lambda: drive.put("g", b"theirs\n"))
    assert await _run(ws, f"{verb} {r}/f {r}/g") == (
        1,
        "",
        _refusal(drive, verb),
    )
    assert (await drive.read("f"), await drive.read("g")) == (
        b"one\n",
        b"theirs\n",
    )


@pytest.mark.asyncio
@pytest.mark.parametrize("verb", ["cp", "mv"])
async def test_a_destination_recreated_while_set_aside_stays_refused(
    drive, workspace, verb
):
    # g moves aside under a staged name and the source lands on g, for cp
    # as for mv: g taken in between refuses the landing, nothing is
    # deleted, and the g read keeps its staged name, since g is not free.
    ws = workspace()
    r = drive.root
    await _run(ws, f"cat {r}/g")
    await _before(drive, LANDING, verb, lambda: drive.put("g", b"new\n"))
    for _ in range(2):
        assert await _run(ws, f"{verb} {r}/f {r}/g") == (
            1,
            "",
            _refusal(drive, verb),
        )
        assert await drive.count("delete") == 0
    assert await drive.read("g") == b"new\n"
    assert await drive.read("f") == b"one\n"
    assert await drive.read(await drive.aside("g")) == b"gee\n"
    assert await _run(ws, f"echo x > {r}/f") == (0, "", "")


@pytest.mark.asyncio
@pytest.mark.parametrize("verb", ["cp", "mv"])
async def test_a_destination_a_folder_took_while_set_aside_keeps_its_version(
    drive, workspace, verb
):
    ws = workspace()
    r = drive.root
    await _run(ws, f"cat {r}/g")
    await _before(drive, LANDING, verb, lambda: drive.put("g/x", b"x\n"))
    assert await _run(ws, f"{verb} {r}/f {r}/g") == (
        1,
        "",
        _refusal(drive, verb),
    )
    await drive.drop("g")
    await _refused_until_read(ws, f"{r}/g")


@pytest.mark.asyncio
@pytest.mark.parametrize("verb", ["cp", "mv"])
async def test_a_destination_gone_since_its_read_lands_once_seen_gone(
    drive, workspace, verb
):
    # Box answers the copy's own look from its cached listing, which still
    # names g, so only the refusal's fresh look sees it gone.
    ws = workspace()
    r = drive.root
    await _run(ws, f"cat {r}/g")
    await drive.drop("g")
    if drive.kind == "box":
        assert await _run(ws, f"{verb} {r}/f {r}/g") == (
            1,
            "",
            _refusal(drive, verb),
        )
        assert (await drive.read("f"), await drive.read("g")) == (
            b"one\n",
            None,
        )
    assert await _run(ws, f"{verb} {r}/f {r}/g") == (0, "", "")
    assert await drive.read("g") == b"one\n"


@pytest.mark.asyncio
@pytest.mark.parametrize("verb", ["cp", "mv"])
async def test_a_copy_onto_a_read_file_lets_the_lines_next_write_through(
    drive, workspace, verb
):
    ws = workspace()
    r = drive.root
    line = f"cat {r}/g > /dev/null; {verb} {r}/f {r}/g; echo x > {r}/g"
    assert await _run(ws, line) == (0, "", "")
    assert await drive.read("g") == b"x\n"


@pytest.mark.asyncio
async def test_a_copy_onto_a_refused_file_lifts_its_refusal(drive, workspace):
    async def theirs() -> None:
        await drive.put("g", b"theirs\n")
        await drive.before("upload", lambda: drive.put("g", b"gee\n"))

    await drive.before("upload", theirs)
    ws = workspace()
    r = drive.root
    line = (
        f"cat {r}/g > /dev/null; echo x > {r}/g; echo y > {r}/y; "
        f"cp {r}/f {r}/g && echo mine > {r}/g"
    )
    assert await _run(ws, line) == (0, "", f"bash: line 1: {r}/g: {STALE}\n")
    assert await drive.read("g") == b"mine\n"


@pytest.mark.asyncio
@pytest.mark.parametrize("ancestor", [False, True], ids=["file", "ancestor"])
async def test_a_move_lifts_a_kept_version(drive, workspace, ancestor):
    ws = workspace()
    r = drive.root
    key, move = "g", f"mv {r}/g {r}/h"
    if ancestor:
        key, move = "d/a", f"mv {r}/d {r}/e"
        if drive.kind == "box":
            move += f"; mkdir {r}/d"
    await _run(ws, f"cat {r}/{key}")
    await drive.put(key, b"theirs\n")
    line = f"echo x > {r}/{key}; {move}; echo new > {r}/{key}"
    assert await _run(ws, line) == (
        0,
        "",
        f"bash: line 1: {r}/{key}: {STALE}\n",
    )
    assert await drive.read(key) == b"new\n"


@pytest.mark.asyncio
@BOX
async def test_a_box_conditional_write_asks_by_id_before_each_upload(
    drive, workspace
):
    # Every write first asks, by the id the listing named, that the file is
    # still at the path; a held version is checked against that answer, so a
    # changed file is refused before its body goes out. The redirect's
    # write is its open: one upload.
    logs = []
    fid = await drive.box.id_of("f")
    for policy in (WritePolicy.UNCONDITIONAL, WritePolicy.CONDITIONAL):
        ws = workspace(policy)
        await _run(ws, "cat /box/f")
        before = len(await drive.box.run.requests())
        await _run(ws, "echo mine > /box/f")
        logs.append((await drive.box.run.requests())[before:])
        await drive.put("f", SEED["f"])
    upload = f"POST /2.0/files/{fid}/content"
    assert logs == [[f"GET /2.0/files/{fid}", upload]] * 2


@pytest.mark.asyncio
@BOX
async def test_a_box_folder_merge_lets_the_next_write_through(
    drive, workspace
):
    await drive.put("e/d/a", b"old\n")
    ws = workspace()
    line = (
        "cat /box/e/d/a >/dev/null; cp -r /box/d /box/e; echo y > /box/e/d/a"
    )
    assert await _run(ws, line) == (0, "", "")
    assert await _run(ws, "echo z > /box/e/d/a") == (0, "", "")
    assert await drive.read("e/d/a") == b"z\n"


@pytest.mark.asyncio
@BOX
async def test_a_box_folder_merge_keeps_the_versions_of_files_it_left(
    drive, workspace
):
    await drive.put("e/d/a", b"new\n")
    ws = workspace()
    await _run(ws, "cat /box/d/b")
    assert await _run(ws, "cp -r /box/e/d /box") == (0, "", "")
    await drive.put("d/b", b"theirs\n")
    code, _, err = await _run(ws, "echo mine > /box/d/b")
    assert (code, err) == (1, f"bash: line 1: /box/d/b: {STALE}\n")
    assert await drive.read("d/b") == b"theirs\n"


@pytest.mark.asyncio
@BOX
async def test_a_box_folder_copied_whole_lifts_the_lost_marks_beneath_it(
    drive, workspace
):
    await drive.put("s/a", b"new\n")

    async def theirs() -> None:
        await drive.put("d/a", b"theirs\n")
        await drive.before("upload", lambda: drive.drop("d"))

    await drive.before("upload", theirs)
    # Only a fresh mount lists again to see d gone: a write keeps its own
    # row in its folder's listing rather than dropping the listing.
    ws = workspace(read=ReadSpec(policy=ReadPolicy.FRESH))
    line = (
        "cat /box/d/a > /dev/null; echo x > /box/d/a; echo y > /box/y; "
        "cp -r /box/s /box/d && echo mine > /box/d/a"
    )
    assert await _run(ws, line) == (
        0,
        "",
        f"bash: line 1: /box/d/a: {STALE}\n",
    )
    assert await drive.read("d/a") == b"mine\n"


@pytest.mark.asyncio
@BOX
async def test_a_box_folder_copy_that_failed_keeps_the_versions_beneath_it(
    drive, workspace
):
    await drive.put("s/a", b"new\n")
    await drive.before("upload", lambda: drive.drop("d"))
    await drive.before(
        "copy", lambda: drive.put("d/a", b"theirs\n"), status=500
    )
    ws = workspace()
    line = (
        "cat /box/d/a > /dev/null; echo z > /box/z; "
        "cp -r /box/s /box/d; ls /box/d; echo mine > /box/d/a"
    )
    code, out, err = await _run(ws, line)
    assert (code, out) == (1, "a\n")
    assert err.endswith(f"/box/d/a: {STALE}\n")
    assert await drive.read("d/a") == b"theirs\n"


@pytest.mark.asyncio
@BOX
@pytest.mark.parametrize("gone", [True, False], ids=["link gone", "link kept"])
async def test_box_rm_r_deletes_a_web_link_plainly(drive, workspace, gone):
    await drive.box.web_link("bookmark", await drive.box.id_of("d"))
    if gone:
        await drive.before("delete", lambda: drive.drop("d/bookmark"))
    ws = workspace()
    assert await _run(ws, "rm -r /box/d; ls /box") == (0, "f\ng\n", "")


@pytest.mark.asyncio
@BOX
async def test_box_rm_r_reports_a_web_link_it_may_not_delete(drive, workspace):
    link = await drive.box.web_link("bookmark", await drive.box.id_of("d"))
    await drive.box.run.answer_next(
        "DELETE",
        "/2.0/web_links/:web_link_id",
        403,
        {"code": "forbidden"},
        path=f"/2.0/web_links/{link}",
    )
    ws = workspace()
    url = f"{drive.box.run.url}/2.0/web_links/{link}"
    denied = f"rm: Box DELETE {url} -> 403 " + '{"code":"forbidden"}\n'
    assert await _run(ws, "rm -r /box/d") == (1, "", denied)
    assert await _run(ws, "ls /box") == (0, "d\nf\ng\n", "")


@pytest.mark.asyncio
@BOX
@pytest.mark.parametrize("verb", ["cp", "mv"])
async def test_a_box_destination_a_web_link_retook_keeps_its_version(
    drive, workspace, verb
):
    ws = workspace()
    await _run(ws, "cat /box/g")
    await _before(drive, LANDING, verb, lambda: drive.box.web_link("g"))
    assert await _run(ws, f"{verb} /box/f /box/g") == (
        1,
        "",
        _refusal(drive, verb),
    )
    await drive.drop("g")
    await _refused_until_read(ws, "/box/g")


@pytest.mark.asyncio
@BOX
async def test_a_box_resize_holds_the_bytes_it_downloaded(drive, workspace):
    ws = workspace()
    await _run(ws, "cat /box/f")
    await drive.before("content", lambda: drive.put("f", b"theirs\n"))
    assert await _run(ws, "truncate -s 3 /box/f") == (0, "", "")
    assert await drive.read("f") == b"the"


@pytest.mark.asyncio
@BOX
@pytest.mark.parametrize("operation", ["append", "resize"])
async def test_a_box_rewrite_uses_its_completed_tokenless_read(
    drive, workspace, operation
):
    ws = workspace()
    a = await ws.session("a")
    await a.vfs.read("/box/f")
    await drive.put("f", b"peer\n")
    await drive.box.unhash(await drive.box.id_of("f"))
    await ws.cache.clear()
    line = (
        "echo extra >> /box/f"
        if operation == "append"
        else "truncate -s 2 /box/f"
    )
    result = await a.shell(line)
    assert result.exit_code == 0, await result.stderr_str()
    want = b"peer\nextra\n" if operation == "append" else b"pe"
    assert await drive.read("f") == want


@pytest.mark.asyncio
@BOX
async def test_a_box_resize_of_a_file_with_no_sha1_goes_out_plain(
    drive, workspace
):
    await drive.box.unhash(await drive.box.id_of("f"))
    ws = workspace()
    assert await _run(ws, "truncate -s 2 /box/f") == (0, "", "")
    assert await drive.read("f") == b"on"


@pytest.mark.asyncio
@BOX
@pytest.mark.parametrize("same_line", [True, False], ids=["line", "next line"])
async def test_a_box_cp_that_changed_nothing_keeps_the_held_version(
    drive, workspace, same_line
):
    ws = workspace()
    await drive.before(
        "delete", lambda: drive.put("g", b"theirs\n"), status=500
    )
    if same_line:
        code, _, err = await _run(
            ws, "cat /box/g >/dev/null; cp /box/f /box/g; echo mine > /box/g"
        )
    else:
        await _run(ws, "cat /box/g")
        await _run(ws, "cp /box/f /box/g")
        code, _, err = await _run(ws, "echo mine > /box/g")
    assert code == 1 and err.endswith(f"/box/g: {STALE}\n")
    assert await drive.read("g") == b"theirs\n"


@pytest.mark.asyncio
@BOX
async def test_a_box_cp_whose_delete_landed_but_failed_serves_the_copy(
    drive, workspace
):
    # The delete of the g set aside lands but answers 500: that g is gone,
    # so the copy stands, and g serves its bytes, not the ones read.
    ws = workspace()
    await _run(ws, "cat /box/g")

    async def drop_aside() -> None:
        await drive.drop(await drive.aside("g"))

    await drive.before("delete", drop_aside, status=500)
    assert await _run(ws, "cp /box/f /box/g") == (0, "", "")
    assert await _run(ws, "cat /box/g") == (0, "one\n", "")
    assert await drive.names() == ["d", "f", "g"]


@pytest.mark.asyncio
@DROPBOX
async def test_a_dropbox_held_write_costs_one_lookup_more(drive, workspace):
    counts = []
    for policy in (WritePolicy.UNCONDITIONAL, WritePolicy.CONDITIONAL):
        ws = workspace(policy)
        await _run(ws, "cat /dbx/f")
        before = len(await drive.dropbox.run.requests())
        await _run(ws, "echo mine > /dbx/f")
        log = (await drive.dropbox.run.requests())[before:]
        names = [request.rsplit("/", 1)[-1] for request in log]
        counts.append([name for name in names if name != "token"])
        await drive.put("f", SEED["f"])
    assert counts == [
        ["get_metadata", "upload"],
        ["get_metadata", "get_metadata", "upload"],
    ]


@pytest.mark.asyncio
@DROPBOX
@pytest.mark.parametrize("verb, route", [("mv", "move"), ("cp", "copy")])
async def test_a_vanished_source_costs_a_dropbox_destination_nothing(
    drive, workspace, verb, route
):
    ws = workspace()
    await _run(ws, "ls /dbx; cat /dbx/g")
    await drive.drop("f")
    code, _, err = await _run(ws, f"{verb} /dbx/f /dbx/g")
    assert code == 1 and "No such file or directory" in err
    assert await drive.count(route) == 1
    assert await drive.count("delete") == 0
    assert await drive.read("g") == b"gee\n"


@pytest.mark.asyncio
@DROPBOX
@pytest.mark.parametrize("verb, route", [("cp", "copy"), ("mv", "move")])
async def test_a_dropbox_destination_a_folder_took_is_refused_with_no_delete(
    drive, workspace, verb, route
):
    ws = workspace()
    await _run(ws, "cat /dbx/g")

    async def fold() -> None:
        await drive.drop("g")
        await drive.put("g/x", b"x\n")

    await drive.before(route, fold)
    assert await _run(ws, f"{verb} /dbx/f /dbx/g") == (
        1,
        "",
        _refusal(drive, verb),
    )
    assert await drive.count("delete") == 0
    assert (await drive.read("f"), await drive.read("g/x")) == (
        b"one\n",
        b"x\n",
    )
    await drive.drop("g")
    await _refused_until_read(ws, "/dbx/g")


@pytest.mark.asyncio
@DROPBOX
@pytest.mark.parametrize("verb, route", [("cp", "copy"), ("mv", "move")])
async def test_a_dropbox_source_gone_before_its_landing_is_named(
    drive, workspace, verb, route
):
    # The first op meets g's name; the source goes before the next op of
    # its kind (mv's moves g aside, cp's lands), so g is never deleted and
    # takes its name back.
    ws = workspace()
    await _run(ws, "cat /dbx/g")

    async def drop_before_the_landing() -> None:
        await drive.before(route, lambda: drive.drop("f"))

    await drive.before(route, drop_before_the_landing)
    missing = {
        "cp": "cp: cannot open '/dbx/f' for reading",
        "mv": "mv: cannot move '/dbx/f' to '/dbx/g'",
    }[verb]
    assert await _run(ws, f"{verb} /dbx/f /dbx/g") == (
        1,
        "",
        f"{missing}: No such file or directory\n",
    )
    assert await drive.count("delete") == 0
    assert await drive.read("g") == b"gee\n"


@pytest.mark.asyncio
@DROPBOX
@pytest.mark.parametrize("verb", ["cp", "mv"])
async def test_an_unread_dropbox_destination_retaken_is_refused_once(
    drive, workspace, verb
):
    # g moves aside, and g is taken before the source lands on it, for cp
    # as for mv.
    ws = workspace()
    await _before(drive, LANDING, verb, lambda: drive.put("g", b"new\n"))
    assert await _run(ws, f"{verb} /dbx/f /dbx/g") == (
        1,
        "",
        _refusal(drive, verb),
    )
    assert await drive.read("g") == b"new\n"
    assert await _run(ws, f"{verb} /dbx/f /dbx/g") == (0, "", "")
    assert await drive.read("g") == b"one\n"


@pytest.mark.asyncio
@DROPBOX
async def test_a_read_past_an_outdated_listing_keeps_the_version(
    drive, workspace
):
    ws = workspace()
    await _run(ws, "ls /dbx")
    await drive.put("n", b"v1\n")
    assert await _run(ws, "cat /dbx/n") == (0, "v1\n", "")
    await drive.put("n", b"theirs\n")
    code, _, err = await _run(ws, "echo mine > /dbx/n")
    assert (code, err) == (1, f"bash: line 1: /dbx/n: {STALE}\n")
    assert await drive.read("n") == b"theirs\n"


@pytest.mark.asyncio
async def test_an_append_keeps_a_file_created_after_the_listing(
    drive, workspace
):
    ws = workspace(WritePolicy.UNCONDITIONAL)
    await _run(ws, f"ls {drive.root}")
    await drive.put("n", b"v1\n")
    code, _, err = await _run(ws, f"echo x >> {drive.root}/n")
    assert (code, err) == (0, "")
    assert await drive.read("n") == b"v1\nx\n"


@pytest.mark.asyncio
@pytest.mark.parametrize("peer", [b"peer\n", b""])
async def test_failed_stream_rereads_keep_the_refused_session_version(
    drive, workspace, peer
):
    ws = workspace()
    a, b = await ws.session("a"), await ws.session("b")
    path = f"{drive.root}/f"
    await a.vfs.read(path)
    await b.vfs.write(path, peer)
    with pytest.raises(StaleWriteError):
        await a.vfs.write(path, b"mine\n")
    for _ in range(2):
        await ws.cache.clear()
        await drive.fail_next(drive.download)
        with pytest.raises(Exception, match="500"):
            stream = await a.vfs.read(path, stream=True)
            async for chunk in stream:
                pytest.fail(f"failed download returned bytes: {chunk!r}")
        with pytest.raises(StaleWriteError):
            await a.vfs.write(path, b"mine\n")
        assert await drive.read("f") == peer
    stream = await a.vfs.read(path, stream=True)
    assert b"".join([chunk async for chunk in stream]) == peer
    await a.vfs.write(path, b"mine\n")
    assert await drive.read("f") == b"mine\n"


@pytest.mark.asyncio
@BOX
@pytest.mark.parametrize(
    "streamed,buffered", [(False, False), (True, False), (True, True)]
)
async def test_completed_empty_box_reread_without_sha1_releases_old_version(
    drive, workspace, streamed, buffered
):
    ws = workspace(read=ReadSpec(policy=ReadPolicy.FRESH))
    a = await ws.session("a")
    path = "/box/f"
    await a.vfs.read(path)
    await drive.put("f", b"")
    await drive.box.unhash(await drive.box.id_of("f"))
    with pytest.raises(StaleWriteError):
        await a.vfs.write(path, b"mine\n")
    if buffered:
        policy = _DenyResult()
        policy.enabled = False
        ws.policies.add(policy)
    if streamed:
        content = b"".join(
            [chunk async for chunk in await a.vfs.read(path, stream=True)]
        )
    else:
        content = await a.vfs.read(path)
    assert content == b""
    await a.vfs.write(path, b"mine\n")
    assert await drive.read("f") == b"mine\n"


@pytest.mark.asyncio
@BOX
async def test_a_pending_parallel_read_cannot_hide_a_completed_observation(
    drive, workspace, monkeypatch
):
    ws = workspace(read=ReadSpec(policy=ReadPolicy.FRESH))
    a, b = await ws.session("a"), await ws.session("b")
    real = box_read.download_file_stream
    ready = [asyncio.Event(), asyncio.Event()]
    release = [asyncio.Event(), asyncio.Event()]
    started = 0

    async def delayed(*args, **kwargs):
        nonlocal started
        index = started
        started += 1
        ready[index].set()
        await release[index].wait()
        async for chunk in real(*args, **kwargs):
            yield chunk

    monkeypatch.setattr(box_read, "download_file_stream", delayed)
    first = asyncio.create_task(a.vfs.read("/box/f", stream=True))
    await ready[0].wait()
    second = asyncio.create_task(a.vfs.read("/box/f", stream=True))
    await ready[1].wait()
    try:
        release[0].set()
        assert b"".join([chunk async for chunk in await first]) == SEED["f"]
        await b.vfs.write("/box/f", b"peer\n")
        with pytest.raises(StaleWriteError):
            await a.vfs.write("/box/f", b"mine\n")
        assert await drive.read("f") == b"peer\n"
    finally:
        for event in release:
            event.set()
        for task in (first, second):
            stream = await task
            async for _ in stream:
                pass


class _DenyResult(Policy):
    def __init__(self, operation="read"):
        self.enabled = True
        self.operation = operation

    async def post_vfs(self, ctx: VfsResultContext):
        return (
            Deny("read blocked")
            if self.enabled and ctx.call.name == self.operation
            else None
        )


@pytest.mark.asyncio
@pytest.mark.parametrize("streamed", [False, True])
async def test_a_denied_reread_cannot_advance_the_session_version(
    drive, workspace, streamed
):
    ws = workspace(read=ReadSpec(policy=ReadPolicy.FRESH))
    a, b = await ws.session("a"), await ws.session("b")
    path = f"{drive.root}/f"
    await a.vfs.read(path)
    await b.vfs.write(path, b"peer\n")
    await ws.cache.clear()
    policy = _DenyResult()
    ws.policies.add(policy)
    with pytest.raises(PermissionError):
        await a.vfs.read(path, stream=streamed)
    with pytest.raises(StaleWriteError):
        await a.vfs.write(path, b"mine\n")
    assert await drive.read("f") == b"peer\n"
    policy.enabled = False
    assert await a.vfs.read(path) == b"peer\n"
    await a.vfs.write(path, b"mine\n")


@pytest.mark.asyncio
async def test_a_completed_write_keeps_its_version_when_its_result_is_denied(
    drive, workspace
):
    ws = workspace()
    a = await ws.session("a")
    path = f"{drive.root}/f"
    await a.vfs.read(path)
    policy = _DenyResult("write")
    ws.policies.add(policy)
    with pytest.raises(PermissionError):
        await a.vfs.write(path, b"first\n")
    assert await drive.read("f") == b"first\n"
    policy.enabled = False
    await a.vfs.write(path, b"second\n")
    assert await drive.read("f") == b"second\n"


@pytest.mark.asyncio
@BOX
@pytest.mark.parametrize("finish", ["unpulled", "closed", "drained"])
@pytest.mark.parametrize("warm", [False, True])
async def test_a_partial_box_stream_keeps_its_previous_basis(
    drive, workspace, monkeypatch, finish, warm
):
    ws = workspace()
    a, b = await ws.session("a"), await ws.session("b")
    path, peer = "/box/f", b"prefix\nunread peer tail\n"
    await a.vfs.read(path)
    await b.vfs.write(path, peer)
    if not warm:
        await ws.cache.clear()
    real = box_read.download_file_stream

    async def split(*args, **kwargs):
        async for chunk in real(*args, **kwargs):
            yield chunk[:7]
            yield chunk[7:]

    monkeypatch.setattr(box_read, "download_file_stream", split)
    before = await drive.count(drive.download)
    source = await a.vfs.read(path, stream=True)
    assert await drive.count(drive.download) - before == (0 if warm else 1)
    try:
        if finish == "drained" or (warm and finish == "closed"):
            if finish == "drained":
                assert b"".join([chunk async for chunk in source]) == peer
            else:
                assert await anext(source) == peer
                await source.aclose()
            await a.vfs.write(path, b"mine\n")
            assert await drive.read("f") == b"mine\n"
        else:
            if finish == "closed":
                assert await anext(source) == b"prefix\n"
            await source.aclose()
            with pytest.raises(StaleWriteError):
                await a.vfs.write(path, b"mine\n")
            assert await drive.read("f") == peer
    finally:
        await source.aclose()


@pytest.mark.asyncio
@BOX
@pytest.mark.parametrize("known", [False, True])
@pytest.mark.parametrize(
    "warm,offset,size",
    [
        (False, 0, 7),
        (False, 7, None),
        (False, 0, 0),
        (True, 0, 7),
        (True, 7, None),
        (True, 0, 0),
        (True, 999, None),
    ],
)
async def test_a_box_range_needs_delivered_bytes_and_a_token_to_change_basis(
    drive, workspace, warm, known, offset, size
):
    ws = workspace()
    a, b = await ws.session("a"), await ws.session("b")
    path, peer = "/box/f", b"prefix\nunread peer tail\n"
    await a.vfs.read(path)
    if not known:
        await drive.box.unhash(await drive.box.id_of("f"))
        await drive.box.run.record_requests()
    await b.vfs.write(path, peer)
    if not warm:
        await ws.cache.clear()
    before = await drive.count(drive.download)
    got = await a.vfs.read(path, offset=offset, size=size)
    assert got == peer[offset : None if size is None else offset + size]
    assert await drive.count(drive.download) - before == (
        0 if warm or size == 0 else 1
    )
    if warm and known and got:
        await a.vfs.write(path, b"mine\n")
        await b.vfs.read(path)
        await b.vfs.write(path, b"new peer\n")
        with pytest.raises(StaleWriteError):
            await a.vfs.write(path, b"again\n")
        assert await drive.read("f") == b"new peer\n"
    else:
        with pytest.raises(StaleWriteError):
            await a.vfs.write(path, b"mine\n")
        assert await drive.read("f") == peer
        assert await a.vfs.read(path) == peer
        await a.vfs.write(path, b"mine\n")
        assert await drive.read("f") == b"mine\n"


@pytest.mark.asyncio
@DROPBOX
@pytest.mark.parametrize("warm", [False, True])
async def test_a_dropbox_stream_observes_its_token_only_after_delivery(
    drive, workspace, warm
):
    ws = workspace()
    a, b = await ws.session("a"), await ws.session("b")
    path, peer = "/dbx/f", b"peer\n"
    await a.vfs.read(path)
    await b.vfs.write(path, peer)
    if not warm:
        await ws.cache.clear()
    source = await a.vfs.read(path, stream=True)
    try:
        with pytest.raises(StaleWriteError):
            await a.vfs.write(path, b"not seen\n")
        assert await drive.read("f") == peer
        assert await anext(source) == peer
        await source.aclose()
        await a.vfs.write(path, b"mine\n")
        assert await drive.read("f") == b"mine\n"
    finally:
        await source.aclose()
