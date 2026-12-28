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

from collections.abc import Mapping
from typing import Any

from mirage.cache.file.config import CacheType
from mirage.io.config import IOConfig
from mirage.io.memory import MAX_BODY_BYTES, MAX_MEMORY
from mirage.runtime.types import CODE_MODE
from mirage.server.clone import override_tools
from mirage.types import DEFAULT_READ_SPEC, VFSName, WritePolicy
from mirage.utils.path import norm_dir
from mirage.workspace.code_mode.config import CodeModeLimits
from mirage.workspace.session.constants import MAX_ENV
from mirage.workspace.snapshot.keys import (
    CacheKey,
    MountKey,
    ScriptKey,
    StateKey,
    ToolKey,
    VFSStateKey,
)
from mirage.workspace.snapshot.state import (
    check_format_version,
    check_saved_entries,
    saved_vfs,
)

# The settings a snapshot always records, at the values a config that
# leaves them out gets: the config shown names the others only.
DEFAULTS: dict[StateKey, Any] = {
    StateKey.IO: IOConfig().model_dump(),
    StateKey.WRITE: WritePolicy.UNCONDITIONAL.value,
    StateKey.COMMAND_LIMITS: {},
    StateKey.PROFILES: {},
    StateKey.PROFILE: None,
    StateKey.PROCESSES: None,
    StateKey.NETWORK: True,
    StateKey.SYSTEM_TIME: None,
    StateKey.CODE_MODE: CODE_MODE,
    StateKey.CODE_MODE_LIMITS: CodeModeLimits().model_dump(),
}
CAPS = {
    StateKey.MAX_MEMORY: MAX_MEMORY,
    StateKey.MAX_ENV: MAX_ENV,
    StateKey.MAX_BODY_BYTES: MAX_BODY_BYTES,
}
SAVED = {*DEFAULTS, *CAPS, StateKey.CACHE, StateKey.TOOLS, StateKey.ENV}


def restored_config(
    state: dict[str, Any], override: dict[str, Any] | None
) -> dict[str, Any]:
    """The config a load builds, shaped as a create's, for the server's
    ``pre_workspace`` policies: everything the snapshot brings back, with
    the caller's override in place of what it replaces.

    A snapshot is the caller's own file, so what it holds is judged as a
    config they wrote. Anything a restore builds from the state has to
    show here.

    Args:
        state (dict[str, Any]): the snapshot state.
        override (dict[str, Any] | None): the load's override, as written.

    Raises:
        ValueError: the state holds what no workspace saves, or the
            override is malformed.
    """
    check_format_version(state)
    check_saved_entries(state)
    written = dict(override or {})
    # Of these settings a load takes only the time from its override, so
    # the rest show as saved: one written there would hide what is built.
    saved = dict(state)
    if written.get(StateKey.SYSTEM_TIME) is not None:
        saved[StateKey.SYSTEM_TIME] = written[StateKey.SYSTEM_TIME]
    view = {k: v for k, v in written.items() if k not in SAVED}
    for key, default in DEFAULTS.items():
        # One a snapshot from before it existed leaves out is restored as
        # its default.
        if saved.get(key, default) != default:
            view[key.value] = saved[key]
    for key, cap in CAPS.items():
        held = saved[key]
        if not isinstance(held, int) or held > cap:
            view[key.value] = held
    limit = state[StateKey.CACHE][CacheKey.LIMIT]
    if limit:
        view["cache"] = {"type": CacheType.RAM.value, "limit": limit}
    view["mounts"] = _mounts_of(state, view.get("mounts", {}))
    configs = override_tools(override)
    tools = {
        entry[ToolKey.NAME]: _tool_of(
            entry, configs.get(entry[ToolKey.NAME], entry[ToolKey.CONFIG])
        )
        for entry in state[StateKey.TOOLS]
    }
    if tools:
        view["tools"] = tools
    saved_env = state[StateKey.ENV] or {}
    env = {**(saved_env.get("env") or {}), **(saved_env.get("managed") or {})}
    if env:
        view["env"] = env
    profiles = state[StateKey.PROFILES]
    own = {}
    for record in state[StateKey.SESSIONS]:
        name = f"session:{record['session_id']}"
        held = _own_profile(record, env, profiles)
        if held and name in profiles:
            raise ValueError(f"the snapshot saves a profile named {name!r}")
        if held:
            own[name] = held
    if own:
        view["profiles"] = {**profiles, **own}
    return view


def _mounts_of(state: dict[str, Any], blocks: Any) -> dict[str, Any]:
    """The mounts a load builds, by prefix: an override's block where one
    is given, at the saved mode, else the saved mount as a block.

    Args:
        state (dict[str, Any]): the snapshot state.
        blocks (Any): the override's ``mounts``.
    """
    if not isinstance(blocks, dict):
        raise ValueError("override mounts must be a mapping")
    placed: dict[str, dict[str, Any]] = {}
    for prefix, block in blocks.items():
        if not isinstance(block, dict):
            raise ValueError("override mount entries must be mappings")
        if norm_dir(prefix) in placed:
            raise ValueError(f"override mounts name {prefix!r} twice")
        placed[norm_dir(prefix)] = block
    view: dict[str, Any] = {}
    for saved in state[StateKey.MOUNTS]:
        prefix = norm_dir(saved[MountKey.PREFIX])
        block = placed.pop(prefix, None)
        view[prefix.rstrip("/") or "/"] = {
            **(_saved_mount(saved, state) if block is None else block),
            "mode": saved[MountKey.MODE],
        }
    unmatched = {k.rstrip("/") or "/": block for k, block in placed.items()}
    return {**view, **unmatched}


