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
import logging

import pytest

from mirage.policy.match import Outcome
from mirage.policy.profile import (
    CompiledProfile,
    ProfilePolicies,
    ProfileSetup,
)
from mirage.policy.types import (
    CommandRule,
    Decision,
    HideReason,
    ProfileScript,
    Scope,
)
from mirage.rs.session import ShellVars
from mirage.runtime.types import ScriptSource
from mirage.shell.constants import DEFAULT_PATH
from mirage.shell.variable import ShellVar, with_value
from mirage.types import (
    HiddenPaths,
    HiddenVars,
    MountMode,
    ShowEntry,
    ShownPaths,
    Visibility,
)
from mirage.utils.clock import ManualClock
from mirage.utils.ids import SeededIdSource
from mirage.vfs.ram import RAMVFS
from mirage.workspace import Workspace
from mirage.workspace.mount.namespace.ram import RAMNamespaceStore
from mirage.workspace.session import SessionManager
from mirage.workspace.session.constants import OLDER_FORMAT
from mirage.workspace.session.session import vars_from_entries
from mirage.workspace.session.state import seed_var
from tests.fixtures.command_trees import trees


def _run(coro):
    return asyncio.run(coro)


def test_manager_default_session():
    mgr = SessionManager("default")
    s = mgr.get("default")
    assert s.session_id == "default"


def test_manager_stamps_sessions_on_its_clock():
    clock = ManualClock(start=1_000.0)
    mgr = SessionManager("default", clock=clock)
    clock.advance(5)
    created = mgr.create("other")
    assert mgr.get("default").created_at == 1_000.0
    assert created.created_at == 1_005.0


def test_manager_default_cwd():
    mgr = SessionManager("default")
    assert mgr.cwd == "/"
    mgr.cwd = "/data"
    assert mgr.cwd == "/data"
    assert mgr.get("default").cwd == "/data"


def test_manager_default_env():
    mgr = SessionManager("default")
    # A fresh session carries the seeded `$PWD`, `$PATH`, `$HOME`,
    # `$IFS`, `$OPTIND` and `$OPTERR`, nothing else.
    assert mgr.env == {
        "PWD": "/",
        "PATH": DEFAULT_PATH,
        "HOME": "/root",
        "IFS": " \t\n",
        "OPTIND": "1",
        "OPTERR": "1",
    }
    mgr.env = {"A": "1"}
    assert mgr.env == {"A": "1"}
    assert mgr.get("default").env == {"A": "1"}


def test_manager_create_session():
    mgr = SessionManager("default")
    s = mgr.create("worker-1")
    assert s.session_id == "worker-1"
    assert mgr.get("worker-1") is s


def test_manager_create_duplicate_raises():
    mgr = SessionManager("default")
    mgr.create("s1")
    with pytest.raises(ValueError, match="already exists"):
        mgr.create("s1")


def test_manager_get_missing_raises():
    mgr = SessionManager("default")
    with pytest.raises(KeyError):
        mgr.get("nonexistent")


def test_manager_list_sessions():
    mgr = SessionManager("default")
    mgr.create("s1")
    mgr.create("s2")
    sessions = mgr.list()
    ids = {s.session_id for s in sessions}
    assert ids == {"default", "s1", "s2"}


def test_manager_close_session():
    mgr = SessionManager("default")
    mgr.create("temp")
    _run(mgr.close("temp"))
    with pytest.raises(KeyError):
        mgr.get("temp")


def test_manager_close_default_raises():
    mgr = SessionManager("default")
    with pytest.raises(ValueError, match="Cannot close"):
        _run(mgr.close("default"))


def test_manager_close_missing_raises():
    mgr = SessionManager("default")
    with pytest.raises(KeyError):
        _run(mgr.close("nonexistent"))


def test_manager_sessions_isolated():
    mgr = SessionManager("default")
    s1 = mgr.create("s1")
    s2 = mgr.create("s2")
    seed_var(s1, "X", "from-s1")
    s1.cwd = "/s1"
    assert "X" not in s2.env
    assert s2.cwd == "/"


def test_manager_create_with_mount_modes():
    mgr = SessionManager("default")
    grants = {"/s3": MountMode.READ, "/slack": MountMode.WRITE}
    s = mgr.create("agent", mount_modes=grants)
    assert s.mount_modes == grants


def test_manager_create_default_unrestricted():
    mgr = SessionManager("default")
    s = mgr.create("worker")
    assert s.mount_modes is None


