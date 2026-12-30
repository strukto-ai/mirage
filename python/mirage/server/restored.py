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

import logging
from collections.abc import Collection, Mapping
from typing import Any

from mirage.cache.file.config import CacheType
from mirage.commands.cli.specs import cli_spec_for, known_cli_names
from mirage.commands.cli.types import CLI
from mirage.execution.process.config import ProcessPermissions
from mirage.io.config import IOConfig
from mirage.io.constants import MAX_BODY_BYTES, MAX_MEMORY
from mirage.policy.profile import profile_from_dict
from mirage.policy.types import Grammar
from mirage.runtime.constants import CODE_MODE, IN_PROCESS
from mirage.server.clone import override_tools
from mirage.types import (
    DEFAULT_READ_SPEC,
    Ceilings,
    MountMode,
    VFSName,
    WritePolicy,
    under_ceiling,
    weaker_mode,
)
from mirage.utils.path import norm_dir
from mirage.workspace.code_mode.config import CodeModeLimits
from mirage.workspace.session.constants import DEFAULT_PROFILE, MAX_ENV
from mirage.workspace.session.resolve import (
    command_rules,
    compile_profile,
    narrow,
)
from mirage.workspace.session.session import SessionState
from mirage.workspace.session.validate import BUILTIN_GRAMMARS
from mirage.workspace.snapshot.constants import TOOL_SOURCES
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
    saved_tool_config,
    saved_vfs,
)

logger = logging.getLogger(__name__)

# The settings a snapshot records, at the values a config that leaves them
# out gets: the config shown names the others only.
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
    StateKey.MAX_MEMORY: MAX_MEMORY,
    StateKey.MAX_ENV: MAX_ENV,
    StateKey.MAX_BODY_BYTES: MAX_BODY_BYTES,
}
SAVED = {*DEFAULTS, StateKey.CACHE, StateKey.TOOLS, StateKey.ENV}
# What a session may do, by its record, which a restore takes as saved.
RULES = (
    "mount_modes",
    "hidden_paths",
    "shown_paths",
    "hide_reasons",
    "hidden_vars",
    "command_trees",
    "scripts",
    "command_limits",
    "network",
    "processes",
)


