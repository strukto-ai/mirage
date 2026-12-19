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
import json
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import httpx
import pytest
import yaml
from fastapi.testclient import TestClient
from typer.testing import CliRunner

from mirage.cli import connections
from mirage.cli.main import app
from mirage.resources.base import ResourceStore
from mirage.resources.memory import memory_resource_store
from mirage.resources.types import EntryInput
from mirage.server import build_app
from mirage.server.auth.config import AuthConfig


class Daemon:
    """The CLI's client, answered by a real app over a memory store."""

    def __init__(self, client: TestClient) -> None:
        self.client = client
        self.calls: list[tuple[str, str, Any]] = []

    def __enter__(self) -> "Daemon":
        return self

    def __exit__(self, *_: Any) -> bool:
        return False

    def ensure_running(self, allow_spawn: bool = True) -> None:
        return None

    def request(self, method: str, path: str, **kwargs: Any) -> httpx.Response:
        self.calls.append((method, path, kwargs.get("json")))
        return self.client.request(method, path, **kwargs)


@pytest.fixture
def store() -> ResourceStore:
    return memory_resource_store()


@pytest.fixture
def daemon(monkeypatch, store, tmp_path) -> Daemon:
    built = build_app(
        idle_grace_seconds=10.0,
        resource_store=store,
        auth_config=AuthConfig(mode="local", local_token="t"),
        state_root=tmp_path / "state",
    )
    double = Daemon(
        TestClient(
            built,
            base_url="http://localhost",
            headers={"Authorization": "Bearer t"},
        )
    )
    monkeypatch.setattr(connections, "make_client", lambda: double)
    return double


def run(*args: str, stdin: str | None = None) -> Any:
    return CliRunner().invoke(app, list(args), input=stdin)


def sealed(store: ResourceStore, kind: str, name: str) -> dict[str, Any]:
    return asyncio.run(store.reveal_entry(kind, name)).sealed  # type: ignore[arg-type]


def test_managed_connection_round_trip(daemon, store):
    types = json.loads(run("connection", "types").output)
    assert {"github", "mcp", "openapi"} <= types.keys()
    url = "https://example.org/mcp"
    create = (
        "connection",
        "create",
        "wiki",
        "--type",
        "mcp",
        "--set",
        f"url={url}",
    )
    refused = run(*create, "--set", "token=private-value")
    assert refused.exit_code == 2
    assert "private-value" not in refused.output
    assert "use --secret token" in refused.output
    public = run(*create, "--secret", "url")
    assert public.exit_code == 2
    assert "requires a sealed field" in public.output
    made = run(*create, "--secret", "token", stdin="private-value\n")
    assert made.exit_code == 0, made.output
    assert "private-value" not in made.output
    listed = json.loads(run("connection", "list", "--type", "mcp").output)
    assert listed["items"] == [json.loads(made.output)]
    assert listed["items"][0]["used_by"] == 0
    assert "workspaces" not in listed["items"][0]
    updated = run(
        "connection", "update", "wiki", "--secret", "token", stdin="rotated\n"
    )
    assert updated.exit_code == 0, updated.output
    assert json.loads(updated.output) == json.loads(made.output)
    assert sealed(store, "connection", "wiki") == {"token": "rotated"}
    result = run("connection", "get", "wiki")
    assert "rotated" not in result.output
    entry = json.loads(result.output)
    assert entry["workspaces"] == []
    assert entry["used_by"] == 0
    assert entry["config"] == {"url": url}
    assert entry["sealed"] == ["token"]
    assert run("connection", "delete", "wiki").exit_code == 0
    listed = json.loads(run("connection", "list", "--type", "mcp").output)
    assert listed["items"] == []