def _saved_mount(
    saved: dict[str, Any], state: dict[str, Any]
) -> dict[str, Any]:
    """One saved mount as a config block, its settings named where they
    are not the ones a block leaving them out gets.

    Args:
        saved (dict[str, Any]): the ``mounts`` entry.
        state (dict[str, Any]): the state it is in, for the defaults its
            mounts inherit.
    """
    name, _ = saved_vfs(saved)
    block: dict[str, Any] = {"vfs": name}
    config = dict(saved[MountKey.VFS_STATE].get(VFSStateKey.CONFIG) or {})
    if name == VFSName.DISK:
        # A disk comes back at a root of its own, never the saved one.
        config.pop("root", None)
    if config:
        block["config"] = config
    read = (saved[MountKey.READ], saved[MountKey.TTL])
    if read != (DEFAULT_READ_SPEC.policy.value, DEFAULT_READ_SPEC.ttl):
        block["read"], block["ttl"] = read
    if saved[MountKey.WRITE] != state[StateKey.WRITE]:
        block["write"] = saved[MountKey.WRITE]
    for key, shown in (
        (MountKey.INDEX_CONFIG, "index"),
        (MountKey.SYNC, "sync"),
        (MountKey.COMMAND_LIMITS, "command_limits"),
    ):
        if saved.get(key):
            block[shown] = saved[key]
    return block


def _tool_of(
    entry: dict[str, Any], config: Mapping[str, Any] | None
) -> dict[str, Any]:
    """One saved tool as a config block.

    Args:
        entry (dict[str, Any]): the ``tools`` entry.
        config (Mapping[str, Any] | None): the config it is built with,
            the override's where one is given.
    """
    config = dict(config or {})
    machine = entry.get(ToolKey.MACHINE)
    source: dict[str, Any]
    if ToolKey.MCP in entry:
        machine = config.pop("machine", None)
        url = config.pop("url", None)
        command = {
            key: config.pop(key)
            for key in ("command", "args", "cwd")
            if config.get(key) is not None
        }
        source = {"mcp": command or url}
    elif ToolKey.OPENAPI in entry:
        source = {"openapi": config.pop("spec", None)}
    elif ToolKey.SCRIPT in entry:
        source = {"script": entry[ToolKey.SCRIPT][ScriptKey.SOURCE]}
    else:
        source = next(
            (
                {key.value: entry[key]}
                for key in (
                    ToolKey.GRAPHQL,
                    ToolKey.FUNCTIONS,
                    ToolKey.PROGRAM,
                )
                if key in entry
            ),
            {"cli": entry[ToolKey.SPEC]},
        )
    interfaces: dict[str, Any] = {}
    if entry.get(ToolKey.SHELL_ENABLED) is False:
        interfaces["cli"] = False
    elif ToolKey.ALIAS in entry:
        interfaces["cli"] = entry[ToolKey.ALIAS]
    if entry.get(ToolKey.MCP_ENABLED):
        interfaces["mcp"] = True
    if ToolKey.CODE_MODE in entry:
        interfaces["code_mode"] = entry[ToolKey.CODE_MODE]
    block = {
        "machine": machine,
        "runtime": entry.get(ToolKey.RUNTIME),
        "config": config,
        "interfaces": interfaces,
    }
    return {"source": source, **{k: v for k, v in block.items() if v}}


def _own_profile(
    record: dict[str, Any], env: dict[str, Any], profiles: dict[str, Any]
) -> dict[str, Any]:
    """What one session's record brings back that neither the workspace's
    env nor its profile states, as a profile of its own: a pointer read
    when the session names it, or a policy program run on its lines.

    Args:
        record (dict[str, Any]): the session's record.
        env (dict[str, Any]): the workspace's env entries.
        profiles (dict[str, Any]): the saved profile table.
    """
    profile = profiles.get(record.get("profile") or "") or {}
    stated = {**env, **(profile.get("env") or {})}
    pointers = {
        name: pointer
        for name, pointer in (record.get("managed") or {}).items()
        if not _same_pointer(stated.get(name), pointer)
    }
    policy = profile.get("policy") or {}
    programs = {}
    for method, entries in (record.get("scripts") or {}).items():
        held = [_program_of(entry, entry) for entry in entries]
        listed = [
            _program_of(entry["script"], entry)
            for entry in policy.get(method, [])
        ]
        if held != listed:
            programs[method] = held
    own = {"env": pointers, "policy": programs}
    return {key: value for key, value in own.items() if value}


def _same_pointer(entry: Any, pointer: dict[str, Any]) -> bool:
    return isinstance(entry, dict) and all(
        (entry.get(key) or "") == (pointer.get(key) or "")
        for key in ("from", "ref", "key")
    )


def _program_of(
    script: dict[str, Any], entry: dict[str, Any]
) -> dict[str, Any]:
    """A policy program as a profile states it, from a session's record or
    a saved profile, which spell its runtime's config apart.

    Args:
        script (dict[str, Any]): what holds the source and language.
        entry (dict[str, Any]): what holds the runtime and env.
    """
    runtime = entry["runtime"]
    config = entry.get("config") or {}
    if isinstance(runtime, dict):
        runtime, config = runtime["name"], runtime.get("config") or {}
    return {
        "script": {
            "source": script["source"],
            "language": script["language"],
        },
        "runtime": {"name": runtime, "config": config} if config else runtime,
        "env": entry.get("env") or {},
    }
