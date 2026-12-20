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

from mirage.accessor.base import Accessor, NOOPAccessor
from mirage.commands.cli import mcp
from mirage.commands.cli.mcp.types import MCPSource
from mirage.commands.cli.types import CLI
from mirage.core.mcp.config import MCPConfig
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

    spec: str | CLI | MCPSource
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
        accessor (Accessor): what ``cli.accessor`` built from
            ``config`` at install, handed to every leaf ``fn``; closed
            when the install goes.
        activity (Activity): the lines running on this install and
            the output streams they handed back; removal waits for it
            before closing ``accessor``.
        code_mode (bool): expose this install as functions in code mode.
        mcp (bool): expose this install's operations as individual MCP tools.
        shell_enabled (bool): expose its head word in the virtual shell.
    """

    name: str
    cli: CLI
    config: "BaseModel | dict[str, JsonValue] | None" = None
    accessor: Accessor = field(default_factory=NOOPAccessor)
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
class MCPInstall:
    """A server whose tools are available independently of the shell.

    Args:
        name (str): the server's registration name.
        source (MCPSource): the original list of tools.
        config (MCPConfig): the validated connection settings.
        accessor (mcp.MCPAccessor): the client shared by the server's tools.
        activity (Activity): active calls that hold the client open.
        code_mode (bool): expose tools as functions in code mode.
        mcp (bool): expose tools individually over MCP.
    """

    name: str
    source: MCPSource
    config: MCPConfig
    accessor: "mcp.MCPAccessor"
    activity: Activity = field(
        default_factory=Activity, compare=False, repr=False
    )
    code_mode: bool = True
    mcp: bool = True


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
