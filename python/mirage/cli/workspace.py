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

import codecs
import errno
import json
import logging
import os
import shutil
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime
from functools import partial
from pathlib import Path
from tempfile import TemporaryDirectory
from typing import Any, NotRequired, TypedDict, cast
from urllib.parse import quote

import httpx
import typer

from mirage.cli.client import DaemonClient, make_client
from mirage.cli.credentials import LoginError
from mirage.cli.output import (
    emit,
    error_message,
    fail,
    format_age,
    format_table,
    handle_list,
    handle_response,
)
from mirage.cli.settings import (
    WORKSPACE,
    header,
    is_local_url,
    resolve_workspace,
)
from mirage.utils.ids import new_workspace_id

logger = logging.getLogger(__name__)

app = typer.Typer(no_args_is_help=True, help="Manage workspaces.")
settings_app = typer.Typer(
    no_args_is_help=True, help="Manage workspace Code Mode settings."
)


def resolve_config(path: Path) -> dict[str, Any]:
    """Load + validate + interpolate env vars from the CLI's environment.

    Env interpolation runs client-side so the user's shell env (where
    they sourced ``.env.development`` etc.) is the source of truth.
    Missing vars fail fast here rather than producing a confusing
    error after a network round-trip.

    Validated here, but sent in the document's own spelling, the way
    the TypeScript CLI sends it: the daemon runs the same check, and
    the compiled dump does not re-validate (a CommandRule dumps its
    compiler-set ``mount`` field, which the document grammar refuses
    as never typed).
    """
    from mirage.config import WorkspaceConfig  # noqa: PLC0415 - cold start

    try:
        resolved = load_config_argument(path)
        WorkspaceConfig.model_validate(resolved)
    except ValueError as e:
        fail(str(e), exit_code=2)
    return resolved


def _read_document(path: Path, kind: str) -> Any:
    import yaml  # noqa: PLC0415

    from mirage.utils.yaml import parse_yaml  # noqa: PLC0415

    try:
        return parse_yaml(path.read_text(encoding="utf-8"))
    except yaml.YAMLError as exc:
        fail(f"invalid {kind} YAML/JSON at {path}: {exc}", exit_code=2)


def load_config_argument(path: Path) -> dict[str, Any]:
    """Read a workspace YAML/JSON config and interpolate ``${VAR}`` from
    the CLI's env, then rebase its relative script paths and code refs
    onto the file's directory, exactly as ``create`` does: a
    ``vfs: ./wiki.py:WikiVFS`` in a ``load``/``clone`` override
    means "next to this file", never "wherever the daemon runs". Skips
    validation because overrides and tool registrations are partial.
    Mirrors ``loadConfigArgument`` in the TypeScript CLI, which defers
    the config module the same way so a spawn that loads no config
    never pays for it.
    """
    from mirage.cli.policy import keep_policy_names  # noqa: PLC0415
    from mirage.config import (  # noqa: PLC0415 - cold start
        _absolutize_scripts,
        _interpolate_env,
    )
    from mirage.resources.refs import (  # noqa: PLC0415 - cold start
        managed_config_error,
    )

    raw = _read_document(path, "config")
    try:
        if message := managed_config_error(raw):
            raise ValueError(message)
        if not isinstance(raw, dict):
            raise ValueError(
                f"config source must be a mapping, got {type(raw).__name__}"
            )
        resolved = cast(
            dict[str, Any], _interpolate_env(raw, dict(os.environ))
        )
    except ValueError as e:
        fail(str(e), exit_code=2)
    keep_policy_names(
        resolved, lambda: _absolutize_scripts(resolved, path.resolve().parent)
    )
    return resolved


def load_profile_argument(path: Path) -> dict[str, Any]:
    """Read a profile YAML/JSON document the way a config file's
    ``profiles`` entry is read: ``${VAR}`` interpolated from the CLI's
    env, and a relative policy ``script`` rebased onto the file's
    directory. Mirrors ``loadProfileArgument`` in the TypeScript CLI.

    Args:
        path (Path): the profile document.
    """
    from mirage.config import (  # noqa: PLC0415 - cold start
        _absolutize_scripts,
        _interpolate_env,
    )

    doc = _read_document(path, "profile")
    if not isinstance(doc, dict):
        fail(f"profile file must hold a mapping: {path}", exit_code=2)
    try:
        resolved = _interpolate_env({"profiles": {"": doc}}, dict(os.environ))
    except ValueError as e:
        fail(str(e), exit_code=2)
    _absolutize_scripts(resolved, path.resolve().parent)
    return cast(dict[str, Any], resolved["profiles"][""])


