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
from collections.abc import Sequence
from dataclasses import dataclass, field
from typing import Literal

from mirage.runtime.types import CodeRuntime
from mirage.shell.join import shell_join
from mirage.workspace.documentation.render import allowed
from mirage.workspace.mount.registry import MountRegistry
from mirage.workspace.session.session import SessionState
from mirage.workspace.tools.functions import (
    ToolFunction,
    operations_of,
    python_functions,
    resolve_functions,
)
from mirage.workspace.tools.search import checked, rank_keys
from mirage.workspace.tools.types import (
    ToolMatch,
    ToolSourceSummary,
)


@dataclass(slots=True)
class ToolEntry:
    source: str
    kind: str
    fn: ToolFunction
    cli: str | None = None
    mcp: str | None = None
    code_mode: dict[str, str] = field(default_factory=dict)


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
    operations = operations_of(registry.tools.registrations())
    entries = {}
    for _, fn in operations:
        if allowed(session, registry, session.cwd, fn.words, node=True):
            entry = ToolEntry(fn.source_name, fn.kind, fn)
            if fn.shell_enabled:
                entry.cli = shell_join(fn.words)
            entries[fn.words] = entry

    def visible(
        target: Literal["mcp", "code", "codex"],
    ) -> dict[str, ToolFunction]:
        return {
            name: fn
            for name, fn in resolve_functions(operations, target).items()
            if fn.words in entries
        }

    for name, fn in visible("mcp").items():
        entries[fn.words].mcp = name
        entries[fn.words].fn = fn
    if not runtimes:
        return list(entries.values())
    code = visible("codex" if registry.code_mode == "codex" else "code")
    if "monty" in runtimes:
        for name, fn in python_functions(code).items():
            entries[fn.words].code_mode["monty"] = name
    if "quickjs" in runtimes:
        for name, fn in code.items():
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


def select_tools(
    entries: Sequence[ToolEntry],
    query: str,
    *,
    cli: bool,
    mcp: bool,
    code_mode: bool,
    limit: int,
) -> list[ToolEntry]:
    query, limit = checked(query, limit)
    if not all(isinstance(flag, bool) for flag in (cli, mcp, code_mode)):
        raise ValueError("cli, mcp and code_mode must be booleans")
    if not (cli or mcp or code_mode):
        cli = mcp = code_mode = True
    candidates = {}
    exact = []
    fallback = None
    for entry in entries:
        if not (
            (cli and entry.cli)
            or (mcp and entry.mcp)
            or (code_mode and entry.code_mode)
        ):
            continue
        if (
            (cli and query == entry.cli)
            or (mcp and query == entry.mcp)
            or (code_mode and query in entry.code_mode.values())
        ):
            exact.append(entry)
            if len(exact) == limit:
                return exact
        elif query == entry.cli:
            fallback = entry
        else:
            candidates[entry.fn.words] = entry
    if exact:
        return exact
    if fallback is not None:
        return [fallback]
    ranked = rank_keys(
        {key: entry.fn for key, entry in candidates.items()}, query
    )
    return [candidates[key] for key in ranked[:limit]]


def search_tools(
    entries: Sequence[ToolEntry],
    query: str,
    *,
    cli: bool,
    mcp: bool,
    code_mode: bool,
    limit: int,
) -> list[ToolMatch]:
    selected = select_tools(
        entries, query, cli=cli, mcp=mcp, code_mode=code_mode, limit=limit
    )
    if not (cli or mcp or code_mode):
        cli = mcp = code_mode = True
    rows = []
    for entry in selected:
        row: ToolMatch = {
            "source": entry.source,
            "description": entry.fn.description,
            "inputSchema": copy.deepcopy(dict(entry.fn.input_schema)),
            "readOnlyHint": entry.fn.read_only,
        }
        if entry.fn.output_schema is not None:
            row["outputSchema"] = copy.deepcopy(dict(entry.fn.output_schema))
        if cli and entry.cli:
            row["cli"] = entry.cli
        if mcp and entry.mcp:
            row["mcp"] = entry.mcp
        if code_mode and entry.code_mode:
            row["code_mode"] = dict(entry.code_mode)
        rows.append(row)
    return rows
