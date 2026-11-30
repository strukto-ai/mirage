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

import re
from contextlib import contextmanager

from typer.testing import CliRunner

from mirage.cli import main as main_cli
from mirage.cli import session as session_cli
from mirage.cli.env import ENV_WORKSPACE

_ANSI_RE = re.compile(r"\x1b\[[0-9;]*m")


class _FakeResponse:
    status_code = 201
    content = b'{"session_id": "agent", "cwd": "/"}'

    def json(self) -> dict:
        return {"session_id": "agent", "cwd": "/"}


class _FakeListResponse:
    status_code = 200
    content = b'{"items": [{"session_id": "agent", "cwd": "/"}]}'

    def json(self) -> dict:
        return {"items": [{"session_id": "agent", "cwd": "/"}]}


class _FakeClient:
    def __init__(self) -> None:
        self.last_body: dict | None = None
        self.last_path: str | None = None

    def __enter__(self):
        return self

    def __exit__(self, *_):
        return False

    def ensure_running(self, allow_spawn: bool = False) -> None:
        return None

    def request(self, method: str, path: str, json: dict | None = None):
        self.last_body = json
        self.last_path = path
        return _FakeListResponse() if method == "GET" else _FakeResponse()


@contextmanager
def _patched_client(fake: _FakeClient):
    real = session_cli.make_client
    session_cli.make_client = lambda: fake
    try:
        yield fake
    finally:
        session_cli.make_client = real


def test_session_create_passes_mount_flags():
    fake = _FakeClient()
    with _patched_client(fake):
        result = CliRunner().invoke(
            session_cli.app,
            [
                "create",
                "-w",
                "demo",
                "-s",
                "agent",
                "-m",
                "/s3",
                "--mount",
                "/slack",
            ],
        )
    assert result.exit_code == 0, result.output
    assert fake.last_body == {
        "session_id": "agent",
        "mounts": {"/s3": "exec", "/slack": "exec"},
    }


def test_session_create_parses_role_suffix():
    fake = _FakeClient()
    with _patched_client(fake):
        result = CliRunner().invoke(
            session_cli.app,
            [
                "create",
                "-w",
                "demo",
                "-s",
                "agent",
                "-m",
                "/data:read",
                "-m",
                "/scratch:write",
                "-m",
                "/tools",
            ],
        )
    assert result.exit_code == 0, result.output
    assert fake.last_body == {
        "session_id": "agent",
        "mounts": {"/data": "read", "/scratch": "write", "/tools": "exec"},
    }


def test_session_create_parses_alias_role_suffix():
    fake = _FakeClient()
    with _patched_client(fake):
        result = CliRunner().invoke(
            session_cli.app,
            [
                "create",
                "-w",
                "demo",
                "-m",
                "/data:r",
                "-m",
                "/scratch:rw",
                "-m",
                "/bin:rwx",
            ],
        )
    assert result.exit_code == 0, result.output
    assert fake.last_body == {
        "mounts": {"/data": "r", "/scratch": "rw", "/bin": "rwx"},
    }


def test_session_create_no_mount_flag_omits_field():
    fake = _FakeClient()
    with _patched_client(fake):
        result = CliRunner().invoke(
            session_cli.app,
            ["create", "-w", "demo", "-s", "agent"],
        )
    assert result.exit_code == 0, result.output
    assert fake.last_body == {"session_id": "agent"}


def test_session_create_without_id_or_mount_sends_empty_body():
    fake = _FakeClient()
    with _patched_client(fake):
        result = CliRunner().invoke(session_cli.app, ["create", "-w", "demo"])
    assert result.exit_code == 0, result.output
    assert fake.last_body == {}


def test_session_create_help_lists_mount_flag():
    result = CliRunner().invoke(session_cli.app, ["create", "--help"])
    assert result.exit_code == 0
    plain = _ANSI_RE.sub("", result.output)
    assert "--mount" in plain


def test_the_workspace_comes_from_the_environment(monkeypatch):
    monkeypatch.setenv(ENV_WORKSPACE, "demo")
    fake = _FakeClient()
    with _patched_client(fake):
        result = CliRunner().invoke(session_cli.app, ["kill", "-s", "agent"])
    assert result.exit_code == 0, result.output
    assert fake.last_path == "/v1/workspaces/demo/sessions/agent/kill"