class WorkspaceBrief(TypedDict):
    id: str
    status: str


class WorkspaceDetail(WorkspaceBrief):
    created_at: str
    mounts: NotRequired[list[dict[str, str]]]
    sessions: NotRequired[list[dict[str, str]]]
    internals: NotRequired[dict[str, int | None] | None]


class AskRecord(TypedDict):
    id: str
    session_id: str
    command: str
    argv: list[str]
    cwd: str
    paths: list[str]
    reason: str
    outcome: str | None


class ExecutionRecord(TypedDict):
    session_id: str
    command: str
    state: str
    exit: int | None


class LineRecord(ExecutionRecord):
    id: str


class JobRecord(LineRecord):
    number: int
    pid: int | None


class MachineRef(TypedDict):
    type: str
    name: str
    id: str


class ProcessRecord(ExecutionRecord):
    pid: int
    parent: int | None
    machine: MachineRef


class MachineRecord(MachineRef):
    state: str


class FindingRecord(TypedDict):
    machine: str
    check: str
    state: str
    detail: str
    fix: str | None


class LogRecord(TypedDict):
    id: str
    command: str
    started_at: str
    exit_code: int | None


class LogPage(TypedDict):
    items: list[LogRecord]
    next: str | None


def _format_workspace_list(items: list[WorkspaceBrief]) -> str:
    if not items:
        return "No workspaces."
    rows = [[item["id"], item["status"]] for item in items]
    return format_table(["ID", "STATUS"], rows)


def _format_workspace_detail(detail: WorkspaceDetail) -> str:
    created = datetime.fromisoformat(detail["created_at"]).timestamp()
    lines = [
        f"ID:        {detail['id']}",
        f"Status:    {detail['status']}",
        f"Created:   {format_age(created)} ago",
    ]
    mounts = detail.get("mounts") or []
    if mounts:
        rows = [[m["prefix"], m["vfs"], m["mode"]] for m in mounts]
        lines.append("")
        lines.append("Mounts:")
        table = format_table(["PREFIX", "VFS", "MODE"], rows)
        lines.extend("  " + ln for ln in table.splitlines())
    sessions = detail.get("sessions") or []
    if sessions:
        rows = [[s["session_id"], s["cwd"]] for s in sessions]
        lines.append("")
        lines.append("Sessions:")
        table = format_table(["SESSION", "CWD"], rows)
        lines.extend("  " + ln for ln in table.splitlines())
    internals = detail.get("internals")
    if internals:
        lines.append("")
        lines.append("Internals:")
        for key in (
            "cache_bytes",
            "cache_entries",
            "history_length",
            "in_flight_jobs",
        ):
            value = internals[key]
            shown = "n/a (not tracked)" if value is None else value
            lines.append(f"  {key:<16} {shown}")
    return "\n".join(lines)


def _format_workspace_explanation(data: dict[str, Any]) -> str:
    """What the server's policies make of a config: the verdict, then
    each policy's answer.

    Args:
        data (dict[str, Any]): the explained create.
    """
    verdict = data["outcome"]
    if data["reason"]:
        verdict += f": {data['reason']}"
    out = [f"[{verdict}]"]
    out.extend(
        f"  {said['policy']}: {said['kind']}: {said['reason']}"
        for said in data["answers"]
    )
    return "\n".join(out)


def _format_logs(page: LogPage) -> str:
    if not page["items"]:
        return "No logs."
    rows = [
        [
            item["started_at"][:19].replace("T", " "),
            str(item["exit_code"]) if item["exit_code"] is not None else "",
            item["command"].replace("\n", "\\n"),
        ]
        for item in page["items"]
    ]
    text = format_table(["TIME", "EXIT", "COMMAND"], rows)
    if page["next"] is not None:
        text += f"\nNext page: --after {page['next']}"
    return text


def _format_asks(items: list[AskRecord]) -> str:
    if not items:
        return "No asks."
    rows = [
        [
            item["id"],
            item["session_id"],
            " ".join([item["command"], *item["argv"]]),
            item["outcome"] or "pending",
            item["reason"],
        ]
        for item in items
    ]
    return format_table(["ID", "SESSION", "COMMAND", "STATUS", "REASON"], rows)


