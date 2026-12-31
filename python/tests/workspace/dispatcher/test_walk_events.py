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
from unittest.mock import AsyncMock

import pytest

from mirage.context import Caller, reset_caller, set_current_session
from mirage.runtime.types import DispatchFn
from mirage.types import (
    Effect,
    FileStat,
    HiddenPaths,
    MountMode,
    PathSpec,
    Visibility,
)
from mirage.vfs.call import vfs_call
from mirage.vfs.ram import RAMVFS
from mirage.workspace import Workspace
from mirage.workspace.dispatcher import path_walk
from mirage.workspace.dispatcher.call import walk_stat
from mirage.workspace.mount.mount import MountEntry
from mirage.workspace.session import SessionState
from tests.fixtures.dispatched_ops import by_command, path_of


class _RefusingGate:
    """An EntryGate that refuses one path and remembers what it was asked."""

    scoped = True
    granted = ()
    judged: frozenset[str] = frozenset()

    def __init__(self, refused: str) -> None:
        self.refused = refused
        self.asked: list[str] = []

    def check(self, virtual: str) -> None:
        self.asked.append(virtual)
        if virtual == self.refused:
            raise PermissionError(errno.EACCES, "sealed", virtual)


async def _linked_ws() -> Workspace:
    ws = Workspace(
        {"/data/": (RAMVFS(), MountMode.WRITE)}, mode=MountMode.WRITE
    )
    await ws.shell(
        "mkdir -p /data/real && echo s > /data/real/secret && "
        "ln -s /data/real /data/alias && ln -s /data/real/secret /data/flink"
    )
    return ws


async def _text(ws: Workspace, virtual: str) -> bytes:
    data, _ = await ws.dispatch("read", path_of(virtual))
    return data


@pytest.mark.asyncio
async def test_a_commands_own_op_is_judged_on_every_path_it_reaches():
    # Each spelling once, in the order the dispatcher meets it: as handed in,
    # walked, then followed. A refused op leaves the bytes alone; one the
    # command did not make is the dispatcher's alone.
    ws = await _linked_ws()
    await ws.shell(
        "echo new > /data/real/other && echo o > /data/other && "
        "ln -s /data/other /data/real/flink2"
    )
    try:
        gate = _RefusingGate("/data/real/secret")
        for op, virtual, kwargs in (
            ("unlink", "/data/alias/secret", {}),
            (
                "rename",
                "/data/real/other",
                {"dst": path_of("/data/alias/secret")},
            ),
            ("read", "/data/flink", {}),
            (
                "write",
                "/data/alias/secret",
                {"data": b"x\n", "nofollow": True},
            ),
        ):
            with pytest.raises(PermissionError):
                await ws.dispatch(
                    op, path_of(virtual), caller=by_command(gate), **kwargs
                )
        assert gate.asked == [
            "/data/alias/secret",
            "/data/real/secret",
            "/data/real/other",
            "/data/alias/secret",
            "/data/real/secret",
            "/data/flink",
            "/data/real/secret",
            "/data/alias/secret",
            "/data/real/secret",
        ]
        assert await _text(ws, "/data/real/secret") == b"s\n"
        assert await _text(ws, "/data/real/other") == b"new\n"
        walked = _RefusingGate("/data/real/flink2")
        with pytest.raises(PermissionError):
            await ws.dispatch(
                "read",
                path_of("/data/alias/flink2"),
                caller=by_command(walked),
            )
        assert walked.asked == ["/data/alias/flink2", "/data/real/flink2"]
        await ws.dispatch("unlink", path_of("/data/alias/secret"))
        with pytest.raises(FileNotFoundError):
            await _text(ws, "/data/real/secret")
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_commands_copy_is_judged_where_its_destination_link_leads():
    # A copy writes through a link at its destination, so the gate judges
    # the file the link names, not only the link's own spelling.
    ws = await _linked_ws()
    await ws.shell("echo c > /data/source")
    try:
        gate = _RefusingGate("/data/real/secret")
        with pytest.raises(PermissionError):
            await ws.dispatch(
                "copy",
                path_of("/data/source"),
                caller=by_command(gate),
                dst=path_of("/data/flink"),
            )
        assert gate.asked[-1] == "/data/real/secret"
        assert await _text(ws, "/data/real/secret") == b"s\n"
    finally:
        await ws.close()


class _PairRAM(RAMVFS):
    """A RAM VFS with a function of two other path arguments."""

    @vfs_call(effect=Effect.READ)
    async def pair(
        self, path: PathSpec, first: PathSpec, second: PathSpec
    ) -> list[str]:
        return [path.virtual, first.virtual, second.virtual]