def test_connection_usage_counts_unique_workspaces(daemon, monkeypatch):
    monkeypatch.setattr(
        "mirage.cli.output.sys",
        SimpleNamespace(stdout=SimpleNamespace(isatty=lambda: True)),
    )
    assert run("connection", "list").output == "NAME  TYPE  USED BY\n"
    made = run(
        "connection",
        "create",
        "team",
        "--type",
        "github",
        "--secret",
        "token",
        stdin="private-value\n",
    )
    assert made.exit_code == 0, made.output
    assert (
        run("connection", "list").output
        == "NAME  TYPE    USED BY\nteam  github  0\n"
    )
    assert "workspaces: (none)" in run("connection", "get", "team").output
    config = {
        "mounts": {
            "/repo": {
                "vfs": "github",
                "connection": "team",
                "config": {"owner": "acme", "repo": "tools"},
            }
        },
        "tools": {"gh": {"source": {"cli": "gh"}, "connection": "team"}},
    }
    for wid in ("beta", "alpha"):
        created = daemon.client.post(
            "/v1/workspaces", json={"id": wid, "config": config}
        )
        assert created.status_code == 201, created.text
    assert (
        run("connection", "list").output
        == "NAME  TYPE    USED BY\nteam  github  2\n"
    )
    assert run("connection", "get", "team").output == (
        "name: team\ntype: github\nworkspaces: alpha, beta\ntoken: (sealed)\n"
    )
    for wid in ("beta", "alpha"):
        assert daemon.client.delete(f"/v1/workspaces/{wid}").status_code == 204


@pytest.mark.asyncio
async def test_delete_during_registration_does_not_suggest_force(
    daemon, store
):
    await store.create_entry(
        "connection", EntryInput("busy", "github", {}, {"token": "test-token"})
    )
    async with daemon.client.app.state.registry.changing_connections(["busy"]):
        for flags in ([], ["--force"]):
            result = run("connection", "delete", "busy", *flags)
            assert result.exit_code == 2
            assert (
                result.output == "error 409: connection change in progress\n"
            )
    assert run("connection", "delete", "busy").exit_code == 0


def test_github_connection_requires_a_credential(daemon):
    result = run("connection", "create", "work", "--type", "github")
    assert result.exit_code == 2
    assert "missing required fields: token or app" in result.output


def test_connection_secret_references_are_saved_without_reading_them(
    daemon: Daemon, store: ResourceStore, tmp_path: Path, terminal: None
) -> None:
    create = ("connection", "create", "work", "--type", "github")
    update = ("connection", "update", "work")
    op = "op://Engineering/GitHub/token"
    result = run(*create, "--secret", f"token={op}")
    assert result.exit_code == 0, result.output
    assert op not in result.output
    assert sealed(store, "connection", "work") == {
        "token": {"from": "1password", "ref": op, "key": "token"}
    }
    got = run("connection", "get", "work").output
    assert op not in got
    assert json.loads(got)["credential_sources"] == {"token": "1password"}
    assert "token: (1password)" in connections.format_entry(json.loads(got))

    result = run(*update, "--secret", "token=aws-sm://mirage/github#token")
    assert result.exit_code == 0, result.output
    assert sealed(store, "connection", "work") == {
        "token": {"from": "aws-sm", "ref": "mirage/github", "key": "token"}
    }
    result = run(*update, "--secret", "token=env://GITHUB_TOKEN")
    assert result.exit_code == 0, result.output
    assert sealed(store, "connection", "work") == {
        "token": {"from": "env", "key": "GITHUB_TOKEN"}
    }
    file = tmp_path / "fields.yaml"
    file.write_text("fields:\n  token: {from: env, key: NEW_TOKEN}\n")
    result = run(*update, "-f", str(file))
    assert result.exit_code == 0, result.output
    assert sealed(store, "connection", "work") == {
        "token": {"from": "env", "key": "NEW_TOKEN"}
    }


@pytest.mark.parametrize(
    "bad",
    [
        "private-value",
        "env://private-value/key",
        "op://vault/private-value",
        "aws-sm://private-value",
        "other://private-value",
    ],
)
def test_connection_refuses_invalid_references_without_echoing(
    daemon: Daemon, bad: str
) -> None:
    result = run(
        "connection",
        "create",
        "work",
        "--type",
        "github",
        "--secret",
        f"token={bad}",
    )
    assert result.exit_code == 2
    assert "private-value" not in result.output
    assert "use --secret token" in result.output
    assert not daemon.calls