@pytest.mark.asyncio
async def test_a_session_at_rest_is_as_the_line_running_on_it_found_it():
    mgr = SessionManager("default")
    session = mgr.get("default")
    mgr.begin_line(session)
    session.vars["K"] = ShellVar(value="line")
    assert "K" not in mgr.at_rest("default").vars
    await mgr.end_line(session, "default")
    assert mgr.at_rest("default") is session


def test_a_session_at_rest_has_the_rules_restated_as_a_line_runs():
    mgr = SessionManager("default")
    mgr.begin_line(mgr.get("default"))
    rules = trees({"*": "deny", "cat": "allow"})
    mgr.restate_commands(lambda _rules: rules)
    assert mgr.at_rest("default").commands is rules


@pytest.mark.asyncio
async def test_a_session_at_rest_is_as_a_snapshot_restored_it():
    mgr = SessionManager("default")
    session = mgr.get("default")
    mgr.begin_line(session)
    session.vars = ShellVars.of({"K": ShellVar(value="restored")})
    await mgr.replace_from_snapshot([session])
    session.vars["K"] = ShellVar(value="line")
    assert mgr.at_rest("default").vars["K"].value == "restored"


@pytest.mark.asyncio
async def test_a_session_at_rest_is_none_closed_while_a_line_ran():
    mgr = SessionManager("default")
    mgr.begin_line(mgr.create("a"))
    await mgr.close("a")
    again = mgr.create("a")
    assert mgr.at_rest("a") is again


@pytest.mark.asyncio
async def test_a_session_at_rest_is_none_given_another_id_while_a_line_ran():
    mgr = SessionManager("minted")
    session = mgr.get("minted")
    mgr.begin_line(session)
    mgr.adopt_default("stored")
    await mgr.end_line(session, "minted")
    again = mgr.create("minted")
    assert mgr.at_rest("minted") is again
    assert mgr.at_rest("stored") is session


@pytest.mark.asyncio
async def test_nothing_is_left_counted_under_an_id_a_session_had():
    store = RAMNamespaceStore()
    mgr = SessionManager("minted", store=store)
    session = mgr.get("minted")
    counted = mgr.begin_line(session)
    mgr.adopt_default("stored")
    await mgr.end_line(session, counted)
    # One of that id has no line of its own now, so what runs in it is saved.
    await mgr.end_line(mgr.create("minted"), None)
    assert "minted" in await store.load()


@pytest.mark.asyncio
async def test_manager_hydrates_from_store():
    store = RAMNamespaceStore()
    await store.set(
        "restored",
        {
            "session_id": "restored",
            "cwd": "/w",
            "env": {"K": "v"},
            "created_at": 1.0,
            "mount_modes": {"/data": "read"},
            "functions": {"f": "f() { echo persisted; }"},
            "readonly_functions": ["f"],
            "exported_functions": ["f"],
        },
    )
    mgr = SessionManager("default", store=store)
    await mgr.ensure_loaded()
    s = mgr.get("restored")
    assert s.cwd == "/w"
    assert s.env == {
        "K": "v",
        "PWD": "/w",
        "PATH": DEFAULT_PATH,
        "IFS": " \t\n",
        "OPTIND": "1",
        "OPTERR": "1",
    }
    assert s.mount_modes == {"/data": MountMode.READ}
    assert s.functions == {"f": "f() { echo persisted; }"}
    assert s.readonly_functions == {"f"}
    assert s.exported_functions == {"f"}


@pytest.mark.asyncio
async def test_a_stored_session_past_max_env_refuses_the_load():
    store = RAMNamespaceStore()
    await store.set(
        "big",
        {"session_id": "big", "env": {"K": "x" * 300}, "created_at": 1.0},
    )
    mgr = SessionManager("default", store=store)
    mgr.max_env = 200
    with pytest.raises(ValueError, match="past max_env of 200 bytes"):
        await mgr.ensure_loaded()
    assert not mgr.has("big")


@pytest.mark.asyncio
async def test_a_stored_session_past_max_env_with_the_env_it_gains():
    store = RAMNamespaceStore()
    await store.set(
        "agent",
        {"session_id": "agent", "env": {"K": "x" * 100}, "created_at": 1.0},
    )
    seeds = vars_from_entries({"T": "y" * 100})
    mgr = SessionManager("default", store=store, seed_vars=dict(seeds))
    mgr.max_env = 200
    with pytest.raises(ValueError, match="past max_env of 200 bytes"):
        await mgr.ensure_loaded()
    assert not mgr.has("agent")


@pytest.mark.asyncio
async def test_a_local_session_wins_over_a_stored_one_past_max_env():
    store = RAMNamespaceStore()
    await store.set(
        "s1", {"session_id": "s1", "env": {"K": "x" * 300}, "created_at": 1.0}
    )
    mgr = SessionManager("default", store=store)
    mgr.max_env = 200
    mgr.create("s1")
    await mgr.ensure_loaded()
    assert "K" not in mgr.get("s1").env