def _exit_cell(item: ExecutionRecord) -> str:
    return "-" if item["exit"] is None else str(item["exit"])


def _format_lines(items: list[LineRecord]) -> str:
    if not items:
        return "No lines."
    rows = [
        [
            item["id"],
            item["session_id"],
            item["state"],
            _exit_cell(item),
            item["command"],
        ]
        for item in items
    ]
    return format_table(["ID", "SESSION", "STATE", "EXIT", "COMMAND"], rows)


def _format_jobs(items: list[JobRecord]) -> str:
    if not items:
        return "No jobs."
    rows = [
        [
            item["id"],
            f"%{item['number']}",
            "-" if item["pid"] is None else str(item["pid"]),
            item["session_id"],
            item["state"],
            _exit_cell(item),
            item["command"],
        ]
        for item in items
    ]
    return format_table(
        ["ID", "JOB", "PID", "SESSION", "STATE", "EXIT", "COMMAND"], rows
    )


def _format_processes(items: list[ProcessRecord]) -> str:
    if not items:
        return "No processes."
    rows = [
        [
            str(item["pid"]),
            str(item["parent"] or 0),
            f"{item['machine']['type']}:{item['machine']['name']}",
            item["session_id"],
            item["state"],
            _exit_cell(item),
            item["command"],
        ]
        for item in items
    ]
    return format_table(
        ["PID", "PPID", "MACHINE", "SESSION", "STATE", "EXIT", "COMMAND"],
        rows,
    )


def _format_machines(items: list[MachineRecord]) -> str:
    if not items:
        return "No machines."
    rows = [
        [f"{item['type']}:{item['name']}", item["id"], item["state"]]
        for item in items
    ]
    return format_table(["MACHINE", "ID", "STATE"], rows)


def _format_findings(items: list[FindingRecord]) -> str:
    """The doctor's findings as a table, each fix on a line of its own
    under the finding it is for.

    Args:
        items (list[FindingRecord]): the findings, as the route answers.
    """
    if not items:
        return "No machines."
    table = format_table(
        ["MACHINE", "CHECK", "STATE", "DETAIL"],
        [
            [item["machine"], item["check"], item["state"], item["detail"]]
            for item in items
        ],
    ).split("\n")
    lines = table[:1]
    for row, item in zip(table[1:], items):
        lines.append(row)
        if item.get("fix"):
            lines.append(f"  fix: {item['fix']}")
    return "\n".join(lines)


def _list_records(
    workspace_id: str | None, kind: str, params: dict[str, str]
) -> list[Any]:
    """One of the workspace's record lists, by its route.

    Args:
        workspace_id (str | None): the workspace; the current one when
            None.
        kind (str): ``lines``, ``jobs``, ``processes`` or ``machines``.
        params (dict[str, str]): the list's filters.
    """
    workspace_id = resolve_workspace(workspace_id)
    with make_client() as client:
        client.ensure_running(allow_spawn=False)
        r = client.request(
            "GET",
            f"/v1/workspaces/{quote(workspace_id, safe='')}/{kind}",
            params={k: v for k, v in params.items() if v},
        )
    return handle_list(r)


def _workspace_settings(
    workspace_id: str | None, patch: dict[str, Any] | None = None
) -> None:
    workspace = resolve_workspace(workspace_id)
    path = f"/v1/workspaces/{quote(workspace, safe='')}/settings"
    with make_client() as client:
        client.ensure_running(allow_spawn=False)
        response = (
            client.request("GET", path)
            if patch is None
            else client.request("PATCH", path, json=patch)
        )
    emit(handle_response(response))


@settings_app.command("get")
def settings_get_cmd(workspace_id: str | None = WORKSPACE) -> None:
    """Show effective Code Mode settings."""
    _workspace_settings(workspace_id)


