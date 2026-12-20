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
import contextlib
import inspect
import io
import itertools
import logging
import re
import subprocess
import sys
import threading
import uuid
from datetime import datetime, timezone
from typing import Any
from unittest.mock import AsyncMock

import pytest

from mirage.cache.file.config import CacheConfig
from mirage.cache.index import IndexConfig
from mirage.cache.index.config import LookupStatus
from mirage.commands.cli.builtin.gws import GWS
from mirage.commands.cli.functions import functions_cli
from mirage.context import reset_caller, set_current_session
from mirage.execution.job import JobState
from mirage.execution.line.types import Line, LineState
from mirage.execution.process.types import Process, ProcessState
from mirage.execution.ram import RAMExecutionStore
from mirage.execution.types import LineId, MachineName, MachinePid, ProcessId
from mirage.machine import MachineHandle
from mirage.policy.base import Policy
from mirage.policy.errors import PolicyDenied, PolicyError
from mirage.policy.match import Outcome
from mirage.policy.types import CommandContext, Scope
from mirage.runtime.python.monty import MontyRuntime
from mirage.types import (
    FileChangeKind,
    FileEvent,
    Limit,
    MountBackend,
    MountMode,
    PathSpec,
)
from mirage.utils.abort import MirageAbortError
from mirage.utils.clock import ManualClock
from mirage.utils.ids import SeededIdSource, SystemIdSource
from mirage.vfs.gdrive.config import GoogleDriveConfig
from mirage.vfs.gdrive.gdrive import GoogleDriveVFS
from mirage.vfs.ram import RAMVFS
from mirage.vfs.sql import SqlVFS
from mirage.workspace import Session, Workspace
from mirage.workspace.mount.namespace.ram import RAMNamespaceStore
from mirage.workspace.mount.spec import Mount
from mirage.workspace.shell_execution import ShellExecution
from mirage.workspace.snapshot import apply_state_dict, read_tar, to_state_dict
from mirage.workspace.store import RAMWorkspaceStateStore
from tests.fixtures.mcp_server import served_mcp
from tests.fixtures.mcp_stdio import LocalMachine, stdio_server

SEED_5_IDS = [
    "00000000-0000-709b-a78b-37e02557f3ef",
    "00000000-0000-709c-a45f-a2ddcbf27499",
    "00000000-0000-709d-8a25-2d58fd25f996",
    "00000000-0000-709e-b168-26af1c8ce177",
]

PROFILES = {"reviewer": {"paths": {"hide": ["/repo/secrets"]}}}

# The one argument a `Session` answers for itself: it *is* the session, so
# naming one per call would be a second, contradictory source.
BOUND = "session_id"

# Arguments the executor's nested evals thread through and no embedder
# types. Exempt because they are marked ``Internal.`` in the docstring,
# which ``test_every_exemption_says_it_is_internal`` pins: adding a name
# here means documenting it as internal, not editing a list.
INTERNAL = (
    "routing_decision",
    "handed",
    "sink",
    "call_stack",
    "line_handle",
    "job_table",
    "cli_call",
    "session",
)


def _seeded() -> Workspace:
    ws = Workspace(
        {"/repo/": RAMVFS()}, mode=MountMode.WRITE, profiles=PROFILES
    )
    return ws


@pytest.mark.asyncio
async def test_synced_profile_preflight_leaves_supplied_vfs_unchanged(
    tmp_path,
):
    vfs = SqlVFS(path=str(tmp_path / "repo.db"))
    walk_limit = vfs.walk_limit
    mount = Mount(
        vfs, sync="never", command_limits={"@all": Limit(walk_limit=17)}
    )
    try:
        with pytest.raises(
            ValueError, match="hide is incompatible with synced mount"
        ):
            Workspace({"/repo": mount}, profiles=PROFILES)
        assert vfs.walk_limit == walk_limit
    finally:
        await vfs.close()


@pytest.mark.asyncio
async def test_synced_mount_checks_effective_session_profile(tmp_path):
    vfs = SqlVFS(path=str(tmp_path / "repo.db"))
    ws = Workspace({"/repo": Mount(vfs, sync="never")}, profiles={"agent": {}})
    try:
        with pytest.raises(
            ValueError, match="hide is incompatible with synced mount"
        ):
            ws.create_session(
                "hidden", profile="agent", permissions=PROFILES["reviewer"]
            )
        with pytest.raises(
            ValueError, match="mode cap is incompatible with synced mount"
        ):
            ws.create_session("limited", mounts={"/repo/": "read"})
        session = ws.create_session(
            "valid", permissions={"paths": {"hide": ["/elsewhere"]}}
        )
        with pytest.raises(
            ValueError, match="hide is incompatible with synced mount"
        ):
            await ws.set_session_profile("valid", PROFILES["reviewer"])
        assert [entry.session_id for entry in ws.list_sessions()] == [
            ws.default_session_id,
            "valid",
        ]
        assert session.visibility.paths is not None
        assert session.visibility.paths.paths == ("/elsewhere",)
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_session_hydration_refuses_incompatible_sync_before_landing_records(
    tmp_path,
):
    store = RAMNamespaceStore()
    source = Workspace({"/repo": RAMVFS()}, session_store=store)
    try:
        source.create_session("guarded", profile=PROFILES["reviewer"])
        await source.flush_sessions()
        vfs = SqlVFS(path=str(tmp_path / "repo.db"))
        target = Workspace(
            {"/repo": Mount(vfs, sync="never")}, session_store=store
        )
        try:
            with pytest.raises(
                ValueError, match="hide is incompatible with synced mount"
            ):
                await target.ensure_sessions_loaded()
            assert [entry.session_id for entry in target.list_sessions()] == [
                target.default_session_id
            ]
        finally:
            await target.close()
    finally:
        await source.close()


@pytest.mark.asyncio
async def test_snapshot_sync_preflight_preserves_live_sessions_and_vfs(
    tmp_path,
):
    source = Workspace({"/repo": RAMVFS()})
    try:
        source.create_session("guarded", mounts={"/repo": "read"})
        saved = await to_state_dict(source)
    finally:
        await source.close()
    next(entry for entry in saved["mounts"] if entry["prefix"] == "/repo/")[
        "sync"
    ] = "never"

    vfs = SqlVFS(path=str(tmp_path / "repo.db"))
    mount = Mount(
        vfs, sync="never", command_limits={"@all": Limit(walk_limit=17)}
    )
    walk_limit = vfs.walk_limit
    try:
        with pytest.raises(
            ValueError, match="mode cap is incompatible with synced mount"
        ):
            await Workspace._from_state(saved, mounts={"/repo": mount})
        assert vfs.walk_limit == walk_limit
        target = Workspace({"/repo": mount})
        try:
            default_id = target.default_session_id
            with pytest.raises(
                ValueError, match="mode cap is incompatible with synced mount"
            ):
                await apply_state_dict(target, saved)
            assert [entry.session_id for entry in target.list_sessions()] == [
                default_id
            ]
        finally:
            await target.close()
    finally:
        await vfs.close()


async def _seed(ws: Workspace) -> None:
    await ws.shell(
        "mkdir -p /repo/secrets && echo hello > /repo/README.md"
        " && echo PRIVATE > /repo/secrets/key.pem"
    )


@pytest.mark.asyncio
async def test_a_handle_binds_both_entry_points_to_one_session():
    # One object per agent: the shell entry point and the dispatcher answer
    # under the same profile, so a hide the shell honors is a hide the
    # file tool honors too.
    ws = _seeded()
    try:
        await _seed(ws)
        reviewer = await ws.session("reviewer", profile="reviewer")
        assert isinstance(reviewer, Session)
        assert reviewer.session_id == "reviewer"
        assert reviewer.state is ws.get_session("reviewer")
        shown = await reviewer.shell("cat /repo/README.md")
        assert shown.stdout == b"hello\n"
        hidden = await reviewer.shell("cat /repo/secrets/key.pem")
        assert hidden.exit_code == 1
        assert await reviewer.vfs.read("/repo/README.md") == b"hello\n"
        assert (ws.vfs.records[-1].op, ws.vfs.records[-1].path) == (
            "read",
            "/repo/README.md",
        )
        with pytest.raises(FileNotFoundError):
            await reviewer.vfs.read("/repo/secrets/key.pem")
        assert await ws.vfs.read("/repo/secrets/key.pem") == b"PRIVATE\n"
        assert await reviewer.glob("/repo/*") == ["/repo/README.md"]
        assert await ws.glob("/repo/*") == ["/repo/README.md", "/repo/secrets"]
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_handle_adopts_an_existing_session_and_refuses_a_profile():
    ws = _seeded()
    try:
        first = await ws.session("reviewer", profile="reviewer")
        again = await ws.session("reviewer")
        assert again.state is first.state
        with pytest.raises(ValueError, match="exists"):
            await ws.session("reviewer", profile="reviewer")
        with pytest.raises(ValueError, match="exists"):
            await ws.session("reviewer", mounts={"/repo": "read"})
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_handle_adopts_a_persisted_session_before_creating_one():
    # A session store hydrates on first use, so a handle asked for
    # before any async entry point has run used to see an empty session
    # table, recreate a persisted session bare, and hand the next
    # flush a record that overwrote the stored profile. The entry point
    # hydrates first, so the stored session is adopted as is.
    store = RAMNamespaceStore()
    first = Workspace(
        {"/repo/": RAMVFS()},
        mode=MountMode.WRITE,
        profiles=PROFILES,
        session_store=store,
    )
    second = Workspace(
        {"/repo/": RAMVFS()},
        mode=MountMode.WRITE,
        profiles=PROFILES,
        session_store=store,
    )
    try:
        created = await first.session("reviewer", profile="reviewer")
        assert created.state.visibility.paths is not None
        await first.flush_sessions()
        adopted = await second.session("reviewer")
        assert adopted.state.visibility.paths is not None
        with pytest.raises(ValueError, match="exists"):
            await second.session("reviewer", profile="reviewer")
    finally:
        await first.close()
        await second.close()


