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
import sys
from pathlib import Path
from typing import Any
from urllib.parse import quote

import typer

from mirage.cli.client import make_client
from mirage.cli.output import emit, handle_response
from mirage.cli.settings import resolve_workspace
from mirage.cli.vfs import SESSION, WORKSPACE

app = typer.Typer(
    help="The session's agent tools, as MCP serves them.", no_args_is_help=True
)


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
    workspace_id = resolve_workspace(workspace_id)
    path = f"/v1/workspaces/{quote(workspace_id, safe='')}/tools/{name}"
    params = {"session_id": session_id} if session_id else None
    with make_client() as client:
        client.ensure_running(allow_spawn=False)
        response = client.request("POST", path, json=arguments, params=params)
    result = handle_response(response)
    emit(result, human=lambda r: r["text"])
    if isinstance(result, dict) and result.get("is_error"):
        raise typer.Exit(code=1)


def json_list(source: str, option: str) -> list[Any]:
    """The JSON list a list option names: a file's, or stdin's for ``-``.
    A file that cannot be read, or a text that is not a JSON list, is a
    usage error, exit 2.

    Args:
        source (str): the file, or ``-``.
        option (str): the option, which a refusal names.

    Returns:
        list[Any]: the list.
    """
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
        value = json.loads(text)
    except json.JSONDecodeError as exc:
        raise typer.BadParameter(str(exc), param_hint=option) from exc
    if not isinstance(value, list):
        raise typer.BadParameter("takes a JSON list", param_hint=option)
    return value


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
) -> None:
    """Run a program and read what it prints."""
    arguments = {"code": code if code is not None else sys.stdin.read()}
    if runtime is not None:
        arguments["runtime"] = runtime
    call_tool(workspace_id, session_id, "code_execute", arguments)


def shell_cmd(
    command: str = typer.Argument(..., help="The command line to run."),
    workspace_id: str | None = WORKSPACE,
    session_id: str | None = SESSION,
) -> None:
    """Run a command line and read its output as the agent does."""
    call_tool(workspace_id, session_id, "shell", {"command": command})


app.command("shell")(shell_cmd)
app.command("read")(read_cmd)
app.command("write")(write_cmd)
app.command("edit")(edit_cmd)
app.command("ls")(ls_cmd)
app.command("grep")(grep_cmd)
app.command("glob")(glob_cmd)
app.command("code_execute")(code_execute_cmd)
