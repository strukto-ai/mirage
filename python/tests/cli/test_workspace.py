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
import tempfile
import threading
import uuid
from collections.abc import Callable
from contextlib import closing
from pathlib import Path
from typing import Any

import httpx
import pytest
from click import unstyle
from typer.testing import CliRunner

from mirage.cli import workspace as workspace_cli
from mirage.cli.credentials import LoginError
from mirage.cli.settings import DaemonSettings
from mirage.cli.workspace import (
    _format_asks,
    _format_findings,
    _format_jobs,
    _format_lines,
    _format_logs,
    _format_machines,
    _format_processes,
    _format_workspace_detail,
    _format_workspace_explanation,
    _format_workspace_list,
    _load_config_argument,
)

OVERRIDE = """
mounts:
  /wiki:
    vfs: ./backends/wiki.py:WikiVFS
  /pkg:
    vfs: my_pkg.backends:WikiVFS
  /ram:
    vfs: ram
tools:
  tally:
    source: {cli: ../tools/tally.py:TALLY}
    machine: in_process
  local:
    source: {openapi: ./specs/api.yaml}
  pinned:
    source: {openapi: /etc/api.yaml}
  remote:
    source: {openapi: "https://api.example.com/openapi.json"}
"""


@pytest.mark.parametrize(
    "resolve", [workspace_cli.resolve_config, _load_config_argument]
)
def test_exponent_ttl_reaches_the_daemon_as_a_number(tmp_path, resolve):
    path = tmp_path / "workspace.yaml"
    path.write_text("mounts: {/d: {vfs: ram, read: bounded, ttl: 1e3}}\n")
    assert resolve(path)["mounts"]["/d"]["ttl"] == 1000


def test_a_load_override_rebases_relative_code_refs_onto_its_dir(
    tmp_path: Path,
):
    # `create` always did this; `load` and `clone` read their config
    # through this function and used to send the refs as spelled, so
    # the daemon resolved them against its own cwd and answered 500.
    deploy = tmp_path / "deploy"
    deploy.mkdir()
    path = deploy / "override.yaml"
    path.write_text(OVERRIDE)
    resolved = _load_config_argument(path)
    mounts = resolved["mounts"]
    assert mounts["/wiki"]["vfs"] == (f"{deploy}/backends/wiki.py:WikiVFS")
    # A module dotpath is importlib's to resolve, and a builtin name is
    # not a reference at all: both pass through untouched.
    assert mounts["/pkg"]["vfs"] == "my_pkg.backends:WikiVFS"
    assert mounts["/ram"]["vfs"] == "ram"
    assert resolved["tools"]["tally"]["source"]["cli"] == (
        f"{deploy}/../tools/tally.py:TALLY"
    )
    specs = {
        name: resolved["tools"][name]["source"]["openapi"]
        for name in ("local", "pinned", "remote")
    }
    assert specs == {
        "local": f"{deploy}/specs/api.yaml",
        "pinned": "/etc/api.yaml",
        "remote": "https://api.example.com/openapi.json",
    }


def test_create_validates_the_document_it_sends(tmp_path, monkeypatch):
    path = tmp_path / "mounts.yaml"
    path.write_text("mounts: {}")
    read_text = Path.read_text
    reads = []

    def read_once(file, *args, **kwargs):
        if file == path:
            reads.append(file)
            assert len(reads) == 1
        return read_text(file, *args, **kwargs)

    monkeypatch.setattr(Path, "read_text", read_once)
    assert workspace_cli.resolve_config(path) == {"mounts": {}}
    assert reads == [path]


class _FakeClient:
    def __init__(self, answer: httpx.Response) -> None:
        self.answer = answer
        self.answers: dict[str, httpx.Response] = {}
        self.before: Callable[[str], None] | None = None
        self.settings = DaemonSettings()
        self.calls: list[tuple[str, str, dict[str, Any]]] = []

    def __enter__(self):
        return self

    def __exit__(self, *_):
        return False

    def ensure_running(self, allow_spawn: bool = True) -> None:
        return None

    def stream(self, method, path, **kwargs):
        return closing(self.request(method, path, **kwargs))

    def request(self, method: str, path: str, **kwargs: Any):
        files = kwargs.get("files")
        if files is not None:
            kwargs["files"] = {
                name: (part[0], part[1], part[2])
                if isinstance(part[1], str)
                else (part[0], part[1].read(), part[2])
                for name, part in files.items()
            }
        self.calls.append((method, path, kwargs))
        if self.before is not None:
            self.before(path)
        if path.endswith("/dropped"):
            raise httpx.RemoteProtocolError(
                "Server disconnected without sending a response."
            )
        return self.answers.get(path, self.answer)


@pytest.fixture()
def fake(monkeypatch):
    detail = b'{"id": "w2", "mounts": [], "sessions": [], "created_at": 0}'
    client = _FakeClient(httpx.Response(201, content=detail))
    monkeypatch.setattr(workspace_cli, "make_client", lambda: client)
    return client


