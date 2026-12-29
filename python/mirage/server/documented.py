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
from collections.abc import Callable, Iterable
from typing import Any

from pydantic import BaseModel

from mirage.commands.cli.specs import cli_name, cli_spec_for, known_cli_names
from mirage.config import expand_mounts
from mirage.core.graphql.config import GraphQLConfig
from mirage.core.mcp.config import MCPConfig
from mirage.core.openapi.config import OpenAPIConfig
from mirage.execution.process.config import ProcessPermissions
from mirage.policy.profile import (
    SessionProfile,
    parse_program,
    profile_to_dict,
    program_to_dict,
)
from mirage.secrets.config import EnvVar
from mirage.server.resources.fields import vfs_model, written_config
from mirage.types import MountMode, ReadPolicy, WritePolicy, parse_mount_mode
from mirage.utils.path import norm, norm_dir
from mirage.workspace.mount.read_policy import coerce_read_policy
from mirage.workspace.mount.write_policy import coerce_write_policy
from mirage.workspace.tools.registry import tool_name
from mirage.workspace.tools.types import CLIInstall, ToolInstall

logger = logging.getLogger(__name__)

# The settings a loader takes in any letter case, a mode by an alias too.
WORDS: dict[str, Callable[[str], MountMode | ReadPolicy | WritePolicy]] = {
    "mode": lambda value: parse_mount_mode(value.lower()),
    "read": coerce_read_policy,
    "write": coerce_write_policy,
}


def documented_config(
    config: dict[str, Any], installed: Iterable[ToolInstall] = ()
) -> dict[str, Any]:
    """A config as the docs write one, for the server's ``pre_workspace``
    policies: each mount at its ``/prefix``, each setting under one name
    and each mode in one word, whichever the caller used of those a
    loader takes.

    Args:
        config (dict[str, Any]): a create's config, a clone's override, or
            what a load rebuilds.
        installed (Iterable[ToolInstall]): the tools a clone's override
            gives new settings.

    Raises:
        ValueError: two mounts share a prefix, or a loader takes no such
            value.
    """
    view = _worded(config)
    mounts = config.get("mounts")
    if isinstance(mounts, dict):
        view["mounts"] = _mounts_of(mounts)
    tools = config.get("tools")
    if isinstance(tools, dict):
        held = {tool_name(install): install for install in installed}
        view["tools"] = {
            name: _tool_of(block, held.get(name))
            for name, block in tools.items()
        }
    env = config.get("env")
    if isinstance(env, dict):
        view["env"] = {
            name: written_config(EnvVar, entry)
            if isinstance(entry, dict)
            else entry
            for name, entry in env.items()
        }
    profiles = config.get("profiles")
    if isinstance(profiles, dict):
        view["profiles"] = {
            name: profile_to_dict(SessionProfile.model_validate(doc))
            for name, doc in profiles.items()
        }
    route = config.get("route_policy")
    if route is not None:
        view["route_policy"] = program_to_dict(parse_program(route))
    processes = config.get("processes")
    if processes is not None:
        stated = ProcessPermissions.model_validate(processes)
        view["processes"] = stated.model_dump(mode="json", exclude_unset=True)
    return view


def _worded(block: dict[str, Any]) -> dict[str, Any]:
    """A block with each of its ``WORDS`` settings in the docs' word for it.

    Args:
        block (dict[str, Any]): a config, or one of its mounts.
    """
    out = dict(block)
    for key, word in WORDS.items():
        if isinstance(out.get(key), str):
            out[key] = word(out[key]).value
    return out


def _mounts_of(mounts: dict[str, Any]) -> dict[str, Any]:
    """The mounts by prefix, one that names a machine as its block.

    Args:
        mounts (dict[str, Any]): the ``mounts`` as written.
    """
    placed: dict[str, Any] = {}
    for prefix, block in expand_mounts(mounts).items():
        if norm(prefix) in placed:
            raise ValueError(f"duplicate mount prefix: {norm_dir(prefix)!r}")
        placed[norm(prefix)] = (
            _mount_of(block) if isinstance(block, dict) else block
        )
    return placed


def _mount_of(block: dict[str, Any]) -> dict[str, Any]:
    """One mount. A VFS named as code shows its config as written, since
    asking it for its names would run it.

    Args:
        block (dict[str, Any]): the block as written.
    """
    out = _worded(block)
    vfs, config = block.get("vfs"), block.get("config")
    if isinstance(vfs, str) and ":" not in vfs and isinstance(config, dict):
        model = vfs_model(vfs)
        if model is not None:
            out["config"] = written_config(model, config)
    return out


def _tool_of(block: Any, installed: ToolInstall | None) -> Any:
    """One tool. An override's settings go to the tool ``installed`` under
    its name, whatever source it writes.

    Args:
        block (Any): the block as written.
        installed (ToolInstall | None): the tool, for an override.
    """
    if not isinstance(block, dict):
        return block
    out = dict(block)
    source, config = block.get("source"), block.get("config")
    if isinstance(source, dict) and isinstance(source.get("cli"), str):
        out["source"] = source = {**source, "cli": cli_name(source["cli"])}
    model = _tool_model(source, installed)
    if model is not None and isinstance(config, dict):
        out["config"] = written_config(model, config)
    return out


def _tool_model(
    source: Any, installed: ToolInstall | None
) -> type[BaseModel] | None:
    """What reads a tool's config, None for a tool that takes it as written
    and for a CLI this server lacks.

    Args:
        source (Any): the tool's ``source``.
        installed (ToolInstall | None): the tool, for an override.
    """
    if installed is not None:
        if isinstance(installed, CLIInstall):
            return installed.cli.config_model
        return type(installed.config)
    if not isinstance(source, dict):
        return None
    if "mcp" in source:
        return MCPConfig
    if "openapi" in source:
        return OpenAPIConfig
    if "graphql" in source:
        return GraphQLConfig
    name = source.get("cli")
    if name not in known_cli_names():
        return None
    try:
        return cli_spec_for(name).config_model
    except ImportError as exc:
        logger.debug("cli %s is not installed: %s", name, exc)
        return None
