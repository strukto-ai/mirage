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
import time

import pytest

from mirage import RAMVFS, MountMode, Workspace
from mirage.policy.base import Policy
from mirage.policy.types import Action, CommandContext, VfsContext
from mirage.server.constants import MAX_SESSIONS
from mirage.server.daemon_config import DaemonConfigError
from mirage.server.env import (
    ENV_GRACEFUL_TIMEOUT,
    ENV_HOME,
    ENV_MAX_ENV,
    ENV_MAX_LINE_SECONDS,
    ENV_MAX_MEMORY,
    ENV_MAX_PROCESSES,
    ENV_MAX_SESSIONS,
    ENV_MAX_WORKSPACES,
    ENV_POLICY_FILE,
)
from mirage.server.registry import (
    Claim,
    Forget,
    WorkspaceRegistry,
    resolve_ceilings,
    resolve_graceful_timeout,
    resolve_max_sessions,
    resolve_max_workspaces,
    resolve_policy_file,
)
from mirage.types import Ceilings
from mirage.utils.errors import MirageAbortError
from mirage.workspace.record.disk import DiskRecordClient
from mirage.workspace.store import RAMWorkspaceStateStore


class _NoLease:
    async def holder(self) -> None:
        return None


class _GatedStore:
    """A state store whose drop waits until let go."""

    def __init__(self) -> None:
        self.gate = asyncio.Event()
        self.dropped = False

    def execution(self, workspace_id: str) -> _NoLease:
        return _NoLease()

    async def drop(self, workspace_id: str) -> None:
        await self.gate.wait()
        self.dropped = True


@pytest.mark.asyncio
async def test_a_stopped_id_being_deleted_takes_no_build_nor_the_reverse():
    registry = WorkspaceRegistry(idle_grace_seconds=10.0)
    store = _GatedStore()
    deleting = asyncio.create_task(registry.forget("w", None, None, store))
    await asyncio.sleep(0)
    async with registry.creating("w", "a") as admitted:
        assert admitted is False
    store.gate.set()
    assert await deleting is Forget.DONE
    async with registry.creating("w", "a") as admitted:
        assert admitted is True
        assert await registry.forget("w", None, None, store) is Forget.BUSY


@pytest.mark.asyncio
async def test_a_delete_keeps_a_workspace_made_under_the_id_meanwhile(
    tmp_path,
):
    registry = WorkspaceRegistry(
        idle_grace_seconds=10.0,
        configs=DiskRecordClient(str(tmp_path), "configs"),
    )
    await registry.save_config("w", {"mounts": {"/": {"vfs": "ram"}}})
    store = _GatedStore()
    store.gate.set()
    found = {"mounts": {"/": {"vfs": "disk"}}}
    assert await registry.forget("w", None, found, store) is Forget.GONE
    assert store.dropped is False
    assert await registry.saved_config("w", None) is not None


@pytest.mark.asyncio
async def test_a_delete_keeps_a_workspace_another_server_runs():
    registry = WorkspaceRegistry(idle_grace_seconds=10.0)
    store = RAMWorkspaceStateStore()
    assert await store.execution("w").lease("other-daemon") is None
    assert await registry.forget("w", None, None, store) is Forget.HELD
    assert await store.execution("w").holder() == "other-daemon"


@pytest.mark.asyncio
async def test_an_overlapping_remove_joins_the_deletion_in_flight(
    monkeypatch,
):
    # A second deletion of its own would stop the runner again, then
    # release the id after a create had reused it.
    registry = WorkspaceRegistry(idle_grace_seconds=10.0)
    entry = registry.add(Workspace({"/": (RAMVFS(), MountMode.WRITE)}), "w")
    stops: list[bool] = []
    stop = entry.runner.stop

    async def counted_stop(*, delete: bool = False) -> None:
        stops.append(delete)
        await stop(delete=delete)

    monkeypatch.setattr(entry.runner, "stop", counted_stop)
    first, second = await asyncio.gather(
        registry.remove("w"), registry.remove("w")
    )
    assert first is second is entry
    assert stops == [True]
    assert "w" not in registry


