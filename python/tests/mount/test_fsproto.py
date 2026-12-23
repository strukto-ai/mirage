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
import contextvars
import errno
import json
import re
import struct
from types import MappingProxyType

import pytest

from mirage import RAMVFS, MountMode, Workspace
from mirage.machine.sync import DirtyOnMachineError
from mirage.mount.changes import SERVED_BY, RecentChanges
from mirage.mount.constants import (
    FSPROTO_FRAME_BYTES,
    FSPROTO_READ_CONCURRENCY,
    FSPROTO_VERSION,
    FSPROTO_WHOLE_BYTES,
)
from mirage.mount.fsproto import (
    Frame,
    FrameReader,
    FsprotoServer,
    bounded,
    encode_frame,
    wire,
)
from mirage.mount.types import MountAttrs, ServedPrefix, UpperServe
from mirage.policy import Action, Policy, VfsContext
from mirage.types import (
    FileStat,
    HiddenPaths,
    PathSpec,
    ShowEntry,
    ShownPaths,
    Visibility,
)
from mirage.utils.clock import ManualClock
from mirage.vfs.sql import SqlVFS
from mirage.workspace.mount.spec import Mount


class Client:
    """A mirage-fuse end: requests go in, replies come back by id,
    pushes queue apart. Its pipe takes what is written once ``room`` is
    set, as a pipe a slow transport carries does."""

    def __init__(self) -> None:
        self.reader = asyncio.StreamReader()
        self.replies: dict[int, Frame] = {}
        self.pushes: list[Frame] = []
        self.room = asyncio.Event()
        self.room.set()
        self._got = asyncio.StreamReader()
        self._frames = FrameReader()
        self._next = 0
        self._changed = asyncio.Event()
        self._task = asyncio.create_task(self._read())

    def write(self, data: bytes) -> None:
        self._got.feed_data(data)

    async def drain(self) -> None:
        await self.room.wait()

    def close(self) -> None:
        self._got.feed_eof()

    async def _read(self) -> None:
        while (frame := await self._frames.next(self._got)) is not None:
            if "id" in frame.head:
                self.replies[frame.head["id"]] = frame
            else:
                self.pushes.append(frame)
            self._changed.set()

    async def until(self, test) -> None:
        while not test():
            self._changed.clear()
            await self._changed.wait()

    def send(self, head: dict, body: bytes = b"") -> None:
        self.reader.feed_data(encode_frame(head, body))

    async def call(self, head: dict, body: bytes = b"") -> Frame:
        self._next += 1
        rid = self._next
        self.send({**head, "id": rid}, body)
        await self.until(lambda: rid in self.replies)
        return self.replies.pop(rid)

    async def end(self, serving) -> None:
        self.reader.feed_eof()
        await serving
        self._task.cancel()


class SlowStat(RAMVFS):
    """A RAM store whose stat of ``slow.txt`` waits for ``go``, as a
    backend that answers over the network keeps a request out."""

    def __init__(self) -> None:
        super().__init__()
        self.go = asyncio.Event()
        self.go.set()

    async def stat(self, path: PathSpec) -> FileStat:
        if path.virtual.endswith("/slow.txt"):
            await self.go.wait()
        return await super().stat(path)


async def served(
    changes: RecentChanges | None = None,
    vfs: RAMVFS | None = None,
    read_ahead: tuple[int | None, int | None, bool | None] = (
        None,
        None,
        None,
    ),
):
    ws = Workspace({"/notes": vfs or RAMVFS()}, mode=MountMode.WRITE)
    await ws.vfs.write("/notes/plan.txt", b"plan")
    await ws.session("agent")
    server = FsprotoServer(
        ws.vfs,
        ws.get_session("agent"),
        None,
        ServedPrefix("/notes", "dev", changes, None, *read_ahead),
    )
    end = Client()
    serving = asyncio.create_task(server.serve(end.reader, end))
    return ws, server, end, serving


# The bytes mirage-fuse's and TypeScript's tests check too.
def _attrs(sized: bool) -> MountAttrs:
    return MountAttrs(
        mode=0o100644,
        size=0,
        nlink=1,
        uid=0,
        gid=0,
        rdev=0,
        atime=0,
        mtime=0,
        ctime=0,
        sized=sized,
    )


def test_only_a_file_of_unknown_size_is_marked_on_the_wire():
    assert wire(_attrs(False))["u"] is True
    assert "u" not in wire(_attrs(True))


def test_a_frame_has_the_shared_layout():
    assert encode_frame({"id": 1}, b"xy") == (
        b"\x00\x00\x00\x0e\x00\x00\x00\x08" + b'{"id":1}xy'
    )


@pytest.mark.asyncio
async def test_frames_read_back_across_chunks():
    stream = asyncio.StreamReader()
    data = encode_frame({"id": 1, "op": "getattr"}) + encode_frame(
        {"id": 2}, b"body"
    )
    stream.feed_data(data[:7])
    stream.feed_data(data[7:])
    stream.feed_eof()
    reader = FrameReader()
    first, second = await reader.next(stream), await reader.next(stream)
    assert (first.head["id"], second.body) == (1, b"body")
    assert await reader.next(stream) is None