@pytest.mark.asyncio
async def test_a_handle_forwards_per_call_options():
    ws = _seeded()
    try:
        await _seed(ws)
        reviewer = await ws.session("reviewer", profile="reviewer")
        forked = await reviewer.shell("pwd", cwd="/repo")
        assert forked.stdout == b"/repo\n"
        assert reviewer.state.cwd != "/repo"
        token = set_current_session(ws.get_session(ws.default_session_id))
        try:
            # A session already bound is kept by the dispatcher, so a
            # handle reached from inside the default session's own
            # command reads as that session, never wider.
            assert (
                await reviewer.vfs.read("/repo/secrets/key.pem")
                == b"PRIVATE\n"
            )
        finally:
            reset_caller(token)
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_tool_listeners_see_only_committed_changes():
    async with served_mcp() as server:
        ws = Workspace({})
        block = {
            "source": {"mcp": server.url},
            "config": {"auth": server.bearer_config()["auth"]},
        }
        changes = []

        def record():
            changes.append(sorted(ws.clis()))

        stop = ws.on_tools_changed(record)
        try:
            await ws.add_tools(
                {
                    "fruit": {**block, "interfaces": {"cli": "market"}},
                    "veg": {**block, "interfaces": {"cli": "stall"}},
                }
            )
            with pytest.raises(ValueError, match="already installed"):
                await ws.add_tools({"spare": block, "fruit": block})
            with pytest.raises(KeyError):
                await ws.unregister_cli("missing")
            await ws.remove_tool("fruit")
            await ws.unregister_mcp("veg")
            await ws.register_mcp("fruit", server.bearer_config())
            await ws.unregister_mcp("fruit")
            await ws.register_mcp("veg", server.bearer_config(), cli="shop")
            stop()
            stop()
            await ws.unregister_cli("shop")
        finally:
            await ws.close()
        assert changes == [
            ["market", "stall"],
            ["stall"],
            [],
            [],
            [],
            ["shop"],
        ]


@pytest.mark.asyncio
async def test_an_mcp_server_runs_on_the_machine_its_command_names(tmp_path):
    server = stdio_server(tmp_path)
    machine = LocalMachine()
    ws = Workspace({"/": RAMVFS()}, machines={"box": machine})
    try:
        await ws.add_tools(
            {
                "loud": {
                    "source": {"mcp": server},
                    "machine": "box",
                    "interfaces": {"cli": "loud"},
                }
            }
        )
        await ws.register_mcp("api", {**server, "machine": "box"}, cli="api")
        for head, text in (("loud", "hi"), ("api", "yo")):
            result = await ws.shell(f"{head} shout --text {text}")
            assert (await result.stdout_str(), result.exit_code) == (
                f"{text.upper()}\n",
                0,
            )
    finally:
        await ws.close()
    assert len(machine.commands) == machine.stopped == 4


# A server that answers ``initialize``, then touches the file its
# argument names at ``tools/list`` and never answers it.
MUTE_SERVER = """
import json, pathlib, sys
for line in sys.stdin:
    message = json.loads(line)
    if message.get("method") == "initialize":
        result = {
            "protocolVersion": message["params"]["protocolVersion"],
            "capabilities": {"tools": {}},
            "serverInfo": {"name": "mute", "version": "1"},
        }
        reply = {"jsonrpc": "2.0", "id": message["id"], "result": result}
        print(json.dumps(reply), flush=True)
    elif message.get("method") == "tools/list":
        pathlib.Path(sys.argv[1]).touch()
"""


# A close that comes while a registration still lists a server's tools
# cancels the listing, whose server stops before the machines close; the
# caller hears that the workspace closed.
@pytest.mark.asyncio
async def test_a_close_cancels_a_registration_still_listing(tmp_path):
    started = tmp_path / "started"
    machine = LocalMachine()
    ws = Workspace({"/": RAMVFS()}, machines={"box": machine})
    mute = {
        "command": sys.executable,
        "args": ["-c", MUTE_SERVER, str(started)],
        "machine": "box",
    }
    registering = asyncio.create_task(ws.register_mcp("mute", mute))
    async with asyncio.timeout(10):
        while not started.exists():
            await asyncio.sleep(0.01)
    await ws.close()
    assert (len(machine.commands), machine.stopped) == (1, 1)
    with pytest.raises(RuntimeError, match="^Workspace is closed$"):
        await registering


class Stalled(Policy):
    def __init__(self) -> None:
        self.asked = asyncio.Event()

    async def pre_command(self, ctx: CommandContext) -> None:
        self.asked.set()
        await asyncio.Event().wait()


# A judgment of a server's command still deciding when the workspace
# closes is given up, and nothing starts.
@pytest.mark.asyncio
async def test_a_close_gives_up_a_server_judgment_still_deciding():
    machine = LocalMachine()
    stalled = Stalled()
    ws = Workspace(
        {"/": RAMVFS()}, machines={"box": machine}, policies=[stalled]
    )
    server = {"command": "npx", "args": ["-y", "srv"]}
    adding = asyncio.create_task(
        ws.add_tools({"srv": {"source": {"mcp": server}, "machine": "box"}})
    )
    async with asyncio.timeout(10):
        await stalled.asked.wait()
    await ws.close()
    with pytest.raises(RuntimeError, match="^Workspace is closed$"):
        await adding
    assert machine.commands == []


# A registration a caller started on a loop of its own is cancelled and
# waited for on that loop, so its server too stops before close returns.
@pytest.mark.asyncio
async def test_a_close_cancels_a_registration_on_another_loop(tmp_path):
    started = tmp_path / "started"
    machine = LocalMachine()
    ws = Workspace({"/": RAMVFS()}, machines={"box": machine})
    mute = {
        "command": sys.executable,
        "args": ["-c", MUTE_SERVER, str(started)],
        "machine": "box",
    }
    other = asyncio.new_event_loop()
    thread = threading.Thread(target=other.run_forever)
    thread.start()
    try:
        registering = asyncio.run_coroutine_threadsafe(
            ws.register_mcp("mute", mute), other
        )
        async with asyncio.timeout(10):
            while not started.exists():
                await asyncio.sleep(0.01)
        await ws.close()
        assert (len(machine.commands), machine.stopped) == (1, 1)
        with pytest.raises(RuntimeError, match="^Workspace is closed$"):
            await asyncio.wrap_future(registering)
    finally:
        other.call_soon_threadsafe(other.stop)
        thread.join()
        other.close()


# An MCP server's command meets the policy a typed line meets: one the
# default profile refuses fails the registration before anything starts.
@pytest.mark.asyncio
async def test_a_server_command_the_policy_refuses_never_starts():
    machine = LocalMachine()
    ws = Workspace(
        {"/": RAMVFS()},
        machines={"box": machine},
        profiles={"locked": {"commands": {"npx": "deny"}}},
        profile="locked",
    )
    server = {"command": "npx", "args": ["-y", "srv"]}
    try:
        with pytest.raises(PolicyDenied) as refused:
            await ws.add_tools(
                {"srv": {"source": {"mcp": server}, "machine": "box"}}
            )
        assert str(refused.value) == (
            "tools.srv: policy denied: npx is not allowed"
        )
        assert refused.value.decision is not None
        assert refused.value.decision.reason == "npx is not allowed"
        with pytest.raises(
            PolicyDenied, match="^api: policy denied: npx is not allowed$"
        ):
            await ws.register_mcp("api", {**server, "machine": "box"})
    finally:
        await ws.close()
    assert machine.commands == []