def test_connection_parse_errors_hide_input(daemon: Daemon) -> None:
    create = ("connection", "create", "work", "--type", "github")
    for result in (
        run(*create, "--secret", "private-value"),
        run(*create, "--set", "token={private-value"),
        run(*create, "-f", "-", stdin="fields: {token: private-value\n"),
    ):
        assert result.exit_code == 2
        assert "private-value" not in result.output


def test_connection_prompts_only_when_requested(
    daemon: Daemon, store: ResourceStore, terminal: None
) -> None:
    create = ("connection", "create", "work", "--type", "github")
    update = ("connection", "update", "work", "--secret", "token")
    missing = run(*create, stdin="token\nunexpected\n")
    assert missing.exit_code == 2
    assert "missing required fields: token or app" in missing.output
    refused = run(*create, "--secret", "token", stdin="unexpected\n")
    assert refused.exit_code == 2
    assert "--interactive" in refused.output
    assert run(*create, "--secret", "token=@-").exit_code == 2
    assert run(*create, "--file", "-").exit_code == 2
    result = run(*create, "--interactive", stdin="token\nfirst\n")
    assert result.exit_code == 0, result.output
    assert "first" not in result.output
    assert run(*update, stdin="unexpected\n").exit_code == 2
    assert sealed(store, "connection", "work") == {"token": "first"}
    result = run(*update, "--interactive", stdin="rotated\n")
    assert result.exit_code == 0, result.output
    assert "rotated" not in result.output
    assert sealed(store, "connection", "work") == {"token": "rotated"}


def test_github_connection_reads_the_app_key_from_a_file(
    daemon, store, tmp_path
):
    key = tmp_path / "app.pem"
    key.write_text("private-key\n")
    result = run(
        "connection",
        "create",
        "work",
        "--type",
        "github",
        "--set",
        "app.app_id=7",
        "--set",
        "app.installation_id=42",
        "--secret",
        f"app.private_key=@{key}",
    )
    assert result.exit_code == 0, result.output
    assert json.loads(result.output)["config"] == {
        "app.app_id": "7",
        "app.installation_id": 42,
    }
    assert sealed(store, "connection", "work") == {
        "app.private_key": "private-key"
    }
    types = json.loads(run("connection", "types").output)
    assert "token or app" in connections.format_types(types, "connection")
    assert "if app" in connections.format_fields(types["github"])


def test_create_reads_a_secret_from_stdin_never_argv(daemon, store):
    r = run(
        "vfs",
        "create",
        "github",
        "--type",
        "github",
        "--set",
        "owner=strukto-ai",
        "--secret",
        "token",
        stdin="ghp_x\n",
    )
    assert r.exit_code == 0, r.output
    assert sealed(store, "vfs", "github") == {"token": "ghp_x"}
    body = daemon.calls[-1][2]
    assert body == {
        "name": "github",
        "type": "github",
        "fields": {"owner": "strukto-ai", "token": "ghp_x"},
    }
    r = run("vfs", "create", "x", "--type", "github", "--secret", "token=v")
    assert r.exit_code == 2
    assert "never comes from the command line" in r.output
    r = run("vfs", "create", "x", "--type", "github", "--set", "token=v")
    assert r.exit_code == 2
    assert "never comes from the command line" in r.output


def test_a_secret_file_loses_one_trailing_newline(daemon, store, tmp_path):
    key = tmp_path / "token"
    key.write_text("ghp_file\n")
    r = run(
        "vfs", "create", "gh", "--type", "github", "--secret", f"token=@{key}"
    )
    assert r.exit_code == 0, r.output
    assert sealed(store, "vfs", "gh") == {"token": "ghp_file"}


def test_missing_required_fields_are_named_without_a_terminal(daemon):
    r = run("tool", "create", "o", "--type", "openapi", stdin="")
    assert r.exit_code == 2
    assert "missing required fields: spec, base_url" in r.output
    r = run("tool", "create", "m", "--type", "mcp", stdin="")
    assert r.exit_code == 2
    assert "mcp takes exactly one of url or command; got neither" in r.output
    r = run("tool", "create", "g", "--type", "gh", stdin="")
    assert r.exit_code == 2
    assert "missing required fields: token or app" in r.output