@pytest.mark.asyncio
async def test_a_header_past_its_frame_is_refused():
    stream = asyncio.StreamReader()
    stream.feed_data(b"\x00\x00\x00\x06\x00\x00\x00\x09{}")
    with pytest.raises(ValueError, match="a header past its frame"):
        await FrameReader().next(stream)


@pytest.mark.asyncio
async def test_a_ram_mount_s_answers_are_kept():
    ws, server, end, serving = await served()
    hello = await end.call({"op": "hello", "proto": FSPROTO_VERSION})
    assert hello.head["proto"] == FSPROTO_VERSION
    stat = await end.call({"op": "getattr", "path": "/notes/plan.txt"})
    assert (stat.head["k"], stat.head["a"]["s"]) == (True, 4)
    listed = await end.call({"op": "list", "path": "/notes"})
    assert [name for name, _ in listed.head["e"]] == ["plan.txt"]
    await end.end(serving)


@pytest.mark.asyncio
async def test_a_listing_answers_only_the_folder_asked_for():
    ws, server, end, serving = await served()
    await ws.vfs.mkdir("/notes/sub")
    await ws.vfs.write("/notes/sub/a.txt", b"a")
    listed = await end.call({"op": "list", "path": "/notes", "deep": True})
    assert [name for name, _ in listed.head["e"]] == ["plan.txt", "sub"]
    assert "d" not in listed.head
    await end.end(serving)


@pytest.mark.asyncio
async def test_a_file_reads_whole_and_a_write_lands_by_its_release():
    ws, server, end, serving = await served()
    whole = await end.call({"op": "readall", "path": "/notes/plan.txt"})
    assert whole.body == b"plan"
    opened = await end.call(
        {
            "op": "open",
            "path": "/notes/plan.txt",
            "write": True,
            "truncate": True,
        }
    )
    fh = opened.head["fh"]
    await end.call({"op": "write", "fh": fh, "offset": 0}, b"done")
    await end.call({"op": "release", "fh": fh})
    assert await server.sync() == []
    assert await ws.vfs.read("/notes/plan.txt") == b"done"
    await end.end(serving)


@pytest.mark.asyncio
async def test_a_release_that_fails_is_handed_to_the_next_sync_once():
    ws, server, end, serving = await served(vfs=RAMVFS(capacity=20))
    made = await end.call(
        {"op": "create", "path": "/notes/big.bin", "mode": 0o644}
    )
    fh = made.head["fh"]
    await end.call({"op": "write", "fh": fh, "offset": 0}, b"x" * 50)
    released = await end.call({"op": "release", "fh": fh})
    assert released.head["errno"] == "EDQUOT"
    ((path, err),) = await server.sync()
    assert (path, err.errno) == ("/notes/big.bin", errno.EDQUOT)
    assert await server.sync() == []
    await end.end(serving)


@pytest.mark.asyncio
async def test_a_read_only_open_carries_the_first_bytes_it_asks_for():
    ws, server, end, serving = await served()
    path = "/notes/plan.txt"
    some = await end.call({"op": "open", "path": path, "first": 3})
    whole = await end.call({"op": "open", "path": path, "first": 100})
    plain = await end.call({"op": "open", "path": path})
    writes = await end.call(
        {"op": "open", "path": path, "write": True, "first": 100}
    )
    assert [(r.head.get("first"), r.body) for r in (some, whole)] == [
        (True, b"pla"),
        (True, b"plan"),
    ]
    assert [(r.head.get("first"), r.body) for r in (plain, writes)] == [
        (None, b""),
        (None, b""),
    ]
    for r in (some, whole, plain, writes):
        await end.call({"op": "release", "fh": r.head["fh"]})
    await end.end(serving)


@pytest.mark.asyncio
async def test_replies_the_pipe_has_not_taken_hold_back_reads_past_those_at_once():
    ws, server, end, serving = await served()
    opened = await end.call({"op": "open", "path": "/notes/plan.txt"})
    fh = opened.head["fh"]
    end.room.clear()
    ids = range(101, 103 + FSPROTO_READ_CONCURRENCY)
    for rid in ids:
        end.send({"op": "read", "fh": fh, "offset": 0, "size": 2, "id": rid})

    def answered() -> int:
        return sum(rid in end.replies for rid in ids)

    await end.until(lambda: answered() == FSPROTO_READ_CONCURRENCY)
    for _ in range(20):
        await asyncio.sleep(0)
    assert answered() == FSPROTO_READ_CONCURRENCY
    end.room.set()
    await end.until(lambda: answered() == len(ids))
    assert {end.replies[rid].body for rid in ids} == {b"pl"}
    await end.call({"op": "release", "fh": fh})
    await end.end(serving)


@pytest.mark.asyncio
async def test_a_read_does_not_wait_for_a_slow_read_before_it():
    vfs = SlowStat()
    ws, server, end, serving = await served(vfs=vfs)
    await ws.vfs.write("/notes/slow.txt", b"slow")
    vfs.go.clear()
    end.send({"op": "getattr", "path": "/notes/slow.txt", "id": 101})
    end.send({"op": "getattr", "path": "/notes/plan.txt", "id": 102})
    await asyncio.wait_for(end.until(lambda: 102 in end.replies), 5)
    assert 101 not in end.replies
    vfs.go.set()
    await end.until(lambda: 101 in end.replies)
    await end.end(serving)