@pytest.mark.asyncio
async def test_manager_hydration_local_wins():
    store = RAMNamespaceStore()
    await store.set("s1", {"session_id": "s1", "cwd": "/stale"})
    mgr = SessionManager("default", store=store)
    local = mgr.create("s1")
    local.cwd = "/fresh"
    await mgr.ensure_loaded()
    assert mgr.get("s1").cwd == "/fresh"


@pytest.mark.asyncio
async def test_manager_default_adopts_stored_fields():
    store = RAMNamespaceStore()
    await store.set(
        "default",
        {
            "session_id": "default",
            "cwd": "/w",
            "env": {"A": "1"},
            "functions": {"f": "f() { :; }"},
            "readonly_functions": ["f"],
            "exported_functions": ["f"],
        },
    )
    mgr = SessionManager("default", store=store)
    await mgr.ensure_loaded()
    assert mgr.get("default").functions == {"f": "f() { :; }"}
    assert mgr.get("default").readonly_functions == {"f"}
    assert mgr.get("default").exported_functions == {"f"}
    assert mgr.cwd == "/w"
    assert mgr.env == {
        "A": "1",
        "PWD": "/w",
        "PATH": DEFAULT_PATH,
        "IFS": " \t\n",
        "OPTIND": "1",
        "OPTERR": "1",
    }


@pytest.mark.asyncio
async def test_manager_default_adopts_stored_hidden_specs():
    # A restarted daemon must not wake up unrestricted: the stored
    # hidden shapes land on the default placeholder with the other
    # durable fields, or the first command after restart reads what
    # the spec hides and the next flush erases the restriction.
    store = RAMNamespaceStore()
    await store.set(
        "default",
        {
            "session_id": "default",
            "cwd": "/w",
            "env": {},
            "hidden_paths": {
                "paths": ["/s3/secrets"],
                "patterns": ["*.key"],
            },
            "hidden_vars": {
                "names": ["SLACK_TOKEN"],
                "patterns": [],
            },
        },
    )
    mgr = SessionManager("default", store=store)
    await mgr.ensure_loaded()
    default = mgr.get("default")
    assert default.visibility.paths == HiddenPaths(
        paths=("/s3/secrets",), patterns=("*.key",)
    )
    assert default.visibility.vars == HiddenVars(names=("SLACK_TOKEN",))


@pytest.mark.asyncio
async def test_manager_default_adopts_stored_path_axis():
    # The show half and the reasons table are durable restrictions like
    # the hides beside them: dropped here, a restarted daemon's carve-out
    # would vanish (every show subtree reads ENOENT again) and the next
    # flush would erase both from the store.
    store = RAMNamespaceStore()
    await store.set(
        "default",
        {
            "session_id": "default",
            "cwd": "/w",
            "env": {},
            "hidden_paths": {
                "paths": ["/repo"],
                "patterns": [],
            },
            "shown_paths": {
                "entries": [
                    {"path": "/repo/public", "mode": "read"},
                    {"path": "/repo/notes"},
                ],
            },
            "hide_reasons": [
                {
                    "patterns": ["/repo"],
                    "reason": "keep the bulk out of context",
                }
            ],
        },
    )
    mgr = SessionManager("default", store=store)
    await mgr.ensure_loaded()
    default = mgr.get("default")
    assert default.visibility.shown == ShownPaths(
        entries=(
            ShowEntry("/repo/public", MountMode.READ),
            ShowEntry("/repo/notes", None),
        )
    )
    assert default.hide_reasons == (
        HideReason(patterns=("/repo",), reason="keep the bulk out of context"),
    )


@pytest.mark.asyncio
async def test_manager_default_adopts_stored_scripts():
    # The profile's programs are a durable restriction like the hidden
    # shapes: a store written by a scripted deployment must not wake a
    # daemon configured without a default profile unjudged, and the
    # next flush must not erase the programs from the record.
    store = RAMNamespaceStore()
    await store.set(
        "default",
        {
            "session_id": "default",
            "cwd": "/w",
            "env": {},
            "scripts": {
                "pre_command": [
                    {
                        "profile": "judge",
                        "language": "python",
                        "source": "pass",
                        "runtime": "wasi",
                        "config": {"home": "/w"},
                    }
                ],
            },
        },
    )
    mgr = SessionManager("default", store=store)
    await mgr.ensure_loaded()
    expected = {
        "pre_command": (
            ProfileScript(
                profile="judge",
                script=ScriptSource("pass", language="python"),
                runtime="wasi",
                config={"home": "/w"},
            ),
        )
    }
    assert mgr.get("default").scripts == expected
    assert mgr.scripts_of("default") == expected