def _ws() -> Workspace:
    return Workspace({"/": (RAMVFS(), MountMode.WRITE)})


@pytest.mark.asyncio
async def test_an_account_sees_only_the_workspaces_it_owns():
    registry = WorkspaceRegistry(idle_grace_seconds=10.0)
    mine = registry.add(_ws(), "mine", owner="alice")
    registry.add(_ws(), "theirs", owner="bob")
    registry.add(_ws(), "nobodys")
    assert registry.visible("mine", "alice") is mine
    assert registry.visible("theirs", "alice") is None
    assert registry.visible("nobodys", "alice") is None
    assert registry.visible("missing", "alice") is None
    assert registry.visible("theirs", None) is not None
    await registry.close_all()


class SeesAccount(Policy):
    def __init__(self) -> None:
        self.accounts: set[str | None] = set()

    async def pre_command(self, ctx: CommandContext) -> Action | None:
        self.accounts.add(ctx.caller.account if ctx.caller else "")
        return None

    async def pre_vfs(self, ctx: VfsContext) -> Action | None:
        self.accounts.add(ctx.caller.account if ctx.caller else "")
        return None


@pytest.mark.asyncio
async def test_a_server_policy_reads_the_owners_account():
    seen = SeesAccount()
    registry = WorkspaceRegistry(idle_grace_seconds=10.0, policies=[seen])
    entry = registry.add(_ws(), "mine", owner="alice")
    try:
        result = await entry.runner.call(entry.runner.ws.shell("echo hi > /a"))
        assert result.exit_code == 0
        assert seen.accounts == {"alice"}
    finally:
        await registry.close_all()


def test_a_policy_file_reads_absolute_as_written_relative_next_to_config(
    monkeypatch, tmp_path
):
    home = tmp_path / "home"
    elsewhere = tmp_path / "elsewhere"
    home.mkdir()
    elsewhere.mkdir()
    (elsewhere / "policy.yaml").write_text("pre_command: []\n")
    (home / "near.yaml").write_text("post_command: []\n")
    monkeypatch.setenv(ENV_HOME, str(home))
    monkeypatch.delenv(ENV_POLICY_FILE, raising=False)
    (home / "config.toml").write_text(
        f'[daemon]\npolicy_file = "{elsewhere / "policy.yaml"}"\n'
    )
    assert list(resolve_policy_file()) == ["pre_command"]
    (home / "config.toml").write_text('[daemon]\npolicy_file = "near.yaml"\n')
    assert list(resolve_policy_file()) == ["post_command"]


@pytest.mark.asyncio
async def test_required_accounts_refuse_a_caller_without_one():
    registry = WorkspaceRegistry(
        idle_grace_seconds=10.0, accounts_required=True
    )
    registry.add(_ws(), "w", owner="alice")
    assert registry.visible("w", None) is None
    assert not await registry.allows("w", None, time.time())
    assert registry.visible("w", "alice") is not None
    await registry.close_all()


@pytest.mark.asyncio
async def test_a_claim_outlives_the_registry(tmp_path):
    owners = DiskRecordClient(str(tmp_path), "owners")
    first = WorkspaceRegistry(idle_grace_seconds=10.0, owners=owners)
    assert await first.claim("w", "alice", False) is Claim.NEW
    first.add(_ws(), "w", owner="alice")
    await first.close_all()
    # A restarted daemon: nothing is live, the claim still is.
    second = WorkspaceRegistry(idle_grace_seconds=10.0, owners=owners)
    now = time.time()
    assert await second.allows("w", "alice", now)
    assert not await second.allows("w", "bob", now)
    assert await second.claim("w", "bob", False) is Claim.TAKEN
    assert await second.claim("w", "alice", False) is Claim.HELD
    assert await second.claim("w", None, False) is Claim.HELD