@settings_app.command("set")
def settings_set_cmd(
    workspace_id: str | None = WORKSPACE,
    code_mode: str | None = typer.Option(
        None, "--code-mode", help="Choose codex or claude_code."
    ),
    code_mode_limits: str | None = typer.Option(
        None, "--code-mode-limits", help="JSON object of limits to change."
    ),
    file: Path | None = typer.Option(
        None,
        "--file",
        "-f",
        dir_okay=False,
        exists=True,
        readable=True,
        help="YAML or JSON settings mapping instead of individual flags.",
    ),
) -> None:
    """Change only the supplied Code Mode settings."""
    patch: dict[str, Any] = {}
    if file is not None:
        if code_mode is not None or code_mode_limits is not None:
            fail("--file takes no --code-mode or --code-mode-limits", 2)
        patch = load_config_argument(file)
    if code_mode is not None:
        patch["code_mode"] = code_mode
    if code_mode_limits is not None:
        try:
            limits = json.loads(code_mode_limits)
        except ValueError:
            fail("--code-mode-limits takes a JSON object", 2)
        if not isinstance(limits, dict):
            fail("--code-mode-limits takes a JSON object", 2)
        patch["code_mode_limits"] = limits
    if not patch or patch.keys() - {"code_mode", "code_mode_limits"}:
        fail("expected code_mode or code_mode_limits settings", 2)
    if patch.get("code_mode") not in (None, "codex", "claude_code"):
        fail("--code-mode must be codex or claude_code", 2)
    limits = patch.get("code_mode_limits")
    if limits is not None and (
        not isinstance(limits, dict)
        or any(
            v is not None and (type(v) is not int or not 1 <= v <= 2**53 - 1)
            for v in limits.values()
        )
    ):
        fail(
            "code_mode_limits takes a mapping of positive integers or null", 2
        )
    _workspace_settings(workspace_id, patch)


@settings_app.command("reset")
def settings_reset_cmd(
    key: str = typer.Argument(
        ..., help="code_mode, code_mode_limits or code_mode_limits.FIELD."
    ),
    workspace_id: str | None = WORKSPACE,
) -> None:
    """Restore a setting to its default."""
    group, dot, field = key.partition(".")
    if group == "code_mode_limits" and field and "." not in field:
        _workspace_settings(workspace_id, {group: {field: None}})
    elif not dot and group in ("code_mode", "code_mode_limits"):
        _workspace_settings(workspace_id, {group: None})
    else:
        fail(
            "expected code_mode, code_mode_limits or code_mode_limits.FIELD", 2
        )


@app.command("create")
def create_cmd(
    config_path: Path | None = typer.Argument(
        None, exists=True, readable=True, help="YAML/JSON workspace config."
    ),
    template: str | None = typer.Option(
        None, "--template", help="Create from this saved template."
    ),
    workspace_id: str | None = typer.Option(
        None, "--workspace", "-w", "--id", help="Explicit workspace id."
    ),
    explain: bool = typer.Option(
        False,
        "--explain",
        help="Say what the server's policies make of it; create nothing.",
    ),
) -> None:
    """Create a workspace from a config file or a saved template; daemon
    auto-spawns if not running.

    ``--explain`` asks the server's policies about the config without
    creating anything.
    """
    if (config_path is None) == (template is None):
        fail("give a config file or --template NAME, not both", 2)
    body: dict[str, Any] = (
        {"template": template}
        if config_path is None
        else {"config": resolve_config(config_path)}
    )
    if workspace_id:
        body["id"] = workspace_id
    named = "id" in body or bool(body.get("config", {}).get("workspace_id"))
    with make_client() as client:
        client.ensure_running()
        # This CLI's own daemon may be sent the create twice, since it can
        # exit as the request reaches it. So the workspace has its id
        # before the request goes, and sent twice the create makes that
        # one. A remote server is sent it once and names the workspace.
        if not named and is_local_url(client.settings.url):
            body["id"] = new_workspace_id()
            named = True
        r = client.request(
            "POST",
            "/v1/workspaces",
            json=body,
            params={"explain": "true"} if explain else None,
            idempotent=named,
        )
    created = handle_response(r)
    if not explain and isinstance(created, dict):
        header(f"created {created.get('id')}")
    emit(
        created,
        human=_format_workspace_explanation
        if explain
        else _format_workspace_detail,
    )


@app.command("list")
def list_cmd() -> None:
    """List active workspaces."""
    with make_client() as client:
        client.ensure_running(allow_spawn=False)
        r = client.request("GET", "/v1/workspaces")
    emit(handle_list(r), human=_format_workspace_list)


@app.command("get")
def get_cmd(
    workspace_id: str = typer.Argument(..., help="Workspace id."),
    verbose: bool = typer.Option(
        False,
        "--verbose",
        help="Include cache / dirty / history internals.",
    ),
) -> None:
    """Show full details for one workspace."""
    with make_client() as client:
        client.ensure_running(allow_spawn=False)
        path = f"/v1/workspaces/{quote(workspace_id, safe='')}"
        if verbose:
            path += "?verbose=true"
        r = client.request("GET", path)
    emit(handle_response(r), human=_format_workspace_detail)


