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

from collections.abc import Callable, Iterable, Mapping
from typing import Any

from mirage import Workspace
from mirage.commands.cli.types import CLI
from mirage.core.graphql.types import GraphQLSource
from mirage.core.history.constants import HISTORY_PREFIX
from mirage.secrets.config import SecretSource
from mirage.secrets.sources import resolve_config_secrets, resolve_sources_for
from mirage.shell.constants import BIN_PREFIX
from mirage.types import Limit
from mirage.utils.clock import parse_system_time
from mirage.utils.path import norm_dir
from mirage.vfs.registry import build_vfs
from mirage.workspace.mount.spec import Mount
from mirage.workspace.mount.write_policy import coerce_write_policy
from mirage.workspace.snapshot import requires_vfs_override, to_state_dict
from mirage.workspace.snapshot.state import reusable_tools
from mirage.workspace.tools.config import stdio_command


def override_system_time(override: dict[str, Any] | None) -> str | None:
    """The time an override starts the new workspace's clock at, None to
    keep the one its source recorded.

    Shared by the clone and load entry points, whose ``override`` takes
    ``system_time`` as a config does.

    Args:
        override (dict[str, Any] | None): the partial workspace config,
            as it arrived.

    Raises:
        ValueError: it is not an ISO 8601 instant with an offset.
    """
    value = (override or {}).get("system_time")
    if value is None:
        return None
    if not isinstance(value, str):
        raise ValueError("override system_time must be a string")
    parse_system_time(value)
    return value


def override_tools(override: dict[str, Any] | None) -> dict[str, Any]:
    """Restore redacted tool settings by source name, preserving saved handlers.

    Args:
        override (dict[str, Any] | None): a full or partial workspace document.
    """
    tools = (override or {}).get("tools")
    if tools is None:
        return {}
    if not isinstance(tools, dict):
        raise ValueError("override tools must be a mapping")
    out: dict[str, Any] = {}
    for name, entry in tools.items():
        if isinstance(entry, dict) and "connection" in entry:
            raise ValueError("tool overrides cannot bind a connection")
        if (
            not isinstance(entry, dict)
            or not isinstance(entry.get("config", {}), dict)
            or not ("config" in entry or "source" in entry)
        ):
            raise ValueError("override tools entries need a config or source")
        source = entry.get("source", {})
        interfaces = entry.get("interfaces", {})
        if not isinstance(source, dict) or not isinstance(interfaces, dict):
            raise ValueError(
                "override tool source and interfaces must be mappings"
            )
        config = dict(entry.get("config", {}))
        stdio = stdio_command(source)
        if stdio is not None:
            config.update(stdio, machine=entry.get("machine"))
        elif "mcp" in source:
            config["url"] = source["mcp"]
        if "openapi" in source:
            config["spec"] = source["openapi"]
        out[name] = config
    return out


async def build_override_mounts(
    override: dict[str, Any] | None,
    declared: Mapping[str, "SecretSource | Mapping[str, Any]"] | None,
) -> dict[str, Any]:
    """Build the mounts an override supplies, against the declarations
    the new workspace will run with.

    Shared by the clone and load entry points, which both take the same
    ``mounts: {<prefix>: {vfs, config, write, command_limits}}`` shape.
    An override mount reads a pointer the way a yaml one does: `build_vfs`
    is sync, so the credential is fetched before it. The declared sources are
    built only when an override config names one, so an override that
    swaps a RAM mount never reads a bootstrap file.

    Args:
        override (dict[str, Any] | None): the partial workspace config,
            as it arrived.
        declared (Mapping[str, SecretSource | Mapping[str, Any]] | None):
            the `secrets:` block the new workspace will run with.

    Returns:
        dict[str, Any]: prefix -> built VFS, empty when the
            override names no mount.
    """
    if not override or "mounts" not in override:
        return {}
    mounts = override["mounts"]
    if not isinstance(mounts, dict):
        raise ValueError("override mounts must be a mapping")
    blocks = {}
    for prefix, block in mounts.items():
        if not isinstance(block, dict):
            raise ValueError("override mount entries must be mappings")
        if "connection" in block:
            raise ValueError("mount overrides cannot bind a connection")
        vfs = block.get("vfs")
        if not isinstance(vfs, str) or not vfs.strip():
            raise ValueError("override mounts need a nonempty vfs name")
        for key in ("config", "command_limits"):
            if block.get(key) is not None and not isinstance(block[key], dict):
                raise ValueError(f"override mount {key} must be a mapping")
        blocks[prefix] = (
            vfs,
            block.get("config") or {},
            block.get("write"),
            block.get("command_limits") or {},
        )
    sources = await resolve_sources_for(
        declared, [config for _, config, _, _ in blocks.values()]
    )
    out: dict[str, Any] = {}
    for prefix, (vfs_name, config, write, limits) in blocks.items():
        built = build_vfs(
            vfs_name,
            await resolve_config_secrets(
                config, sources, f"mounts.{prefix}.config"
            ),
        )
        out[norm_dir(prefix)] = Mount(
            vfs=built,
            vfs_ref=vfs_name,
            write=coerce_write_policy(write) if write is not None else None,
            command_limits={
                name: Limit.model_validate(limit)
                for name, limit in limits.items()
            },
        )
    return out


