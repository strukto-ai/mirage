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

import json
import logging
import math
import sys
from pathlib import Path
from typing import Any
from urllib.parse import quote

import httpx
import typer

from mirage.cli.client import make_client
from mirage.cli.output import (
    emit,
    fail,
    format_table,
    handle_list,
    handle_response,
)
from mirage.cli.settings import SESSION, WORKSPACE, resolve_workspace
from mirage.workspace import tools
from mirage.workspace.code_mode.input import parse_source

logger = logging.getLogger(__name__)
app = typer.Typer(
    help="Manage workspace tools and run them in a session.",
    no_args_is_help=True,
)


def _tool_request(
    method: str,
    workspace_id: str | None,
    session_id: str | None = None,
    route: str = "",
    body: dict[str, Any] | None = None,
) -> httpx.Response:
    workspace_id = resolve_workspace(workspace_id)
    path = f"/v1/workspaces/{quote(workspace_id, safe='')}/tools"
    if route:
        path += f"/{quote(route, safe='')}"
    params = {"session_id": session_id} if session_id else None
    with make_client() as client:
        client.ensure_running(allow_spawn=False)
        if body is None:
            return client.request(method, path, params=params)
        return client.request(method, path, json=body, params=params)


def call_tool(
    workspace_id: str | None,
    session_id: str | None,
    name: str,
    arguments: dict[str, Any],
) -> None:
    """Run one tool through the daemon's route and print its answer.

    Prints the response as JSON, or the tool's text on a terminal, and
    exits 1 when the tool failed.

    Args:
        workspace_id (str | None): the workspace; the current one when
            None.
        session_id (str | None): the session; None is the default.
        name (str): the tool.
        arguments (dict[str, Any]): the tool's input.
    """
    result = handle_response(
        _tool_request("POST", workspace_id, session_id, name, arguments)
    )
    emit(result, human=lambda r: r["text"])
    if isinstance(result, dict) and result.get("is_error"):
        raise typer.Exit(code=1)


def _finite_number(raw: str) -> float:
    value = float(raw)
    if not math.isfinite(value):
        raise ValueError("non-finite number")
    return value


def _json_input(source: str, option: str) -> Any:
    try:
        text = (
            sys.stdin.read()
            if source == "-"
            else Path(source).read_text(encoding="utf-8")
        )
    except (OSError, UnicodeDecodeError) as exc:
        why = exc.strerror if isinstance(exc, OSError) else str(exc)
        raise typer.BadParameter(
            f"cannot read {source}: {why}", param_hint=option
        ) from exc
    try:
        return json.loads(
            text, parse_float=_finite_number, parse_constant=_finite_number
        )
    except ValueError as exc:
        raise typer.BadParameter("invalid JSON", param_hint=option) from exc


def json_list(source: str, option: str) -> list[Any]:
    value = _json_input(source, option)
    if not isinstance(value, list):
        raise typer.BadParameter("takes a JSON list", param_hint=option)
    return value


def _format_sources(items: list["tools.ToolSourceSummary"]) -> str:
    return format_table(
        ["NAME", "KIND", "CLI", "MCP", "CODE MODE"],
        [
            [
                item["name"],
                item["kind"],
                item["cli"] or "-",
                "yes" if item["mcp"] else "-",
                "yes" if item["code_mode"] else "-",
            ]
            for item in items
        ],
    )


def _format_matches(items: list["tools.ToolMatch"]) -> str:
    matches = []
    for item in items:
        code = item.get("code_mode", {})
        lines = [f"{item['source']}  {item['description']}"]
        for label, name in (
            ("CLI", item.get("cli")),
            ("MCP", item.get("mcp")),
            ("Monty", code.get("monty")),
            ("QuickJS", code.get("quickjs")),
        ):
            if name:
                lines.append(f"  {label}  {name}")
        lines.append(
            f"  Read-only hint  {'yes' if item['readOnlyHint'] else 'no'}"
        )
        for label, schema in (
            ("Input", item["inputSchema"]),
            ("Output", item.get("outputSchema")),
        ):
            if schema is not None:
                text = json.dumps(
                    schema, ensure_ascii=False, separators=(",", ":")
                )
                lines.append(f"  {label}  {text}")
        matches.append("\n".join(lines))
    return "\n\n".join(matches) or "No matching tools."