@app.command("delete")
def delete_cmd(
    workspace_ids: list[str] = typer.Argument(..., help="Workspace ids."),
) -> None:
    """Stop and remove one or more workspaces.

    Deletes up to ``DELETE_CONCURRENCY`` at a time and goes on past a
    failure. Results and failures are reported in the order the ids were
    given; any failure makes the command exit 2.
    """
    with make_client() as client:
        client.ensure_running(allow_spawn=False)
        with ThreadPoolExecutor(max_workers=DELETE_CONCURRENCY) as pool:
            outcomes = list(
                pool.map(partial(_delete_one, client), workspace_ids)
            )
    deleted = [o for o in outcomes if isinstance(o, dict)]
    for error in (o for o in outcomes if isinstance(o, str)):
        typer.echo(error, err=True)
    if deleted:
        header(f"deleted {_deleted_names(deleted)}")
    emit({"items": deleted}, human=_format_deleted)
    if len(deleted) < len(outcomes):
        raise typer.Exit(code=2)


DELETE_CONCURRENCY = 10


def _delete_one(
    client: DaemonClient, workspace_id: str
) -> dict[str, Any] | str:
    """Delete one workspace: its item when deleted, else the line to
    report on stderr.

    Args:
        client (DaemonClient): the client every delete shares.
        workspace_id (str): the workspace to delete.
    """
    try:
        r = client.request(
            "DELETE", f"/v1/workspaces/{quote(workspace_id, safe='')}"
        )
    except (httpx.HTTPError, LoginError) as exc:
        return f"{workspace_id}: {exc}"
    if not 200 <= r.status_code < 300:
        return (
            f"{workspace_id}: error {r.status_code}: {error_message(r.text)}"
        )
    return {"id": workspace_id, **_deleted_body(r)}


def _deleted_body(r: httpx.Response) -> dict[str, Any]:
    """The fields a delete answered with, or none when its body is empty
    or not a JSON object, such as a proxy's page: the delete succeeded
    either way.

    Args:
        r (httpx.Response): the delete's 2xx answer.
    """
    if not r.content:
        return {}
    try:
        body = r.json()
    except ValueError as exc:
        logger.debug("delete answer is not JSON: %s", exc)
        return {}
    return cast(dict[str, Any], body) if isinstance(body, dict) else {}


def _deleted_names(deleted: list[dict[str, Any]]) -> str:
    if len(deleted) == 1:
        return cast(str, deleted[0]["id"])
    return f"{len(deleted)} workspaces"


def _format_deleted(answer: dict[str, Any]) -> str:
    items = cast(list[dict[str, Any]], answer["items"])
    if not items:
        return "No workspace deleted."
    return "\n".join(f"Deleted workspace {d['id']}." for d in items)


@app.command("stop")
def stop_cmd(
    workspace_id: str = typer.Argument(..., help="Workspace id."),
) -> None:
    """Stop a workspace and keep its state for ``start``."""
    with make_client() as client:
        client.ensure_running(allow_spawn=False)
        r = client.request(
            "POST", f"/v1/workspaces/{quote(workspace_id, safe='')}/stop"
        )
    stopped = handle_response(r)
    header(f"stopped {workspace_id}")
    emit(stopped, human=lambda d: f"Stopped workspace {d['id']}.")


@app.command("start")
def start_cmd(
    workspace_id: str = typer.Argument(..., help="Workspace id."),
) -> None:
    """Start a stopped workspace from the config it was created with.

    The daemon is started if it has exited, as it does once idle.
    """
    with make_client() as client:
        client.ensure_running()
        r = client.request(
            "POST",
            f"/v1/workspaces/{quote(workspace_id, safe='')}/start",
            idempotent=True,
        )
    started = handle_response(r)
    header(f"started {workspace_id}")
    emit(started, human=lambda d: f"Started workspace {d['id']}.")


@app.command("set-profile", hidden=True)
def set_profile_cmd(
    workspace_id: str = typer.Argument(...),
    name: str = typer.Argument(..., help="The profile's name."),
    profile_path: Path = typer.Argument(
        ..., exists=True, readable=True, help="YAML/JSON profile document."
    ),
) -> None:
    """Define or replace a named profile on the live workspace.

    Sessions keep their rules until `session update` moves them, and the
    workspace config is not rewritten.
    """
    body = load_profile_argument(profile_path)
    with make_client() as client:
        client.ensure_running(allow_spawn=False)
        wid = quote(workspace_id, safe="")
        r = client.request(
            "PUT",
            f"/v1/workspaces/{wid}/profiles/{quote(name, safe='')}",
            json=body,
        )
    emit(handle_response(r))


