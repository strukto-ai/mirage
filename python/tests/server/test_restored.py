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

import copy
from typing import Any

import pytest

from mirage import Workspace
from mirage.cache.file.config import CacheConfig
from mirage.commands.cli.specs import BUILTIN_CLI_SPECS
from mirage.commands.cli.types import CLI, ScriptSource
from mirage.commands.spec.types import CommandSpec
from mirage.execution.process.config import ProcessPermissions
from mirage.policy.profile import command_tree, profile_from_dict
from mirage.server.restored import RULES, restored_config
from mirage.types import Ceilings
from mirage.vfs.ram import RAMVFS
from mirage.workspace.snapshot.keys import MountKey, StateKey, ToolKey
from mirage.workspace.snapshot.state import to_state_dict

# What a snapshot saves that sets nothing up: what ran, what was read, and
# where the agent was.
RECORDS = {
    StateKey.MIRAGE_VERSION,
    StateKey.DEFAULT_SESSION_ID,
    StateKey.HISTORY,
    StateKey.JOBS,
    StateKey.LINES,
    StateKey.PROCESS_RECORDS,
    StateKey.FINGERPRINTS,
    StateKey.LIVE_ONLY_MOUNTS,
    StateKey.NODES,
}
PLACED = {"mounts": {"/data": {"vfs": "ram"}}}
REDIS = {"type": "redis", "ttl": 5.0, "url": "redis://h:1/0"}
POINTER = {"from": "env", "ref": "", "key": "HOME"}
PROFILES: dict[str, Any] = {
    "open": {"env": {"OWN": POINTER}},
    "rules": {
        "commands": {"rm": "deny", "grep": {"-r": "ask"}},
        "command_limits": {"@line": {"timeout_seconds": 5}},
        "mounts": {"/data": {"mode": "write", "commands": {"cp": "deny"}}},
        "network": {"allowed_domains": ["a.com"]},
        "paths": {
            "hide": ["/data/x", {"patterns": ["*.key"], "reason": "keys"}],
            "show": {"/data/x/y": "read"},
        },
        "policy": {
            "pre_command": [
                {
                    "script": {"source": "x = 1", "language": "python"},
                    "runtime": "monty",
                    "env": {"KEY": POINTER},
                }
            ]
        },
        "processes": {"max": 7},
        "vars": {"hide": ["TOKEN", "AWS_*"]},
    },
}


async def _saved(*tools: CLI, **options: Any) -> dict[str, Any]:
    ws = Workspace({"/data": RAMVFS()}, **options)
    try:
        for tool in tools:
            ws.register_cli(tool.spec.name, tool)
        for name in options.get("profiles", {}):
            ws.create_session(name, profile=name)
            ws.create_session(
                f"{name}-read", profile=name, mounts={"/data": "read"}
            )
        return await to_state_dict(ws)
    finally:
        await ws.close()


def _view(
    state: dict[str, Any],
    override: dict[str, Any] | None = None,
    ceilings: Ceilings | None = None,
) -> dict[str, Any]:
    return restored_config(state, override, ceilings or Ceilings())


def _record(state: dict[str, Any], session_id: str) -> dict[str, Any]:
    return next(
        record
        for record in state[StateKey.SESSIONS]
        if record["session_id"] == session_id
    )


def _unseen(
    state: dict[str, Any],
    at: tuple[str | int, ...],
    key: str,
    override: dict[str, Any] | None,
) -> bool:
    """Whether a load shows the same config whatever ``key`` holds.

    Args:
        state (dict[str, Any]): the snapshot state.
        at (tuple[str | int, ...]): where in the state the key's mapping is.
        key (str): the key to change.
        override (dict[str, Any] | None): the load's override.
    """
    for other in (2**60, None, False):
        changed = copy.deepcopy(state)
        held: Any = changed
        for step in at:
            held = held[step]
        held[key] = other
        try:
            if _view(changed, override) != _view(state, override):
                return False
        except (AttributeError, KeyError, TypeError, ValueError):
            # It reads the key, and takes no such value there.
            return False
    return True


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("at", "keys", "override", "unseen"),
    [
        ((), StateKey, None, RECORDS),
        (
            ("cache",),
            ("limit", "max_drain_bytes", "entries"),
            None,
            {"entries"},
        ),
        (("mounts", 0), MountKey, None, {MountKey.INDEX, MountKey.ANCHOR}),
        (
            ("mounts", 0),
            MountKey,
            PLACED,
            {
                MountKey.INDEX,
                MountKey.ANCHOR,
                MountKey.VFS_CLASS,
                MountKey.VFS_REF,
                MountKey.VFS_STATE,
                MountKey.READ,
                MountKey.TTL,
            },
        ),
        (("tools", 0), ToolKey, None, {ToolKey.SCHEMA_SDL}),
    ],
    ids=["state", "cache", "mount", "overridden-mount", "tool"],
)
async def test_policy_sees_every_setting_a_snapshot_saves(
    at, keys, override, unseen
):
    state = await _saved(cache=CacheConfig(limit="1MB"))
    state[StateKey.TOOLS] = [{"name": "git", "spec": "git", "config": None}]
    assert state[StateKey.MOUNTS][0][MountKey.PREFIX] == "/data/"
    assert {k for k in keys if _unseen(state, at, k, override)} == unseen