def add_cmd(
    file: Path = typer.Option(
        ...,
        "--file",
        "-f",
        exists=True,
        readable=True,
        dir_okay=False,
        metavar="FILE",
        help=(
            "YAML or JSON tools mapping with a source and optional interfaces "
            "for each tool."
        ),
    ),
    workspace_id: str | None = WORKSPACE,
) -> None:
    """Add tools to a running workspace."""
    from mirage.cli.workspace import load_config_argument  # noqa: PLC0415

    body = load_config_argument(file)
    tools = body.get("tools")
    if len(body) != 1 or not isinstance(tools, dict) or not tools:
        fail("expected a file with only a nonempty tools mapping", 2)
    handle_response(_tool_request("POST", workspace_id, body=body))


def remove_cmd(
    name: str = typer.Argument(..., help="Source name shown by tools list."),
    workspace_id: str | None = WORKSPACE,
) -> None:
    """Remove a tool source from a running workspace."""
    if name in ("", ".", "..") or "/" in name:
        raise typer.BadParameter("invalid tool source name", param_hint="NAME")
    handle_response(_tool_request("DELETE", workspace_id, route=name))


def list_cmd(
    workspace_id: str | None = WORKSPACE,
    session_id: str | None = SESSION,
) -> None:
    """List tool sources available to this session."""
    emit(
        handle_list(_tool_request("GET", workspace_id, session_id)),
        human=_format_sources,
    )


def search_cmd(
    query: str = typer.Argument(
        ..., help="Text to find in tool names and descriptions."
    ),
    workspace_id: str | None = WORKSPACE,
    session_id: str | None = SESSION,
    cli: bool = typer.Option(False, "--cli", help="Show CLI commands."),
    mcp: bool = typer.Option(False, "--mcp", help="Show direct MCP tools."),
    code_mode: bool = typer.Option(
        False, "--code_mode", help="Show Code Mode functions."
    ),
    limit: int | None = typer.Option(
        None, "--limit", min=1, max=100, help="Maximum matches (default 8)."
    ),
) -> None:
    """Find operations, schemas and read-only hints. Combine filters to match any."""
    if not query.strip() or len(query) > 256:
        raise typer.BadParameter("use 1 to 256 characters", param_hint="QUERY")
    body: dict[str, Any] = {"query": query}
    if cli:
        body["cli"] = True
    if mcp:
        body["mcp"] = True
    if code_mode:
        body["code_mode"] = True
    if limit is not None:
        body["limit"] = limit
    response = _tool_request("POST", workspace_id, session_id, "search", body)
    emit(handle_list(response), human=_format_matches)


def call_cmd(
    name: str = typer.Argument(..., help="MCP name shown by search --mcp."),
    workspace_id: str | None = WORKSPACE,
    session_id: str | None = SESSION,
    input_file: str | None = typer.Option(
        None,
        "--input",
        metavar="FILE",
        help="JSON object from a file or - for stdin. Defaults to {}.",
    ),
) -> None:
    """Call an operation by its MCP name."""
    arguments = (
        {} if input_file is None else _json_input(input_file, "--input")
    )
    if not isinstance(arguments, dict):
        raise typer.BadParameter("takes a JSON object", param_hint="--input")
    call_tool(
        workspace_id,
        session_id,
        "call",
        {"name": name, "arguments": arguments},
    )


def read_cmd(
    path: str = typer.Argument(..., help="File to read."),
    workspace_id: str | None = WORKSPACE,
    session_id: str | None = SESSION,
    offset: int | None = typer.Option(
        None, "--offset", help="Line to start at (0-based)."
    ),
    limit: int | None = typer.Option(
        None, "--limit", help="Most lines to return."
    ),
) -> None:
    """Read a file with line numbers."""
    arguments: dict[str, Any] = {"path": path}
    if offset is not None:
        arguments["offset"] = offset
    if limit is not None:
        arguments["limit"] = limit
    call_tool(workspace_id, session_id, "read", arguments)