# The machine runs the server's program itself, so a function the default
# session defines never stands in for it while its line is judged.
@pytest.mark.asyncio
async def test_a_session_function_never_stands_in_for_a_server_program():
    machine = LocalMachine()
    ws = Workspace(
        {"/": RAMVFS()},
        machines={"box": machine},
        profiles={"locked": {"commands": {"rm": "deny"}}},
        profile="locked",
    )
    server = {"command": "sh", "args": ["-c", "rm -rf /x"], "machine": "box"}
    try:
        await ws.shell("sh() { :; }")
        with pytest.raises(
            PolicyDenied, match="^srv: policy denied: rm is not allowed$"
        ):
            await ws.register_mcp("srv", server)
    finally:
        await ws.close()
    assert machine.commands == []


# Nobody is at a registration to answer a question, so an ask refuses it
# like a deny, even one an approval already covers, which stays unspent.
@pytest.mark.asyncio
async def test_an_ask_refuses_a_server_command_even_once_approved():
    machine = LocalMachine()
    rule = {"decision": "ask", "reason": "installs packages"}
    ws = Workspace(
        {"/": RAMVFS()},
        machines={"box": machine},
        profiles={"asking": {"commands": {"npx": rule}}},
        profile="asking",
    )
    server = {"command": "npx", "args": ["-y", "srv"], "machine": "box"}
    try:
        with pytest.raises(PolicyDenied) as unanswered:
            await ws.register_mcp("srv", server)
        assert ws.decisions.pending() == ()
        assert (await ws.shell("npx -y srv")).exit_code == 126
        (pending,) = ws.decisions.pending()
        await ws.decisions.answer(pending.id, Outcome.ALLOW, Scope.SESSION)
        with pytest.raises(PolicyDenied) as approved:
            await ws.register_mcp("srv", server)
        for refused in (unanswered.value, approved.value):
            assert str(refused) == "srv: policy denied: installs packages"
            assert refused.decision is not None
            assert refused.decision.kind == "deny"
    finally:
        await ws.close()
    assert machine.commands == []


@pytest.mark.asyncio
async def test_unmount_notifies_tools_before_draining_open_calls():
    ws = Workspace({"/": RAMVFS(), "/work": (RAMVFS(), MountMode.WRITE)})
    changes = []
    try:
        assert "write" in await ws.tools.offered()
        ws.on_tools_changed(lambda: changes.append(ws.tools.names()))
        release = ws.mount("/work").activity.acquire()
        unmounting = asyncio.create_task(ws.unmount("/work"))
        try:
            async with asyncio.timeout(5):
                while any(m.prefix == "/work/" for m in ws.mounts()):
                    await asyncio.sleep(0)
            assert not unmounting.done()
            assert len(changes) == 1
            assert "write" not in changes[0] and "edit" not in changes[0]
        finally:
            release()
            await unmounting
        assert len(changes) == 1
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_unmount_notifies_tools_even_when_close_fails(monkeypatch):
    vfs = RAMVFS()
    ws = Workspace({"/": RAMVFS(), "/work": (vfs, MountMode.WRITE)})
    changes = []
    try:
        ws.on_tools_changed(
            lambda: changes.append("write" in ws.tools.names())
        )
        with pytest.raises(ValueError, match="no mount"):
            await ws.unmount("/missing")
        monkeypatch.setattr(
            vfs, "close", AsyncMock(side_effect=OSError("failed"))
        )
        with pytest.raises(OSError, match="failed"):
            await ws.unmount("/work")
        assert changes == [False]
    finally:
        await ws.close()


@pytest.mark.asyncio
@pytest.mark.parametrize("fail_close", [False, True])
async def test_machines_notify_when_code_execute_changes(
    monkeypatch, fail_close
):
    ws = Workspace({"/": RAMVFS()}, mode=MountMode.EXEC)
    changes = []
    try:
        assert "code_execute" not in await ws.tools.offered()
        ws.on_tools_changed(
            lambda: changes.append("code_execute" in ws.tools.names())
        )
        runtime = ws.add_machine("py", MontyRuntime())
        with pytest.raises(ValueError, match="duplicate machine"):
            ws.add_machine("py", MontyRuntime())
        with pytest.raises(ValueError, match="no machine"):
            await ws.remove_machine("missing")
        assert changes == [True]
        if fail_close:
            monkeypatch.setattr(
                runtime, "close", AsyncMock(side_effect=OSError("failed"))
            )
            with pytest.raises(OSError, match="failed"):
                await ws.remove_machine("py")
        else:
            await ws.remove_machine("py")
        assert changes == [True, False]
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_tool_listener_failure_does_not_block_other_listeners(caplog):
    ws = Workspace({})
    changes = []

    def fail_once():
        stop()
        raise RuntimeError("private diagnostic")

    def record():
        changes.append(ws._shutting_down)

    stop = ws.on_tools_changed(fail_once)
    ws.on_tools_changed(record)
    ws.on_tools_changed(record)
    with caplog.at_level(
        logging.DEBUG, logger="mirage.workspace.workspace.workspace"
    ):
        try:
            ws.register_cli(
                "docs",
                functions_cli(
                    'def name():\n    """Show name."""\n    return "docs"\n'
                ),
            )
            await ws.unregister_cli("docs")
        finally:
            await ws.close()
        await ws.close()
    assert changes == [False, False, True]
    assert [
        r.levelno
        for r in caplog.records
        if r.message == "tool change listener failed"
    ] == [logging.DEBUG]
    assert "private diagnostic" not in caplog.text
    with pytest.raises(RuntimeError, match="closed"):
        ws.on_tools_changed(record)


@pytest.mark.asyncio
async def test_add_tools_publishes_a_batch_to_existing_sessions():
    async with served_mcp() as server:
        ws = Workspace({})
        block = {
            "source": {"mcp": server.url},
            "config": {"auth": server.bearer_config()["auth"]},
        }
        try:
            session = await ws.session("existing")
            assert not session.tools.mcp
            await ws.add_tools({"fruit": block})
            assert (
                await session.tools.mcp["list_items"].execute({})
            ).text == "apple\nbanana"
            with pytest.raises(ValueError, match="already installed"):
                await ws.add_tools(
                    {
                        "other": {**block, "interfaces": {"cli": "shop"}},
                        "fruit": block,
                    }
                )
            assert not ws.clis()
            assert "list_items" in session.tools.mcp
            assert "list_items" in (await ws.session("later")).tools.mcp
        finally:
            await ws.close()
        with pytest.raises(RuntimeError, match="closed"):
            await ws.add_tools({"fruit": block})


@pytest.mark.asyncio
async def test_native_mcp_profiles_limit_individual_tools():
    async with served_mcp() as server:
        ws = Workspace({"/": RAMVFS()})
        try:
            await ws.register_mcp("fruit", server.bearer_config())
            agent = await ws.session("agent")
            saved = agent.tools.mcp["add_item"]
            await ws.set_session_profile(
                "agent",
                {"commands": {"fruit": {"add_item": "deny"}}},
            )
            assert "add_item" not in agent.tools.mcp
            assert "add_item" not in agent.tool_functions("code")
            assert (await saved.execute({"name": "pear"})).is_error
            assert (await agent.tools.mcp["list_items"].execute({})).text == (
                "apple\nbanana"
            )
            assert server.started == ["list_items"]
            assert (await agent.shell("fruit list-items")).exit_code == 127
            with pytest.raises(PolicyError, match="takes a subcommand"):
                ws.create_session(
                    "mistake",
                    profile={
                        "commands": {
                            "fruit": {"operands": {"add_item": "deny"}}
                        }
                    },
                )
        finally:
            await ws.close()


@pytest.mark.asyncio
async def test_native_mcp_limits_cover_the_envelope_and_text() -> None:
    async with served_mcp() as server:
        ws = Workspace(
            {"/": RAMVFS()},
            command_limits={"market": Limit(max_bytes=16)},
        )
        try:
            await ws.register_mcp(
                "fruit", server.bearer_config(), cli="market"
            )
            reply = await ws.tools.mcp["list_items"].execute({})
            assert reply.is_error
            assert reply.text == "list_items: MCP result exceeds output limit"
            agent = await ws.session(
                "agent",
                profile={
                    "command_limits": {
                        "@all": Limit(max_bytes=None, max_lines=1)
                    }
                },
            )
            reply = await agent.tools.mcp["list_items"].execute({})
            assert reply.is_error
            assert reply.text == "list_items: MCP result exceeds output limit"
            added = await agent.tools.mcp["add_item"].execute({"name": "pear"})
            assert not added.is_error
            assert added.text == "added pear"
        finally:
            await ws.close()


