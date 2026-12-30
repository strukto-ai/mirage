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

import asyncio
import os
import stat
import sys
from typing import Any, NotRequired, TypedDict
from urllib.parse import quote, urlencode

import typer

from mirage.cli.client import make_client
from mirage.cli.errors import DaemonUnreachable
from mirage.cli.output import emit, fail
from mirage.cli.settings import SESSION, WORKSPACE, resolve_workspace

app = typer.Typer(
    invoke_without_command=True, help="Run a shell line in a workspace."
)


def _has_input(fd: int) -> bool:
    """Whether a descriptor that is no terminal may carry input for the
    line: an empty file or the null device has none to send, and a line
    without input can have what a machine's program prints streamed.

    Args:
        fd (int): the descriptor.
    """
    info = os.fstat(fd)
    if stat.S_ISREG(info.st_mode):
        return info.st_size > 0
    return not os.path.samestat(info, os.stat(os.devnull))


@app.callback(invoke_without_command=True)
def shell_cmd(
    workspace_id: str | None = WORKSPACE,
    command: str = typer.Option(
        ..., "--command", "-c", help="Shell line to run."
    ),
    session_id: str | None = SESSION,
    cwd: str | None = typer.Option(
        None,
        "--cwd",
        help="Working directory for this line (a workspace path).",
    ),
    machine: str | None = typer.Option(
        None,
        "--machine",
        help="Machine to place this line's captured stages on, by its "
        "name under machines:.",
    ),
    no_record: bool = typer.Option(
        False,
        "--no-record",
        help="Keep this line out of the session's history.",
    ),
    json_output: bool = typer.Option(
        False,
        "--json",
        help="Collect output and print the final result as JSON.",
    ),
    explain: bool = typer.Option(
        False,
        "--explain",
        help="Say what the line would do, as a tree; run nothing.",
    ),
) -> None:
    """Run a shell line in a workspace.

    Foreground output streams to stdout and stderr as bytes. ``--json``
    collects those same streams into the final result. Piped input uploads
    concurrently in either mode. Ctrl-C cancels the request and exits 130.
    ``--no-record`` keeps the line out of the session's history.
    ``--explain`` describes the line without running it.
    """
    workspace_id = resolve_workspace(workspace_id)
    query: dict[str, str] = {"session_id": session_id} if session_id else {}
    payload: dict[str, Any] = {"command": command}
    if cwd:
        payload["cwd"] = cwd
    if machine:
        payload["machine"] = machine
    if no_record:
        payload["record"] = False
    if explain:
        from mirage.cli.vfs import answer, post  # noqa: PLC0415

        said = answer(post(workspace_id, "shell", payload, session_id, True))
        emit(said, human=None if json_output else _format_explanation)
        return
    path = f"/v1/workspaces/{quote(workspace_id, safe='')}/shell"
    piped = not sys.stdin.isatty() and _has_input(sys.stdin.fileno())
    with make_client() as client:
        client.ensure_running(allow_spawn=False)
        # Imported here, so other commands load no stream code.
        from mirage.cli.stream import stream_shell  # noqa: PLC0415
        from mirage.shell.constants import (  # noqa: PLC0415
            INTERRUPTED_STATUS,
            SIGPIPE_STATUS,
        )

        try:
            with asyncio.Runner() as runner:
                code = runner.run(
                    stream_shell(
                        client,
                        path + "?" + urlencode({**query, "stream": "true"}),
                        payload,
                        piped,
                        json_output=json_output,
                    )
                )
        except KeyboardInterrupt:
            raise typer.Exit(code=INTERRUPTED_STATUS) from None
        except BrokenPipeError:
            raise typer.Exit(code=SIGPIPE_STATUS) from None
        except DaemonUnreachable:
            raise
        except (OSError, RuntimeError, ValueError) as exc:
            fail(str(exc), exit_code=2)
        raise typer.Exit(code=code)


class ExplainedNode(TypedDict):
    type: str
    text: str
    children: list["ExplainedNode"]
    outcome: NotRequired[str]
    exit_code: NotRequired[int]
    reason: NotRequired[str]
    source: NotRequired[str]
    machine: NotRequired[str]


class ExplanationRecord(TypedDict):
    line: str
    outcome: str
    reason: str
    exit_code: int
    answers: list[dict[str, str | None]]
    node: ExplainedNode


def _format_explanation(data: ExplanationRecord) -> str:
    """An explained line as a tree, one node a row, each command with
    its verdict.

    Args:
        data (ExplanationRecord): the ``explain/shell`` answer.
    """
    verdict = f"{data['outcome']}, exit {data['exit_code']}"
    if data["reason"]:
        verdict += f": {data['reason']}"
    out = [f"{data['line']}  [{verdict}]"]
    for said in data["answers"]:
        if said["kind"] == "route" and said.get("reason"):
            out.append(f"  on {said.get('machine') or ''}: {said['reason']}")
    for child in data["node"]["children"]:
        _explained_lines(child, 1, out)
    return "\n".join(out)


def _explained_lines(node: ExplainedNode, depth: int, out: list[str]) -> None:
    """Append one node of an explained line, and what it holds, as rows.

    Args:
        node (ExplainedNode): the node.
        depth (int): how deep it sits under the line.
        out (list[str]): the rows so far.
    """
    pad = "  " * depth
    if "outcome" not in node:
        out.append(f"{pad}{node['type']}: {node['text']}")
    else:
        line = f"{pad}{node['text']}  [{node['outcome']}"
        if node.get("exit_code"):
            line += f", exit {node['exit_code']}"
        line += f": {node['reason']}]" if node.get("reason") else "]"
        if node.get("source"):
            line += f"  {node['source']}"
        if node.get("machine"):
            line += f"  on {node['machine']}"
        out.append(line)
    for child in node["children"]:
        _explained_lines(child, depth + 1, out)
