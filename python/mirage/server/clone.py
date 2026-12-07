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

from mirage import Workspace
from mirage.secrets.config import SecretSource
from mirage.secrets.sources import resolve_config_secrets, resolve_sources_for
from mirage.shell.constants import BIN_PREFIX
from mirage.types import Limit
from mirage.utils.clock import parse_system_time
from mirage.utils.path import norm_dir
from mirage.vfs.history import HISTORY_PREFIX
from mirage.vfs.registry import build_vfs
from mirage.workspace.mount.spec import Mount
from mirage.workspace.mount.write_policy import coerce_write_policy
from mirage.workspace.snapshot import requires_vfs_override, to_state_dict
from mirage.workspace.snapshot.state import reusable_clis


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


async def override_clis(
    override: dict[str, Any] | None,
    declared: Mapping[str, "SecretSource | Mapping[str, Any]"] | None,
) -> dict[str, Any]:
    """The configs an override gives CLIs, by name, in place of the ones
    the source saved with their secrets redacted, each pointer read
    against the declarations the new workspace will run with.

    Shared by the clone and load entry points, whose ``override`` takes
    ``clis`` entries as a config writes them (``{cli, machine,
    config}``); the CLI itself is the source's, so only ``config`` is
    read. A pointer in it is read the way a yaml CLI's is, and the
    declared sources are built only when a config names one.

    Args:
        override (dict[str, Any] | None): the partial workspace config,
            as it arrived.
        declared (Mapping[str, SecretSource | Mapping[str, Any]] | None):
            the `secrets:` block the new workspace will run with.

    Raises:
        ValueError: an entry carries no ``config`` mapping.
    """
    value = (override or {}).get("clis")
    if value is None:
        return {}
    if not isinstance(value, dict) or not all(
        isinstance(entry, dict) and isinstance(entry.get("config"), dict)
        for entry in value.values()
    ):
        raise ValueError(
            "override clis entries need a config, as a config's clis do"
        )
    configs = {name: entry["config"] for name, entry in value.items()}
    sources = await resolve_sources_for(declared, list(configs.values()))
    return {
        name: await resolve_config_secrets(
            config, sources, f"clis.{name}.config"
        )
        for name, config in configs.items()
    }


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
    blocks = {
        prefix: (
            block["vfs"],
            block.get("config") or {},
            block.get("write"),
            block.get("command_limits") or {},
        )
        for prefix, block in override["mounts"].items()
        if isinstance(block, dict) and block.get("vfs") is not None
    }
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
    src_ws: Workspace, override: dict[str, Any] | None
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
            swap, ``clis`` entries whose ``config`` to use and
            ``system_time``.

    Returns:
        Workspace: a new, independent workspace.
    """
    async with src_ws._quiesced():
        return await clone(src_ws, override)


async def clone(
    src_ws: Workspace, override: dict[str, Any] | None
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
    # The clone reinstalls the source's CLIs live, as a copy does, so a
    # config saved with its secrets redacted keeps them; an override
    # naming a CLI's config replaces that config on the same spec.
    clis = reusable_clis(src_ws)
    for name, config in (await override_clis(override, secrets)).items():
        live = clis.get(name)
        clis[name] = (live[0], config) if isinstance(live, tuple) else config
    # The clone shares the source's remote mounts, whose clients run on
    # the source's clock, so it runs on that clock too.
    return await Workspace._from_state(
        state,
        mounts=merged,
        clis=clis,
        secrets=secrets,
        ceilings=src_ws.registry.ceilings,
        clock=src_ws.clock,
        system_time=override_system_time(override),
    )
