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
from typing import Any, Literal

from pydantic import (
    BaseModel,
    ConfigDict,
    Field,
    field_validator,
    model_validator,
)

from mirage.auth.config import check_connection_name
from mirage.commands.cli.constants import SOURCE_CLIS
from mirage.commands.cli.types import placement_error
from mirage.resources.constants import STRUKTO
from mirage.runtime.constants import HOST, IN_PROCESS
from mirage.secrets.sources import (
    config_holds_pointer,
    is_config_pointer,
    resolve_config_secrets,
)
from mirage.secrets.types import ResolvedSource
from mirage.tools.types import ToolInterfaces, ToolSource


def stdio_command(source: Mapping[str, Any] | str) -> dict[str, Any] | None:
    """An MCP source a machine runs over stdio, as its ``command``,
    ``args`` and ``cwd`` when set; None for any other source. Each may
    name a saved tool's field (``{from: strukto, ref, key}``), which the
    server fills in before the workspace builds.

    Args:
        source (Mapping[str, Any] | str): a tool block's source.

    Raises:
        ValueError: a command source of the wrong shape.
    """
    ref = None if isinstance(source, str) else source.get("mcp")
    if not isinstance(ref, dict) or "command" not in ref:
        return None
    if set(ref) - {"command", "args", "cwd"}:
        raise ValueError(
            "an MCP server's command takes only command, args and cwd"
        )
    command, args = ref["command"], ref.get("args", [])
    if not _saved(command) and (
        not isinstance(command, str) or not command.strip()
    ):
        raise ValueError("an MCP server's command must not be empty")
    if not _saved(args) and (
        not isinstance(args, list) or not all(isinstance(a, str) for a in args)
    ):
        raise ValueError("an MCP server's args must be a list of strings")
    cwd = ref.get("cwd", "")
    if not _saved(cwd) and not isinstance(cwd, str):
        raise ValueError("an MCP server's cwd must be a string")
    found = {"command": command, "args": args if _saved(args) else list(args)}
    return found if "cwd" not in ref else {**found, "cwd": cwd}


def _saved(value: Any) -> bool:
    """Whether a value names a saved entry's field (``{from: strukto, ref,
    key}``).

    Args:
        value (Any): a config value.
    """
    return is_config_pointer(value) and value["from"] == STRUKTO


class ToolBlock(BaseModel):
    """One registration shared by shell commands, MCP and Code Mode."""

    model_config = ConfigDict(extra="forbid", hide_input_in_errors=True)

    source: ToolSource | Literal["mcp", "openapi", "graphql"]
    connection: str | None = Field(
        default=None, exclude_if=lambda value: value is None
    )
    _v_connection = field_validator("connection")(check_connection_name)
    interfaces: ToolInterfaces = Field(default_factory=ToolInterfaces)
    machine: str = IN_PROCESS
    runtime: str | None = None
    config: dict[str, Any] = Field(default_factory=dict)

    @model_validator(mode="after")
    def _v_source(self) -> "ToolBlock":
        source = self.source
        if isinstance(source, str):
            if self.connection is None:
                raise ValueError("source shorthand requires a connection")
        else:
            ref = next(iter(source.values()), None)
            if len(source) != 1 or not (
                isinstance(ref, str)
                and ref.strip()
                or isinstance(ref, dict)
                and is_config_pointer(ref)
                and ref["from"] == STRUKTO
                and ref.get("ref")
                or stdio_command(source) is not None
            ):
                raise ValueError(
                    "source takes exactly one nonempty tool reference. "
                    "Keep credentials in config"
                )
            if source.get("cli") in SOURCE_CLIS:
                raise ValueError(f"use source.{source['cli']} directly")
        if "program" in source:
            if not self.machine.strip() or self.machine in (HOST, IN_PROCESS):
                raise ValueError("program requires a named sandbox machine")
            if self.runtime is not None or self.config:
                raise ValueError("program takes no runtime or config")
            return self
        if stdio_command(source) is not None:
            if not self.machine.strip() or self.machine in (HOST, IN_PROCESS):
                raise ValueError(
                    "an MCP server's command requires a named sandbox machine"
                )
            if self.runtime is not None:
                raise ValueError("an MCP server's command takes no runtime")
            if set(self.config) - {"env"}:
                raise ValueError(
                    "an MCP server's command takes only env in config"
                )
            if not isinstance(self.config.get("env", {}), dict):
                raise ValueError("env must be a mapping")
            return self
        refused = placement_error(
            self.machine, self.runtime, "script" in source
        )
        if refused is not None:
            raise ValueError(refused)
        if "script" in source and config_holds_pointer(self.config):
            raise ValueError(
                "a script's config is opaque and a pointer in it would be "
                "written into every snapshot; read the credential from a "
                "managed env var instead"
            )
        if "mcp" in source:
            for key in self.config:
                if key not in ("auth", "headers", "oauth"):
                    raise ValueError(f"unknown MCP config key {key!r}")
            for key in ("auth", "headers", "oauth"):
                if self.config.get(key) is not None and not isinstance(
                    self.config[key], dict
                ):
                    raise ValueError(f"{key} must be a mapping")
        if "openapi" in source and "spec" in self.config:
            raise ValueError("set the spec once in source.openapi")
        if "graphql" in source and config_holds_pointer(
            {key: self.config.get(key) for key in ("schema_sdl", "schemaSdl")}
        ):
            raise ValueError("GraphQL schema_sdl must be public")
        return self

    async def resolved(
        self, name: str, sources: Mapping[str, ResolvedSource] | None
    ) -> "ToolBlock":
        settings = await resolve_config_secrets(
            self.config, sources, f"tools.{name}.config"
        )
        return self.model_copy(update={"config": settings})

    @property
    def shell(self) -> str | bool:
        return self.interfaces.get("cli", "mcp" not in self.source)