@pytest.mark.asyncio
async def test_a_delete_releases_the_claim(tmp_path):
    owners = DiskRecordClient(str(tmp_path), "owners")
    registry = WorkspaceRegistry(idle_grace_seconds=10.0, owners=owners)
    assert await registry.claim("w", "alice", False) is Claim.NEW
    registry.add(_ws(), "w", owner="alice")
    await registry.remove("w")
    assert await registry.claim("w", "bob", False) is Claim.NEW


@pytest.mark.asyncio
async def test_stored_state_without_an_owner_is_no_accounts_to_take(
    tmp_path,
):
    # State written before accounts were required names no owner, so the
    # first account to create its id would load another caller's sessions.
    owners = DiskRecordClient(str(tmp_path), "owners")
    registry = WorkspaceRegistry(idle_grace_seconds=10.0, owners=owners)
    assert await registry.claim("w", "alice", True) is Claim.TAKEN
    assert await registry.claim("fresh", "alice", False) is Claim.NEW


@pytest.mark.asyncio
async def test_a_released_claim_frees_the_id(tmp_path):
    owners = DiskRecordClient(str(tmp_path), "owners")
    registry = WorkspaceRegistry(idle_grace_seconds=10.0, owners=owners)
    assert await registry.claim("w", "alice", False) is Claim.NEW
    await registry.release("w")
    assert await registry.claim("w", "bob", False) is Claim.NEW


@pytest.mark.asyncio
async def test_a_stopping_id_stays_reserved_until_the_runner_stops(
    monkeypatch,
):
    registry = WorkspaceRegistry(idle_grace_seconds=10.0)
    entry = registry.add(_ws(), "w")
    stopping = asyncio.Event()
    stop = entry.runner.stop

    async def held_stop(*, delete: bool = False) -> None:
        await stopping.wait()
        await stop(delete=delete)

    monkeypatch.setattr(entry.runner, "stop", held_stop)
    stopping_task = asyncio.create_task(registry.stop("w"))
    await asyncio.sleep(0)
    assert "w" not in registry
    assert registry.removing("w")
    with pytest.raises(ValueError):
        registry.add(_ws(), "w")
    stopping.set()
    assert await stopping_task is entry
    assert not registry.removing("w")
    registry.add(_ws(), "w")
    await registry.close_all()


@pytest.mark.asyncio
async def test_a_workspace_reaches_only_records_made_since_its_creation():
    # A workspace created under a deleted one's id must not read the jobs
    # the deleted one left.
    registry = WorkspaceRegistry(
        idle_grace_seconds=10.0, accounts_required=True
    )
    entry = registry.add(_ws(), "w", owner="bob")
    assert not await registry.allows("w", "bob", entry.created_at - 1)
    assert await registry.allows("w", "bob", entry.created_at)
    await registry.close_all()


@pytest.mark.asyncio
async def test_builds_in_flight_count_against_max_workspaces():
    registry = WorkspaceRegistry(max_workspaces=3)
    registry.add(_ws(), "a")
    async with registry.creating("b", "one"):
        assert registry.has_room()
        registry.add(_ws(), "b")
        async with registry.creating("c", "two"):
            assert registry.has_room()
            async with registry.creating("d", "three"):
                assert not registry.has_room()
    assert WorkspaceRegistry().has_room()
    await registry.close_all()


def test_max_workspaces_reads_the_env_then_config(monkeypatch, tmp_path):
    monkeypatch.setenv("MIRAGE_HOME", str(tmp_path))
    monkeypatch.delenv(ENV_MAX_WORKSPACES, raising=False)
    assert resolve_max_workspaces() is None
    (tmp_path / "config.toml").write_text("[daemon]\nmax_workspaces = 8\n")
    assert resolve_max_workspaces() == 8
    monkeypatch.setenv(ENV_MAX_WORKSPACES, "32")
    assert resolve_max_workspaces() == 32
    assert resolve_max_workspaces(4) == 4


@pytest.mark.parametrize("value", ["0", "lots", "1.5"])
def test_max_workspaces_must_be_a_positive_whole_number(monkeypatch, value):
    monkeypatch.setenv(ENV_MAX_WORKSPACES, value)
    with pytest.raises(DaemonConfigError, match="max_workspaces"):
        resolve_max_workspaces()