@pytest.mark.asyncio
async def test_a_change_waits_for_the_reads_before_it_and_holds_back_those_after():
    vfs = SlowStat()
    ws, server, end, serving = await served(vfs=vfs)
    await ws.vfs.write("/notes/slow.txt", b"slow")
    vfs.go.clear()
    end.send({"op": "getattr", "path": "/notes/slow.txt", "id": 101})
    end.send({"op": "mkdir", "path": "/notes/made", "mode": 0o755, "id": 102})
    end.send({"op": "getattr", "path": "/notes/made", "id": 103})
    for _ in range(20):
        await asyncio.sleep(0)
    assert not end.replies
    vfs.go.set()
    await end.until(lambda: 103 in end.replies)
    assert list(end.replies) == [101, 102, 103]
    assert "errno" not in end.replies[103].head
    await end.end(serving)


@pytest.mark.asyncio
async def test_a_read_only_release_waits_for_no_other_files_reads():
    vfs = SlowStat()
    ws, server, end, serving = await served(vfs=vfs)
    await ws.vfs.write("/notes/slow.txt", b"slow")
    opened = await end.call({"op": "open", "path": "/notes/plan.txt"})
    vfs.go.clear()
    end.send({"op": "getattr", "path": "/notes/slow.txt", "id": 101})
    end.send({"op": "release", "fh": opened.head["fh"], "id": 102})
    await asyncio.wait_for(end.until(lambda: 102 in end.replies), 5)
    assert 101 not in end.replies
    vfs.go.set()
    await end.until(lambda: 101 in end.replies)
    await end.end(serving)


@pytest.mark.asyncio
async def test_hello_says_attributes_mark_attributes_and_gives_the_read_ahead():
    ws, server, end, serving = await served(
        read_ahead=(1 << 20, 8 << 20, False)
    )
    hello = await end.call({"op": "hello", "proto": FSPROTO_VERSION})
    assert hello.head == {
        "id": hello.head["id"],
        "proto": FSPROTO_VERSION,
        "xattrs": True,
        "read_ahead": 1 << 20,
        "read_ahead_total": 8 << 20,
        "read_ahead_adapts": False,
    }
    plain, s2, e2, serving2 = await served()
    bare = await e2.call({"op": "hello", "proto": FSPROTO_VERSION})
    assert not {
        "read_ahead",
        "read_ahead_total",
        "read_ahead_adapts",
    } & set(bare.head)
    await end.end(serving)
    await e2.end(serving2)


@pytest.mark.asyncio
async def test_attributes_mark_an_entry_that_carries_extended_attributes():
    ws, server, end, serving = await served()
    await ws.vfs.write("/notes/bare.txt", b"bare")
    await ws.vfs.setxattr("/notes/plan.txt", "user.k", b"v")
    listed = await end.call({"op": "list", "path": "/notes"})
    rows = dict(listed.head["e"])
    assert (rows["plan.txt"].get("x"), rows["bare.txt"].get("x")) == (
        True,
        None,
    )
    marked = await end.call({"op": "getattr", "path": "/notes/plan.txt"})
    bare = await end.call({"op": "getattr", "path": "/notes/bare.txt"})
    assert (marked.head["a"].get("x"), bare.head["a"].get("x")) == (True, None)
    await end.end(serving)


@pytest.mark.asyncio
async def test_an_open_carries_no_more_first_bytes_than_a_whole_read():
    ws, server, end, serving = await served()
    path = "/notes/big.bin"
    await ws.vfs.write(path, b"x" * (FSPROTO_WHOLE_BYTES + 1))
    opened = await end.call(
        {"op": "open", "path": path, "first": FSPROTO_FRAME_BYTES}
    )
    assert (opened.head.get("first"), len(opened.body)) == (
        True,
        FSPROTO_WHOLE_BYTES,
    )
    released = await end.call({"op": "release", "fh": opened.head["fh"]})
    assert "errno" not in released.head
    await end.end(serving)


class _TallyRAM(RAMVFS):
    renderers = MappingProxyType({".tally": "read_tally"})

    async def read_tally(self, path, offset=0, size=None) -> bytes:
        return b"RENDERED"


@pytest.mark.asyncio
async def test_answers_about_a_file_the_mount_renders_are_never_kept():
    ws, server, end, serving = await served(vfs=_TallyRAM())
    plain = await end.call(
        {"op": "create", "path": "/notes/new.txt", "mode": 0o644}
    )
    rendered = await end.call(
        {"op": "create", "path": "/notes/books.tally", "mode": 0o644}
    )
    stat = await end.call({"op": "getattr", "path": "/notes/books.tally"})
    assert [plain.head["k"], rendered.head["k"], stat.head["k"]] == [
        True,
        False,
        False,
    ]
    await end.call({"op": "release", "fh": plain.head["fh"]})
    await end.call({"op": "release", "fh": rendered.head["fh"]})
    await end.end(serving)


@pytest.mark.asyncio
async def test_a_rename_with_noreplace_refuses_an_existing_target():
    ws, server, end, serving = await served()
    made = await end.call(
        {"op": "create", "path": "/notes/new.txt", "mode": 0o644}
    )
    await end.call({"op": "release", "fh": made.head["fh"]})
    refused = await end.call(
        {
            "op": "rename",
            "from": "/notes/new.txt",
            "to": "/notes/plan.txt",
            "noreplace": True,
        }
    )
    assert refused.head["errno"] == "EEXIST"
    await end.call(
        {"op": "rename", "from": "/notes/new.txt", "to": "/notes/plan.txt"}
    )
    assert await ws.vfs.read("/notes/plan.txt") == b""
    await end.end(serving)