def _invoke(*args: str):
    return CliRunner().invoke(workspace_cli.app, list(args))


def test_register_tools_rebases_paths_and_interpolates_env(
    fake, tmp_path, monkeypatch
):
    path = tmp_path / "tools.yaml"
    path.write_text(
        "tools:\n"
        "  orders:\n"
        "    source: {functions: ./orders.py}\n"
        "    expose: {cli: shop, mcp: true, code_mode: false}\n"
        "  catalog:\n"
        "    source: {openapi: ./spec.yaml}\n"
        "    config: {base_url: '${MIRAGE_CATALOG_URL}'}\n"
    )
    monkeypatch.setenv("MIRAGE_CATALOG_URL", "https://example.com")
    fake.answer = httpx.Response(204)
    result = _invoke("register-tools", str(path), "-w", "a/b")
    assert (result.exit_code, result.output) == (0, "")
    (request,) = fake.calls
    assert request[:2] == ("POST", "/v1/workspaces/a%2Fb/tools")
    assert request[2]["json"] == {
        "tools": {
            "orders": {
                "source": {"functions": str(tmp_path.resolve() / "orders.py")},
                "expose": {"cli": "shop", "mcp": True, "code_mode": False},
            },
            "catalog": {
                "source": {"openapi": str(tmp_path.resolve() / "spec.yaml")},
                "config": {"base_url": "https://example.com"},
            },
        }
    }


@pytest.mark.parametrize(
    "text, message",
    [
        ("mounts: {}", "tools mapping"),
        ("tools: []", "tools mapping"),
        ("tools: {}", "tools mapping"),
        ("tools: {git: {source: {cli: git}}}\nmounts: {}", "tools mapping"),
        (
            "tools: {api: {source: {mcp: '${MIRAGE_UNSET_URL}'}}}",
            "MIRAGE_UNSET_URL",
        ),
    ],
)
def test_register_tools_refuses_invalid_files_before_posting(
    fake, tmp_path, monkeypatch, text, message
):
    path = tmp_path / "tools.yaml"
    path.write_text(text)
    monkeypatch.delenv("MIRAGE_UNSET_URL", raising=False)
    result = _invoke("register-tools", str(path), "-w", "demo")
    assert result.exit_code == 2
    assert message in result.output
    assert not fake.calls


def test_register_tools_reports_the_current_workspaces_refusal(
    fake, tmp_path, monkeypatch
):
    path = tmp_path / "tools.json"
    path.write_text('{"tools":{"git":{"source":{"cli":"git"}}}}')
    monkeypatch.setenv("MIRAGE_WORKSPACE", "demo")
    fake.answer = httpx.Response(
        400,
        json={
            "error": {
                "code": "invalid_request",
                "message": "already installed",
            }
        },
    )
    result = _invoke("register-tools", str(path))
    assert result.exit_code == 2
    assert "already installed" in result.output
    assert fake.calls[0][:2] == ("POST", "/v1/workspaces/demo/tools")


@pytest.mark.parametrize("existing", [False, True])
def test_snapshot_writes_the_answered_tar_here(
    fake, tmp_path, existing, monkeypatch
):
    monkeypatch.setattr(tempfile, "tempdir", str(tmp_path / "missing"))
    fake.answer = httpx.Response(200, content=iter([b"T", b"A\x00R"]))
    out = tmp_path / "w.tar"
    if existing:
        out.write_bytes(b"old snapshot")
        out.chmod(0o600)
        (tmp_path / "alias").hardlink_to(out)
    result = _invoke("snapshot", "w", str(out))
    assert result.exit_code == 0, result.exception
    assert out.read_bytes() == b"TA\x00R"
    if existing:
        assert out.samefile(tmp_path / "alias")
        assert out.stat().st_mode & 0o777 == 0o600
    assert json.loads(result.output)["size"] == 4
    assert fake.calls[0][:2] == ("GET", "/v1/workspaces/w/snapshot")


def test_snapshot_follows_a_link_in_a_read_only_directory(fake, tmp_path):
    fake.answer = httpx.Response(200, content=b"TAR")
    out = tmp_path / "w.tar"
    alias = tmp_path / "alias"
    out.write_bytes(b"old")
    alias.symlink_to(out)
    tmp_path.chmod(0o500)
    try:
        result = _invoke("snapshot", "w", str(alias))
        assert result.exit_code == 0, result.exception
        assert alias.is_symlink()
        assert out.read_bytes() == b"TAR"
    finally:
        tmp_path.chmod(0o700)


def test_snapshot_keeps_previous_output_on_disconnect(fake, tmp_path):
    out = tmp_path / "w.tar"
    out.write_bytes(b"original")

    def interrupted():
        yield b"partial"
        assert out.read_bytes() == b"original"
        raise httpx.ReadError("disconnected")

    fake.answer = httpx.Response(200, content=interrupted())
    result = _invoke("snapshot", "w", str(out))
    assert isinstance(result.exception, httpx.ReadError)
    assert out.read_bytes() == b"original"
    assert list(tmp_path.iterdir()) == [out]
    assert fake.answer.is_closed