def test_manager_default_profile_shapes_the_default_session():
    mgr = SessionManager("default")
    mgr.default_profile = CompiledProfile(
        setup=ProfileSetup(env={"PAGER": "cat"}, cwd="/s3"),
        visibility=Visibility(
            paths=HiddenPaths(paths=("/s3/secrets",)),
            vars=HiddenVars(names=("SLACK_TOKEN",)),
        ),
        policies=ProfilePolicies(mount_modes={"/s3": MountMode.READ}),
    )
    default = mgr.get("default")
    assert default.mount_modes == {"/s3": MountMode.READ}
    assert default.visibility.paths == HiddenPaths(paths=("/s3/secrets",))
    assert default.visibility.vars == HiddenVars(names=("SLACK_TOKEN",))
    assert default.env["PAGER"] == "cat"
    assert default.cwd == "/s3"
    # None is "no default profile", not "clear the session".
    mgr.default_profile = None
    assert default.mount_modes == {"/s3": MountMode.READ}


@pytest.mark.asyncio
async def test_manager_default_profile_outranks_a_stale_record():
    # A record written before the profile existed (or under an older
    # one) must not wake the primary agent unrestricted: the document
    # wins the narrowing fields after hydration, the record keeps the
    # scratch state (cwd, env), and the next flush rewrites the record.
    store = RAMNamespaceStore()
    await store.set(
        "default",
        {
            "session_id": "default",
            "cwd": "/w",
            "env": {"A": "1"},
            "mount_modes": {"/s3": "write", "/other": "write"},
        },
    )
    mgr = SessionManager("default", store=store)
    mgr.default_profile = CompiledProfile(
        setup=ProfileSetup(cwd="/s3"),
        visibility=Visibility(paths=HiddenPaths(paths=("/s3/secrets",))),
        policies=ProfilePolicies(mount_modes={"/s3": MountMode.READ}),
    )
    await mgr.ensure_loaded()
    default = mgr.get("default")
    assert default.cwd == "/w"
    assert default.env["A"] == "1"
    assert default.mount_modes == {"/s3": MountMode.READ}
    assert default.visibility.paths == HiddenPaths(paths=("/s3/secrets",))
    await mgr.flush()
    stored = (await store.load())["default"]
    assert stored["mount_modes"] == {"/s3": "read"}
    assert stored["hidden_paths"] == {"paths": ["/s3/secrets"], "patterns": []}


@pytest.mark.asyncio
async def test_manager_flush_writes_through():
    store = RAMNamespaceStore()
    mgr = SessionManager("default", store=store)
    mgr.create("agent", mount_modes={"/s3": MountMode.READ})
    mgr.cwd = "/moved"
    await mgr.flush()
    entries = await store.load()
    assert entries["default"]["cwd"] == "/moved"
    assert entries["agent"]["mount_modes"] == {"/s3": "read"}


@pytest.mark.asyncio
async def test_manager_close_deletes_from_store():
    store = RAMNamespaceStore()
    mgr = SessionManager("default", store=store)
    mgr.create("gone")
    await mgr.flush()
    await mgr.close("gone")
    assert "gone" not in await store.load()


@pytest.mark.asyncio
async def test_sessions_persist_across_workspaces_on_shared_store():
    store = RAMNamespaceStore()
    ram = RAMVFS()
    ws_a = Workspace({"/data": ram}, mode=MountMode.EXEC, session_store=store)
    ws_a.create_session("narrow", mounts={"/data": "read"})
    await ws_a.flush_sessions()

    ws_b = Workspace({"/data": ram}, mode=MountMode.EXEC, session_store=store)
    result = await ws_b.shell(
        "echo blocked > /data/x.txt", session_id="narrow"
    )
    assert result.exit_code != 0


class CountingStore(RAMNamespaceStore):
    def __init__(self) -> None:
        super().__init__()
        self.cas_calls = 0

    async def cas_set(self, session_id, fields, expected_generation):
        self.cas_calls += 1
        return await super().cas_set(session_id, fields, expected_generation)