def test_a_github_mount_needs_no_credential(daemon, store):
    r = run(
        "vfs",
        "create",
        "g",
        "--type",
        "github",
        "--set",
        "owner=o",
        "--set",
        "repo=r",
    )
    assert r.exit_code == 0, r.output
    assert sealed(store, "vfs", "g") == {}


@pytest.fixture
def terminal(monkeypatch):
    """Prompt as a terminal would: CliRunner feeds the answers."""
    monkeypatch.setattr(
        "mirage.cli.connections.sys",
        SimpleNamespace(stdin=SimpleNamespace(isatty=lambda: True)),
    )


def test_a_terminal_chooses_the_gh_token(daemon, store, terminal):
    r = run(
        "tool", "create", "g", "--type", "gh", stdin="nope\ntoken\nghp_t\n"
    )
    assert r.exit_code == 0, r.output
    assert sealed(store, "tool", "g") == {"token": "ghp_t"}


def test_a_terminal_leaves_a_github_mount_public(daemon, store, terminal):
    args = ("--set", "owner=o", "--set", "repo=r")
    r = run("vfs", "create", "g", "--type", "github", *args, stdin="\n")
    assert r.exit_code == 0, r.output
    assert sealed(store, "vfs", "g") == {}


def test_a_terminal_gives_a_github_mount_a_token(daemon, store, terminal):
    args = ("--set", "owner=o", "--set", "repo=r")
    answers = "nope\ntoken\nghp_t\n"
    r = run("vfs", "create", "g", "--type", "github", *args, stdin=answers)
    assert r.exit_code == 0, r.output
    assert sealed(store, "vfs", "g") == {"token": "ghp_t"}


def test_a_terminal_chooses_a_github_app_and_reads_its_key_file(
    daemon, store, terminal, tmp_path
):
    key = tmp_path / "app.pem"
    key.write_text(
        "-----BEGIN RSA PRIVATE KEY-----\nk\n-----END RSA PRIVATE KEY-----\n"
    )
    answers = f"app\n7\n@{key}\n42\n"
    r = run("tool", "create", "gh", "--type", "gh", stdin=answers)
    assert r.exit_code == 0, r.output
    got = json.loads(run("tool", "get", "gh").output)
    assert got["config"] == {"app.app_id": "7", "app.installation_id": 42}
    assert sealed(store, "tool", "gh") == {
        "app.private_key": key.read_text().removesuffix("\n")
    }


def test_set_parses_json_values(daemon, store):
    r = run(
        "vfs",
        "create",
        "gh",
        "--type",
        "github",
        "--set",
        "timeout=1",
        "--secret",
        "token",
        stdin="t\n",
    )
    assert r.exit_code == 2
    assert "timeout must be a number" in r.output
    pointer = {"from": "aws", "ref": "gh", "key": "token"}
    r = run(
        "vfs",
        "create",
        "gh",
        "--type",
        "github",
        "--set",
        f"token={json.dumps(pointer)}",
    )
    assert (
        "no such secret store: aws\nfix: add aws under Secret stores"
        in r.output
    )


def test_update_keeps_fields_and_unset_removes_them(daemon, store):
    run(
        "vfs",
        "create",
        "gh",
        "--type",
        "github",
        "--set",
        "owner=o",
        "--set",
        "repo=r",
        "--secret",
        "token",
        stdin="t1\n",
    )
    r = run("vfs", "update", "gh", "--secret", "token", stdin="t2\n")
    assert r.exit_code == 0, r.output
    got = json.loads(run("vfs", "get", "gh").output)
    assert got["config"] == {"owner": "o", "repo": "r"}
    assert got["sealed"] == ["token"]
    assert sealed(store, "vfs", "gh") == {"token": "t2"}
    assert run("vfs", "get", "gh", "-o", "json").exit_code == 2
    r = run("vfs", "update", "gh", "--unset", "repo")
    assert r.exit_code == 0, r.output
    got = json.loads(run("vfs", "get", "gh").output)
    assert got["config"] == {"owner": "o"}
    r = run("vfs", "update", "gh", "--unset", "token")
    assert r.exit_code == 0, r.output
    assert sealed(store, "vfs", "gh") == {}