@pytest.mark.asyncio
async def test_a_link_points_where_it_was_made_to():
    ws, server, end, serving = await served()
    made = await end.call(
        {"op": "symlink", "path": "/notes/link", "target": "plan.txt"}
    )
    assert made.head["a"]["m"] & 0o170000 == 0o120000
    read = await end.call({"op": "readlink", "path": "/notes/link"})
    assert read.head["target"] == "plan.txt"
    whole = await end.call({"op": "readall", "path": "/notes/link"})
    assert whole.body == b"plan"
    await end.end(serving)


@pytest.mark.asyncio
async def test_a_failure_is_named_by_its_errno():
    ws, server, end, serving = await served()
    missing = await end.call({"op": "getattr", "path": "/notes/missing"})
    assert missing.head["errno"] == "ENOENT"
    await end.end(serving)


@pytest.mark.asyncio
async def test_an_op_that_is_not_a_name_is_refused_and_the_next_is_answered():
    ws, server, end, serving = await served()
    refused = await asyncio.wait_for(end.call({"op": []}), 5)
    assert "errno" in refused.head
    plan = await end.call({"op": "getattr", "path": "/notes/plan.txt"})
    assert "errno" not in plan.head
    await end.end(serving)


@pytest.mark.asyncio
async def test_a_handle_that_is_not_a_number_is_refused_and_the_next_answered():
    ws, server, end, serving = await served()
    for bad in (float("nan"), float("inf"), 10**400):
        refused = await asyncio.wait_for(
            end.call({"op": "read", "fh": bad, "offset": 0, "size": 4}), 5
        )
        assert "errno" in refused.head
    end.send({"hid": float("nan")})
    plan = await end.call({"op": "getattr", "path": "/notes/plan.txt"})
    assert "errno" not in plan.head
    await end.end(serving)


@pytest.mark.asyncio
async def test_a_link_that_leads_back_to_itself_lists_and_is_asked_of():
    ws, server, end, serving = await served()
    made = await end.call(
        {"op": "symlink", "path": "/notes/loop", "target": "loop"}
    )
    assert "errno" not in made.head
    listed = await end.call({"op": "list", "path": "/notes"})
    assert dict(listed.head["e"])["loop"].get("x") is True
    await end.end(serving)


@pytest.mark.asyncio
async def test_attributes_are_marked_as_the_served_session_sees_them():
    ws = Workspace(
        {"/notes": RAMVFS()},
        mode=MountMode.WRITE,
        profiles={
            "hidden": {"paths": {"hide": ["/notes/plan.txt"]}},
            "open": {},
        },
        profile="hidden",
    )
    agent = await ws.session("agent", profile="open")
    await agent.vfs.write("/notes/plan.txt", b"plan")
    await agent.vfs.setxattr("/notes/plan.txt", "user.k", b"v")
    server = FsprotoServer(
        ws.vfs,
        ws.get_session("agent"),
        None,
        ServedPrefix("/notes", "dev", None),
    )
    end = Client()
    serving = asyncio.create_task(server.serve(end.reader, end))
    plan = await end.call({"op": "getattr", "path": "/notes/plan.txt"})
    assert plan.head["a"].get("x") is True
    await end.end(serving)


@pytest.mark.asyncio
async def test_a_server_stopped_while_a_read_is_out_runs_nothing_after_it():
    vfs = SlowStat()
    ws, server, end, serving = await served(vfs=vfs)
    await ws.vfs.write("/notes/slow.txt", b"slow")
    vfs.go.clear()
    end.send({"op": "getattr", "path": "/notes/slow.txt", "id": 101})
    end.send({"op": "mkdir", "path": "/notes/made", "mode": 0o755, "id": 102})
    end.reader.feed_eof()
    for _ in range(20):
        await asyncio.sleep(0)
    serving.cancel()
    with pytest.raises(asyncio.CancelledError):
        await serving
    vfs.go.set()
    for _ in range(20):
        await asyncio.sleep(0)
    with pytest.raises(FileNotFoundError):
        await ws.vfs.stat("/notes/made")
    end._task.cancel()


@pytest.mark.asyncio
async def test_setattr_truncates_and_answers_the_new_size():
    ws, server, end, serving = await served()
    done = await end.call(
        {"op": "setattr", "path": "/notes/plan.txt", "size": 2}
    )
    assert done.head["a"]["s"] == 2
    await end.end(serving)


@pytest.mark.asyncio
async def test_no_request_reads_ahead_of_the_program():
    ws, server, end, serving = await served()
    fetched = await end.call({"op": "fetchdir", "path": "/notes"})
    assert "errno" in fetched.head
    assert fetched.body == b""
    await end.end(serving)


class Watch:
    """Whether a policy judges the session's file calls, as a test sets
    it."""

    def __init__(self) -> None:
        self.on = False
        self.asked: list[str] = []

    async def __call__(self, session_id: str) -> bool:
        self.asked.append(session_id)
        return self.on