def test_flush_skips_clean_sessions():
    store = CountingStore()
    mgr = SessionManager("default", store=store)
    _run(mgr.flush())
    assert store.cas_calls == 1
    _run(mgr.flush())
    assert store.cas_calls == 1
    seed_var(mgr.get("default"), "K", "v")
    _run(mgr.flush())
    assert store.cas_calls == 2
    # A change that came back where it was (`TMP=x true`) writes nothing,
    # so it cannot carry stale records over another writer's newer ones.
    seed_var(mgr.get("default"), "K", "w")
    seed_var(mgr.get("default"), "K", "v")
    _run(mgr.flush())
    assert store.cas_calls == 2
    seed_var(mgr.get("default"), "K", "w")
    _run(mgr.flush())
    assert store.cas_calls == 3
    # Fetching a secret fills a value the record never saves, its pointer
    # standing in for it, so the fetch writes nothing either.
    session = mgr.get("default")
    session.vars["TOKEN"] = vars_from_entries(
        {"TOKEN": {"from": "aws-sm", "ref": "prod"}}
    )["TOKEN"]
    _run(mgr.flush())
    assert store.cas_calls == 4
    session.vars["TOKEN"] = with_value(session.vars["TOKEN"], "s3cret")
    _run(mgr.flush())
    assert store.cas_calls == 4


def test_flush_bumps_generation():
    store = RAMNamespaceStore()
    mgr = SessionManager("default", store=store)
    _run(mgr.flush())
    assert mgr.get("default").generation == 1
    mgr.get("default").cwd = "/data"
    _run(mgr.flush())
    assert mgr.get("default").generation == 2
    entries = _run(store.load())
    assert entries["default"]["generation"] == 2


def test_flush_conflict_adopts_stored_generation_and_retries():
    store = RAMNamespaceStore()
    mgr = SessionManager("default", store=store)
    # Another writer already advanced the record to generation 5.
    _run(
        store.set(
            "default",
            {
                "session_id": "default",
                "cwd": "/theirs",
                "env": {},
                "generation": 5,
            },
        )
    )
    mgr.get("default").cwd = "/ours"
    _run(mgr.flush())
    entries = _run(store.load())
    assert entries["default"]["cwd"] == "/ours"
    assert entries["default"]["generation"] == 6
    assert mgr.get("default").generation == 6


def test_flush_exhausted_retries_raise():
    class AlwaysConflict(RAMNamespaceStore):
        async def cas_set(self, session_id, fields, expected_generation):
            return False

    mgr = SessionManager("default", store=AlwaysConflict())
    mgr.get("default").cwd = "/data"
    with pytest.raises(RuntimeError, match="conflict"):
        _run(mgr.flush())


def test_hydrated_sessions_start_clean():
    store = CountingStore()
    seeded = {
        "session_id": "s2",
        "cwd": "/data",
        "env": {},
        "generation": 3,
    }
    _run(store.set("s2", seeded))
    mgr = SessionManager("default", store=store)
    _run(mgr.ensure_loaded())
    assert mgr.get("s2").generation == 3
    before = store.cas_calls
    _run(mgr.flush())
    # Only the locally created default session is dirty; the hydrated
    # one is clean until mutated.
    assert store.cas_calls == before + 1
    seed_var(mgr.get("s2"), "K", "v")
    _run(mgr.flush())
    entries = _run(store.load())
    assert entries["s2"]["generation"] == 4


def test_commands_of_answers_the_sessions_own_rules():
    mgr = SessionManager("default")
    early = mgr.create("early")
    own = trees({"*": "deny", "ls": "allow"})
    late = mgr.create("late")
    late.commands = own
    assert mgr.commands_of("late") is own
    # A session the profile never narrowed states no rules, and so does an
    # id the manager does not know (the empty id of an unbound entry point
    # included), unless a default profile says otherwise.
    assert mgr.commands_of("early") is None
    assert mgr.commands_of("nobody") is None
    assert mgr.commands_of("") is None
    assert early.commands is None
    # With a default profile compiled in, an unknown id answers its rules
    # rather than nothing, so an unbound entry point still fails toward
    # refusal.
    cat = trees({"*": "deny", "cat": "allow"})
    mgr.default_profile = CompiledProfile(
        policies=ProfilePolicies(commands=cat)
    )
    assert mgr.commands_of("nobody") == cat
    assert mgr.commands_of("") == cat


@pytest.mark.asyncio
async def test_manager_command_trees_ride_the_session_record():
    store = RAMNamespaceStore()
    own = trees({"*": "deny", "ls": "allow"}, mounts={"/w": {"rm": "deny"}})
    await store.set(
        "restored",
        {
            "session_id": "restored",
            "cwd": "/w",
            "env": {},
            "created_at": 1.0,
            "command_trees": [
                {"mount": "", "commands": {"*": "deny", "ls": "allow"}},
                {"mount": "/w", "commands": {"rm": "deny"}},
            ],
        },
    )
    mgr = SessionManager("default", store=store)
    await mgr.ensure_loaded()
    restored = mgr.get("restored")
    assert restored.commands == own
    assert mgr.commands_of("restored") is restored.commands
    await mgr.flush()
    stored = await store.load()
    assert stored["restored"]["command_trees"] == [
        {"mount": "", "commands": {"*": "deny", "ls": "allow"}},
        {"mount": "/w", "commands": {"rm": "deny"}},
    ]
    assert "commands" not in stored["restored"]