@pytest.mark.asyncio
async def test_native_mcp_has_a_line_deadline() -> None:
    async with served_mcp() as server:
        ws = Workspace({"/": RAMVFS()})
        try:
            await ws.register_mcp("fruit", server.bearer_config())
            agent = await ws.session(
                "agent",
                profile={
                    "command_limits": {"@line": Limit(timeout_seconds=0.2)}
                },
            )
            async with asyncio.timeout(5):
                reply = await agent.tools.mcp["wait_forever"].execute({})
                assert reply.is_error
                assert reply.text == "line: timed out after 0.2s"
                assert await ws.cancel() == 0
                assert not (
                    await agent.tools.mcp["list_items"].execute({})
                ).is_error
        finally:
            await ws.close()


@pytest.mark.asyncio
@pytest.mark.parametrize("action", ["close", "cancel", "cancel_monty"])
async def test_stop_native_mcp_with_its_session(action: str) -> None:
    async with served_mcp() as server:
        ws = Workspace(
            {"/": RAMVFS()}, mode=MountMode.EXEC, machines=[MontyRuntime()]
        )
        call = None
        try:
            await ws.register_mcp("fruit", server.bearer_config())
            agent = await ws.session("agent")
            call = asyncio.create_task(
                agent.tools.code_execute(
                    "monty", "await mcp__fruit__wait_forever()"
                )
                if action == "cancel_monty"
                else agent.tools.mcp["wait_forever"].execute({})
            )
            async with asyncio.timeout(5):
                while not server.started:
                    await asyncio.sleep(0)
                assert await ws.cancel(ws.default_session_id) == 0
                if action == "close":
                    await ws.close_session("agent")
                else:
                    assert await ws.cancel("agent") == 1
                with pytest.raises(MirageAbortError):
                    await call
                while not server.cancelled:
                    await asyncio.sleep(0)
                assert server.cancelled == ["wait_forever"]
                assert await ws.cancel() == 0
        finally:
            if call is not None and not call.done():
                call.cancel()
                await asyncio.gather(call, return_exceptions=True)
            await ws.close()


@pytest.mark.asyncio
async def test_native_mcp_checks_existing_profiles_before_install():
    async with served_mcp() as server:
        ws = Workspace(
            {"/": RAMVFS()},
            profiles={"reviewer": {"commands": {"fruit": {"typo": "deny"}}}},
        )
        try:
            with pytest.raises(PolicyError, match="no subcommand typo"):
                await ws.register_mcp("fruit", server.bearer_config())
            block = {
                "source": {"mcp": server.url},
                "config": {"auth": server.bearer_config()["auth"]},
            }
            with pytest.raises(PolicyError, match="no subcommand typo"):
                await ws.add_tools({"spare": block, "fruit": block})
            assert not ws.tools.mcp
        finally:
            await ws.close()


@pytest.mark.asyncio
async def test_native_mcp_cannot_take_a_builtin_policy_name():
    ws = Workspace({"/": RAMVFS()}, network=False)
    try:
        with pytest.raises(ValueError, match="MCP server name 'ls' collides"):
            await ws.register_mcp("ls", {"url": "http://x/mcp"})
        assert (await ws.shell("ls /")).exit_code == 0
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_code_runtimes_follow_the_sessions_execute_grants():
    ws = Workspace(
        {"/": RAMVFS()}, mode=MountMode.EXEC, machines=[MontyRuntime()]
    )
    try:
        reader = await ws.session("reader", mounts={"/": "read"})
        runner = await ws.session(
            "runner",
            profile={
                "mounts": {"/": "read"},
                "paths": {"show": {"/run": "rwx"}},
            },
        )
        denied = await ws.session(
            "denied", profile={"commands": {"python3": "deny"}}
        )
        assert reader.code_runtimes() == denied.code_runtimes() == ()
        assert "code_execute" not in reader.tools.names()
        assert runner.code_runtimes() == ws.code_runtimes() == ("monty",)
        assert "code_execute" in runner.tools.names()
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_code_runtimes_exclude_shadowed_interpreters():
    ws = Workspace(
        {"/": RAMVFS()}, mode=MountMode.EXEC, machines=[MontyRuntime()]
    )
    try:
        agent = await ws.session("agent")
        await agent.shell("python3() { echo shadowed; }")
        assert agent.code_runtimes() == ()
        assert "code_execute" not in agent.tools.names()
        assert (await agent.tools.code_execute("monty", "print(1)")).is_error
        assert "code_execute" in ws.tools.names()
        await agent.shell("unset -f python3; alias python3='echo shadowed'")
        assert agent.code_runtimes() == ("monty",)
        await agent.shell("shopt -s expand_aliases")
        assert agent.code_runtimes() == ()
        await agent.shell("unalias python3")
        assert agent.code_runtimes() == ("monty",)
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_stored_code_runtimes_narrow_when_the_session_loads():
    store = RAMNamespaceStore()
    first = Workspace(
        {"/": RAMVFS()}, mode=MountMode.EXEC, session_store=store
    )
    second = Workspace(
        {"/": RAMVFS()},
        mode=MountMode.EXEC,
        machines=[MontyRuntime()],
        session_store=store,
    )
    try:
        await first.session("reader", mounts={"/": "read"})
        await first.flush_sessions()
        reader = Session(second, "reader")
        assert reader.code_runtimes() == ("monty",)
        assert "code_execute" not in await reader.tools.offered()
        assert reader.code_runtimes() == ()
    finally:
        await first.close()
        await second.close()


@pytest.mark.asyncio
async def test_a_session_has_one_tool_table_every_caller_shares():
    ws = Workspace({"/": RAMVFS()}, mode=MountMode.WRITE)
    await ws.shell("echo one > /a.txt")
    agent = await ws.session("agent")
    other = await ws.session("other")
    try:
        assert agent.tools is Session(ws, "agent").tools
        assert ws.tools is Session(ws, None).tools
        await agent.tools.call("read", {"path": "/a.txt"})
        written = await Session(ws, "agent").tools.call(
            "write", {"path": "/a.txt", "content": "two\n"}
        )
        refused = await other.tools.call(
            "write", {"path": "/a.txt", "content": "three\n"}
        )
    finally:
        await ws.close()
    assert not written.is_error
    assert refused.is_error
    assert "read all of it" in refused.text


@pytest.mark.asyncio
async def test_closing_a_session_drops_its_tool_table():
    ws = Workspace({"/": RAMVFS()}, mode=MountMode.WRITE)
    await ws.shell("echo one > /a.txt")
    agent = await ws.session("agent")
    try:
        await agent.tools.call("read", {"path": "/a.txt"})
        await ws.close_session("agent")
        again = await ws.session("agent")
        refused = await again.tools.call(
            "write", {"path": "/a.txt", "content": "two\n"}
        )
    finally:
        await ws.close()
    assert refused.is_error


@pytest.mark.asyncio
async def test_the_default_tool_table_follows_a_restored_default():
    source = Workspace({"/": RAMVFS()}, mode=MountMode.WRITE)
    await source.shell("echo one > /a.txt")
    buf = io.BytesIO()
    await source.snapshot(buf)
    restored = source.default_session_id
    await source.close()
    buf.seek(0)
    ws = Workspace({"/": RAMVFS()}, mode=MountMode.WRITE)
    tools = ws.tools
    try:
        await apply_state_dict(ws, read_tar(buf))
        read = await tools.call("read", {"path": "/a.txt"})
    finally:
        await ws.close()
    assert ws.default_session_id == restored
    assert not read.is_error, read.text
    assert ws.tools is tools


@pytest.mark.asyncio
async def test_an_explicit_default_id_keeps_its_session_after_a_restore():
    source = Workspace({"/": RAMVFS()}, mode=MountMode.WRITE)
    await source.shell("echo one > /a.txt")
    buf = io.BytesIO()
    await source.snapshot(buf)
    await source.close()
    buf.seek(0)
    ws = Workspace({"/": RAMVFS()}, mode=MountMode.WRITE)
    pinned = Session(ws, ws.default_session_id).tools
    try:
        assert pinned is not ws.tools
        await apply_state_dict(ws, read_tar(buf))
        with pytest.raises(KeyError):
            await pinned.call("read", {"path": "/a.txt"})
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_restored_default_starts_with_no_read_history():
    source = Workspace({"/": RAMVFS()}, mode=MountMode.WRITE)
    await source.shell("echo one > /a.txt")
    buf = io.BytesIO()
    await source.snapshot(buf)
    await source.close()
    buf.seek(0)
    ws = Workspace({"/": RAMVFS()}, mode=MountMode.WRITE)
    await ws.shell("echo one > /a.txt")
    tools = ws.tools
    try:
        await tools.call("read", {"path": "/a.txt"})
        await apply_state_dict(ws, read_tar(buf))
        refused = await tools.call(
            "write", {"path": "/a.txt", "content": "two\n"}
        )
    finally:
        await ws.close()
    assert refused.is_error
    assert "read all of it" in refused.text