async def watched(watch: Watch, vfs: type[RAMVFS] = RAMVFS):
    ws = Workspace({"/notes": vfs()}, mode=MountMode.WRITE)
    await ws.vfs.write("/notes/plan.txt", b"plan")
    await ws.session("agent")
    server = FsprotoServer(
        ws.vfs,
        ws.get_session("agent"),
        None,
        ServedPrefix("/notes", "dev", RecentChanges(ManualClock(0), 1), watch),
    )
    end = Client()
    serving = asyncio.create_task(server.serve(end.reader, end))
    return server, end, serving


@pytest.mark.asyncio
async def test_while_a_policy_judges_file_calls_nothing_is_kept():
    watch = Watch()
    watch.on = True
    server, end, serving = await watched(watch)
    stat = await end.call({"op": "getattr", "path": "/notes/plan.txt"})
    listed = await end.call({"op": "list", "path": "/notes"})
    whole = await end.call({"op": "readall", "path": "/notes/plan.txt"})
    assert [(r.head["k"], r.head["w"]) for r in (stat, listed, whole)] == [
        (False, True)
    ] * 3
    assert watch.asked == ["agent"] * 3
    await end.end(serving)


@pytest.mark.asyncio
async def test_while_a_policy_judges_file_calls_an_open_reads_nothing_with_it():
    watch = Watch()
    watch.on = True
    server, end, serving = await watched(watch)
    opened = await end.call(
        {"op": "open", "path": "/notes/plan.txt", "first": 100}
    )
    assert (opened.head.get("first"), opened.head["w"], opened.body) == (
        None,
        True,
        b"",
    )
    await end.end(serving)


@pytest.mark.asyncio
async def test_a_policy_that_comes_drops_all_the_client_kept_first():
    watch = Watch()
    server, end, serving = await watched(watch)
    stat = await end.call({"op": "getattr", "path": "/notes/plan.txt"})
    assert stat.head["k"] is True
    assert "w" not in stat.head
    watch.on = True
    barrier = asyncio.create_task(server.begin())
    await end.until(
        lambda: any(f.head.get("op") == "begin" for f in end.pushes)
    )
    assert end.pushes[0].head == {"push": "watch"}
    begin = next(f for f in end.pushes if f.head.get("op") == "begin")
    end.send({"hid": begin.head["hid"]})
    assert await barrier is True
    end.pushes.clear()
    again = asyncio.create_task(server.begin())
    await end.until(lambda: len(end.pushes) > 0)
    assert end.pushes[0].head.get("op") == "begin"
    end.send({"hid": end.pushes[0].head["hid"]})
    assert await again is True
    await end.end(serving)


class Reads(Policy):
    async def pre_vfs(self, ctx: VfsContext) -> Action | None:
        return None


@pytest.mark.asyncio
async def test_a_workspace_says_whether_a_policy_judges_file_calls():
    plain = Workspace({"/notes": RAMVFS()}, mode=MountMode.WRITE)
    judged = Workspace(
        {"/notes": RAMVFS()}, mode=MountMode.WRITE, policies=[Reads()]
    )
    assert await plain._watched("") is False
    assert await judged._watched("") is True


@pytest.mark.asyncio
async def test_another_s_change_is_pushed_and_a_barrier_waits_for_the_client():
    changes = RecentChanges(ManualClock(0), 1)
    ws, server, end, serving = await served(changes)
    await end.call({"op": "hello", "proto": FSPROTO_VERSION})
    token = SERVED_BY.set("dev")
    try:
        changes.note("/notes/own.txt")
    finally:
        SERVED_BY.reset(token)
    changes.note("/notes/plan.txt")
    changes.note("/elsewhere/x")
    barrier = asyncio.create_task(server.begin())
    await end.until(
        lambda: any(f.head.get("op") == "begin" for f in end.pushes)
    )
    assert end.pushes[0].head == {
        "push": "inval",
        "paths": ["/notes/plan.txt"],
    }
    assert not barrier.done()
    begin = next(f for f in end.pushes if f.head.get("op") == "begin")
    end.send({"hid": begin.head["hid"]})
    assert await barrier is True
    await end.end(serving)


@pytest.mark.asyncio
async def test_a_change_to_a_name_the_session_hides_is_never_pushed():
    changes = RecentChanges(ManualClock(0), 1)
    ws = Workspace(
        {"/notes": RAMVFS()},
        mode=MountMode.WRITE,
        profiles={"hidden": {"paths": {"hide": ["/notes/secret.txt"]}}},
    )
    await ws.session("agent", profile="hidden")
    server = FsprotoServer(
        ws.vfs,
        ws.get_session("agent"),
        None,
        ServedPrefix("/notes", "dev", changes),
    )
    end = Client()
    serving = asyncio.create_task(server.serve(end.reader, end))
    await end.call({"op": "hello", "proto": FSPROTO_VERSION})
    changes.note("/notes/secret.txt")
    changes.note("/notes/plan.txt")
    barrier = asyncio.create_task(server.begin())
    await end.until(
        lambda: any(f.head.get("op") == "begin" for f in end.pushes)
    )
    assert end.pushes[0].head == {
        "push": "inval",
        "paths": ["/notes/plan.txt"],
    }
    begin = next(f for f in end.pushes if f.head.get("op") == "begin")
    end.send({"hid": begin.head["hid"]})
    assert await barrier is True
    await end.end(serving)