def restored_config(
    state: dict[str, Any],
    override: dict[str, Any] | None,
    ceilings: Ceilings,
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
        ceilings (Ceilings): the server's, which hold the defaults too.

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
    defaults = {
        **DEFAULTS,
        StateKey.MAX_MEMORY: under_ceiling(MAX_MEMORY, ceilings.max_memory),
        StateKey.MAX_ENV: under_ceiling(MAX_ENV, ceilings.max_env),
    }
    for key, default in defaults.items():
        # One a snapshot from before it existed leaves out is restored as
        # its default.
        if saved.get(key, default) != default:
            view[key.value] = saved[key]
    cache = state[StateKey.CACHE]
    if cache[CacheKey.LIMIT]:
        view["cache"] = {
            "type": CacheType.RAM.value,
            "limit": cache[CacheKey.LIMIT],
        }
        if cache[CacheKey.MAX_DRAIN_BYTES] is not None:
            view["cache"]["max_drain_bytes"] = cache[CacheKey.MAX_DRAIN_BYTES]
    view["mounts"] = _mounts_of(state, view.get("mounts", {}))
    configs = override_tools(override)
    tools = {}
    for entry in state[StateKey.TOOLS]:
        config = configs.get(entry[ToolKey.NAME])
        if config is None:
            config = saved_tool_config(entry)
        tools[entry[ToolKey.NAME]] = _tool_of(entry, config)
    if tools:
        view["tools"] = tools
    saved_env = state[StateKey.ENV] or {}
    env = {**(saved_env.get("env") or {}), **(saved_env.get("managed") or {})}
    if env:
        view["env"] = env
    profiles = state[StateKey.PROFILES]
    default = state[StateKey.PROFILE] or DEFAULT_PROFILE in profiles
    own = {}
    grammars = _grammars_of(state[StateKey.TOOLS], known_cli_names())
    given: dict[str | None, dict[str, Any]] = {}
    for record in state[StateKey.SESSIONS]:
        profile = record.get("profile")
        if not isinstance(profile, str) or profile not in profiles:
            profile = None
        if profile not in given:
            given[profile] = _rules_under(profile, state, grammars)
        held = _own_profile(record, profiles.get(profile), given[profile], env)
        # No session is created outside every profile where one is the
        # default.
        if held is None and profile is None and default:
            held = _profile_of(_rules_of(record))
        if held is None:
            continue
        name = f"session:{record['session_id']}"
        if name in profiles:
            raise ValueError(f"the snapshot saves a profile named {name!r}")
        own[name] = held
    if own:
        view["profiles"] = {**profiles, **own}
    return view


def _mounts_of(state: dict[str, Any], blocks: Any) -> dict[str, Any]:
    """The mounts a load builds, by prefix.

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
        view[prefix.rstrip("/") or "/"] = _mount_of(
            saved, placed.pop(prefix, None), state
        )
    # A block at a prefix the snapshot lacks mounts nothing, but its VFS is
    # built all the same.
    unmatched = {k.rstrip("/") or "/": block for k, block in placed.items()}
    return {**view, **unmatched}


def _mount_of(
    saved: dict[str, Any],
    placed: dict[str, Any] | None,
    state: dict[str, Any],
) -> dict[str, Any]:
    """One mount a load builds, as a config block, its settings named
    where they are not the ones a block leaving them out gets.

    An override replaces the backend, which is read by the default policy,
    and the command limits where it states any. The rest comes back as
    saved, whatever the override says (``build_mount_args``).

    Args:
        saved (dict[str, Any]): the ``mounts`` entry.
        placed (dict[str, Any] | None): the override's block at its prefix.
        state (dict[str, Any]): the state it is in, for the defaults its
            mounts inherit.
    """
    backend, read = placed, {}
    if backend is None:
        name, _ = saved_vfs(saved)
        config = dict(saved[MountKey.VFS_STATE].get(VFSStateKey.CONFIG) or {})
        if name == VFSName.DISK:
            # A disk comes back at a root of its own, never the saved one.
            config.pop("root", None)
        backend = {"vfs": name, "config": config}
        policy, ttl = saved[MountKey.READ], saved[MountKey.TTL]
        if (policy, ttl) != (DEFAULT_READ_SPEC.policy, DEFAULT_READ_SPEC.ttl):
            read = {"read": policy, "ttl": ttl}
    write = saved[MountKey.WRITE]
    rest = {
        "write": None if write == state[StateKey.WRITE] else write,
        "config": backend.get("config"),
        "index": saved.get(MountKey.INDEX_CONFIG),
        "sync": saved.get(MountKey.SYNC),
        "command_limits": backend.get("command_limits")
        or saved.get(MountKey.COMMAND_LIMITS),
    }
    return {
        "vfs": backend.get("vfs"),
        "mode": saved[MountKey.MODE],
        **read,
        **{key: value for key, value in rest.items() if value},
    }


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
    name = entry[ToolKey.NAME]
    alias = entry.get(ToolKey.ALIAS, name)
    shell = entry.get(ToolKey.SHELL_ENABLED, not entry.get(ToolKey.MCP_ONLY))
    # What a config that names no interfaces gets.
    default = {
        "cli": ToolKey.MCP not in entry,
        "mcp": ToolKey.MCP in entry,
        "code_mode": ToolKey.PROGRAM not in entry,
    }
    built = {
        "cli": (alias == name or alias) if shell else False,
        "mcp": entry.get(ToolKey.MCP_ENABLED, False),
        "code_mode": entry.get(ToolKey.CODE_MODE, default["code_mode"]),
    }
    interfaces = {k: v for k, v in built.items() if v != default[k]}
    block = {
        "machine": None if machine == IN_PROCESS else machine,
        "runtime": entry.get(ToolKey.RUNTIME),
        "config": config,
        "interfaces": interfaces,
    }
    return {"source": source, **{k: v for k, v in block.items() if v}}


def _named_cli(entry: dict[str, Any], known: Collection[str]) -> CLI | None:
    """The CLI a saved tool names, None for one with a source of its own,
    whatever its name, and for a CLI this server lacks.

    Args:
        entry (dict[str, Any]): the ``tools`` entry.
        known (Collection[str]): the names CLIs go by here.
    """
    name = entry[ToolKey.SPEC]
    if name not in known or any(key in entry for key in TOOL_SOURCES):
        return None
    try:
        return cli_spec_for(name)
    except ImportError as e:
        logger.debug("cli %s is not installed: %s", name, e)
        return None


def _grammars_of(
    tools: list[dict[str, Any]], known: Collection[str]
) -> dict[str, Grammar]:
    """The grammars a profile's command rules are read with: the built-in
    commands' and those of the CLIs the saved tools name. A rule on any
    other command stays as written.

    Args:
        tools (list[dict[str, Any]]): the ``tools`` entries.
        known (Collection[str]): the names CLIs go by here.
    """
    grammars = dict(BUILTIN_GRAMMARS)
    for entry in tools:
        cli = _named_cli(entry, known)
        if cli is not None:
            head = entry.get(ToolKey.ALIAS, entry[ToolKey.NAME])
            grammars[head] = Grammar(cli.spec, tree=True)
    return grammars


def _rules_under(
    name: str | None, state: dict[str, Any], grammars: Mapping[str, Grammar]
) -> dict[str, Any]:
    """What a session created under a saved profile records of its rules.

    Args:
        name (str | None): the profile, None for no profile.
        state (dict[str, Any]): the snapshot state.
        grammars (Mapping[str, Grammar]): what its command rules are read
            with (``_grammars_of``).
    """
    profile = None
    if name is not None:
        profile = profile_from_dict(state[StateKey.PROFILES][name])
    processes = state[StateKey.PROCESSES]
    if processes is not None:
        processes = ProcessPermissions.model_validate(processes)
    commands = command_rules(profile, None, grammars, defer=True)
    session = SessionState(session_id="")
    narrow(session, compile_profile(profile, name, processes, commands))
    return _rules_of(session.to_dict(variables=False))


def _rules_of(record: dict[str, Any]) -> dict[str, Any]:
    """The rules a session's record holds. A command tree its inline
    permissions added is left out: it only refuses more.

    Args:
        record (dict[str, Any]): the session's record.
    """
    rules = {key: record.get(key) for key in RULES}
    trees = rules["command_trees"] or []
    rules["command_trees"] = [t for t in trees if not t.get("inline")]
    return {key: rule for key, rule in rules.items() if rule not in (None, [])}


def _own_profile(
    record: dict[str, Any],
    profile: dict[str, Any] | None,
    given: dict[str, Any],
    env: dict[str, Any],
) -> dict[str, Any] | None:
    """What one session's record brings back that neither the workspace's
    env nor its profile states, as a profile of its own: a pointer read
    when the session names it, and its rules where they are not the ones
    its profile gives. None when it brings back nothing of the kind.

    Args:
        record (dict[str, Any]): the session's record.
        profile (dict[str, Any] | None): the saved profile it names.
        given (dict[str, Any]): the rules that profile gives.
        env (dict[str, Any]): the workspace's env entries.
    """
    stated = (profile or {}).get("env") or {}
    pointers = {
        name: pointer
        for name, pointer in (record.get("managed") or {}).items()
        if not _same_pointer(stated.get(name, env.get(name)), pointer)
    }
    held = _rules_of(record)
    own = None if _same_rules(held, given) else _profile_of(held)
    return {**(own or {}), "env": pointers} if pointers else own


def _same_rules(held: dict[str, Any], given: dict[str, Any]) -> bool:
    """Whether a session holds the rules its profile gives, but for a mount
    at a weaker mode, which a session may be created with.

    Args:
        held (dict[str, Any]): the session's rules (``_rules_of``).
        given (dict[str, Any]): the profile's (``_rules_under``).
    """
    modes = held.get("mount_modes", {})
    return {**held, "mount_modes": None} == {
        **given,
        "mount_modes": None,
    } and all(
        prefix in modes
        and weaker_mode(MountMode(modes[prefix]), MountMode(mode))
        == modes[prefix]
        for prefix, mode in given.get("mount_modes", {}).items()
    )


def _profile_of(rules: dict[str, Any]) -> dict[str, Any]:
    """A session's rules as the profile that states them.

    Args:
        rules (dict[str, Any]): the rules (``_rules_of``).
    """
    profile: dict[str, Any] = {
        key: rules[key]
        for key in ("command_limits", "network", "processes")
        if key in rules
    }
    mounts: dict[str, dict[str, Any]] = {
        prefix: {"mode": mode}
        for prefix, mode in rules.get("mount_modes", {}).items()
    }
    for tree in rules.get("command_trees", []):
        at = mounts.setdefault(tree["mount"], {}) if tree["mount"] else profile
        at["commands"] = tree["commands"]
    paths: dict[str, Any] = {}
    if "hidden_paths" in rules:
        hidden = rules["hidden_paths"]
        paths["hide"] = [*hidden["paths"], *hidden["patterns"]]
    if "shown_paths" in rules:
        paths["show"] = {
            entry["path"]: entry.get("mode")
            for entry in rules["shown_paths"]["entries"]
        }
    if "hide_reasons" in rules:
        paths["reasons"] = rules["hide_reasons"]
    if mounts:
        profile["mounts"] = mounts
    if paths:
        profile["paths"] = paths
    if "hidden_vars" in rules:
        names = rules["hidden_vars"]
        profile["vars"] = {"hide": [*names["names"], *names["patterns"]]}
    if "scripts" in rules:
        profile["policy"] = {
            method: [_program_of(entry) for entry in entries]
            for method, entries in rules["scripts"].items()
        }
    return profile


def _same_pointer(entry: Any, pointer: dict[str, Any]) -> bool:
    return isinstance(entry, dict) and all(
        (entry.get(key) or "") == (pointer.get(key) or "")
        for key in ("from", "ref", "key")
    )


def _program_of(entry: dict[str, Any]) -> dict[str, Any]:
    """A policy program as a profile states it, from a session's record.

    Args:
        entry (dict[str, Any]): the program's entry in the record.
    """
    runtime, config = entry["runtime"], entry.get("config")
    return {
        "script": {"source": entry["source"], "language": entry["language"]},
        "runtime": {"name": runtime, "config": config} if config else runtime,
        "env": entry.get("env") or {},
    }