def write_cmd(
    path: str | None = typer.Argument(None, help="File to write."),
    workspace_id: str | None = WORKSPACE,
    session_id: str | None = SESSION,
    content: str | None = typer.Option(
        None, "--content", help="Text to write; stdin when absent."
    ),
    files: str | None = typer.Option(
        None,
        "--files",
        help=(
            "A JSON list of {path, content} to write in one call, read "
            "from this file or - for stdin, in place of PATH."
        ),
    ),
) -> None:
    """Write a file, or several with --files; an existing one must be read
    in full first."""
    if files is not None:
        if path is not None or content is not None:
            raise typer.BadParameter(
                "takes no PATH or --content", param_hint="--files"
            )
        call_tool(
            workspace_id,
            session_id,
            "write",
            {"files": json_list(files, "--files")},
        )
        return
    if path is None:
        raise typer.BadParameter("is required", param_hint="PATH")
    text = content if content is not None else sys.stdin.read()
    call_tool(
        workspace_id, session_id, "write", {"path": path, "content": text}
    )


def edit_cmd(
    path: str | None = typer.Argument(None, help="File to edit."),
    old_string: str | None = typer.Argument(
        None, help="The exact text to replace."
    ),
    new_string: str | None = typer.Argument(
        None, help="The text to put in its place."
    ),
    workspace_id: str | None = WORKSPACE,
    session_id: str | None = SESSION,
    replace_all: bool = typer.Option(
        False, "--replace-all", help="Replace every occurrence."
    ),
    edits: str | None = typer.Option(
        None,
        "--edits",
        help=(
            "A JSON list of {path, old_string, new_string, replace_all} "
            "to make in one call, read from this file or - for stdin, in "
            "place of the arguments."
        ),
    ),
) -> None:
    """Replace a string in an existing file, or make several edits with
    --edits."""
    if edits is not None:
        if path is not None or replace_all:
            raise typer.BadParameter(
                "takes no arguments or --replace-all", param_hint="--edits"
            )
        call_tool(
            workspace_id,
            session_id,
            "edit",
            {"edits": json_list(edits, "--edits")},
        )
        return
    if path is None or old_string is None or new_string is None:
        raise typer.BadParameter(
            "PATH, OLD_STRING and NEW_STRING are required",
            param_hint="PATH",
        )
    call_tool(
        workspace_id,
        session_id,
        "edit",
        {
            "path": path,
            "old_string": old_string,
            "new_string": new_string,
            "replace_all": replace_all,
        },
    )


def ls_cmd(
    path: str = typer.Argument(..., help="Directory to list."),
    workspace_id: str | None = WORKSPACE,
    session_id: str | None = SESSION,
) -> None:
    """List a directory."""
    call_tool(workspace_id, session_id, "ls", {"path": path})


def grep_cmd(
    pattern: str = typer.Argument(
        ..., help="Regular expression to search for."
    ),
    path: str = typer.Argument(..., help="File or directory to search under."),
    workspace_id: str | None = WORKSPACE,
    session_id: str | None = SESSION,
    ignore_case: bool = typer.Option(
        False, "-i", "--ignore-case", help="Match case-insensitively."
    ),
    fixed_strings: bool = typer.Option(
        False,
        "-F",
        "--fixed-strings",
        help="Read the pattern as a literal string.",
    ),
    include: str | None = typer.Option(
        None,
        "--include",
        help="Search only files whose name matches the glob.",
    ),
    context: int | None = typer.Option(
        None, "-C", "--context", help="Lines of context around each match."
    ),
    files_with_matches: bool = typer.Option(
        False,
        "-l",
        "--files-with-matches",
        help="Print only the names of matching files.",
    ),
    count: bool = typer.Option(
        False,
        "-c",
        "--count",
        help="Print only a count of matching lines per file.",
    ),
    max_count: int | None = typer.Option(
        None,
        "-m",
        "--max-count",
        help="Stop each file after this many matches.",
    ),
) -> None:
    """Search files recursively, as grep -rn does."""
    arguments: dict[str, Any] = {"pattern": pattern, "path": path}
    if ignore_case:
        arguments["ignore_case"] = True
    if fixed_strings:
        arguments["fixed_strings"] = True
    if include is not None:
        arguments["include"] = include
    if context is not None:
        arguments["context"] = context
    if files_with_matches:
        arguments["files_with_matches"] = True
    if count:
        arguments["count"] = True
    if max_count is not None:
        arguments["max_count"] = max_count
    call_tool(workspace_id, session_id, "grep", arguments)