class SharedRAM(RAMVFS):
    sole_writer = False


@pytest.mark.asyncio
async def test_a_folder_another_mount_serves_carries_its_own_cache_choice():
    ws = Workspace(
        {"/notes": RAMVFS(), "/notes/shared": SharedRAM()},
        mode=MountMode.WRITE,
    )
    await ws.session("agent")
    server = FsprotoServer(
        ws.vfs,
        ws.get_session("agent"),
        None,
        ServedPrefix("/notes", "dev", None),
    )
    end = Client()
    serving = asyncio.create_task(server.serve(end.reader, end))
    await ws.vfs.write("/notes/plan.txt", b"plan")
    listed = await end.call({"op": "list", "path": "/notes"})
    rows = {name: a for name, a in listed.head["e"]}
    assert listed.head["k"] is True
    assert rows["shared"]["k"] is False
    assert "k" not in rows["plan.txt"]
    await end.end(serving)


@pytest.mark.asyncio
async def test_a_request_outside_the_served_prefix_is_refused():
    ws, server, end, serving = await served()
    outside = await end.call({"op": "getattr", "path": "/elsewhere"})
    assert outside.head["errno"] == "EACCES"
    moved = await end.call(
        {"op": "rename", "from": "/notes/plan.txt", "to": "/elsewhere"}
    )
    assert moved.head["errno"] == "EACCES"
    await end.end(serving)


@pytest.mark.asyncio
async def test_a_barrier_the_pipe_ends_under_is_refused():
    ws, server, end, serving = await served(RecentChanges(ManualClock(0), 1))
    await end.call({"op": "hello", "proto": FSPROTO_VERSION})
    barrier = asyncio.create_task(server.begin())
    await end.until(
        lambda: any(f.head.get("op") == "begin" for f in end.pushes)
    )
    await end.end(serving)
    assert await barrier is False


@pytest.mark.asyncio
async def test_a_barrier_the_client_never_answers_is_refused(monkeypatch):
    monkeypatch.setattr("mirage.mount.fsproto.BEGIN_WAIT_SECONDS", 0.01)
    ws, server, end, serving = await served(RecentChanges(ManualClock(0), 1))
    await end.call({"op": "hello", "proto": FSPROTO_VERSION})
    assert await server.begin() is False
    await end.end(serving)


def test_a_reply_past_the_frame_limit_is_refused():
    def head(frame: bytes) -> dict:
        (length,) = struct.unpack(">I", frame[4:8])
        return json.loads(frame[8 : 8 + length])

    small = {"id": 1, "e": [], "k": True}
    assert head(bounded(small, b"", 64)) == small
    big = {"id": 2, "e": [["x" * 80, {}]], "k": True}
    assert head(bounded(big, b"", 64)) == {"id": 2, "errno": "EFBIG"}


@pytest.mark.asyncio
async def test_a_handle_stats_truncates_and_flushes_the_file_it_is_open_on():
    ws, server, end, serving = await served()
    opened = await end.call(
        {"op": "open", "path": "/notes/plan.txt", "write": True}
    )
    fh = opened.head["fh"]
    await end.call({"op": "write", "fh": fh, "offset": 4}, b"!")
    seen = await end.call(
        {"op": "getattr", "path": "/notes/plan.txt", "fh": fh}
    )
    assert seen.head["a"]["s"] == 5
    flushed = await end.call({"op": "flush", "fh": fh})
    assert "errno" not in flushed.head
    assert await ws.vfs.read("/notes/plan.txt") == b"plan!"
    await end.call({"op": "unlink", "path": "/notes/plan.txt"})
    await ws.vfs.write("/notes/plan.txt", b"fresh")
    cut = await end.call(
        {"op": "setattr", "path": "/notes/plan.txt", "fh": fh, "size": 2}
    )
    assert cut.head["a"]["s"] == 2
    await end.call({"op": "release", "fh": fh})
    assert await ws.vfs.read("/notes/plan.txt") == b"fresh"
    await end.end(serving)


@pytest.mark.asyncio
async def test_a_policy_that_comes_drops_answers_held_for_a_second_too():
    watch = Watch()
    server, end, serving = await watched(watch, SharedRAM)
    stat = await end.call({"op": "getattr", "path": "/notes/plan.txt"})
    assert stat.head["k"] is False
    watch.on = True
    barrier = asyncio.create_task(server.begin())
    await end.until(
        lambda: any(f.head.get("op") == "begin" for f in end.pushes)
    )
    assert end.pushes[0].head == {"push": "watch"}
    end.send({"hid": end.pushes[-1].head["hid"]})
    assert await barrier is True
    await end.end(serving)