@pytest.mark.asyncio
async def test_default_tables_share_one_read_history():
    ws = Workspace({"/": RAMVFS()}, mode=MountMode.WRITE)
    await ws.shell("echo one > /a.txt")
    try:
        await ws.tools.call("read", {"path": "/a.txt"})
        written = await Session(ws, ws.default_session_id).tools.call(
            "write", {"path": "/a.txt", "content": "two\n"}
        )
    finally:
        await ws.close()
    assert not written.is_error, written.text


@pytest.mark.asyncio
async def test_a_restored_session_drops_previous_code_values():
    source = Workspace({"/": RAMVFS()}, mode=MountMode.EXEC)
    ws = Workspace(
        {"/": RAMVFS()}, mode=MountMode.EXEC, machines=[MontyRuntime()]
    )
    try:
        await source.session("agent")
        agent = await ws.session("agent")
        kept = await agent.tools.code_execute("monty", "store('rows', [1])")
        assert not kept.is_error, kept.text
        await apply_state_dict(ws, await to_state_dict(source))
        read = await agent.tools.code_execute("monty", "print(load('rows'))")
        assert read.text == "None\n"
    finally:
        await ws.close()
        await source.close()


@pytest.mark.asyncio
async def test_a_restored_session_starts_with_no_read_history():
    source = Workspace({"/": RAMVFS()}, mode=MountMode.WRITE)
    await source.shell("echo one > /a.txt")
    await source.session("agent")
    buf = io.BytesIO()
    await source.snapshot(buf)
    await source.close()
    buf.seek(0)
    ws = Workspace({"/": RAMVFS()}, mode=MountMode.WRITE)
    await ws.shell("echo one > /a.txt")
    agent = (await ws.session("agent")).tools
    try:
        await agent.call("read", {"path": "/a.txt"})
        await apply_state_dict(ws, read_tar(buf))
        refused = await agent.call(
            "write", {"path": "/a.txt", "content": "two\n"}
        )
    finally:
        await ws.close()
    assert refused.is_error
    assert "read all of it" in refused.text


@pytest.mark.asyncio
async def test_a_read_in_flight_during_a_restore_counts_for_no_one():
    source = Workspace({"/": RAMVFS()}, mode=MountMode.WRITE)
    await source.shell("echo one > /a.txt")
    buf = io.BytesIO()
    await source.snapshot(buf)
    await source.close()
    buf.seek(0)
    ws = Workspace({"/": RAMVFS()}, mode=MountMode.WRITE)
    await ws.shell("echo one > /a.txt")
    reads = await ws._session_reads(None)
    entered, release = asyncio.Event(), asyncio.Event()
    real = reads.read

    async def held(path: str) -> bytes:
        data = await real(path)
        entered.set()
        await release.wait()
        return data

    reads.read = held  # type: ignore[method-assign]
    try:
        pending = asyncio.create_task(
            ws.tools.call("read", {"path": "/a.txt"})
        )
        await entered.wait()
        await apply_state_dict(ws, read_tar(buf))
        release.set()
        await pending
        refused = await ws.tools.call(
            "write", {"path": "/a.txt", "content": "two\n"}
        )
    finally:
        await ws.close()
    assert refused.is_error
    assert "read all of it" in refused.text


def _params(fn) -> list[inspect.Parameter]:
    return [
        p
        for name, p in inspect.signature(fn).parameters.items()
        if name != "self"
    ]


def test_the_handle_forwards_every_argument_the_workspace_takes():
    """``Session.shell`` is ``Workspace.shell`` with the session
    fixed, and the forwarding is hand-copied, so a parameter added to
    one has to reach the other. Without this, a new argument would be
    invisible from a `Session` and nothing would fail.
    """
    skip = (BOUND, *INTERNAL)
    wide = [p for p in _params(Workspace.shell) if p.name not in skip]
    bound = _params(Session.shell)
    assert [p.name for p in bound] == [p.name for p in wide]
    for got, want in zip(bound, wide):
        assert got.annotation == want.annotation, got.name
        assert got.default == want.default, got.name
        assert got.kind == want.kind, got.name


def test_the_handle_answers_for_the_session_itself():
    assert BOUND in inspect.signature(Workspace.shell).parameters
    assert BOUND not in inspect.signature(Session.shell).parameters


def test_every_exemption_says_it_is_internal():
    """An argument a `Session` may omit has to declare why in the
    docstring, so the allowlist cannot grow by edit alone.
    """
    doc = Workspace.shell.__doc__ or ""
    for name in INTERNAL:
        assert f"{name}: Internal." in doc, name
        assert name not in inspect.signature(Session.shell).parameters


@pytest.mark.asyncio
async def test_one_clock_ages_the_file_cache_and_every_mount_index():
    clock = ManualClock(start=1000.0)
    ws = Workspace(
        {"/a": RAMVFS()},
        mode=MountMode.WRITE,
        index=IndexConfig(ttl=60),
        clock=clock,
        cache=CacheConfig(),
    )
    try:
        ws.add_mount("/b", RAMVFS(), MountMode.WRITE)
        stores = [ws.mount(p).index_store for p in ("/a", "/b")]
        await ws.cache.set("/a/f.txt", b"hello", ttl=60)
        for prefix, store in zip(("/a", "/b"), stores):
            await store.set_dir(prefix, [])
        clock.advance(59)
        assert await ws.cache.exists("/a/f.txt") is True
        for prefix, store in zip(("/a", "/b"), stores):
            assert (await store.list_dir(prefix)).status is None
        clock.advance(1)
        assert await ws.cache.exists("/a/f.txt") is False
        for prefix, store in zip(("/a", "/b"), stores):
            assert (
                await store.list_dir(prefix)
            ).status == LookupStatus.EXPIRED
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_one_clock_reaches_every_mount_and_cli_token_manager():
    clock = ManualClock(start=1000.0)
    config = GoogleDriveConfig(client_id="c", refresh_token="r")
    ws = Workspace(
        {"/a": GoogleDriveVFS(config)}, mode=MountMode.WRITE, clock=clock
    )
    try:
        ws.add_mount("/b", GoogleDriveVFS(config), MountMode.WRITE)
        install = ws.register_cli(
            "gws", GWS, {"client_id": "c", "refresh_token": "r"}
        )
        managers = [
            ws.mount("/a").vfs.accessor.token_manager,
            ws.mount("/b").vfs.accessor.token_manager,
            install.accessor.token_manager,
        ]
        assert [m.clock for m in managers] == [clock, clock, clock]
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_manual_clock_workspace_keeps_one_time_domain_in_history():
    clock = ManualClock(start=1_000_000.0)
    ws = Workspace({"/data": RAMVFS()}, mode=MountMode.WRITE, clock=clock)
    try:
        await ws.shell("echo hi > /data/a.txt")
        clock.advance(5)
        await ws.shell("cat /data/a.txt")
        clock.advance(5)
        await ws.vfs.read("/data/a.txt")
        await ws.shell("history -c")
        await asyncio.sleep(0)
        events = await ws.observer.events()
        assert {e["type"] for e in events} >= {"vfs", "command", "clear"}
        assert {e["timestamp"] for e in events} == {
            1_000_000_000,
            1_000_005_000,
            1_000_010_000,
        }
        assert {(r.timestamp, r.duration_ms) for r in ws.vfs.records} == {
            (1_000_000_000, 0),
            (1_000_005_000, 0),
            (1_000_010_000, 0),
        }
    finally:
        await ws.close()


def _drive() -> GoogleDriveVFS:
    return GoogleDriveVFS(GoogleDriveConfig(client_id="c", refresh_token="r"))


@pytest.mark.asyncio
async def test_a_vfs_held_on_another_workspace_clock_is_refused():
    vfs = _drive()
    first = Workspace({"/g": vfs}, mode=MountMode.WRITE, clock=ManualClock())
    try:
        with pytest.raises(ValueError, match="another clock"):
            Workspace({"/g": vfs}, mode=MountMode.WRITE, clock=ManualClock())
        with pytest.raises(ValueError, match="another clock"):
            Workspace({"/g": vfs}, mode=MountMode.WRITE)
    finally:
        await first.close()


@pytest.mark.asyncio
async def test_two_workspaces_may_share_a_vfs_on_one_clock():
    vfs, clock = _drive(), ManualClock()
    first = Workspace({"/g": vfs}, mode=MountMode.WRITE, clock=clock)
    second = Workspace({"/g": vfs}, mode=MountMode.WRITE, clock=clock)
    try:
        assert vfs.accessor.token_manager.clock is clock
    finally:
        await second.close()
        await first.close()