def test_snapshot_with_a_key_goes_to_the_store(fake):
    fake.answer = httpx.Response(
        200, json={"id": "w", "key": "a.tar", "size": 3}
    )
    result = _invoke("snapshot", "w", "--key", "a.tar")
    assert result.exit_code == 0, result.output
    method, path, kwargs = fake.calls[0]
    assert (method, path, kwargs["json"]) == (
        "POST",
        "/v1/workspaces/w/snapshot",
        {"key": "a.tar"},
    )


@pytest.mark.parametrize("args", [["w"], ["w", "out.tar", "--key", "k"]])
def test_snapshot_takes_a_file_or_a_key(fake, args):
    assert _invoke("snapshot", *args).exit_code == 2
    assert fake.calls == []


def test_load_uploads_the_file(fake, tmp_path):
    tar = tmp_path / "w.tar"
    tar.write_bytes(b"TAR")
    result = _invoke("load", str(tar), "--id", "w2")
    assert result.exit_code == 0, result.output
    method, path, kwargs = fake.calls[0]
    assert (method, path) == ("POST", "/v1/workspaces/load")
    assert kwargs["files"]["request"][1] == '{"id": "w2"}'
    assert kwargs["files"]["snapshot"][1] == b"TAR"


def test_load_with_a_key_takes_only_a_config(fake, tmp_path):
    config = tmp_path / "c.yaml"
    config.write_text("mounts:\n  /ram:\n    vfs: ram\n")
    result = _invoke("load", "--key", "a.tar", str(config))
    assert result.exit_code == 0, result.output
    body = fake.calls[0][2]["json"]
    assert body["key"] == "a.tar"
    assert body["override"]["mounts"]["/ram"]["vfs"] == "ram"
    assert _invoke("load", "--key", "a.tar", str(config), "x").exit_code == 2


@pytest.mark.parametrize(
    ("text", "message"),
    [
        ("", "mapping"),
        ("null\n", "mapping"),
        ("false\n", "mapping"),
        ("0\n", "mapping"),
        ("[]\n", "mapping"),
        ("commands: [\n", "invalid profile YAML/JSON"),
    ],
)
def test_set_profile_refuses_a_file_that_is_not_a_mapping(
    fake, tmp_path, text, message
):
    path = tmp_path / "profile.yaml"
    path.write_text(text)
    result = _invoke("set-profile", "w", "reader", str(path))
    assert result.exit_code == 2
    assert message in result.output
    assert fake.calls == []


def test_an_explained_create_reads_as_its_verdict_and_answers():
    said = {
        "outcome": "deny",
        "reason": "no disk mounts",
        "answers": [
            {"kind": "deny", "reason": "no disk mounts", "policy": "NoDisk"}
        ],
    }
    assert _format_workspace_explanation(said) == (
        "[deny: no disk mounts]\n  NoDisk: deny: no disk mounts"
    )
    allowed = {"outcome": "allow", "reason": "", "answers": []}
    assert _format_workspace_explanation(allowed) == "[allow]"


def test_logs_queries_and_preserves_json_page(fake):
    fake.answer = httpx.Response(200, json={"items": [], "next": None})
    result = _invoke(
        "logs", "-w", "w", "-s", "s1", "--limit", "2", "--after", "cursor"
    )
    assert result.exit_code == 0, result.output
    assert json.loads(result.output) == {"items": [], "next": None}
    assert fake.calls[0] == (
        "GET",
        "/v1/workspaces/w/logs",
        {"params": {"session": "s1", "limit": "2", "after": "cursor"}},
    )


def test_logs_help_and_removed_options():
    result = _invoke("logs", "--help")
    assert result.exit_code == 0
    for flag in ("--session", "--limit", "--after", "--jsonl"):
        assert flag in unstyle(result.output)
    for flag in ("--since", "--last", "--vfs"):
        assert _invoke("logs", "-w", "w", flag, "1").exit_code != 0
    assert _invoke("history", "w").exit_code != 0


def test_logs_terminal_rows_and_cursor():
    table = _format_logs(
        {
            "items": [
                {
                    "started_at": "1970-01-01T00:00:01.000Z",
                    "exit_code": 0,
                    "command": "echo hi\necho bye",
                }
            ],
            "next": "cursor",
        }
    )
    assert table.splitlines()[1].split() == [
        "1970-01-01",
        "00:00:01",
        "0",
        "echo",
        "hi\\necho",
        "bye",
    ]
    assert table.splitlines()[-1] == "Next page: --after cursor"
    assert _format_logs({"items": [], "next": None}) == "No logs."


def test_logs_jsonl_streams_without_json_wrapping(fake):
    fake.answer = httpx.Response(200, content=b'{"command":"echo hi"}\n')
    result = _invoke("logs", "-w", "w", "--jsonl", "--session", "s1")
    assert result.exit_code == 0, result.exception
    assert result.output == '{"command":"echo hi"}\n'
    assert fake.calls[0][2]["params"]["format"] == "jsonl"