@pytest.mark.asyncio
async def test_what_the_client_asked_is_told_once_with_the_barrier_s_trip():
    changes = RecentChanges(ManualClock(0), 1)
    ws, server, end, serving = await served(changes)
    assert server.asked() is None
    await end.call({"op": "hello", "proto": FSPROTO_VERSION})
    await end.call({"op": "getattr", "path": "/notes/plan.txt"})
    await end.call({"op": "getattr", "path": "/notes/none.txt"})
    said = server.asked()
    assert re.fullmatch(
        r"asked 3 in \d+\.\d{3} s \((getattr 2|hello 1) in \d+\.\d{3} s, "
        r"(getattr 2|hello 1) in \d+\.\d{3} s\)",
        said,
    )
    assert server.asked() is None
    barrier = asyncio.create_task(server.begin())
    await end.until(
        lambda: any(f.head.get("op") == "begin" for f in end.pushes)
    )
    end.send({"hid": end.pushes[-1].head["hid"]})
    assert await barrier is True
    await end.call({"op": "list", "path": "/notes"})
    assert re.fullmatch(
        r"asked 1 in \d+\.\d{3} s \(list 1 in \d+\.\d{3} s\), "
        r"a trip \d+\.\d{3} s",
        server.asked(),
    )
    await end.end(serving)


async def served_never(tmp_path, run=None, mode=MountMode.WRITE):
    """A ``sync: never`` mount at ``/notes`` in ``mode`` served to machine
    ``dev``, whose client keeps an upper layer; ``run`` runs each
    request."""
    vfs = SqlVFS(path=str(tmp_path / "notes.db"))
    await vfs.write(PathSpec.from_str_path("/plan.txt"), b"plan")
    ws = Workspace(
        {"/notes": Mount(vfs, sync="never", mode=mode)}, mode=MountMode.WRITE
    )
    await ws.session("agent")
    changes = ws._machine_changes("/notes")
    assert changes is not None
    server = FsprotoServer(
        ws.vfs,
        ws.get_session("agent"),
        run,
        ServedPrefix(
            "/notes",
            "dev",
            None,
            upper=UpperServe("/root/.mirage/upper/notes", changes),
        ),
    )
    end = Client()
    serving = asyncio.create_task(server.serve(end.reader, end))
    return ws, server, end, serving


def _in_own_task(work):
    """Answer ``work`` in a task of its own, with a fresh context."""
    return asyncio.create_task(work, context=contextvars.Context())


async def _hello_bind(end: Client, nonempty: bool = False) -> int:
    hello = await end.call(
        {"op": "hello", "proto": FSPROTO_VERSION, "caps": ["upper"]}
    )
    assert hello.head["upper"] == {"dir": "/root/.mirage/upper/notes"}
    bound = await end.call(
        {"op": "bind", "incarnation": "layer-1", "nonempty": nonempty}
    )
    return bound.head["epoch"]


@pytest.mark.asyncio
async def test_a_never_prefix_is_refused_to_a_client_that_keeps_no_upper(
    tmp_path,
):
    ws, server, end, serving = await served_never(tmp_path)
    hello = await end.call({"op": "hello", "proto": FSPROTO_VERSION})
    assert hello.head["errno"] == "ENOTSUP"
    await end.end(serving)
    await ws.close()


@pytest.mark.asyncio
async def test_a_never_prefix_takes_no_change_through_the_host(tmp_path):
    ws, server, end, serving = await served_never(tmp_path)
    await _hello_bind(end)
    for head in (
        {"op": "mkdir", "path": "/notes/d", "mode": 0o755},
        {"op": "unlink", "path": "/notes/plan.txt"},
        {"op": "create", "path": "/notes/new.txt", "mode": 0o644},
        {"op": "open", "path": "/notes/plan.txt", "write": True},
        {"op": "open", "path": "/notes/plan.txt", "truncate": True},
    ):
        refused = await end.call(head)
        assert refused.head["errno"] == "EROFS", head
    opened = await end.call({"op": "open", "path": "/notes/plan.txt"})
    assert "fh" in opened.head
    assert await ws.vfs.read("/notes/plan.txt") == b"plan"
    await end.end(serving)
    await ws.close()


@pytest.mark.asyncio
async def test_a_path_the_machine_changed_refuses_the_host_but_not_its_client(
    tmp_path,
):
    ws, server, end, serving = await served_never(tmp_path, _in_own_task)
    await ws.vfs.write("/notes/other.txt", b"other")
    epoch = await _hello_bind(end)
    marked = await end.call(
        {"op": "dirty", "epoch": epoch, "paths": ["/notes/plan.txt"]}
    )
    assert marked.head["covered"] == ["/notes/plan.txt"]
    for touch in (
        ws.vfs.read("/notes/plan.txt"),
        ws.vfs.write("/notes/plan.txt", b"host"),
        ws.vfs.readdir("/notes"),
    ):
        with pytest.raises(DirtyOnMachineError) as refused:
            await touch
        assert refused.value.machine == "dev"
    assert await ws.vfs.read("/notes/other.txt") == b"other"
    copied = await end.call({"op": "readall", "path": "/notes/plan.txt"})
    assert copied.body == b"plan"
    stale = await end.call(
        {"op": "dirty", "epoch": epoch + 1, "paths": ["/notes/other.txt"]}
    )
    assert stale.head["errno"] == "ESTALE"
    await end.end(serving)
    await ws.close()


@pytest.mark.asyncio
async def test_a_read_only_never_prefix_lets_its_machine_change_nothing(
    tmp_path,
):
    ws, server, end, serving = await served_never(
        tmp_path, mode=MountMode.READ
    )
    epoch = await _hello_bind(end)
    refused = await end.call(
        {"op": "dirty", "epoch": epoch, "paths": ["/notes/new.txt"]}
    )
    assert refused.head["errno"] == "EROFS"
    changes = ws._machine_changes("/notes")
    assert changes.holder("/notes/new.txt") is None
    bound = await end.call(
        {"op": "bind", "incarnation": "layer-2", "nonempty": True}
    )
    assert bound.head["covered"] == []
    assert changes.holder("/notes/new.txt") == "dev"
    await end.end(serving)
    await ws.close()