@pytest.mark.asyncio
async def test_a_record_with_flat_rules_loads_closed_and_drops_approvals(
    caplog,
):
    store = RAMNamespaceStore()
    await store.set(
        "old",
        {
            "session_id": "old",
            "cwd": "/w",
            "env": {},
            "created_at": 1.0,
            "commands": {"*": "deny", "ls": "allow"},
            "decisions": [],
        },
    )
    mgr = SessionManager("default", store=store)
    with caplog.at_level(logging.WARNING):
        await mgr.ensure_loaded()
    old = mgr.get("old")
    assert old.commands == OLDER_FORMAT
    assert old.decisions == ()
    assert "session old" in caplog.text
    assert caplog.text.count("older format") == 1


@pytest.mark.asyncio
async def test_manager_decisions_live_on_the_registered_session_and_persist():
    store = RAMNamespaceStore()
    mgr = SessionManager("default", store=store)
    await mgr.ensure_loaded()
    live = mgr.create("agent")
    assert mgr.decisions_of("agent") == ()
    rule = CommandRule(reason="sign-off", commands=("git push",))
    grant = Decision(
        id="d1",
        session_id="agent",
        command="git",
        argv=("push",),
        cwd="/repo",
        paths=(),
        reason="r",
        rule=rule,
        outcome=Outcome.ALLOW,
        scope=Scope.SESSION,
    )
    # Written by id onto the registered session, so a fork made before
    # or after reads the same answers through the manager, whatever
    # its own copy holds; durable at the next flush.
    fork = live.fork()
    mgr.set_decisions("agent", (grant,))
    assert live.decisions == (grant,)
    assert fork.decisions == ()
    assert mgr.decisions_of(fork.session_id) == (grant,)
    await mgr.flush()
    stored = (await store.load())["agent"]
    assert stored["decisions"][0]["scope"] == "session"
    # A manager reading that record back holds the grant.
    again = SessionManager("default", store=store)
    await again.ensure_loaded()
    assert again.decisions_of("agent") == (grant,)
    with pytest.raises(KeyError):
        mgr.decisions_of("nobody")


@pytest.mark.asyncio
async def test_manager_default_session_hydrates_its_decisions():
    store = RAMNamespaceStore()
    mgr = SessionManager("default", store=store)
    await mgr.ensure_loaded()
    rule = CommandRule(reason="sign-off", commands=("git push",))
    grant = Decision(
        id="d1",
        session_id="agent",
        command="git",
        argv=("push",),
        cwd="/repo",
        paths=(),
        reason="r",
        rule=rule,
        outcome=Outcome.ALLOW,
        scope=Scope.SESSION,
    )
    mgr.set_decisions("default", (grant,))
    await mgr.flush()
    # The default session takes the stored durable fields on reopen;
    # the grants are among them, so an approved line does not ask
    # again after a restart and the next flush keeps the grant.
    again = SessionManager("default", store=store)
    await again.ensure_loaded()
    assert again.decisions_of("default") == (grant,)
    await again.flush()
    assert (await store.load())["default"]["decisions"][0]["scope"] == (
        "session"
    )


def test_restore_seed_templates_later_sessions():
    mgr = SessionManager("default")
    assert not mgr.has_managed_env
    seed = vars_from_entries(
        {
            "TOKEN": {"from": "aws-sm", "ref": "prod"},
            "MODE": "x",
        }
    )
    mgr.restore_seed(seed)
    assert mgr.has_managed_env
    created = mgr.create("later")
    assert created.vars["MODE"].value == "x"
    assert created.vars["TOKEN"].managed is not None
    assert mgr.seed_vars == seed