def glob_cmd(
    pattern: str = typer.Argument(
        ..., help="Pathname pattern such as **/*.py."
    ),
    path: str = typer.Argument(
        "/", help="Directory a relative pattern is matched under."
    ),
    workspace_id: str | None = WORKSPACE,
    session_id: str | None = SESSION,
) -> None:
    """Find files whose path matches a pattern."""
    call_tool(
        workspace_id, session_id, "glob", {"pattern": pattern, "path": path}
    )


def _cell_integer(flag: str, help_text: str) -> Any:
    return typer.Option(None, flag, min=0, max=2**53 - 1, help=help_text)


_YIELD_TIME = _cell_integer(
    "--yield-time-ms",
    "Milliseconds to wait before returning available output.",
)
# Keep the program's exit status unless the caller or guest asks to
# yield. The longest portable timer outlasts the daemon request.
_COMMAND_WAIT_MS = 2**31 - 1


def _command_wait(code: str, requested: int | None) -> int | None:
    if requested is not None:
        return requested
    try:
        source = parse_source(
            code, raw_js=True, yield_time_ms=None, max_output_tokens=None
        )
    except ValueError:
        logger.debug("leaving @exec validation to the daemon")
        return None
    return _COMMAND_WAIT_MS if source.yield_time_ms is None else None


def code_execute_cmd(
    runtime: str | None = typer.Argument(
        None,
        help=(
            "Choose monty (Python) or quickjs (JavaScript) when both "
            "are available."
        ),
    ),
    workspace_id: str | None = WORKSPACE,
    session_id: str | None = SESSION,
    code: str | None = typer.Option(
        None, "--code", help="Program text. Reads stdin if omitted."
    ),
    yield_time_ms: int | None = _YIELD_TIME,
    max_output_tokens: int | None = _cell_integer(
        "--max-output-tokens", "Limit output tokens in this response."
    ),
) -> None:
    """Run a program and read what it prints."""
    source = code if code is not None else sys.stdin.read()
    arguments: dict[str, Any] = {"code": source}
    if runtime is not None:
        arguments["runtime"] = runtime
    wait = _command_wait(source, yield_time_ms)
    if wait is not None:
        arguments["yield_time_ms"] = wait
    if max_output_tokens is not None:
        arguments["max_output_tokens"] = max_output_tokens
    call_tool(workspace_id, session_id, "code_execute", arguments)


def code_wait_cmd(
    cell_id: str = typer.Argument(..., help="Cell ID from code_execute."),
    workspace_id: str | None = WORKSPACE,
    session_id: str | None = SESSION,
    yield_time_ms: int | None = _YIELD_TIME,
    max_tokens: int | None = _cell_integer(
        "--max-tokens", "Limit output tokens in this response."
    ),
    terminate: bool = typer.Option(
        False, "--terminate", help="Stop this cell."
    ),
) -> None:
    """Read new output from a Code Mode cell in this session."""
    if not cell_id:
        fail("expected a cell ID", 2)
    arguments: dict[str, Any] = {"cell_id": cell_id}
    if yield_time_ms is not None:
        arguments["yield_time_ms"] = yield_time_ms
    if max_tokens is not None:
        arguments["max_tokens"] = max_tokens
    if terminate:
        arguments["terminate"] = True
    call_tool(workspace_id, session_id, "code_wait", arguments)


def shell_cmd(
    command: str = typer.Argument(..., help="The command line to run."),
    workspace_id: str | None = WORKSPACE,
    session_id: str | None = SESSION,
) -> None:
    """Run a command line and read its output as the agent does."""
    call_tool(workspace_id, session_id, "shell", {"command": command})


app.command("add")(add_cmd)
app.command("remove")(remove_cmd)
app.command("list")(list_cmd)
app.command("search")(search_cmd)
app.command("call")(call_cmd)
app.command("shell")(shell_cmd)
app.command("read")(read_cmd)
app.command("write")(write_cmd)
app.command("edit")(edit_cmd)
app.command("ls")(ls_cmd)
app.command("grep")(grep_cmd)
app.command("glob")(glob_cmd)
app.command("code_execute")(code_execute_cmd)
app.command("code_wait")(code_wait_cmd)
