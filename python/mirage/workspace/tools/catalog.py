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

from collections.abc import Sequence
from dataclasses import dataclass, field, replace
from typing import Literal

from mirage.runtime.types import CodeRuntime
from mirage.shell.join import shell_join
from mirage.workspace.cli.discovery import rank
from mirage.workspace.cli.functions import (
    CLIFunction,
    operations_of,
    python_functions,
    resolve_functions,
)
from mirage.workspace.cli.registry import tool_name
from mirage.workspace.cli.types import CLIInstall, MCPInstall
from mirage.workspace.documentation.render import allowed
from mirage.workspace.mount.registry import MountRegistry
from mirage.workspace.session.session import SessionState
from mirage.workspace.tools.types import ToolMatch, ToolSourceSummary


@dataclass(slots=True)
class ToolEntry:
    source: str
    kind: str
    fn: CLIFunction
    cli: str | None = None
    mcp: str | None = None
    code_mode: dict[str, str] = field(default_factory=dict)


def _kind(install: CLIInstall | MCPInstall) -> str:
    if isinstance(install, MCPInstall) or install.cli.mcp is not None:
        return "mcp"
    cli = install.cli
    if cli.openapi is not None:
        return "openapi"
    if cli.functions is not None:
        return "functions"
    if cli.script is not None:
        return "script"
    if cli.program is not None:
        return "program"
    return "cli"


def tool_catalog(
    registry: MountRegistry,
    session: SessionState,
    runtimes: Sequence[CodeRuntime],
) -> list[ToolEntry]:
    """Resolve names across all installs before selecting permitted paths.

    Args:
        registry (MountRegistry): live workspace registrations.
        session (SessionState): the loaded session.
        runtimes (Sequence[CodeRuntime]): interpreters this session can use.
    """
    operations = operations_of(registry.clis.registrations())
    entries = {}
    for install, fn in operations:
        if allowed(session, registry, session.cwd, fn.words, node=True):
            entry = ToolEntry(tool_name(install), _kind(install), fn)
            if isinstance(install, CLIInstall) and install.shell_enabled:
                entry.cli = shell_join(fn.words)
            entries[fn.words] = entry

    def visible(
        target: Literal["mcp", "code", "codex"],
    ) -> dict[str, CLIFunction]:
        return {
            name: fn
            for name, fn in resolve_functions(operations, target).items()
            if fn.words in entries
        }

    for name, fn in visible("mcp").items():
        entries[fn.words].mcp = name
        entries[fn.words].fn = fn
    if "monty" in runtimes:
        for name, fn in python_functions(visible("code")).items():
            entries[fn.words].code_mode["monty"] = name
    if "quickjs" in runtimes:
        target: Literal["code", "codex"] = (
            "codex" if registry.code_mode == "codex" else "code"
        )
        for name, fn in visible(target).items():
            entries[fn.words].code_mode["quickjs"] = name
    return list(entries.values())


def sources(entries: Sequence[ToolEntry]) -> list[ToolSourceSummary]:
    rows: dict[str, ToolSourceSummary] = {}
    for entry in entries:
        if not (entry.cli or entry.mcp or entry.code_mode):
            continue
        row = rows.setdefault(
            entry.source,
            {
                "name": entry.source,
                "kind": entry.kind,
                "cli": entry.fn.words[0] if entry.cli else None,
                "mcp": False,
                "code_mode": False,
            },
        )
        if entry.mcp:
            row["mcp"] = True
        if entry.code_mode:
            row["code_mode"] = True
    return list(rows.values())


def search_tools(
    entries: Sequence[ToolEntry],
    query: str,
    *,
    cli: bool,
    mcp: bool,
    code_mode: bool,
    limit: int,
) -> list[ToolMatch]:
    if not isinstance(query, str) or not query.strip() or len(query) > 256:
        raise ValueError("query must contain 1 to 256 characters")
    if (
        isinstance(limit, bool)
        or not isinstance(limit, int)
        or not 1 <= limit <= 100
    ):
        raise ValueError("limit must be an integer between 1 and 100")
    if not all(isinstance(flag, bool) for flag in (cli, mcp, code_mode)):
        raise ValueError("cli, mcp and code_mode must be booleans")
    query = query.strip()
    if not (cli or mcp or code_mode):
        cli = mcp = code_mode = True
    rows: dict[str, ToolMatch] = {}
    documents = {}
    exact = []
    for entry in entries:
        row: ToolMatch = {
            "source": entry.source,
            "description": entry.fn.description,
            "inputSchema": dict(entry.fn.input_schema),
        }
        names = []
        if cli and entry.cli:
            row["cli"] = entry.cli
            names.append(entry.cli)
        if mcp and entry.mcp:
            row["mcp"] = entry.mcp
            names.append(entry.mcp)
        if code_mode and entry.code_mode:
            row["code_mode"] = entry.code_mode
            names.extend(entry.code_mode.values())
        if not names:
            continue
        if entry.cli and not cli:
            names.append(entry.cli)
        key = "\n".join([entry.source, *dict.fromkeys(names)])
        rows[key] = row
        if query in names:
            exact.append(row)
        else:
            documents[key] = replace(entry.fn, name=key)
    ranked = rank(documents, query)
    return (exact + [rows[fn.name] for fn in ranked])[:limit]