def test_max_sessions_reads_the_env_then_config(monkeypatch, tmp_path):
    monkeypatch.setenv("MIRAGE_HOME", str(tmp_path))
    monkeypatch.delenv(ENV_MAX_SESSIONS, raising=False)
    assert resolve_max_sessions() == MAX_SESSIONS
    (tmp_path / "config.toml").write_text("[daemon]\nmax_sessions = 8\n")
    assert resolve_max_sessions() == 8
    monkeypatch.setenv(ENV_MAX_SESSIONS, "0")
    with pytest.raises(DaemonConfigError, match="max_sessions"):
        resolve_max_sessions()


def test_ceilings_read_each_setting_from_the_env_then_config(
    monkeypatch, tmp_path
):
    monkeypatch.setenv("MIRAGE_HOME", str(tmp_path))
    for name in (
        ENV_MAX_MEMORY,
        ENV_MAX_PROCESSES,
        ENV_MAX_LINE_SECONDS,
        ENV_MAX_ENV,
    ):
        monkeypatch.delenv(name, raising=False)
    assert resolve_ceilings() == Ceilings()
    (tmp_path / "config.toml").write_text(
        '[daemon]\nmax_memory = "16MB"\nmax_processes = 32\nmax_env = "64KB"\n'
    )
    assert resolve_ceilings() == Ceilings(
        max_memory=16 << 20, max_processes=32, max_env=64 << 10
    )
    monkeypatch.setenv(ENV_MAX_LINE_SECONDS, "90")
    assert resolve_ceilings(max_processes=4) == Ceilings(
        max_memory=16 << 20,
        max_processes=4,
        max_line_seconds=90.0,
        max_env=64 << 10,
    )
    for env, bad, key in (
        (ENV_MAX_MEMORY, "lots", "max_memory"),
        (ENV_MAX_MEMORY, "0", "max_memory"),
        (ENV_MAX_ENV, "lots", "max_env"),
        (ENV_MAX_PROCESSES, "0", "max_processes"),
        (ENV_MAX_LINE_SECONDS, "-1", "max_line_seconds"),
        (ENV_MAX_LINE_SECONDS, "inf", "max_line_seconds"),
    ):
        monkeypatch.setenv(env, bad)
        with pytest.raises(DaemonConfigError, match=key):
            resolve_ceilings()
        monkeypatch.delenv(env)


def test_graceful_timeout_reads_the_env_then_config(monkeypatch, tmp_path):
    monkeypatch.setenv("MIRAGE_HOME", str(tmp_path))
    monkeypatch.delenv(ENV_GRACEFUL_TIMEOUT, raising=False)
    assert resolve_graceful_timeout() == 0.0
    (tmp_path / "config.toml").write_text("[daemon]\ngraceful_timeout = 25\n")
    assert resolve_graceful_timeout() == 25.0
    monkeypatch.setenv(ENV_GRACEFUL_TIMEOUT, "2.5")
    assert resolve_graceful_timeout() == 2.5
    assert resolve_graceful_timeout(0) == 0.0
    for bad in ("-1", "soon", "inf"):
        monkeypatch.setenv(ENV_GRACEFUL_TIMEOUT, bad)
        with pytest.raises(DaemonConfigError, match="graceful_timeout"):
            resolve_graceful_timeout()


@pytest.mark.asyncio
async def test_a_drain_lets_running_lines_finish_and_cancels_the_rest():
    registry = WorkspaceRegistry(idle_grace_seconds=10.0)
    quick = registry.add(_ws(), "quick")
    slow = registry.add(_ws(), "slow")
    short = asyncio.ensure_future(
        quick.runner.call(quick.runner.ws.shell("sleep 0.2; echo done"))
    )
    long = asyncio.ensure_future(
        slow.runner.call(slow.runner.ws.shell("sleep 30"))
    )
    await asyncio.sleep(0.05)
    started = time.monotonic()
    await registry.drain(1.0)
    assert registry.draining
    assert time.monotonic() - started < 5
    assert (await (await short).stdout_str()) == "done\n"
    with pytest.raises(MirageAbortError):
        await long
    await registry.close_all()