def test_create_from_a_template_sends_its_name_and_the_id(fake):
    result = _invoke("create", "--template", "base", "-w", "my-ws")
    assert result.exit_code == 0, result.output
    method, path, kwargs = fake.calls[0]
    assert (method, path) == ("POST", "/v1/workspaces")
    assert kwargs["json"] == {"template": "base", "id": "my-ws"}


@pytest.mark.parametrize("given", [[], ["CONFIG", "--template", "base"]])
def test_create_takes_one_of_a_file_or_a_template(fake, tmp_path, given):
    config = tmp_path / "c.yaml"
    config.write_text("mounts: {/: {vfs: ram}}\n")
    args = [str(config) if a == "CONFIG" else a for a in given]
    result = _invoke("create", *args)
    assert result.exit_code == 2
    assert "--template" in result.output
    assert fake.calls == []


def test_create_still_takes_id(fake, tmp_path):
    config = tmp_path / "c.yaml"
    config.write_text("mounts: {/: {vfs: ram}}\n")
    result = _invoke("create", str(config), "--id", "w2")
    assert result.exit_code == 0, result.output
    assert fake.calls[0][2]["json"]["id"] == "w2"


def test_create_names_its_workspace_for_its_own_daemon(fake, tmp_path):
    # This CLI's own daemon may be sent the create twice, since it can
    # exit as the request reaches it: named first, the create makes that
    # workspace however often it goes, never a second one.
    config = tmp_path / "c.yaml"
    config.write_text("mounts: {/: {vfs: ram}}\n")
    result = _invoke("create", str(config))
    assert result.exit_code == 0, result.output
    kwargs = fake.calls[0][2]
    assert uuid.UUID(kwargs["json"]["id"]).version == 7
    assert kwargs["idempotent"] is True


def test_create_leaves_the_id_to_a_config_that_names_it(fake, tmp_path):
    config = tmp_path / "c.yaml"
    config.write_text("workspace_id: named\nmounts: {/: {vfs: ram}}\n")
    result = _invoke("create", str(config))
    assert result.exit_code == 0, result.output
    kwargs = fake.calls[0][2]
    assert "id" not in kwargs["json"]
    assert kwargs["idempotent"] is True


def test_create_takes_an_empty_configured_id_for_no_name(fake, tmp_path):
    # The server gives an empty id a fresh one on each attempt, so a
    # create sent twice would make two workspaces: the CLI names it, as
    # it does for a config that names none.
    config = tmp_path / "c.yaml"
    config.write_text("workspace_id: ''\nmounts: {/: {vfs: ram}}\n")
    result = _invoke("create", str(config))
    assert result.exit_code == 0, result.output
    kwargs = fake.calls[0][2]
    assert uuid.UUID(kwargs["json"]["id"]).version == 7
    assert kwargs["idempotent"] is True


def test_create_leaves_the_name_to_a_remote_server(fake, tmp_path):
    # A remote server is sent the create once, and the hosted API reads a
    # caller's id as the workspace's name.
    fake.settings = DaemonSettings(url="https://mirage.example.com")
    config = tmp_path / "c.yaml"
    config.write_text("mounts: {/: {vfs: ram}}\n")
    result = _invoke("create", str(config))
    assert result.exit_code == 0, result.output
    kwargs = fake.calls[0][2]
    assert "id" not in kwargs["json"]
    assert kwargs["idempotent"] is False


def test_create_sends_a_policy_name_as_written(fake, tmp_path):
    config = tmp_path / "c.yaml"
    config.write_text(
        "mounts: {/: {vfs: ram}}\n"
        "profiles:\n  reviewer:\n    policy:\n      pre_command:\n"
        "        - script: guard.py\n        - script: ./local.py\n"
    )
    result = _invoke("create", str(config))
    assert result.exit_code == 0, result.output
    reviewer = fake.calls[0][2]["json"]["config"]["profiles"]["reviewer"]
    assert reviewer["policy"]["pre_command"] == [
        {"script": "guard.py"},
        {"script": str(tmp_path.resolve() / "local.py")},
    ]


@pytest.mark.parametrize("verb", ["stop", "start"])
def test_stop_and_start_post_to_the_workspace(fake, verb):
    fake.answer = httpx.Response(200, json={"id": "w", "status": "stopped"})
    result = _invoke(verb, "w")
    assert result.exit_code == 0, result.output
    assert fake.calls[0][:2] == ("POST", f"/v1/workspaces/w/{verb}")


def test_delete_names_the_workspace_when_the_answer_has_no_body(fake):
    # A delete answers 204 with no body.
    fake.answer = httpx.Response(204)
    result = _invoke("delete", "my-ws")
    assert result.exit_code == 0, result.output
    assert fake.calls[0][:2] == ("DELETE", "/v1/workspaces/my-ws")
    assert json.loads(result.output) == {"items": [{"id": "my-ws"}]}