@app.command("clone")
def clone_cmd(
    source_id: str = typer.Argument(..., help="Source workspace id."),
    new_id: str | None = typer.Option(
        None, "--id", help="Explicit id for the clone."
    ),
) -> None:
    """Clone a workspace's live state."""
    body: dict[str, Any] = {}
    if new_id:
        body["id"] = new_id
    with make_client() as client:
        client.ensure_running(allow_spawn=False)
        r = client.request(
            "POST",
            f"/v1/workspaces/{quote(source_id, safe='')}/clone",
            json=body,
        )
    emit(handle_response(r), human=_format_workspace_detail)


def _write_snapshot(response: httpx.Response, target: Path) -> int:
    """Finish the download before touching the output, even on disconnect.

    Args:
        response (httpx.Response): the streamed tar.
        target (Path): the local output path.
    """
    prefix = ".mirage-snapshot-"
    try:
        staging = TemporaryDirectory(dir=target.parent, prefix=prefix)
    except OSError as exc:
        # An existing output can be writable even if its directory isn't.
        if exc.errno not in (errno.EACCES, errno.EPERM, errno.EROFS):
            raise
        logger.debug("staging snapshot in system temp: %s", exc)
        staging = TemporaryDirectory(prefix=prefix)
    with staging as folder:
        staged = Path(folder) / "snapshot"
        with staged.open("wb") as file:
            for chunk in response.iter_bytes():
                file.write(chunk)
            size = file.tell()
        try:
            os.link(staged, target)
        except OSError as exc:
            # Existing paths keep their mode and links. A different
            # volume also needs a copy.
            logger.debug("copying snapshot after link failed: %s", exc)
            with staged.open("rb") as source, target.open("wb") as output:
                shutil.copyfileobj(source, output)
    return size


@app.command("snapshot")
def snapshot_cmd(
    workspace_id: str = typer.Argument(...),
    output: Path | None = typer.Argument(
        None, help="File to write the .tar to, on this machine."
    ),
    key: str | None = typer.Option(
        None, "--key", help="Put it in the server's snapshot store instead."
    ),
) -> None:
    """Snapshot a workspace.

    The server sends the tar back and it is written to OUTPUT here,
    whether the server runs on this machine or another. With --key it
    goes to the server's snapshot store under that key.
    """
    if (output is None) == (key is None):
        fail("snapshot takes an output file or --key", 2)
    path = f"/v1/workspaces/{quote(workspace_id, safe='')}/snapshot"
    with make_client() as client:
        client.ensure_running(allow_spawn=False)
        if key is not None:
            r = client.request("POST", path, json={"key": key}, timeout=None)
            d = handle_response(r)
            target = key
        else:
            assert output is not None
            output = output.expanduser()
            with client.stream("GET", path, timeout=None) as response:
                if response.status_code >= 400:
                    response.read()
                    handle_response(response)
                size = _write_snapshot(response, output)
            target = str(output)
            d = {"id": workspace_id, "path": target, "size": size}
    emit(
        d,
        human=lambda x: (
            f"Snapshot {x['id']} -> {target} ({x['size']:,} bytes)."
        ),
    )


@app.command("load")
def load_cmd(
    paths: list[Path] | None = typer.Argument(
        None,
        metavar="[FILE] [CONFIG]",
        help="The .tar to upload, then an optional workspace YAML/JSON "
        "config; with --key, only the config.",
    ),
    key: str | None = typer.Option(
        None, "--key", help="Load from the server's snapshot store."
    ),
    new_id: str | None = typer.Option(
        None, "--id", help="Explicit id for the restored workspace."
    ),
) -> None:
    """Load a workspace from a snapshot.

    FILE is read here and uploaded, whether the server runs on this
    machine or another. With --key the tar comes from the server's
    snapshot store.
    """
    given = list(paths or [])
    if key is not None and len(given) > 1:
        fail("load takes a FILE or --key, not both", 2)
    if key is None and not 1 <= len(given) <= 2:
        fail("load takes a FILE (or --key) and an optional CONFIG", 2)
    tar_path = None if key is not None else given.pop(0)
    config_path = given[0] if given else None
    for p in (tar_path, config_path):
        if p is not None and not p.expanduser().is_file():
            fail(f"file not found: {p}", 2)
    body: dict[str, Any] = {}
    if new_id:
        body["id"] = new_id
    if config_path:
        body["override"] = load_config_argument(config_path)
    with make_client() as client:
        client.ensure_running()
        if tar_path is None:
            r = client.request(
                "POST",
                "/v1/workspaces/load",
                json={**body, "key": key},
                timeout=None,
            )
        else:
            with tar_path.expanduser().open("rb") as tar:
                r = client.request(
                    "POST",
                    "/v1/workspaces/load",
                    files={
                        "request": (
                            "request.json",
                            json.dumps(body),
                            "application/json",
                        ),
                        "snapshot": (
                            tar_path.name,
                            tar,
                            "application/x-tar",
                        ),
                    },
                    timeout=None,
                )
    emit(handle_response(r), human=_format_workspace_detail)