@pytest.mark.asyncio
async def test_a_never_prefix_made_read_only_takes_no_new_marker(tmp_path):
    ws, server, end, serving = await served_never(tmp_path)
    epoch = await _hello_bind(end)
    ws.set_mount_mode("/notes", MountMode.READ)
    refused = await end.call(
        {"op": "dirty", "epoch": epoch, "paths": ["/notes/new.txt"]}
    )
    assert refused.head["errno"] == "EROFS"
    await end.end(serving)
    await ws.close()


@pytest.mark.asyncio
async def test_no_marker_stands_over_a_region_the_session_may_only_read(
    tmp_path,
):
    ws, server, end, serving = await served_never(tmp_path)
    ws.get_session("agent").visibility = Visibility(
        shown=ShownPaths(
            entries=(
                ShowEntry("/notes", MountMode.WRITE),
                ShowEntry("/notes/d/locked", MountMode.READ),
            )
        )
    )
    epoch = await _hello_bind(end)
    for path, errno_ in (
        ("/notes/d", "EROFS"),
        ("/notes/d/locked/x", "EROFS"),
        ("/notes/d/free", None),
    ):
        marked = await end.call(
            {"op": "dirty", "epoch": epoch, "paths": [path]}
        )
        assert marked.head.get("errno") == errno_, path
    await end.end(serving)
    await ws.close()


@pytest.mark.asyncio
async def test_no_marker_stands_over_a_path_the_session_cannot_see(tmp_path):
    ws, server, end, serving = await served_never(tmp_path)
    ws.get_session("agent").visibility = Visibility(
        paths=HiddenPaths(paths=("/notes/d/secret.txt",))
    )
    epoch = await _hello_bind(end)
    for path, errno_ in (
        ("/notes/d/secret.txt", "EROFS"),
        ("/notes/d", "EROFS"),
        ("/notes/d/free", None),
    ):
        marked = await end.call(
            {"op": "dirty", "epoch": epoch, "paths": [path]}
        )
        assert marked.head.get("errno") == errno_, path
    await end.end(serving)
    await ws.close()


@pytest.mark.asyncio
async def test_a_marker_stands_in_a_subtree_a_show_reopens(tmp_path):
    ws, server, end, serving = await served_never(tmp_path)
    ws.get_session("agent").visibility = Visibility(
        paths=HiddenPaths(paths=("/notes/private",)),
        shown=ShownPaths(
            entries=(ShowEntry("/notes/private/public", MountMode.WRITE),)
        ),
    )
    epoch = await _hello_bind(end)
    for path, errno_ in (
        ("/notes/private/public/f.txt", None),
        ("/notes/private/public", None),
        ("/notes/private/other.txt", "EROFS"),
        ("/notes/private", "EROFS"),
    ):
        marked = await end.call(
            {"op": "dirty", "epoch": epoch, "paths": [path]}
        )
        assert marked.head.get("errno") == errno_, path
    await end.end(serving)
    await ws.close()


@pytest.mark.asyncio
async def test_a_layer_the_host_never_heard_of_counts_as_changed_at_its_root(
    tmp_path,
):
    ws, server, end, serving = await served_never(tmp_path)
    epoch = await _hello_bind(end, nonempty=True)
    again = await end.call(
        {"op": "bind", "incarnation": "layer-1", "nonempty": True}
    )
    assert (again.head["epoch"], again.head["covered"]) == (
        epoch + 1,
        ["/notes"],
    )
    with pytest.raises(DirtyOnMachineError):
        await ws.vfs.read("/notes/plan.txt")
    await end.end(serving)
    await ws.close()


@pytest.mark.asyncio
async def test_a_read_of_the_upper_layer_shares_the_hid_space_with_barriers(
    tmp_path,
):
    ws, server, end, serving = await served_never(tmp_path)
    await _hello_bind(end)
    read = asyncio.create_task(server.read_upper("stat", "/notes/plan.txt"))
    barrier = asyncio.create_task(server.begin())
    await end.until(lambda: len(end.pushes) >= 2)
    asked = {f.head["op"]: f.head for f in end.pushes}
    assert asked["read_upper"]["hid"] != asked["begin"]["hid"]
    assert asked["read_upper"]["path"] == "/notes/plan.txt"
    end.send({"hid": asked["begin"]["hid"]})
    end.send({"hid": asked["read_upper"]["hid"], "state": "upper", "a": {}})
    assert await barrier is True
    assert (await read).head["state"] == "upper"
    for reply, code in (({"errno": "ENOENT"}, errno.ENOENT), ({}, errno.EIO)):
        task = asyncio.create_task(server.read_upper("stat", "/notes/x"))
        await end.until(lambda: len(end.pushes) >= 3)
        end.send({"hid": end.pushes.pop().head["hid"], **reply})
        with pytest.raises(OSError) as failed:
            await task
        assert failed.value.errno == code
    await end.end(serving)
    await ws.close()