def test_a_file_names_the_secrets_to_read(daemon, store, tmp_path: Path):
    entry = tmp_path / "gh.yaml"
    entry.write_text(
        yaml.safe_dump(
            {
                "name": "gh",
                "type": "github",
                "fields": {"owner": "o"},
                "secrets": ["token"],
            }
        )
    )
    r = run("vfs", "create", "-f", str(entry), stdin="t\n")
    assert r.exit_code == 0, r.output
    assert sealed(store, "vfs", "gh") == {"token": "t"}
    out = yaml.safe_load(run("vfs", "get", "gh", "-o", "yaml").output)
    assert out["config"] == {"owner": "o"}
    listed = json.loads(run("vfs", "list").output)
    assert [i["name"] for i in listed["items"]] == ["gh"]


def test_an_export_reads_back_and_a_file_update_keeps_the_rest(
    daemon, store, tmp_path: Path
):
    run(
        "vfs",
        "create",
        "gh",
        "--type",
        "github",
        "--set",
        "owner=o",
        "--set",
        "repo=r",
        "--secret",
        "token",
        stdin="t1\n",
    )
    exported = tmp_path / "gh.yaml"
    exported.write_text(run("vfs", "get", "gh", "-o", "yaml").output)
    r = run("vfs", "create", "copy", "-f", str(exported), stdin="t2\n")
    assert r.exit_code == 0, r.output
    assert sealed(store, "vfs", "copy") == {"token": "t2"}
    key = tmp_path / "token"
    key.write_text("t3\n")
    r = run(
        "vfs",
        "create",
        "copy2",
        "-f",
        str(exported),
        "--secret",
        f"token=@{key}",
    )
    assert r.exit_code == 0, r.output
    assert sealed(store, "vfs", "copy2") == {"token": "t3"}
    change = tmp_path / "change.yaml"
    change.write_text(yaml.safe_dump({"fields": {"repo": "r2"}}))
    r = run("vfs", "update", "gh", "-f", str(change))
    assert r.exit_code == 0, r.output
    got = json.loads(run("vfs", "get", "gh").output)
    assert got["config"] == {"owner": "o", "repo": "r2"}
    assert sealed(store, "vfs", "gh") == {"token": "t1"}


def test_types_and_delete(daemon, store):
    r = run("vfs", "types", "github")
    assert r.exit_code == 0, r.output
    token = {f["name"]: f for f in json.loads(r.output)}["token"]
    assert token["secret"] is True
    assert run("vfs", "types", "nope").exit_code == 2
    run(
        "vfs",
        "create",
        "gh",
        "--type",
        "github",
        "--secret",
        "token",
        stdin="t\n",
    )
    r = run("vfs", "delete", "gh")
    assert r.exit_code == 0, r.output
    assert "Deleted VFS gh." in r.output
    r = run("vfs", "get", "gh")
    assert r.exit_code == 2
    assert "VFS not found" in r.output


def test_delete_refuses_an_entry_a_workspace_uses_unless_forced(
    daemon, store, tmp_path
):
    box = EntryInput(
        name="box", type="disk", fields={}, sealed={"root": str(tmp_path)}
    )
    asyncio.run(store.create_entry("vfs", box))
    root = {"from": "strukto", "ref": "box", "key": "root"}
    config = {"mounts": {"/": {"vfs": "disk", "config": {"root": root}}}}
    made = daemon.client.post(
        "/v1/workspaces", json={"id": "demo", "config": config}
    )
    assert made.status_code == 201, made.text
    r = run("vfs", "delete", "box")
    assert r.exit_code == 2
    assert (
        "error 409: box is used by workspaces demo; "
        "pass --force to delete it anyway"
    ) in r.output
    r = run("vfs", "delete", "box", "--force")
    assert (r.exit_code, r.output) == (0, "Deleted VFS box.\n")
    daemon.client.delete("/v1/workspaces/demo")