@app.command("logs")
def logs_cmd(
    workspace_id: str | None = WORKSPACE,
    session: str = typer.Option(
        "", "--session", "-s", help="Only this session's commands."
    ),
    limit: int = typer.Option(
        50, "--limit", help="Commands per page (1-200)."
    ),
    after: str = typer.Option(
        "", "--after", help="Cursor from the previous page."
    ),
    jsonl: bool = typer.Option(
        False,
        "--jsonl",
        help="Export all matching retained commands, oldest first.",
    ),
) -> None:
    """Show completed commands, newest first."""
    workspace_id = resolve_workspace(workspace_id)
    params = {"limit": str(limit)}
    if session:
        params["session"] = session
    if after:
        params["after"] = after
    path = f"/v1/workspaces/{quote(workspace_id, safe='')}/logs"
    with make_client() as client:
        client.ensure_running(allow_spawn=False)
        if jsonl:
            params["format"] = "jsonl"
            with client.stream("GET", path, params=params) as response:
                if response.status_code >= 400:
                    response.read()
                    handle_response(response)
                for text in codecs.iterdecode(response.iter_bytes(), "utf-8"):
                    typer.echo(text, nl=False)
            return
        response = client.request("GET", path, params=params)
    emit(handle_response(response), human=_format_logs)


@app.command("list-asks")
def list_asks_cmd(
    workspace_id: str | None = WORKSPACE,
    session: str = typer.Option(
        "", "--session", "-s", help="Only this session's asks."
    ),
    all_records: bool = typer.Option(
        False,
        "--all",
        help="Include settled decisions, not just pending asks.",
    ),
) -> None:
    """List pending asks (every decision with --all)."""
    workspace_id = resolve_workspace(workspace_id)
    params: dict[str, str] = {}
    if session:
        params["session_id"] = session
    if all_records:
        params["all"] = "true"
    with make_client() as client:
        client.ensure_running(allow_spawn=False)
        r = client.request(
            "GET",
            f"/v1/workspaces/{quote(workspace_id, safe='')}/asks",
            params=params,
        )
    emit(handle_list(r), human=_format_asks)


@app.command("list-lines")
def list_lines_cmd(
    workspace_id: str | None = WORKSPACE,
    session: str = typer.Option(
        "", "--session", "-s", help="Only this session's lines."
    ),
    state: str = typer.Option(
        "", "--state", help="Only the lines in this state."
    ),
) -> None:
    """List the lines the workspace keeps: running and newest ended."""
    params = {"session_id": session, "state": state}
    emit(_list_records(workspace_id, "lines", params), human=_format_lines)


@app.command("list-jobs")
def list_jobs_cmd(
    workspace_id: str | None = WORKSPACE,
    session: str = typer.Option(
        "", "--session", "-s", help="Only this session's jobs."
    ),
    state: str = typer.Option(
        "", "--state", help="Only the jobs in this state."
    ),
    line: str = typer.Option(
        "", "--line", help="Only the jobs this line started."
    ),
) -> None:
    """List the workspace's jobs, as each session's jobs shows them."""
    params = {"session_id": session, "state": state, "line_id": line}
    emit(_list_records(workspace_id, "jobs", params), human=_format_jobs)


