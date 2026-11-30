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
from contextlib import nullcontext

import httpx
import pytest
from typer.testing import CliRunner

from mirage.cli import main as main_cli
from mirage.cli import vfs as vfs_cli
from mirage.cli.env import ENV_WORKSPACE


class _FakeResponse:
    status_code = 200

    def __init__(self, body: dict[str, str | list[str]]) -> None:
        self.body = body
        self.content = json.dumps(body).encode()

    def json(self) -> dict[str, str | list[str]]:
        return self.body


class _FakeClient:
    def __init__(self) -> None:
        self.calls: list[tuple[str, str, dict | None]] = []

    def __enter__(self):
        return self

    def __exit__(self, *_):
        return False

    def ensure_running(self, allow_spawn: bool = False) -> None:
        return None

    def request(self, method, path, json=None, params=None):
        self.calls.append((method, path, json))
        if path.endswith("/vfs/read"):
            return _FakeResponse({"data": "aGkK"})
        return _FakeResponse({"items": ["/a.py"]})

    def stream(self, method, path, json=None, params=None):
        self.calls.append((method, path, json))
        return _FakeStream()


# Bytes that are not UTF-8, split across chunks.
_BINARY = [b"\x89PNG\r\n", b"\xff\xfe\x00", b"\xc3"]


class _FakeStream:
    status_code = 200

    def __enter__(self):
        return self

    def __exit__(self, *_):
        return False

    def iter_bytes(self):
        yield from _BINARY


@pytest.fixture
def fake(monkeypatch, tmp_path) -> _FakeClient:
    monkeypatch.setenv("MIRAGE_HOME", str(tmp_path))
    client = _FakeClient()
    monkeypatch.setattr(vfs_cli, "make_client", lambda: client)
    monkeypatch.delenv(ENV_WORKSPACE, raising=False)
    return client


def test_a_call_runs_under_workspace_vfs(fake):
    result = CliRunner().invoke(
        main_cli.app, ["workspace", "vfs", "readdir", "/data", "-w", "demo"]
    )
    assert result.exit_code == 0, result.output
    assert "/a.py" in result.stdout and '"items"' not in result.stdout
    assert fake.calls == [
        ("POST", "/v1/workspaces/demo/vfs/readdir", {"path": "/data"})
    ]


def test_glob_is_not_a_vfs_call(fake):
    for words in (["glob"], ["workspace", "vfs", "glob"]):
        result = CliRunner().invoke(
            main_cli.app, [*words, "*.py", "-w", "demo"]
        )
        assert result.exit_code == 2
    assert fake.calls == []


def test_no_workspace_is_a_usage_failure(fake):
    result = CliRunner().invoke(
        main_cli.app, ["workspace", "vfs", "stat", "/"]
    )
    assert result.exit_code == 2
    assert "no workspace selected" in result.stderr
    assert fake.calls == []


def test_read_writes_the_bytes_as_they_are(fake):
    result = CliRunner().invoke(
        main_cli.app, ["workspace", "vfs", "read", "/img.png", "-w", "demo"]
    )
    assert result.exit_code == 0, result.output
    assert result.stdout_bytes == b"".join(_BINARY)
    assert fake.calls == [
        (
            "POST",
            "/v1/workspaces/demo/vfs/read",
            {"path": "/img.png", "stream": True},
        )
    ]


def test_read_json_keeps_the_json_answer(fake):
    result = CliRunner().invoke(
        main_cli.app,
        ["workspace", "vfs", "read", "/a.py", "--json", "-w", "demo"],
    )
    assert result.exit_code == 0, result.output
    assert fake.calls == [
        ("POST", "/v1/workspaces/demo/vfs/read", {"path": "/a.py"})
    ]


class _Answering(_FakeClient):
    """Answers every call with ``answer`` and keeps its params too."""

    def __init__(self, answer: httpx.Response) -> None:
        super().__init__()
        self.answer = answer
        self.params: list[dict[str, str] | None] = []

    def request(self, method, path, json=None, params=None):
        self.calls.append((method, path, json))
        self.params.append(params)
        return self.answer

    def stream(self, method, path, json=None, params=None):
        self.calls.append((method, path, json))
        return nullcontext(self.answer)