def _existing_redacted_mounts(
    ws: Workspace, state: dict[str, Any], skip: set[str]
) -> dict[str, Any]:
    auto_prefixes = {
        "/dev/",
        norm_dir(HISTORY_PREFIX),
        norm_dir(BIN_PREFIX),
    }
    prefix_to_vfs = {
        m.prefix: m.vfs
        for m in ws._registry.mounts()
        if m.prefix not in auto_prefixes
    }
    out: dict[str, Any] = {}
    for m in state["mounts"]:
        prefix = m["prefix"]
        if norm_dir(prefix) in skip:
            continue
        if requires_vfs_override(m) and prefix in prefix_to_vfs:
            out[prefix] = prefix_to_vfs[prefix]
    return out


async def clone_workspace_with_override(
    src_ws: Workspace,
    override: dict[str, Any] | None,
    *,
    capture_tools: Callable[[Iterable[str]], None] | None = None,
) -> Workspace:
    """Snapshot ``src_ws`` and rebuild a fresh workspace from state.

    Behavior:
        * Local mounts (RAM, Disk) are reconstructed fresh, so the
          clone's writes never touch the original's data.
        * Remote mounts (S3, Redis, GDrive, ...) that redact secrets
          or connection material are reused from the original by default
          -- they share connection pools and bucket data.
        * If ``override`` supplies a fresh VFS for a prefix, that
          VFS replaces the reused one -- e.g. point the clone at
          a different S3 bucket.
        * CLIs are reinstalled from the original's live installs, so
          a config saved with its secrets redacted keeps them; an
          ``override`` config for one replaces it.
        * ``override``'s ``system_time`` starts the clone's clock
          there, in place of the original's.

    Args:
        src_ws (Workspace): the source workspace.
        override (dict[str, Any] | None): partial workspace config
            with ``mounts: {<prefix>: {vfs, config, write, command_limits}}`` entries to
            swap, ``tools`` entries whose ``config`` to use and
            ``system_time``.
        capture_tools (Callable[[Iterable[str]], None] | None): record
            source names with their live settings before reconstruction.

    Returns:
        Workspace: a new, independent workspace.
    """
    async with src_ws._quiesced():
        return await clone(src_ws, override, capture_tools)


async def clone(
    src_ws: Workspace,
    override: dict[str, Any] | None,
    capture_tools: Callable[[Iterable[str]], None] | None,
) -> Workspace:
    state = await to_state_dict(src_ws)
    # Same-process, so the declarations travel with the clone the way
    # a reused remote VFS does: the state carries the env
    # pointers but never the `secrets:` block behind them. An override
    # naming its own wins, the way a mount override does, so a staging
    # clone does not keep reading production accounts.
    supplied = (override or {}).get("secrets")
    secrets = supplied if supplied is not None else src_ws.declared_sources
    override_mounts = await build_override_mounts(override, secrets)
    existing = _existing_redacted_mounts(
        src_ws, state, skip=set(override_mounts)
    )
    merged = {**existing, **override_mounts}
    tools = reusable_tools(src_ws)
    if capture_tools is not None:
        capture_tools(tools.keys())
    for name, config in override_tools(override).items():
        live = tools.get(name)
        # A GraphQL tool is made again from the saved source, as load does,
        # since its config says which operations it has.
        graphql = (
            isinstance(live, tuple)
            and isinstance(live[0], CLI)
            and isinstance(live[0].source, GraphQLSource)
        )
        tools[name] = (
            (live[0], config)
            if isinstance(live, tuple) and not graphql
            else config
        )
    # The clone shares the source's remote mounts, whose clients run on
    # the source's clock, so it runs on that clock too.
    return await Workspace._from_state(
        state,
        mounts=merged,
        tools=tools,
        secrets=secrets,
        ceilings=src_ws.registry.ceilings,
        clock=src_ws.clock,
        system_time=override_system_time(override),
    )