def test_delete_goes_on_past_a_failure_and_exits_2(fake):
    fake.answer = httpx.Response(204)
    fake.answers["/v1/workspaces/missing"] = httpx.Response(
        404,
        content=b'{"error": {"code": "not_found", "message": "no workspace missing"}}',
    )
    result = CliRunner().invoke(
        workspace_cli.app, ["delete", "a", "missing", "b"]
    )
    assert result.exit_code == 2
    assert [c[1] for c in fake.calls] == [
        "/v1/workspaces/a",
        "/v1/workspaces/missing",
        "/v1/workspaces/b",
    ]
    assert json.loads(result.stdout) == {"items": [{"id": "a"}, {"id": "b"}]}
    assert result.stderr == "missing: error 404: no workspace missing\n"


def test_delete_goes_on_past_a_dropped_connection(fake):
    fake.answer = httpx.Response(204)
    fake.answers["/v1/workspaces/proxied"] = httpx.Response(
        200, content=b"<html>ok</html>"
    )
    result = CliRunner().invoke(
        workspace_cli.app, ["delete", "a", "dropped", "proxied", "b"]
    )
    assert result.exit_code == 2
    assert fake.calls[-1][1] == "/v1/workspaces/b"
    assert json.loads(result.stdout) == {
        "items": [{"id": "a"}, {"id": "proxied"}, {"id": "b"}]
    }
    assert result.stderr == (
        "dropped: Server disconnected without sending a response.\n"
    )


def test_the_list_shows_each_workspace_status():
    rows = unstyle(
        _format_workspace_list(
            [
                {
                    "id": "on",
                    "status": "running",
                    "created_at": 0,
                },
                {
                    "id": "off",
                    "status": "stopped",
                    "created_at": 0,
                },
            ]
        )
    ).splitlines()
    assert [row.split() for row in rows] == [
        ["ID", "STATUS"],
        ["on", "running"],
        ["off", "stopped"],
    ]


@pytest.mark.parametrize("gone", ["close", "cancel", "kill"])
def test_close_cancel_and_kill_are_not_workspace_commands(fake, gone):
    assert _invoke(gone, "w").exit_code == 2
    assert fake.calls == []


# Each record list asks its route for the filters its options name, and
# leaves out the ones not given.
@pytest.mark.parametrize(
    ("args", "path", "params"),
    [
        (
            ("list-lines", "-w", "w", "--state", "running"),
            "/v1/workspaces/w/lines",
            {"state": "running"},
        ),
        (
            ("list-jobs", "-w", "w", "-s", "s1"),
            "/v1/workspaces/w/jobs",
            {"session_id": "s1"},
        ),
        (
            ("list-jobs", "--workspace", "w", "--line", "line_1"),
            "/v1/workspaces/w/jobs",
            {"line_id": "line_1"},
        ),
        (
            (
                "list-processes",
                "-w",
                "w",
                "--line",
                "line_1",
                "--state",
                "exited",
            ),
            "/v1/workspaces/w/processes",
            {"state": "exited", "line_id": "line_1"},
        ),
        (
            (
                "list-processes",
                "-w",
                "w",
                "--session",
                "s1",
                "--job",
                "j1",
                "--machine",
                "docker:t",
            ),
            "/v1/workspaces/w/processes",
            {"session_id": "s1", "job_id": "j1", "machine": "docker:t"},
        ),
        (("list-machines", "-w", "w"), "/v1/workspaces/w/machines", {}),
        (("doctor", "-w", "w"), "/v1/workspaces/w/doctor", {}),
        (
            ("doctor", "-w", "w", "--machine", "docker:t"),
            "/v1/workspaces/w/doctor",
            {"machine": "docker:t"},
        ),
    ],
)
def test_a_record_list_asks_for_what_its_options_name(
    fake, args, path, params
):
    fake.answer = httpx.Response(200, json={"items": []})
    result = _invoke(*args)
    assert result.exit_code == 0, result.output
    method, called, kwargs = fake.calls[0]
    assert (method, called, kwargs["params"]) == ("GET", path, params)


@pytest.mark.parametrize(
    "args",
    [
        ("list",),
        ("list-asks", "-w", "w"),
        ("list-lines", "-w", "w"),
        ("list-jobs", "-w", "w"),
        ("list-processes", "-w", "w"),
        ("list-machines", "-w", "w"),
    ],
)
def test_a_list_prints_the_items_it_was_answered(fake, args):
    rows = [{"id": "a", "state": "running"}]
    fake.answer = httpx.Response(200, json={"items": rows})
    result = _invoke(*args)
    assert result.exit_code == 0, result.output
    assert json.loads(result.output) == rows


def test_a_list_answered_without_items_fails(fake):
    fake.answer = httpx.Response(200, json=[])
    result = _invoke("list-lines", "-w", "w")
    assert result.exit_code == 2
    assert "the server answered no list" in result.output