def test_w_wins_over_the_environment(monkeypatch):
    monkeypatch.setenv(ENV_WORKSPACE, "other")
    fake = _FakeClient()
    with _patched_client(fake):
        result = CliRunner().invoke(
            session_cli.app, ["delete", "-w", "demo", "-s", "agent"]
        )
    assert result.exit_code == 0, result.output
    assert fake.last_path == "/v1/workspaces/demo/sessions/agent"


def test_no_workspace_is_a_usage_failure(monkeypatch, tmp_path):
    monkeypatch.setenv("MIRAGE_HOME", str(tmp_path))
    monkeypatch.delenv(ENV_WORKSPACE, raising=False)
    result = CliRunner().invoke(session_cli.app, ["list"])
    assert result.exit_code == 2
    assert "no workspace selected" in result.output


def test_workspace_session_is_registered_under_workspace():
    fake = _FakeClient()
    with _patched_client(fake):
        result = CliRunner().invoke(
            main_cli.app, ["workspace", "session", "list", "-w", "demo"]
        )
    assert result.exit_code == 0, result.output
    assert fake.last_path == "/v1/workspaces/demo/sessions"


def test_the_old_session_form_is_gone():
    fake = _FakeClient()
    with _patched_client(fake):
        result = CliRunner().invoke(
            main_cli.app, ["session", "cancel", "demo", "agent"]
        )
    assert result.exit_code == 2
    assert fake.last_path is None


def test_the_snake_case_spellings_are_usage_errors():
    for args in (
        ["create", "--session_id", "s"],
        ["delete", "--session_id", "s"],
        ["list", "--workspace_id", "w"],
    ):
        result = CliRunner().invoke(session_cli.app, args)
        assert result.exit_code == 2
        assert "No such option" in result.stderr


class _Recorder(_FakeClient):
    """Keeps every call, its method, path and body, in order."""

    def __init__(self) -> None:
        super().__init__()
        self.calls: list[tuple[str, str, dict | None]] = []

    def request(self, method: str, path: str, json: dict | None = None):
        self.calls.append((method, path, json))
        return super().request(method, path, json)


def test_create_list_delete_cancel_and_kill_send_their_routes():
    fake = _Recorder()
    with _patched_client(fake):
        for args in (
            ["create", "-s", "agent", "-m", "/data:read", "-p", "reader"],
            ["list"],
            ["delete", "-s", "agent"],
            ["cancel", "-s", "agent"],
            ["kill", "-s", "agent"],
        ):
            result = CliRunner().invoke(session_cli.app, [*args, "-w", "w"])
            assert result.exit_code == 0, result.output
    assert fake.calls == [
        (
            "POST",
            "/v1/workspaces/w/sessions",
            {
                "session_id": "agent",
                "mounts": {"/data": "read"},
                "profile": "reader",
            },
        ),
        ("GET", "/v1/workspaces/w/sessions", None),
        ("DELETE", "/v1/workspaces/w/sessions/agent", None),
        ("POST", "/v1/workspaces/w/sessions/agent/cancel", None),
        ("POST", "/v1/workspaces/w/sessions/agent/kill", None),
    ]


def test_update_sends_the_profile_by_name_by_file_or_as_the_default(tmp_path):
    file = tmp_path / "reader.yaml"
    file.write_text("policy:\n  pre_command:\n    - script: ./guard.py\n")
    fake = _Recorder()
    with _patched_client(fake):
        for given in (
            ["-p", "reader"],
            ["--profile-file", str(file)],
            ["--default-profile"],
        ):
            result = CliRunner().invoke(
                session_cli.app, ["update", "-s", "agent", "-w", "w", *given]
            )
            assert result.exit_code == 0, result.output
    path = "/v1/workspaces/w/sessions/agent"
    script = str(tmp_path.resolve() / "guard.py")
    assert fake.calls == [
        ("PATCH", path, {"profile": "reader"}),
        (
            "PATCH",
            path,
            {"profile": {"policy": {"pre_command": [{"script": script}]}}},
        ),
        ("PATCH", path, {"profile": None}),
    ]


def test_update_refuses_anything_but_one_profile():
    fake = _Recorder()
    with _patched_client(fake):
        for given in ([], ["-p", "reader", "--default-profile"]):
            result = CliRunner().invoke(
                session_cli.app, ["update", "-s", "agent", "-w", "w", *given]
            )
            assert result.exit_code == 2
            assert "choose --profile, --profile-file or --default-profile" in (
                _ANSI_RE.sub("", result.output)
            )
    assert fake.calls == []