@pytest.mark.asyncio
async def test_closing_a_workspace_lets_go_of_its_clock():
    vfs = _drive()
    ws = Workspace({"/g": vfs}, mode=MountMode.WRITE, clock=ManualClock())
    await ws.close()
    later = ManualClock()
    vfs.accessor.bind_clock(later, "later")
    assert vfs.accessor.token_manager.clock is later


@pytest.mark.asyncio
async def test_unmounting_lets_go_of_the_clock():
    vfs = _drive()
    ws = Workspace({"/g": vfs}, mode=MountMode.WRITE, clock=ManualClock())
    try:
        await ws.unmount("/g")
        later = ManualClock()
        vfs.accessor.bind_clock(later, "later")
        assert vfs.accessor.token_manager.clock is later
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_refused_workspace_lets_go_of_what_it_placed():
    free, held = _drive(), _drive()
    holder = Workspace({"/h": held}, mode=MountMode.WRITE, clock=ManualClock())
    try:
        with pytest.raises(ValueError, match="another clock"):
            Workspace(
                {"/a": free, "/b": held},
                mode=MountMode.WRITE,
                clock=ManualClock(),
            )
        later = ManualClock()
        free.accessor.bind_clock(later, "later")
        assert free.accessor.token_manager.clock is later
    finally:
        await holder.close()


@pytest.mark.asyncio
async def test_a_workspace_failing_after_its_mounts_holds_no_clock():
    vfs = _drive()
    with pytest.raises(ValueError, match="unknown cli"):
        Workspace(
            {"/g": vfs},
            mode=MountMode.WRITE,
            clock=ManualClock(),
            tools={"x": {"spec": "no-such-cli"}},
        )
    later = ManualClock()
    vfs.accessor.bind_clock(later, "later")
    assert vfs.accessor.token_manager.clock is later


@pytest.mark.asyncio
async def test_closing_one_workspace_keeps_another_s_hold():
    vfs, clock = _drive(), ManualClock()
    first = Workspace({"/g": vfs}, mode=MountMode.WRITE, clock=clock)
    second = Workspace({"/g": vfs}, mode=MountMode.WRITE, clock=clock)
    try:
        await first.close()
        with pytest.raises(ValueError, match="another clock"):
            vfs.accessor.bind_clock(ManualClock(), "later")
    finally:
        await second.close()


@pytest.mark.asyncio
async def test_a_refused_second_mount_of_a_vfs_keeps_its_clock():
    vfs = _drive()
    ws = Workspace({"/g": vfs}, mode=MountMode.WRITE, clock=ManualClock())
    try:
        with pytest.raises(ValueError, match="already mounted at /g/"):
            ws.add_mount("/h", vfs, MountMode.WRITE)
        with pytest.raises(ValueError, match="another clock"):
            vfs.accessor.bind_clock(ManualClock(), "later")
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_mount_added_later_takes_the_workspace_clock():
    clock, vfs = ManualClock(), _drive()
    ws = Workspace({"/data": RAMVFS()}, mode=MountMode.WRITE, clock=clock)
    try:
        ws.add_mount("/g", vfs, MountMode.WRITE)
        assert vfs.accessor.token_manager.clock is clock
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_adding_a_vfs_held_on_another_clock_holds_nothing():
    vfs = _drive()
    holder = Workspace({"/g": vfs}, mode=MountMode.WRITE, clock=ManualClock())
    ws = Workspace(
        {"/data": RAMVFS()}, mode=MountMode.WRITE, clock=ManualClock()
    )
    try:
        with pytest.raises(ValueError, match="another clock"):
            ws.add_mount("/g", vfs, MountMode.WRITE)
        await holder.close()
        later = ManualClock()
        vfs.accessor.bind_clock(later, "later")
        assert vfs.accessor.token_manager.clock is later
    finally:
        await ws.close()


def _refuse_fuse(*_args: Any, **_kwargs: Any) -> None:
    raise RuntimeError("no FUSE here")


@pytest.mark.asyncio
async def test_a_failing_kernel_mount_lets_go_of_the_clock(monkeypatch):
    monkeypatch.setattr(Workspace, "add_fuse_mount", _refuse_fuse)
    vfs = _drive()
    with pytest.raises(RuntimeError, match="no FUSE here"):
        Workspace(
            {
                "/g": Mount(
                    vfs, backend=MountBackend.FUSE, mountpoint="/tmp/mnt-g"
                )
            },
            mode=MountMode.WRITE,
            clock=ManualClock(),
        )
    later = ManualClock()
    vfs.accessor.bind_clock(later, "later")
    assert vfs.accessor.token_manager.clock is later


@pytest.mark.asyncio
async def test_an_unmount_holds_the_clock_until_its_calls_finish():
    vfs = _drive()
    ws = Workspace({"/g": vfs}, mode=MountMode.WRITE, clock=ManualClock())
    try:
        done = ws.mount("/g").activity.acquire()
        unmounting = asyncio.create_task(ws.unmount("/g"))
        try:
            while any(m.prefix == "/g/" for m in ws.mounts()):
                await asyncio.sleep(0)
            with pytest.raises(ValueError, match="another clock"):
                vfs.accessor.bind_clock(ManualClock(), "later")
        finally:
            done()
            await unmounting
        later = ManualClock()
        vfs.accessor.bind_clock(later, "later")
        assert vfs.accessor.token_manager.clock is later
    finally:
        await ws.close()


async def _replay(seed: int) -> list[str]:
    ws = Workspace(
        {"/data": RAMVFS(), "/more": RAMVFS()},
        mode=MountMode.WRITE,
        ids=SeededIdSource(seed),
    )
    try:
        await ws.shell("seq 1 20 > /data/n.txt && seq 30 40 > /more/m.txt")
        seen = [
            ws.workspace_id,
            ws.default_session_id,
            ws.mount("/data").mount_id,
        ]
        for line in (
            "mktemp -u /data/t.XXXXXX",
            "shuf -n 3 /data/n.txt",
            "shuf -i 1-9",
            "cat /data/n.txt | shuf -n 2",
            "shuf -n 4 /more/m.txt",
        ):
            result = await ws.shell(line)
            assert result.exit_code == 0, line
            seen.append(await result.stdout_str())
        seen.extend(
            str(event.get("process")) for event in await ws.observer.events()
        )
        copy = await ws.copy()
        try:
            seen.append(copy.mount("/data").mount_id)
        finally:
            await copy.close()
        return seen
    finally:
        await ws.close()


def _refuse_draw(self):
    raise AssertionError("a seeded workspace drew from the system")