@pytest.mark.asyncio
async def test_a_drain_deadline_counts_a_capture_it_waits_behind():
    registry = WorkspaceRegistry(idle_grace_seconds=10.0)
    entry = registry.add(_ws(), "w")
    ws = entry.runner.ws
    line = asyncio.ensure_future(entry.runner.call(ws.shell("sleep 30")))
    await asyncio.sleep(0.05)

    async def capture() -> None:
        async with ws._quiesced(30):
            return

    snapshot = asyncio.ensure_future(entry.runner.call(capture()))
    await asyncio.sleep(0.05)
    started = time.monotonic()
    await registry.drain(0.3)
    assert time.monotonic() - started < 5
    with pytest.raises(MirageAbortError):
        await line
    await snapshot
    await registry.close_all()


@pytest.mark.asyncio
async def test_a_request_in_flight_holds_the_idle_exit_until_it_is_answered():
    # A grace of zero runs out the moment the last workspace goes, so the
    # event shows when the exit comes.
    registry = WorkspaceRegistry(idle_grace_seconds=0)
    registry.request_began()
    await registry.remove(registry.add(_ws(), "w").id)
    assert not registry.exit_event.is_set()
    registry.request_began()
    registry.request_ended()
    assert not registry.exit_event.is_set()
    registry.request_ended()
    assert registry.exit_event.is_set()


@pytest.mark.asyncio
async def test_a_workspace_made_by_a_request_in_flight_cancels_the_idle_exit():
    registry = WorkspaceRegistry(idle_grace_seconds=0)
    registry.request_began()
    await registry.remove(registry.add(_ws(), "w").id)
    entry = registry.add(_ws(), "v")
    registry.request_ended()
    assert not registry.exit_event.is_set()
    await registry.remove(entry.id)
    assert registry.exit_event.is_set()


@pytest.mark.asyncio
async def test_answered_requests_do_not_put_off_the_idle_exit():
    # A client that polls /v1/health while it waits for the daemon to go
    # sees it go: only a request still in flight holds the exit.
    registry = WorkspaceRegistry(idle_grace_seconds=0.1)
    await registry.remove(registry.add(_ws(), "w").id)
    for _ in range(6):
        registry.request_began()
        registry.request_ended()
        await asyncio.sleep(0.05)
    assert registry.exit_event.is_set()


@pytest.mark.asyncio
@pytest.mark.parametrize("ends", ["empty", "raises", "made"])
async def test_a_create_still_building_holds_the_idle_exit(ends):
    # A client that went away leaves its create building: the exit waits
    # for it, and goes unless it made a workspace.
    registry = WorkspaceRegistry(idle_grace_seconds=0)
    entry = registry.add(_ws(), "w")
    gate = asyncio.Event()

    async def build() -> None:
        async with registry.creating("v", "config") as admitted:
            assert admitted
            await gate.wait()
            if ends == "raises":
                raise RuntimeError("the build failed")
            if ends == "made":
                registry.add(_ws(), "v")

    building = asyncio.create_task(build())
    await asyncio.sleep(0)
    await registry.remove(entry.id)
    assert not registry.exit_event.is_set()
    gate.set()
    if ends == "raises":
        with pytest.raises(RuntimeError):
            await building
    else:
        await building
    assert registry.exit_event.is_set() is (ends != "made")


@pytest.mark.asyncio
@pytest.mark.parametrize("watched", [True, False])
async def test_an_exit_something_acts_on_ends_building(watched):
    # A server told to stop still answers until it stops listening: a
    # workspace built in between would be answered as created and go down
    # with it. An exit nothing acts on leaves the server as it was.
    registry = WorkspaceRegistry(idle_grace_seconds=0)
    registry.exit_watched = watched
    await registry.remove(registry.add(_ws(), "w").id)
    assert registry.exit_event.is_set()
    assert registry.draining is watched
