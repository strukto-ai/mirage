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

from dataclasses import dataclass, field
from typing import Any, NotRequired, Protocol, TypedDict

from pydantic import BaseModel

from mirage.commands.cli.types import CLI, StructuredSource
from mirage.core.api.base import BackendClient, ConfigClient
from mirage.core.graphql.config import GraphQLConfig
from mirage.core.mcp.config import MCPConfig
from mirage.core.openapi.config import OpenAPIConfig
from mirage.io.types import IOResult
from mirage.types import JsonValue
from mirage.utils.activity import Activity


@dataclass(frozen=True, kw_only=True)
class ResolvedToolInterfaces:
    """Dispatch name and enabled interfaces after resolving source defaults."""

    code_mode: bool
    mcp: bool
    shell: bool
    alias: str


class ToolRegistration(TypedDict):
    """One prepared tool, keyed by source name independently of its shell alias."""

    spec: str | CLI | StructuredSource
    config: NotRequired[dict[str, Any] | None]
    interfaces: NotRequired[ResolvedToolInterfaces]


@dataclass(frozen=True)
class CLIInstall:
    """One installed CLI: a head word bound to a program tree.

    The installed name is the dispatch key, not the spec's own name:
    two installations of the same spec under different names (two
    accounts) are two independent entries whose help and errors
    attribute to their installed head.

    Args:
        name (str): installed command name, including any shell alias.
        source_name (str | None): original tool key if the command has an alias.
        cli (CLI): the program tree the head dispatches into.
        config (BaseModel | dict[str, JsonValue] | None): the
            installation's validated ``config_model`` instance; a script
            spec has no model, so its mapping passes through as-is (the
            program consumes it); None without either.
        client (BackendClient): what ``cli.client`` built from
            ``config`` at install, handed to every leaf ``fn``; closed
            when the install goes.
        activity (Activity): the lines running on this install and
            the output streams they handed back; removal waits for it
            before closing ``client``.
        code_mode (bool): expose this install as functions in code mode.
        mcp (bool): expose this install's operations as individual MCP tools.
        shell_enabled (bool): expose its head word in the virtual shell.
    """

    name: str
    cli: CLI
    config: "BaseModel | dict[str, JsonValue] | None" = None
    client: BackendClient = field(default_factory=ConfigClient)
    activity: Activity = field(
        default_factory=Activity, compare=False, repr=False
    )
    code_mode: bool = True
    mcp: bool = False
    shell_enabled: bool = True
    source_name: str | None = None


@dataclass(frozen=True)
class CLIInvocation:
    """A generated tool call bound to the installation that supplied it."""

    activity: Activity
    argv: tuple[str, ...]


class CLIShell(Protocol):
    """Run a generated CLI line, optionally bound to an installation."""

    async def __call__(
        self, line: str, cli_call: CLIInvocation | None = None, /
    ) -> IOResult: ...


@dataclass(frozen=True)
class StructuredInstall:
    """A tool source that needs no command tree."""

    name: str
    source: StructuredSource
    config: MCPConfig | GraphQLConfig | OpenAPIConfig
    client: BackendClient
    activity: Activity = field(
        default_factory=Activity, compare=False, repr=False
    )
    code_mode: bool = True
    mcp: bool = True
    source_name: str | None = None


ToolInstall = CLIInstall | StructuredInstall


class ToolSourceSummary(TypedDict):
    name: str
    kind: str
    cli: str | None
    mcp: bool
    code_mode: bool


class ToolMatch(TypedDict):
    source: str
    description: str
    inputSchema: dict[str, JsonValue]
    readOnlyHint: bool
    outputSchema: NotRequired[dict[str, JsonValue]]
    cli: NotRequired[str]
    mcp: NotRequired[str]
    code_mode: NotRequired[dict[str, str]]