@pytest.mark.parametrize(
    "verb", ["list-lines", "list-jobs", "list-processes", "list-machines"]
)
def test_a_record_list_reads_the_current_workspace(fake, monkeypatch, verb):
    monkeypatch.setenv("MIRAGE_WORKSPACE", "cur")
    fake.answer = httpx.Response(200, json={"items": []})
    result = _invoke(verb)
    assert result.exit_code == 0, result.output
    assert fake.calls[0][1].startswith("/v1/workspaces/cur/")


@pytest.mark.parametrize(
    "verb", ["list-lines", "list-jobs", "list-processes", "list-machines"]
)
def test_a_record_list_takes_no_workspace_operand(fake, home, verb):
    assert _invoke(verb, "w").exit_code == 2
    assert _invoke(verb).exit_code == 2
    assert fake.calls == []


def test_processes_read_as_one_row_per_process():
    lines = _format_processes(
        [
            {
                "pid": 2,
                "parent": None,
                "machine": {"type": "host", "name": "box", "id": "box"},
                "session_id": "s1",
                "state": "running",
                "exit": None,
                "command": "sleep 30",
            },
            {
                "pid": 3,
                "parent": 2,
                "machine": {"type": "docker", "name": "tools", "id": "c1"},
                "session_id": "s1",
                "state": "exited",
                "exit": 143,
                "command": "cat",
            },
        ]
    ).splitlines()
    assert [line.split() for line in lines] == [
        ["PID", "PPID", "MACHINE", "SESSION", "STATE", "EXIT", "COMMAND"],
        ["2", "0", "host:box", "s1", "running", "-", "sleep", "30"],
        ["3", "2", "docker:tools", "s1", "exited", "143", "cat"],
    ]
    assert _format_processes([]) == "No processes."


def test_machines_read_with_their_name_and_their_providers_id():
    lines = _format_machines(
        [
            {"type": "host", "name": "box", "id": "box", "state": "managed"},
            {
                "type": "e2b",
                "name": "gpu",
                "id": "i3k9x",
                "state": "reachable",
            },
        ]
    ).splitlines()
    assert [line.split() for line in lines] == [
        ["MACHINE", "ID", "STATE"],
        ["host:box", "box", "managed"],
        ["e2b:gpu", "i3k9x", "reachable"],
    ]
    assert _format_machines([]) == "No machines."


# Each fix sits on a line of its own under the finding it is for.
def test_the_doctor_s_findings_read_as_a_table_with_each_fix_under_its_row():
    lines = _format_findings(
        [
            {
                "machine": "docker:box",
                "check": "reachable",
                "state": "ok",
                "detail": "0.1 s",
                "fix": None,
            },
            {
                "machine": "docker:box",
                "check": "fusermount",
                "state": "missing",
                "detail": "a FUSE mount is unmounted with it",
                "fix": "apt-get install fuse3",
            },
        ]
    ).splitlines()
    assert [line.split()[:3] for line in lines] == [
        ["MACHINE", "CHECK", "STATE"],
        ["docker:box", "reachable", "ok"],
        ["docker:box", "fusermount", "missing"],
        ["fix:", "apt-get", "install"],
    ]
    assert lines[-1] == "  fix: apt-get install fuse3"
    assert _format_findings([]) == "No machines."


def test_jobs_read_with_the_pid_each_runs_as():
    lines = _format_jobs(
        [
            {
                "id": "j1",
                "number": 1,
                "pid": 7,
                "session_id": "s1",
                "state": "running",
                "exit": None,
                "command": "sleep 30",
            },
            {
                "id": "j2",
                "number": 2,
                "pid": None,
                "session_id": "s1",
                "state": "exited",
                "exit": 0,
                "command": "true",
            },
        ]
    ).splitlines()
    assert [line.split() for line in lines] == [
        ["ID", "JOB", "PID", "SESSION", "STATE", "EXIT", "COMMAND"],
        ["j1", "%1", "7", "s1", "running", "-", "sleep", "30"],
        ["j2", "%2", "-", "s1", "exited", "0", "true"],
    ]
    assert _format_jobs([]) == "No jobs."


DETAIL = {
    "id": "w",
    "status": "running",
    "created_at": "2026-01-01T00:00:00+00:00",
    "mounts": [{"prefix": "/data", "vfs": "ram", "mode": "write"}],
    "sessions": [{"session_id": "default", "cwd": "/"}],
    "internals": {
        "cache_bytes": 10,
        "cache_entries": None,
        "history_length": 2,
        "in_flight_jobs": 0,
    },
}
ASK = {
    "id": "a1",
    "session_id": "s1",
    "command": "rm",
    "argv": ["-rf", "/data"],
    "cwd": "/",
    "paths": ["/data"],
    "reason": "deletes data",
    "outcome": None,
    "scope": "session",
    "note": "",
}
ROUTES: dict[str, Any] = {
    "GET /v1/workspaces/w": DETAIL,
    "POST /v1/workspaces/w/clone": {**DETAIL, "id": "w3"},
    "PUT /v1/workspaces/w/profiles/reader": {"name": "reader"},
    "POST /v1/workspaces/w/asks/a1": ASK,
    "GET /v1/workspaces/w/asks": {"items": [ASK]},
    "GET /v1/workspaces/w/vfs-md": "# vfs\n",
    "GET /v1/workspaces/w/sessions/s1/skill-md": "# skill\n",
    "PUT /v1/workspaces/w/vfs-md": {},
}