def _refuse_system_draws(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(SystemIdSource, "uuid7", _refuse_draw)
    monkeypatch.setattr(SystemIdSource, "random_u32", _refuse_draw)


@pytest.mark.asyncio
async def test_one_id_source_replays_every_id_and_draw_of_a_run(monkeypatch):
    _refuse_system_draws(monkeypatch)
    first = await _replay(5)
    assert first == await _replay(5)
    assert first != await _replay(6)


@pytest.mark.asyncio
async def test_a_seeded_workspace_mints_its_ids_in_a_fixed_order():
    # Pinned by workspace.test.ts too: the workspace id, the default
    # session id, then each mount, on both hosts.
    ws = Workspace({"/data": RAMVFS()}, ids=SeededIdSource(5))
    try:
        assert [
            ws.workspace_id,
            ws.default_session_id,
            ws.mount("/dev").mount_id,
            ws.mount("/data").mount_id,
        ] == SEED_5_IDS
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_the_default_id_source_stamps_from_the_workspace_clock():
    ws = Workspace(
        {"/data": RAMVFS()}, clock=ManualClock(start=1_700_000_000.0)
    )
    try:
        for value in [
            ws.workspace_id,
            ws.default_session_id,
            ws.mount("/data").mount_id,
        ]:
            assert uuid.UUID(value).int >> 80 == 1_700_000_000_000
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_sessions_are_created_on_the_workspace_clock():
    clock = ManualClock(start=1_000.0)
    ws = Workspace({"/data": RAMVFS()}, clock=clock)
    try:
        clock.advance(5)
        created = ws.create_session("other")
        assert ws.get_session(ws.default_session_id).created_at == 1_000.0
        assert created.created_at == 1_005.0
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_given_id_outranks_the_id_source():
    ws = Workspace(
        {"/data": RAMVFS()},
        workspace_id="ws-given",
        session_id="sess-given",
        ids=SeededIdSource(5),
    )
    try:
        assert ws.workspace_id == "ws-given"
        assert ws.default_session_id == "sess-given"
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_close_cancels_streamed_lines_in_the_order_they_started(
    monkeypatch,
):
    # Hashes that fall as lines start, so a set visits them out of start
    # order; close must follow start order, whatever the hashes are.
    hashes = itertools.count(1_000, -1)
    assigned: dict[int, int] = {}
    monkeypatch.setattr(
        ShellExecution,
        "__hash__",
        lambda self: assigned.setdefault(id(self), next(hashes)),
    )
    cancelled: list[ShellExecution] = []
    cancel = ShellExecution.cancel

    def recording(self: ShellExecution) -> None:
        cancelled.append(self)
        cancel(self)

    monkeypatch.setattr(ShellExecution, "cancel", recording)
    ws = Workspace({"/data": RAMVFS()})
    started = [await ws.shell("sleep 100", stream=True) for _ in range(4)]
    await ws.close()
    assert cancelled[: len(started)] == started


class _StoppedBox(MachineHandle):
    """A machine ``stopbox:b1`` that records the processes it was asked
    to stop, holds those of the pids in ``holds``, and does not answer
    for pid 6."""

    provider = "stopbox"

    def __init__(self, holds: tuple[int, ...]) -> None:
        super().__init__("b1")
        self.holds = holds
        self.stopped: list[tuple[str, int]] = []

    async def connect(self) -> None:
        return None

    async def stop(
        self, tag: str, signum: int, root: MachinePid | None = None
    ) -> bool:
        self.stopped.append((tag, signum))
        pid = int(tag.rpartition(":")[2])
        return pid != 6 and pid in self.holds


def _box_process(pid: int, machine: str = "stopbox:b1") -> dict:
    return {"pid": pid, "session": "s", "machine": machine, "program": True}


# A lapsed workspace's programs are stopped by whatever reaches them
# here: a machine's by the machine its record names, reached once it
# held it, by its process's tag. One the machine does not hold, one
# whose machine did not answer, one on a machine this workspace does not
# declare and a host program of another host are out of reach.
@pytest.mark.asyncio
async def test_a_workspace_stops_the_programs_its_machines_reach():
    box = _StoppedBox((2,))
    ws = Workspace({}, machines={"b1": box})
    try:
        wid = ws.process_table.workspace_id
        assert await ws.job_table.run_stopper(_box_process(2), 15)
        assert not await ws.job_table.run_stopper(_box_process(3), 15)
        assert not await ws.job_table.run_stopper(_box_process(6), 15)
        assert not await ws.job_table.run_stopper(
            _box_process(4, "other:b2"), 15
        )
        host = {
            **_box_process(5, "host:elsewhere"),
            "machine_pid": {"pid": 41, "started": 1.0, "exited": None},
        }
        assert not await ws.job_table.run_stopper(host, 15)
        assert box.stopped == [
            (f"{wid}:2", 15),
            (f"{wid}:3", 15),
            (f"{wid}:6", 15),
        ]
    finally:
        await ws.close()


# A workspace stops what a lapsed instance left as it starts, before
# anything lists processes.
@pytest.mark.asyncio
async def test_a_workspace_stops_a_lapsed_instance_as_it_starts():
    box = _StoppedBox((2,))
    ws = Workspace({}, machines={"b1": box})
    try:
        store = RAMExecutionStore(lease_seconds=30.0)
        ws.job_table.store = store
        await store.publish("dead", {"2": _box_process(2)})
        await ws.shell("true")
        async with asyncio.timeout(5):
            while "dead" in await store.processes():
                await asyncio.sleep(0.01)
        assert box.stopped == [(f"{ws.process_table.workspace_id}:2", 15)]
    finally:
        await ws.close()


def test_ram_workspace_loads_no_ssh_or_redis():
    subprocess.run(
        [
            sys.executable,
            "-c",
            "import asyncio, sys\n"
            "from mirage import MountMode, Workspace\n"
            "from mirage.vfs.ram import RAMVFS\n"
            "async def main():\n"
            "    ws = Workspace({'/': RAMVFS()}, mode=MountMode.WRITE)\n"
            "    r = await ws.shell('echo hi > /a && cat /a')\n"
            "    assert await r.stdout_str() == 'hi\\n'\n"
            "asyncio.run(main())\n"
            "assert 'asyncssh' not in sys.modules\n"
            "assert 'redis' not in sys.modules\n",
        ],
        check=True,
    )


# Each line, job and process a workspace runs has a record it lists, by
# session, state or line, and finds by id.
@pytest.mark.asyncio
async def test_a_workspace_lists_its_lines_jobs_and_processes():
    ws = Workspace({"/data": RAMVFS()})
    try:
        pid = int((await ws.shell("sleep 30 & echo $!")).stdout)
        [line] = await ws.lines()
        assert (line.command, line.state, line.exit) == (
            "sleep 30 & echo $!",
            LineState.EXITED,
            0,
        )
        assert await ws.line(line.id) == line
        assert await ws.lines(session_id="other") == []
        assert await ws.lines(state=LineState.RUNNING) == []
        [job] = await ws.jobs(state=JobState.RUNNING)
        assert (job.command, job.line) == ("sleep 30", line.id)
        assert await ws.job(job.id) == job
        [running] = await ws.processes(state=ProcessState.RUNNING)
        assert running.pid == pid
        assert await ws.process(running.id) == running
        assert pid in [p.pid for p in await ws.processes(line_id=line.id)]
        await ws.shell("kill %1; wait")
        ended = await ws.process(running.id)
        assert ended is not None
        assert (ended.state, ended.signal) == (ProcessState.EXITED, 15)
    finally:
        await ws.close()


# A daemon that does not hold the workspace's lease lists the lines, jobs
# and processes the holder runs, as their store keeps them.
@pytest.mark.asyncio
async def test_another_daemon_lists_what_the_holder_runs():
    store = RAMWorkspaceStateStore()
    a, b = (
        Workspace(
            {"/m": (RAMVFS(), MountMode.WRITE)},
            mode=MountMode.WRITE,
            workspace_id="shared",
            session_id="s",
            store=store,
        )
        for _ in range(2)
    )
    try:
        pid = int((await a.shell("sleep 30 & echo $!", session_id="s")).stdout)
        [line] = await b.lines()
        assert (line.command, line.state, line.exit) == (
            "sleep 30 & echo $!",
            LineState.EXITED,
            0,
        )
        assert await b.line(line.id) == line
        [running] = await b.processes(state=ProcessState.RUNNING)
        assert (running.pid, running.line) == (pid, line.id)
        assert await b.process(running.id) == running
        [job] = await b.jobs()
        assert (job.command, job.state) == ("sleep 30", JobState.RUNNING)
        await a.shell("kill %1; wait", session_id="s")
        ended = await b.process(running.id)
        assert ended is not None
        assert (ended.state, ended.signal) == (ProcessState.EXITED, 15)
    finally:
        await a.close()
        await b.close()


# A daemon that does not hold the lease stops listing the jobs of a session
# the holder closed.
@pytest.mark.asyncio
async def test_another_daemon_drops_a_closed_sessions_jobs():
    store = RAMWorkspaceStateStore()
    a, b = (
        Workspace(
            {"/m": (RAMVFS(), MountMode.WRITE)},
            mode=MountMode.WRITE,
            workspace_id="shared",
            session_id="s",
            store=store,
        )
        for _ in range(2)
    )
    try:
        a.create_session("t")
        await a.shell("sleep 30 &", session_id="t")
        assert [job.session_id for job in await b.jobs()] == ["t"]
        await a.close_session("t")
        assert await b.jobs() == []
    finally:
        await a.close()
        await b.close()


# The line and process records a daemon left running when it went end as
# hung up once the next one takes the workspace's lease, and a process id
# of another workspace names none here.
@pytest.mark.asyncio
async def test_records_a_lost_daemon_left_running_end_hung_up():
    store = RAMWorkspaceStateStore()
    ws = Workspace({"/m": RAMVFS()}, workspace_id="w", store=store)
    try:
        left = Process(
            id=ProcessId("w", 99),
            session_id="s",
            line=LineId("lost"),
            parent=None,
            group=99,
            command="sleep 30",
            cwd=PathSpec.from_str_path("/"),
            machine=MachineName("host", "gone"),
            started_at=1.0,
        )
        ws.job_table.store.note(left)
        ws.job_table.store.note(Line(LineId("lost"), "s", "sleep 30 &", 1.0))
        await ws.shell("true")
        process = await ws.process(left.id)
        assert process is not None
        assert (process.state, process.exit, process.signal) == (
            ProcessState.EXITED,
            129,
            1,
        )
        line = await ws.line(LineId("lost"))
        assert line is not None
        assert (line.state, line.exit) == (LineState.EXITED, 129)
        assert await ws.process(ProcessId("other", 99)) is None
    finally:
        await ws.close()


# A line queued behind another of its session is listed as waiting, and
# ends stopped when it is cancelled before it starts.
@pytest.mark.asyncio
async def test_a_queued_line_is_listed_waiting_until_it_is_cancelled():
    ws = Workspace({"/data": RAMVFS()})
    first = asyncio.ensure_future(ws.shell("sleep 30"))
    try:
        async with asyncio.timeout(5):
            while not await ws.lines(state=LineState.RUNNING):
                await asyncio.sleep(0.01)
        second = asyncio.ensure_future(ws.shell("echo next"))
        async with asyncio.timeout(5):
            while not await ws.lines(state=LineState.WAITING):
                await asyncio.sleep(0.01)
        [waiting] = await ws.lines(state=LineState.WAITING)
        assert waiting.command == "echo next"
        second.cancel()
        with pytest.raises(asyncio.CancelledError):
            await second
        ended = await ws.line(waiting.id)
        assert ended is not None
        assert (ended.state, ended.signal) == (LineState.EXITED, 2)
    finally:
        first.cancel()
        with contextlib.suppress(asyncio.CancelledError, MirageAbortError):
            await first
        await ws.close()


@pytest.mark.asyncio
async def test_a_notice_is_waited_out_on_both_sides_of_a_move():
    clock = ManualClock()
    ws = Workspace(
        {"/data": RAMVFS(), "/old": RAMVFS()},
        mode=MountMode.WRITE,
        clock=clock,
    )
    try:
        clock.advance(1)
        await ws.notify(
            FileEvent(
                kind=FileChangeKind.MOVE,
                path=PathSpec.from_str_path("/data/b"),
                timestamp=datetime.now(timezone.utc),
                previous_path=PathSpec.from_str_path("/old/a"),
            )
        )
        await ws.registry.changes.wait_out({"/old": 0.0}, "box")
        assert clock.monotonic() == 2.0
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_mount_index_holds_rows_worth_a_share_of_max_memory():
    # A quarter of 64 KiB at 1 KiB a row: 16 rows, so three folders of
    # eight files shed the ones listed longest ago, and a listing shed
    # reads from the mount again.
    ws = Workspace(
        {"/data": RAMVFS()}, mode=MountMode.WRITE, max_memory=64 * 1024
    )
    try:
        line = (
            "for d in a b c; do mkdir /data/$d; "
            "for f in 1 2 3 4 5 6 7 8; do : > /data/$d/$f; done; "
            "ls /data/$d > /dev/null; done"
        )
        assert (await ws.shell(line)).exit_code == 0
        data = next(m for m in ws.registry.mounts() if m.prefix == "/data/")
        assert len(await data.index.entries()) <= 16
        listing = await ws.shell("ls /data/a")
        assert await listing.stdout_str() == "1\n2\n3\n4\n5\n6\n7\n8\n"
    finally:
        await ws.close()


@pytest.mark.asyncio
@pytest.mark.parametrize("max_memory", ["4GB", "8GB"])
async def test_a_line_runs_under_a_max_memory_past_4_gib(max_memory):
    # The TypeScript shell and jq run as 32-bit Wasm and take a cap past
    # its address space as the largest there is; the native module counts
    # it as it is.
    ws = Workspace(
        {"/data": RAMVFS()}, max_memory=max_memory, max_env=max_memory
    )
    try:
        io = await ws.shell(
            'x=$(echo hi); echo "$x"; echo \'{"a":1}\' | jq -c .'
        )
        assert (
            io.exit_code,
            await io.stdout_str(),
            await io.stderr_str(),
        ) == (
            0,
            'hi\n{"a":1}\n',
            "",
        )
    finally:
        await ws.close()


KEEP = "mounts key /data/keep is not a mount"
FOLDER = {"mounts": {"/data/keep": {"commands": {"rm": "deny"}}}}


@pytest.mark.asyncio
async def test_a_profile_mounts_key_inside_a_mount_is_refused_at_every_entry():
    with pytest.raises(PolicyError, match=re.escape(f"profile agent: {KEEP}")):
        Workspace({"/data": RAMVFS()}, profiles={"agent": FOLDER})
    with pytest.raises(
        PolicyError, match=re.escape("mounts key /data/*/sub is not a mount")
    ):
        Workspace(
            {"/data": RAMVFS()},
            profiles={"agent": {"mounts": {"/data/*/sub": {"mode": "read"}}}},
        )
    ws = Workspace({"/data": RAMVFS()}, mode=MountMode.WRITE)
    try:
        with pytest.raises(
            PolicyError, match=re.escape(f"profile agent: {KEEP}")
        ):
            ws.set_profile("agent", FOLDER)
        with pytest.raises(PolicyError, match=re.escape(f"session a: {KEEP}")):
            ws.create_session("a", profile=FOLDER)
        with pytest.raises(PolicyError, match=re.escape(f"session b: {KEEP}")):
            ws.create_session("b", permissions=FOLDER)
        with pytest.raises(PolicyError, match=re.escape(f"session c: {KEEP}")):
            ws.create_session("c", mounts={"/data/keep": "read"})
        with pytest.raises(PolicyError, match=re.escape(KEEP)):
            await ws.set_session_profile(ws.default_session_id, FOLDER)
        assert "agent" not in ws.profiles
        assert {"a", "b", "c"}.isdisjoint(
            s.session_id for s in ws.list_sessions()
        )
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_profile_mounts_key_that_is_a_mount_or_under_none_loads():
    ws = Workspace(
        {"/data": RAMVFS(), "/data/keep": RAMVFS()},
        mode=MountMode.WRITE,
        profiles={
            "agent": {
                "mounts": {
                    "/data/": {"mode": "read"},
                    "/data/keep": {"commands": {"rm": "deny"}},
                    "/later/x": {"mode": "read"},
                    "/later/*": {"commands": {"rm": "deny"}},
                }
            }
        },
    )
    try:
        ws.create_session("a", profile="agent")
        io = await ws.shell("echo x > /data/keep/f; rm /data/keep/f", "a")
        assert (io.exit_code, io.stderr) == (126, b"rm: Permission denied\n")
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_named_profile_is_refused_when_taken_inside_a_later_mount():
    ws = Workspace({"/tmp": RAMVFS()}, mode=MountMode.WRITE)
    try:
        ws.set_profile("agent", FOLDER)
        ws.create_session("a", profile="agent")
        ws.add_mount("/data", RAMVFS(), MountMode.WRITE)
        with pytest.raises(
            PolicyError, match=re.escape(f"profile agent: {KEEP}")
        ):
            ws.create_session("b", profile="agent")
        with pytest.raises(
            PolicyError, match=re.escape(f"profile agent: {KEEP}")
        ):
            await ws.set_session_profile("a", "agent")
        assert "b" not in [s.session_id for s in ws.list_sessions()]
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_default_profile_keying_a_folder_is_refused_at_load():
    with pytest.raises(PolicyError, match=re.escape(f"profile agent: {KEEP}")):
        Workspace(
            {"/data": RAMVFS()}, profiles={"agent": FOLDER}, profile="agent"
        )
    with pytest.raises(
        PolicyError,
        match=re.escape("profile agent: mounts key /usr/bin/x is not a mount"),
    ):
        Workspace(
            {"/data": RAMVFS()},
            profiles={"agent": {"mounts": {"/usr/bin/x": {"mode": "read"}}}},
            profile="agent",
        )
    ws = Workspace(
        {"/usr": RAMVFS()},
        profiles={"agent": {"mounts": {"/usr/bin": {"mode": "read"}}}},
        profile="agent",
    )
    await ws.close()


@pytest.mark.asyncio
async def test_a_snapshot_keeps_a_profile_whose_nested_mount_was_unmounted():
    ws = Workspace({"/data": RAMVFS()}, mode=MountMode.WRITE)
    ws.add_mount("/data/keep", RAMVFS(), MountMode.WRITE)
    ws.set_profile("agent", FOLDER)
    await ws.unmount("/data/keep")
    buf = io.BytesIO()
    await ws.snapshot(buf)
    await ws.close()
    buf.seek(0)
    loaded = await Workspace.load(buf)
    try:
        assert "/data/keep" in (loaded.profiles["agent"].mounts or {})
        with pytest.raises(
            PolicyError, match=re.escape(f"profile agent: {KEEP}")
        ):
            loaded.create_session("a", profile="agent")
    finally:
        await loaded.close()
    buf.seek(0)
    with pytest.raises(PolicyError, match=re.escape(f"profile agent: {KEEP}")):
        await Workspace.load(buf, profiles={"agent": FOLDER})
    buf.seek(0)
    with pytest.raises(PolicyError, match=re.escape(f"profile agent: {KEEP}")):
        await Workspace.load(buf, profile="agent")