@pytest.fixture
def answering(monkeypatch, tmp_path):
    monkeypatch.setenv("MIRAGE_HOME", str(tmp_path))
    answer = {"entry": {"size": 1}, "stored": True}
    client = _Answering(httpx.Response(200, json=answer))
    monkeypatch.setattr(vfs_cli, "make_client", lambda: client)
    return client


def _vfs(*args: str, stdin: str | None = None):
    return CliRunner().invoke(
        main_cli.app, ["workspace", "vfs", *args, "-w", "demo"], input=stdin
    )


# Each call's body holds what its arguments name, in the kinds the
# daemon reads: bytes as base64 (stdin when not given), a numeric owner
# as a number, a flag only when set.
@pytest.mark.parametrize(
    ("args", "stdin", "body"),
    [
        (
            ("write", "/a", "--data", "hi"),
            None,
            {"path": "/a", "data": "aGk="},
        ),
        (
            ("write", "/a"),
            "from stdin",
            {"path": "/a", "data": "ZnJvbSBzdGRpbg=="},
        ),
        (
            (
                "setattr",
                "/a",
                "--uid",
                "1000",
                "--gid",
                "wheel",
                "--mode",
                "420",
            ),
            None,
            {"path": "/a", "uid": 1000, "gid": "wheel", "mode": 420},
        ),
        (("stat", "/a", "--nofollow"), None, {"path": "/a", "nofollow": True}),
        (("stat", "/a"), None, {"path": "/a"}),
        (("truncate", "/a", "5"), None, {"path": "/a", "length": 5}),
    ],
)
def test_a_call_sends_its_arguments_in_their_kinds(
    answering, args, stdin, body
):
    result = _vfs(*args, stdin=stdin)
    assert result.exit_code == 0, result.output
    assert answering.calls == [
        ("POST", f"/v1/workspaces/demo/vfs/{args[0]}", body)
    ]


def test_a_session_and_explain_are_query_params(answering):
    said = {"call": "unlink", "paths": ["/a"], "outcome": "allow"}
    answering.answer = httpx.Response(200, json={"explanation": said})
    result = _vfs("unlink", "/a", "-s", "s1", "--explain")
    assert result.exit_code == 0, result.output
    assert json.loads(result.output) == said
    assert answering.params == [{"session_id": "s1", "explain": "true"}]


def test_a_refused_call_prints_its_errno_and_the_policy_s_reason(answering):
    answering.answer = httpx.Response(
        403,
        json={
            "error": {
                "code": "denied",
                "message": "unlink /a: Permission denied",
                "errno": "EACCES",
                "decision": {"reason": "read-only mount"},
            }
        },
    )
    result = _vfs("unlink", "/a")
    assert result.exit_code == 1
    assert result.stderr == (
        "unlink /a: Permission denied (EACCES)\npolicy denied: read-only mount\n"
    )


def test_a_failed_call_without_an_errno_exits_2(answering):
    answering.answer = httpx.Response(
        404, json={"error": {"code": "not_found", "message": "no workspace"}}
    )
    result = _vfs("stat", "/a")
    assert result.exit_code == 2
    assert "no workspace" in result.stderr


def test_a_refused_read_prints_its_errno_instead_of_bytes(answering):
    answering.answer = httpx.Response(
        404,
        json={
            "error": {"message": "read /gone: No such file", "errno": "ENOENT"}
        },
    )
    result = _vfs("read", "/gone")
    assert result.exit_code == 1
    assert result.stdout_bytes == b""
    assert result.stderr == "read /gone: No such file (ENOENT)\n"


def test_the_terminal_forms_of_an_explanation_and_a_result():
    said = {
        "call": "unlink",
        "paths": ["/a", "/b"],
        "outcome": "deny",
        "reason": "read-only",
        "error": "EACCES",
    }
    assert (
        vfs_cli._explained(said) == "unlink /a /b  [deny: read-only]  EACCES"
    )
    plain = {**said, "outcome": "allow", "reason": "", "error": ""}
    assert vfs_cli._explained(plain) == "unlink /a /b  [allow]"
    assert vfs_cli.HUMAN["getxattr"]("aGk=") == "hi"
    assert vfs_cli.HUMAN["readdir"](["/a", "/b"]) == "/a\n/b"