# Each refusal names what is wrong and exits 2, before anything is saved.
@pytest.mark.parametrize(
    ("args", "file", "stdin", "message"),
    [
        (
            ("--set", "novalue"),
            None,
            None,
            "--set novalue: a field is key=value",
        ),
        (("--set", "=v"), None, None, "--set =v: a field is key=value"),
        (("--set", "k={bad"), None, None, "--set k is not valid JSON"),
        (("--secret", "=@f"), None, None, "--secret: name a field"),
        (("-f", "missing.yaml"), None, None, "cannot read missing.yaml"),
        (("-f", "@FILE"), "a: [\n", None, "is not YAML or JSON"),
        (("-f", "@FILE"), "- a\n", None, "must hold a mapping"),
        (("-f", "@FILE"), "fields: [1]\n", None, "fields must be a mapping"),
        (
            ("-f", "@FILE"),
            "secrets: token\n",
            None,
            "secrets must be a list of field names",
        ),
        (("-f", "@FILE"), "name: 1\n", None, "name must be a string"),
        (
            ("--secret", "token"),
            None,
            "",
            "no value on stdin for --secret token",
        ),
    ],
)
def test_a_create_refuses_what_it_cannot_read(
    daemon, store, tmp_path, monkeypatch, args, file, stdin, message
):
    monkeypatch.chdir(tmp_path)
    if file is not None:
        (tmp_path / "entry.yaml").write_text(file)
    given = [str(tmp_path / "entry.yaml") if a == "@FILE" else a for a in args]
    r = run("vfs", "create", "x", "--type", "github", *given, stdin=stdin)
    assert r.exit_code == 2
    assert message in r.output
    assert asyncio.run(store.list_entries("vfs")) == []


def test_a_create_needs_a_name_and_a_type(daemon):
    nameless = run("vfs", "create", "--type", "github")
    assert nameless.exit_code == 2
    assert "name the entry: mirage vfs create NAME" in nameless.output
    typeless = run("vfs", "create", "x")
    assert typeless.exit_code == 2
    assert "give its type with --type" in typeless.output


def test_a_line_loses_its_crlf_and_a_number_field_takes_a_number():
    assert connections.one_line("v\r\n") == "v"
    number = {"name": "port", "type": "number"}
    assert connections.typed_answer(number, "8080") == 8080
    assert connections.typed_answer(number, "2.5") == 2.5
    assert connections.typed_answer(number, "eighty") == "eighty"
    assert connections.typed_answer({"type": "string"}, "8080") == "8080"


def test_the_terminal_forms_of_types_fields_entries_and_an_entry():
    spec = [
        {"name": "owner", "type": "string", "required": True},
        {"name": "token", "type": "string", "secret": True},
        {"name": "depth", "type": "number", "default": {"max": 2}},
    ]
    assert connections.format_types({"github": spec}, "vfs").splitlines() == [
        "TYPE    REQUIRED  SECRET",
        "github  owner     token",
    ]
    assert connections.format_fields(spec).splitlines() == [
        "FIELD  TYPE    REQUIRED  SECRET  DEFAULT",
        "owner  string  yes",
        "token  string            yes",
        'depth  number                    {"max": 2}',
    ]
    listing = {"items": [{"name": "gh", "type": "github"}]}
    assert connections.format_entries(listing, "vfs").splitlines() == [
        "NAME  TYPE",
        "gh    github",
    ]
    entry = {
        "name": "gh",
        "type": "github",
        "config": {"owner": "o", "depth": 2},
        "sealed": ["token"],
    }
    assert connections.format_entry(entry) == (
        "name: gh\ntype: github\nowner: o\ndepth: 2\ntoken: (sealed)"
    )


def test_types_lists_every_type_and_list_filters_by_type_and_name(
    daemon, store
):
    r = run("vfs", "types")
    assert r.exit_code == 0, r.output
    assert "github" in json.loads(r.output)
    for name in ("gh-a", "gh-b"):
        made = run(
            "vfs",
            "create",
            name,
            "--type",
            "github",
            "--set",
            "owner=o",
            "--set",
            "repo=r",
        )
        assert made.exit_code == 0, made.output
    listed = run("vfs", "list", "--type", "github", "-q", "b")
    assert listed.exit_code == 0, listed.output
    assert [i["name"] for i in json.loads(listed.output)["items"]] == ["gh-b"]
    assert daemon.calls[-1][:2] == ("GET", "/v1/vfs")