@pytest.mark.asyncio
async def test_an_argument_is_judged_when_a_link_moves_under_a_probe(
    monkeypatch,
):
    # The second argument's dots are probed after the first argument is
    # judged; a link the first was walked through goes during that probe,
    # and the second argument is still judged once its walk is done.
    ws = Workspace(
        {"/data/": (_PairRAM(), MountMode.WRITE)}, mode=MountMode.WRITE
    )
    await ws.shell(
        "mkdir -p /data/real /data/d && echo s > /data/real/secret && "
        "echo f > /data/f && ln -s /data/real /data/alias"
    )

    async def moving(
        dispatch: DispatchFn,
        caller: Caller,
        path: PathSpec,
        fresh: bool = False,
    ) -> FileStat:
        await ws.namespace.unlink("/data/alias")
        return await walk_stat(dispatch, caller, path, fresh)

    monkeypatch.setattr(path_walk, "walk_stat", moving)
    second = replace(
        path_of("/data/f"), raw_path="d/../f", dotted="/data/d/../f"
    )
    gate = _RefusingGate("/data/f")
    try:
        with pytest.raises(PermissionError):
            await ws.dispatch(
                "pair",
                path_of("/data/real"),
                caller=by_command(gate),
                first=path_of("/data/alias/secret"),
                second=second,
            )
        assert gate.asked[-1] == "/data/f"
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_dot_walk_asks_again_where_a_link_moves_under_a_probe(
    monkeypatch,
):
    # The link in front of the first dot leads elsewhere once its probe is
    # answered. That answer proves only the directory it was asked of, so
    # the walk asks where the link now leads and finds it missing; taken
    # as proof of the new target it let the op reach the file beside it.
    ws = Workspace(
        {"/data/": (RAMVFS(), MountMode.WRITE)}, mode=MountMode.WRITE
    )
    await ws.shell(
        "mkdir -p /data/a/good /data/b/x && echo f > /data/b/f && "
        "ln -s /data/a/good /data/l"
    )
    asked: list[str] = []

    async def moving(
        dispatch: DispatchFn,
        caller: Caller,
        path: PathSpec,
        fresh: bool = False,
    ) -> FileStat:
        asked.append(path.virtual)
        if len(asked) == 1:
            await ws.namespace.symlink("/data/l", "/data/b/missing", 0.0)
        return await walk_stat(dispatch, caller, path, fresh)

    monkeypatch.setattr(path_walk, "walk_stat", moving)
    dotted = replace(
        path_of("/data/f"), raw_path="l/../x/../f", dotted="/data/l/../x/../f"
    )
    try:
        with pytest.raises(FileNotFoundError):
            await ws.dispatch("stat", dotted)
        assert asked == ["/data/a/good", "/data/b/missing", "/data/b"]
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_commands_unlink_of_a_link_is_judged_on_the_link_entry():
    # The link table answers unlink of a link: a rule on the link name
    # holds before that answer, and one on the referent is never asked.
    ws = await _linked_ws()
    try:
        with pytest.raises(PermissionError):
            await ws.dispatch(
                "unlink",
                path_of("/data/flink"),
                caller=by_command(_RefusingGate("/data/flink")),
            )
        referent = _RefusingGate("/data/real/secret")
        await ws.dispatch(
            "unlink", path_of("/data/flink"), caller=by_command(referent)
        )
        assert referent.asked == ["/data/flink"]
        assert await _text(ws, "/data/real/secret") == b"s\n"
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_hidden_space_answers_a_commands_op_before_any_rule():
    # A write into hidden space, a link there, a hidden rename endpoint
    # and one behind a linked parent are missing, and the command's gate
    # is never asked.
    ws = await _linked_ws()
    await ws.shell(
        "mkdir -p /data/hid && echo h > /data/hid/h && "
        "ln -s /data/hid /data/halias && ln -s /data/hid/h /data/hlink"
    )
    token = set_current_session(
        SessionState(
            session_id="hider",
            visibility=Visibility(paths=HiddenPaths(paths=("/data/hid",))),
        )
    )
    try:
        gate = _RefusingGate("/data/real/secret")
        for op, virtual, kwargs in (
            ("write", "/data/hid/x", {"data": b"x\n"}),
            ("read", "/data/hlink", {}),
            ("rename", "/data/real/secret", {"dst": path_of("/data/hid/x")}),
            ("rename", "/data/hid/h", {"dst": path_of("/data/real/moved")}),
            (
                "rename",
                "/data/real/secret",
                {"dst": path_of("/data/halias/x")},
            ),
        ):
            with pytest.raises(FileNotFoundError):
                await ws.dispatch(
                    op, path_of(virtual), caller=by_command(gate), **kwargs
                )
        assert gate.asked == []
    finally:
        reset_caller(token)
        await ws.close()


@pytest.mark.asyncio
async def test_the_caller_never_reaches_the_op(monkeypatch):
    # The mount's op sees only its own arguments, whoever made the call.
    ws = await _linked_ws()
    seen: list[dict] = []
    real = MountEntry.call

    async def spy(self, op, *args, **kwargs):
        seen.append(dict(kwargs))
        return await real(self, op, *args, **kwargs)

    monkeypatch.setattr(MountEntry, "call", spy)
    try:
        gate = _RefusingGate("/nothing")
        await ws.dispatch(
            "read", path_of("/data/real/secret"), caller=by_command(gate)
        )
        assert seen and all("caller" not in kw for kw in seen)
        assert gate.asked == ["/data/real/secret"]
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_path_admission_checks_aliases_without_backend_io(monkeypatch):
    ram = RAMVFS()
    ws = Workspace({"/data": ram}, mode=MountMode.WRITE)
    try:
        await ws.shell("mkdir /data/real; ln -s /data/real /data/alias")
        call = AsyncMock(side_effect=AssertionError("unexpected backend call"))
        monkeypatch.setattr(MountEntry, "call", call)
        with pytest.raises(PermissionError):
            await ws.dispatch(
                "stat",
                path_of("/data/alias/new"),
                caller=by_command(_RefusingGate("/data/alias/new")),
                admit_only=True,
            )
        gate = _RefusingGate("/unrelated")
        result, _ = await ws.dispatch(
            "stat",
            path_of("/data/alias/new"),
            caller=by_command(gate),
            admit_only=True,
        )
        assert result is None
        assert gate.asked == ["/data/alias/new", "/data/real/new"]
        call.assert_not_awaited()
    finally:
        await ws.close()