class _Routes(_FakeClient):
    """A client that answers each `METHOD /path` in ROUTES (a string as
    Markdown, anything else as JSON) and 404s the rest."""

    def __init__(self) -> None:
        super().__init__(httpx.Response(200))

    def request(self, method: str, path: str, **kwargs: Any):
        self.calls.append((method, path, kwargs))
        answer = ROUTES.get(f"{method} {path.split('?')[0]}")
        if answer is None:
            return httpx.Response(
                404,
                json={"error": {"code": "not_found", "message": "no route"}},
            )
        if isinstance(answer, str):
            return httpx.Response(200, text=answer)
        return httpx.Response(200, json=answer)


@pytest.fixture()
def routes(monkeypatch):
    client = _Routes()
    monkeypatch.setattr(workspace_cli, "make_client", lambda: client)
    return client


def test_get_and_clone_send_their_routes_and_print_the_answers(routes):
    assert json.loads(_invoke("get", "w").output) == DETAIL
    assert _invoke("get", "w", "--verbose").exit_code == 0
    assert json.loads(_invoke("clone", "w").output)["id"] == "w3"
    assert _invoke("clone", "w", "--id", "w3").exit_code == 0
    assert [(m, p, k.get("json")) for m, p, k in routes.calls] == [
        ("GET", "/v1/workspaces/w", None),
        ("GET", "/v1/workspaces/w?verbose=true", None),
        ("POST", "/v1/workspaces/w/clone", {}),
        ("POST", "/v1/workspaces/w/clone", {"id": "w3"}),
    ]


def test_an_error_answer_exits_2_with_its_message(routes):
    result = _invoke("get", "nope")
    assert result.exit_code == 2
    assert "no route" in result.output


def test_set_profile_sends_the_document_with_its_scripts_made_absolute(
    routes, tmp_path, monkeypatch
):
    profile = tmp_path / "reader.yaml"
    profile.write_text("policy:\n  pre_command:\n    - script: ./guard.py\n")
    result = _invoke("set-profile", "w", "reader", str(profile))
    assert result.exit_code == 0, result.output
    method, path, kwargs = routes.calls[0]
    assert (method, path) == ("PUT", "/v1/workspaces/w/profiles/reader")
    assert kwargs["json"] == {
        "policy": {"pre_command": [{"script": str(tmp_path / "guard.py")}]}
    }
    monkeypatch.delenv("MIRAGE_UNSET_TOKEN", raising=False)
    profile.write_text("policy:\n  note: ${MIRAGE_UNSET_TOKEN}\n")
    unset = _invoke("set-profile", "w", "reader", str(profile))
    assert unset.exit_code == 2
    assert "MIRAGE_UNSET_TOKEN" in unset.output
    assert len(routes.calls) == 1


def test_allow_deny_and_list_asks_send_what_their_options_name(routes):
    allowed = _invoke("allow", "w", "a1", "--scope", "session", "--note", "ok")
    assert allowed.exit_code == 0, allowed.output
    assert _invoke("deny", "w", "a1").exit_code == 0
    assert _invoke("list-asks", "-w", "w", "-s", "s1", "--all").exit_code == 0
    assert routes.calls == [
        (
            "POST",
            "/v1/workspaces/w/asks/a1",
            {"json": {"answer": "allow", "scope": "session", "note": "ok"}},
        ),
        (
            "POST",
            "/v1/workspaces/w/asks/a1",
            {"json": {"answer": "deny", "note": ""}},
        ),
        (
            "GET",
            "/v1/workspaces/w/asks",
            {"params": {"session_id": "s1", "all": "true"}},
        ),
    ]


def test_vfs_md_and_skill_md_print_expose_or_refuse(routes):
    assert _invoke("vfs-md", "w").output == "# vfs\n"
    assert _invoke("skill-md", "w", "--session", "s1").output == "# skill\n"
    assert _invoke("vfs-md", "w", "--profile", "reader").output == "# vfs\n"
    exposed = _invoke("vfs-md", "w", "--path", "/VFS.md")
    assert (exposed.exit_code, exposed.output) == (0, "")
    assert routes.calls == [
        ("GET", "/v1/workspaces/w/vfs-md", {"params": {}}),
        ("GET", "/v1/workspaces/w/sessions/s1/skill-md", {"params": {}}),
        ("GET", "/v1/workspaces/w/vfs-md", {"params": {"profile": "reader"}}),
        ("PUT", "/v1/workspaces/w/vfs-md", {"json": {"path": "/VFS.md"}}),
    ]
    both = _invoke("vfs-md", "w", "--profile", "p", "--path", "/x")
    assert both.exit_code == 2
    assert "--profile requires no --path or --session" in unstyle(both.output)
    assert len(routes.calls) == 4
    assert _invoke("skill-md", "nope").exit_code == 2