def test_hydration_merges_env_entries_the_record_predates():
    """A pointer added to the env block after a record was written must
    reach the hydrated session; the record's own entries win per name."""
    store = RAMNamespaceStore()

    async def scenario():
        old = SessionManager("default", store=store)
        old.get("default").vars["KEPT"] = ShellVar(value="stored")
        old.create("agent")
        old.get("agent").vars["KEPT"] = ShellVar(value="agent")
        await old.ensure_loaded()
        await old.flush()
        seeds = vars_from_entries(
            {
                "TOKEN": {"from": "aws-sm", "ref": "prod"},
                "KEPT": "seeded",
            }
        )
        fresh = SessionManager("default", store=store, seed_vars=dict(seeds))
        await fresh.ensure_loaded()
        return fresh

    fresh = _run(scenario())
    assert fresh.get("default").vars["TOKEN"].managed is not None
    assert fresh.get("default").vars["KEPT"].value == "stored"
    assert fresh.get("agent").vars["TOKEN"].managed is not None
    assert fresh.get("agent").vars["KEPT"].value == "agent"
    assert fresh.has_managed_env


def test_merged_seed_lands_durably_on_the_next_flush():
    """Stamped after the baseline, like narrow: the store's record gains
    the new entry rather than needing a re-merge every restart."""
    store = RAMNamespaceStore()

    async def scenario():
        old = SessionManager("default", store=store)
        await old.ensure_loaded()
        await old.flush()
        seeds = vars_from_entries({"TOKEN": {"from": "aws-sm", "ref": "p"}})
        fresh = SessionManager("default", store=store, seed_vars=dict(seeds))
        await fresh.ensure_loaded()
        await fresh.flush()
        return await store.load()

    entries = _run(scenario())
    assert entries["default"]["managed"]["TOKEN"]["ref"] == "p"


@pytest.mark.asyncio
@pytest.mark.parametrize("failure", [False, True])
async def test_profile_changes_publish_only_after_persistence(
    monkeypatch, failure
):
    store = RAMNamespaceStore()
    mgr = SessionManager("default", store=store)
    original = CompiledProfile(
        visibility=Visibility(
            paths=HiddenPaths(paths=("/data/secret",)),
            vars=HiddenVars(names=("TOKEN",)),
        ),
        policies=ProfilePolicies(
            mount_modes={"/data": MountMode.READ},
            commands=trees({"*": "deny", "cat": "allow"}),
            scripts={
                "pre_command": (
                    ProfileScript(
                        profile="judge",
                        script=ScriptSource("pass", language="python"),
                        runtime="monty",
                    ),
                )
            },
        ),
    )
    mgr.default_profile = original
    seed_var(mgr.get("default"), "TOKEN", "t")
    await mgr.flush()
    session = mgr.get("default")
    before = session.to_dict()
    persisted = await store.load()
    entered, release = asyncio.Event(), asyncio.Event()
    cas_set = store.cas_set

    async def delayed_write(*args):
        entered.set()
        await release.wait()
        if failure:
            raise RuntimeError("store unavailable")
        return await cas_set(*args)

    monkeypatch.setattr(store, "cas_set", delayed_write)
    cleared = CompiledProfile()
    updating = asyncio.create_task(mgr.set_profile("default", cleared))
    try:
        await asyncio.wait_for(entered.wait(), 5)
        assert session.to_dict() == before
        assert session.vars.shell.hidden("TOKEN")
        assert mgr.commands_of("") == original.policies.commands
        assert mgr.scripts_of("") == original.policies.scripts
        session.cwd = "/changed-during-write"
        release.set()
        if failure:
            with pytest.raises(RuntimeError, match="store unavailable"):
                await updating
            before["cwd"] = session.cwd
            assert session.to_dict() == before
            assert await store.load() == persisted
            assert session.vars.shell.hidden("TOKEN")
            assert mgr.commands_of("") == original.policies.commands
            assert mgr.scripts_of("") == original.policies.scripts
        else:
            assert await updating is session
            assert session.mount_modes is None
            assert session.visibility.paths is None
            assert not session.vars.shell.hidden("TOKEN")
            assert mgr.commands_of("") is None
            assert mgr.scripts_of("") == {}
        assert session.cwd == "/changed-during-write"
        monkeypatch.setattr(store, "cas_set", cas_set)
        await mgr.flush()
        assert (await store.load())["default"] == session.to_dict()
    finally:
        release.set()
        await asyncio.gather(updating, return_exceptions=True)