@app.command("list-processes")
def list_processes_cmd(
    workspace_id: str | None = WORKSPACE,
    session: str = typer.Option(
        "", "--session", "-s", help="Only this session's processes."
    ),
    state: str = typer.Option(
        "", "--state", help="Only the processes in this state."
    ),
    line: str = typer.Option(
        "", "--line", help="Only the processes this line ran."
    ),
    job: str = typer.Option(
        "", "--job", help="Only the processes this job ran."
    ),
    machine: str = typer.Option(
        "",
        "--machine",
        help="Only the processes run on this machine (provider:name).",
    ),
) -> None:
    """List the processes the workspace keeps: live and newest ended."""
    params = {
        "session_id": session,
        "state": state,
        "line_id": line,
        "job_id": job,
        "machine": machine,
    }
    emit(
        _list_records(workspace_id, "processes", params),
        human=_format_processes,
    )


@app.command("list-machines")
def list_machines_cmd(workspace_id: str | None = WORKSPACE) -> None:
    """List the machines the workspace runs programs on, each checked now."""
    emit(_list_records(workspace_id, "machines", {}), human=_format_machines)


@app.command("doctor")
def doctor_cmd(
    workspace_id: str | None = WORKSPACE,
    machine: str = typer.Option(
        "",
        "--machine",
        help="Only this machine (provider:name).",
    ),
) -> None:
    """Check what each machine has of what Mirage needs there, changing
    nothing; each finding names its fix. A machine that checking would
    start, such as an E2B sandbox not running for the workspace, is left
    alone."""
    emit(
        _list_records(workspace_id, "doctor", {"machine": machine}),
        human=_format_findings,
    )


@app.command("allow")
def allow_cmd(
    workspace_id: str = typer.Argument(..., help="Workspace id."),
    ask_id: str = typer.Argument(
        ..., help="Ask id, as quoted in the refusal."
    ),
    scope: str = typer.Option(
        "once",
        "--scope",
        help="once answers the exact line; session answers every line "
        "the rule covers.",
    ),
    note: str = typer.Option(
        "", "--note", help="What to record alongside the answer."
    ),
) -> None:
    """Allow a pending ask; the retry of the asked line passes."""
    body = {"answer": "allow", "scope": scope, "note": note}
    with make_client() as client:
        client.ensure_running(allow_spawn=False)
        wid = quote(workspace_id, safe="")
        aid = quote(ask_id, safe="")
        r = client.request(
            "POST", f"/v1/workspaces/{wid}/asks/{aid}", json=body
        )
    emit(
        handle_response(r),
        human=lambda d: f"Allowed {d['id']} ({d['scope']}).",
    )


@app.command("deny")
def deny_cmd(
    workspace_id: str = typer.Argument(..., help="Workspace id."),
    ask_id: str = typer.Argument(
        ..., help="Ask id, as quoted in the refusal."
    ),
    note: str = typer.Option(
        "", "--note", help="What to record alongside the answer."
    ),
) -> None:
    """Deny a pending ask; the retry is refused in the deny voice, once."""
    body = {"answer": "deny", "note": note}
    with make_client() as client:
        client.ensure_running(allow_spawn=False)
        wid = quote(workspace_id, safe="")
        aid = quote(ask_id, safe="")
        r = client.request(
            "POST", f"/v1/workspaces/{wid}/asks/{aid}", json=body
        )
    emit(handle_response(r), human=lambda d: f"Denied {d['id']}.")


@app.command(
    "skill-md",
    help="Generate a CLI skill, or expose it inside the workspace with --path.",
)
@app.command(
    "vfs-md",
    help="Generate VFS Markdown, or expose it inside the workspace with --path.",
)
def _document_cmd(
    ctx: typer.Context,
    workspace_id: str = typer.Argument(...),
    path: str | None = typer.Option(
        None, help="Expose a live file at this workspace path."
    ),
    session: str | None = typer.Option(
        None, help="Limit exposure or generation to this session."
    ),
    profile: str | None = typer.Option(
        None, help="Preview this profile without creating a file."
    ),
) -> None:
    if profile is not None and (path is not None or session is not None):
        raise typer.BadParameter("--profile requires no --path or --session")
    route = f"/v1/workspaces/{quote(workspace_id, safe='')}"
    if session is not None:
        route += f"/sessions/{quote(session, safe='')}"
    route += f"/{ctx.info_name}"
    with make_client() as client:
        client.ensure_running(allow_spawn=False)
        if path is None:
            r = client.request(
                "GET",
                route,
                params={"profile": profile} if profile is not None else {},
            )
        else:
            r = client.request("PUT", route, json={"path": path})
    if r.is_error:
        handle_response(r)
    if path is None:
        typer.echo(r.text, nl=False)