def test_a_snapshot_or_jsonl_error_answer_exits_2(fake, tmp_path):
    fake.answer = httpx.Response(404, json={"error": {"message": "gone"}})
    out = tmp_path / "w.tar"
    snap = _invoke("snapshot", "w", str(out))
    assert (snap.exit_code, out.exists()) == (2, False)
    assert "gone" in snap.output

    fake.answer = httpx.Response(500, json={"error": {"message": "broke"}})
    logs = _invoke("logs", "-w", "w", "--jsonl")
    assert logs.exit_code == 2
    assert "broke" in logs.output


@pytest.mark.parametrize(
    ("args", "message"),
    [
        ([], "takes a FILE (or --key)"),
        (["missing.tar"], "file not found: missing.tar"),
    ],
)
def test_load_refuses_no_file_or_a_missing_one(fake, args, message):
    result = _invoke("load", *args)
    assert result.exit_code == 2
    assert message in result.output
    assert fake.calls == []


@pytest.mark.parametrize(
    ("text", "message"),
    [
        ("- a\n", "config source must be a mapping, got list"),
        ("mounts: [\n", "invalid config YAML/JSON at"),
        ("mounts:\n  /d:\n    vfs: ${MIRAGE_UNSET_TOKEN}\n", "MIRAGE_UNSET"),
        ("mounts: {/d: {vfs: ram, colour: red}}\n", "colour"),
    ],
)
def test_create_refuses_a_config_it_cannot_read(
    fake, tmp_path, monkeypatch, text, message
):
    monkeypatch.delenv("MIRAGE_UNSET_TOKEN", raising=False)
    path = tmp_path / "workspace.yaml"
    path.write_text(text)
    result = _invoke("create", str(path))
    assert result.exit_code == 2
    assert message in result.output
    assert fake.calls == []


def test_the_detail_reads_as_its_fields_mounts_sessions_and_internals():
    text = _format_workspace_detail(DETAIL)
    assert text.startswith("ID:        w\nStatus:    running\nCreated:   ")
    assert "Mounts:\n  PREFIX  VFS  MODE\n  /data   ram  write\n" in text
    assert "Sessions:\n  SESSION  CWD\n  default  /\n" in text
    assert "  cache_entries    n/a (not tracked)" in text
    bare = {**DETAIL, "mounts": [], "sessions": [], "internals": None}
    assert _format_workspace_detail(bare).count("\n") == 2


def test_asks_and_lines_read_as_tables():
    assert _format_asks([ASK]).splitlines()[1].split() == [
        "a1",
        "s1",
        "rm",
        "-rf",
        "/data",
        "pending",
        "deletes",
        "data",
    ]
    assert _format_asks([]) == "No asks."
    line = {
        "id": "l1",
        "session_id": "s1",
        "command": "sleep 9",
        "state": "running",
        "exit": None,
    }
    assert _format_lines([line]).splitlines()[1].split() == [
        "l1",
        "s1",
        "running",
        "-",
        "sleep",
        "9",
    ]
    assert _format_lines([]) == "No lines."
    assert _format_workspace_list([]) == "No workspaces."


def test_delete_reports_a_redirect_and_a_login_error_as_failures(fake):
    fake.answer = httpx.Response(204)
    fake.answers["/v1/workspaces/moved"] = httpx.Response(
        302, content=b"<html></html>"
    )

    def refuse(path: str) -> None:
        if path.endswith("/expired"):
            raise LoginError("the login ended")

    fake.before = refuse
    result = CliRunner().invoke(
        workspace_cli.app, ["delete", "a", "moved", "expired", "b"]
    )
    assert result.exit_code == 2
    assert json.loads(result.stdout) == {"items": [{"id": "a"}, {"id": "b"}]}
    assert result.stderr == (
        "moved: error 302: <html></html>\nexpired: the login ended\n"
    )


def test_delete_sends_ten_at_once_and_keeps_the_given_order(fake):
    fake.answer = httpx.Response(204)
    ids = [f"w{i}" for i in range(12)]
    ten_in_flight = threading.Barrier(workspace_cli.DELETE_CONCURRENCY)
    last_sent = threading.Event()
    lock = threading.Lock()
    in_flight = 0
    peak = 0

    def hold(path: str) -> None:
        nonlocal in_flight, peak
        with lock:
            in_flight += 1
            peak = max(peak, in_flight)
        if path.endswith("/w11"):
            last_sent.set()
        elif path.endswith("/w0"):
            ten_in_flight.wait(timeout=10)
            assert last_sent.wait(timeout=10)
        elif int(path.rsplit("w", 1)[1]) < 10:
            ten_in_flight.wait(timeout=10)
        with lock:
            in_flight -= 1

    fake.before = hold
    result = CliRunner().invoke(workspace_cli.app, ["delete", *ids])
    assert result.exit_code == 0, result.output
    assert peak == workspace_cli.DELETE_CONCURRENCY
    assert json.loads(result.stdout) == {"items": [{"id": i} for i in ids]}