@pytest.mark.asyncio
@pytest.mark.parametrize("failure", [False, True])
async def test_session_close_waits_for_profile_persistence(
    monkeypatch, failure
):
    store = RAMNamespaceStore()
    mgr = SessionManager("default", store=store)
    mgr.create("agent")
    entered, release = asyncio.Event(), asyncio.Event()
    cas_set = store.cas_set

    async def delayed_write(*args):
        entered.set()
        await release.wait()
        if failure:
            raise RuntimeError("store unavailable")
        return await cas_set(*args)

    monkeypatch.setattr(store, "cas_set", delayed_write)
    cleared = CompiledProfile()
    updating = asyncio.create_task(mgr.set_profile("agent", cleared))
    closing = None
    try:
        await asyncio.wait_for(entered.wait(), 5)
        closing = asyncio.create_task(mgr.close("agent"))
        await asyncio.sleep(0.02)
        assert not closing.done()
        release.set()
        await asyncio.gather(updating, return_exceptions=True)
        await closing
        with pytest.raises(KeyError):
            mgr.get("agent")
        assert "agent" not in await store.load()
    finally:
        release.set()
        await asyncio.gather(updating, return_exceptions=True)
        if closing is not None:
            await closing


class _StallableStore(RAMNamespaceStore):
    def __init__(self) -> None:
        super().__init__()
        self.stall = False

    async def cas_set(self, session_id, fields, expected_generation):
        if self.stall:
            await asyncio.Event().wait()
        return await super().cas_set(session_id, fields, expected_generation)


@pytest.mark.asyncio
async def test_cancelled_cas_set_rolls_back_the_generation():
    # This cancel lands while the store is still stalled, so the write
    # really never arrived: the session keeps the generation the store
    # knows and the next flush goes through instead of conflicting with
    # a writer that never was. The committed-then-cancelled case below
    # is the one a cancel cannot tell apart from this.
    store = _StallableStore()
    mgr = SessionManager("default", store=store)
    store.stall = True
    flushing = asyncio.create_task(mgr.flush())
    await asyncio.sleep(0.01)
    flushing.cancel()
    with pytest.raises(asyncio.CancelledError):
        await flushing
    assert mgr.get("default").generation == 0
    store.stall = False
    await mgr.flush()
    assert mgr.get("default").generation == 1


class _CommitThenCancelStore(RAMNamespaceStore):
    """A store whose CAS lands and is then cancelled on the way out.

    Not a contrivance: ``DiskRecordClient.cas_put`` releases its
    lockfile in a ``finally``, and a Redis or S3 response can be
    cancelled after the server committed. A cancelled flush therefore
    does not prove the write was refused.
    """

    def __init__(self) -> None:
        super().__init__()
        self.cancel_next = False

    async def cas_set(self, session_id: str, fields, expected_generation):
        placed = await super().cas_set(session_id, fields, expected_generation)
        if self.cancel_next:
            self.cancel_next = False
            raise asyncio.CancelledError
        return placed


@pytest.mark.asyncio
async def test_a_cancelled_cas_that_committed_is_rewritten_on_the_next_flush():
    # The rollback puts the generation back to what the store held
    # before, so a restored session serializes to exactly the baseline
    # the manager still believes it wrote. Trusting that baseline leaves
    # the store holding the aborted line's state with nothing dirty to
    # flush, and another workspace loads it.
    store = _CommitThenCancelStore()
    mgr = SessionManager("default", store=store)
    await mgr.ensure_loaded()
    session = mgr.get("default")

    session.cwd = "/base"
    await mgr.flush()
    assert (await store.load())["default"]["cwd"] == "/base"

    store.cancel_next = True
    session.cwd = "/mid"
    with pytest.raises(asyncio.CancelledError):
        await mgr.flush()
    assert (await store.load())["default"]["cwd"] == "/mid"

    # What the abort handler does: put the session back as it found it.
    session.cwd = "/base"
    await mgr.flush()
    assert (await store.load())["default"]["cwd"] == "/base"


@pytest.mark.asyncio
async def test_flush_of_closed_session_does_not_recreate_it():
    manager = SessionManager("default")
    manager.create("gone")
    await manager.flush("gone")
    await manager.close("gone")
    await manager.flush("gone")
    assert "gone" not in await manager.store.load()


async def _loaded_draws(store: RAMNamespaceStore, seed: int) -> list[int]:
    manager = SessionManager("default", store=store, ids=SeededIdSource(seed))
    await manager.ensure_loaded()
    draws: list[int] = []
    for sid in ("default", "agent"):
        draw = manager.get(sid).vars.shell.next_random()
        assert isinstance(draw, int)
        draws.append(draw)
    return draws


@pytest.mark.asyncio
async def test_loaded_sessions_draw_random_from_the_manager_ids():
    store = RAMNamespaceStore()
    first = SessionManager("default", store=store, ids=SeededIdSource(5))
    first.create("agent")
    seed_var(first.get("default"), "K", "v")
    seed_var(first.get("agent"), "K", "v")
    await first.flush()
    draws = await _loaded_draws(store, 5)
    assert draws == await _loaded_draws(store, 5)
    assert draws != await _loaded_draws(store, 6)