@pytest.mark.asyncio
async def test_a_setting_an_older_snapshot_never_saved_is_not_shown():
    state = await _saved(code_mode_limits={"max_calls": 8})
    assert _view(state)["code_mode_limits"]["max_calls"] == 8
    del state[StateKey.CODE_MODE_LIMITS]
    assert "code_mode_limits" not in _view(state)


@pytest.mark.asyncio
async def test_a_cap_shows_where_it_is_not_the_server_s_default():
    ceilings = Ceilings(max_memory=1 << 20, max_env=1 << 10)
    state = await _saved(ceilings=ceilings)
    assert set(_view(state, ceilings=ceilings)) == {"mounts"}
    shown = _view(state)
    assert (shown["max_memory"], shown["max_env"]) == (1 << 20, 1 << 10)
    state[StateKey.MAX_MEMORY] = None
    assert _view(state, ceilings=ceilings)["max_memory"] is None


@pytest.mark.asyncio
async def test_an_override_hides_nothing_a_mount_keeps():
    state = await _saved()
    limits = {"cat": {"max_bytes": 1}}
    state[StateKey.MOUNTS][0].update(
        write="conditional",
        read="fresh",
        index_config=REDIS,
        sync={"mode": "never"},
        command_limits=limits,
    )
    block = {"vfs": "ram", "index": {"type": "ram"}, "mode": "exec"}
    kept = {
        "vfs": "ram",
        "mode": "read",
        "write": "conditional",
        "index": REDIS,
        "sync": {"mode": "never"},
    }
    shown = _view(state, {"mounts": {"/data": block}})["mounts"]["/data"]
    assert shown == {**kept, "command_limits": limits}
    block["command_limits"] = {"ls": {"max_lines": 2}}
    shown = _view(state, {"mounts": {"/data": block}})["mounts"]["/data"]
    assert shown == {**kept, "command_limits": block["command_limits"]}


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("fields", "interfaces"),
    [
        ({"mcp": {}, "mcp_only": True, "mcp_enabled": True}, None),
        ({"mcp": {}, "mcp_enabled": True}, {"cli": True}),
        ({"mcp": {}, "mcp_only": True, "mcp_enabled": False}, {"mcp": False}),
        ({"alias": "x"}, None),
        ({"alias": "y", "mcp_enabled": True}, {"cli": "y", "mcp": True}),
        (
            {"shell_enabled": False, "code_mode": False},
            {"cli": False, "code_mode": False},
        ),
        ({"program": "p", "code_mode": False}, None),
        ({"program": "p", "code_mode": True}, {"code_mode": True}),
    ],
)
async def test_a_tool_s_interfaces_show_where_a_config_must_name_them(
    fields, interfaces
):
    state = await _saved()
    state[StateKey.TOOLS] = [
        {"name": "x", "spec": "x", "config": None, **fields}
    ]
    assert _view(state)["tools"]["x"].get("interfaces") == interfaces


@pytest.mark.asyncio
async def test_a_graphql_tool_shows_its_own_schema():
    state = await _saved()
    state[StateKey.TOOLS] = [
        {
            "name": "x",
            "spec": "graphql",
            "config": {"base_url": "https://h/q"},
            "graphql": "query Q { a }",
            "schema_sdl": "type Query { a: Int }",
        }
    ]
    assert _view(state)["tools"]["x"]["config"] == {
        "base_url": "https://h/q",
        "schema_sdl": "type Query { a: Int }",
    }


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "source",
    [
        {"script": ScriptSource("print(1)", language="python")},
        {"program": "/opt/git", "machine": "lab"},
    ],
    ids=["script", "program"],
)
async def test_a_tool_with_its_own_source_is_no_built_in_of_its_name(source):
    tool = CLI(spec=CommandSpec(name="git"), **source)
    rules = {"commands": {"git": {"operands": {"push": "deny"}}}}
    state = await _saved(tool, profiles={"p": rules})
    assert set(_view(state)["profiles"]) == {"p"}


@pytest.mark.asyncio
async def test_a_tool_whose_package_is_missing_is_shown(monkeypatch):
    monkeypatch.setitem(BUILTIN_CLI_SPECS, "himalaya", "not_installed:CLI")
    state = await _saved()
    state[StateKey.TOOLS] = [{"name": "m", "spec": "himalaya", "config": None}]
    assert _view(state)["tools"] == {"m": {"source": {"cli": "himalaya"}}}


@pytest.mark.asyncio
async def test_a_session_shows_when_its_rules_are_not_its_profile_s():
    state = await _saved(profiles=PROFILES)
    assert set(_view(state)["profiles"]) == set(PROFILES)
    record = _record(state, "rules")
    for key in RULES:
        changed = copy.deepcopy(state)
        del _record(changed, "rules")[key]
        assert "session:rules" in _view(changed)["profiles"], key
    # Shown in the shape a profile has.
    record["profile"] = "open"
    shown = _view(state)["profiles"]["session:rules"]
    stated = profile_from_dict(PROFILES["rules"])
    grep = {"grep": {"--recursive": "ask"}}
    assert profile_from_dict(shown) == stated.model_copy(
        update={
            "commands": command_tree({"rm": "deny", **grep}),
            "processes": ProcessPermissions(max=7),
        }
    )


@pytest.mark.asyncio
async def test_a_session_outside_the_default_profile_shows():
    state = await _saved(profiles=PROFILES, profile="rules")
    assert "session:open" not in _view(state)["profiles"]
    _record(state, "open").update(profile=None, managed={})
    assert _view(state)["profiles"]["session:open"] == {}
