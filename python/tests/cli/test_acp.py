import json
import shutil
import sys
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any

import pytest
from typer.testing import CliRunner

from mirage.cli.acp import mcp_server, workspace_of
from mirage.cli.main import app
from mirage.cli.mcp import MCP_ENV_NAMES
from mirage.server.acp import relay as acp_relay

MINIMAL = "mounts:\n  /:\n    vfs: ram\n    mode: WRITE\n"

runner = CliRunner()


def test_acp_is_registered():
    result = runner.invoke(app, ["--help"])
    assert result.exit_code == 0
    assert "acp" in result.stdout


@pytest.mark.parametrize(
    ("url", "expected"),
    [
        ("http://127.0.0.1:8765/v1/workspaces/demo/rpc", "demo"),
        ("https://h.example/base/v1/workspaces/a%2Fb/rpc?session_id=s", "a/b"),
    ],
)
def test_workspace_of(url, expected):
    assert workspace_of(url) == expected


def test_mcp_server_runs_mirage_mcp_on_the_same_session():
    server = mcp_server("demo", "agent")
    script = shutil.which("mirage", path=str(Path(sys.executable).parent))
    assert script is not None
    assert server == {
        "name": "mirage",
        "command": script,
        "args": ["mcp", "--workspace", "demo", "--session", "agent"],
        "env": [],
    }
    assert "--session" not in mcp_server("demo", None)["args"]


def test_mcp_server_falls_back_to_the_cli_module(monkeypatch, tmp_path):
    monkeypatch.setattr(sys, "executable", str(tmp_path / "python"))
    server = mcp_server("demo", None)
    assert (server["command"], server["args"][:2]) == (
        str(tmp_path / "python"),
        ["-m", "mirage.cli.main"],
    )


def test_a_config_and_a_workspace_are_exclusive(tmp_path):
    config = tmp_path / "workspace.yaml"
    config.write_text(MINIMAL)
    result = runner.invoke(
        app, ["acp", "-c", str(config), "-w", "ws_1", "--", "agent"]
    )
    assert result.exit_code == 2
    assert "pass --config or --workspace, not both" in result.stderr


def test_root_must_be_absolute():
    result = runner.invoke(app, ["acp", "-w", "ws_1", "--root", "p", "agent"])
    assert result.exit_code == 2
    assert "--root takes an absolute workspace path" in result.stderr


def test_missing_config_exits_two(tmp_path, monkeypatch):
    empty = (tmp_path / "empty").resolve()
    empty.mkdir()
    monkeypatch.chdir(empty)
    for name in MCP_ENV_NAMES:
        monkeypatch.delenv(name, raising=False)
    result = runner.invoke(app, ["acp", "agent"])
    assert result.exit_code == 2


def test_an_agent_needs_a_command():
    result = runner.invoke(app, ["acp", "-w", "ws_1"])
    assert result.exit_code == 2


@pytest.fixture
def daemon():
    """A daemon holding ``ws_1``, whose one session is ``agent``."""

    class Daemon(BaseHTTPRequestHandler):
        def do_GET(self) -> None:
            listed = self.path.endswith("/sessions")
            body = {"items": [{"session_id": "agent"}]} if listed else {}
            data = json.dumps(body).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

        def log_message(self, format: str, *args: str) -> None:
            pass

    stub = ThreadingHTTPServer(("127.0.0.1", 0), Daemon)
    threading.Thread(target=stub.serve_forever, daemon=True).start()
    try:
        yield f"http://127.0.0.1:{stub.server_port}"
    finally:
        stub.shutdown()
        stub.server_close()


def _acp(url: str, tmp_path, monkeypatch, answer):
    """Run ``mirage acp`` with the agent's relay stood in for by one that
    keeps what it was handed and answers ``answer`` (an exit status, or
    an exception to raise)."""
    seen: list[tuple[Any, ...]] = []

    async def relay_stdio(agent, url, token, server, root, headers) -> int:
        seen.append((agent, url, token(), server, root, headers))
        if isinstance(answer, BaseException):
            raise answer
        return answer

    monkeypatch.setattr(acp_relay, "relay_stdio", relay_stdio)
    result = runner.invoke(
        app,
        ["acp", "-w", "ws_1", "-s", "agent", "--root", "/proj"]
        + ["--", "my-agent", "--flag"],
        env={
            "MIRAGE_DAEMON_URL": url,
            "MIRAGE_HOME": str(tmp_path),
            "MIRAGE_TOKEN": "tk",
            "MIRAGE_CONTEXT": "",
        },
    )
    return result, seen


def test_the_agent_runs_on_the_workspace_session_and_its_root(
    daemon, tmp_path, monkeypatch
):
    result, seen = _acp(daemon, tmp_path, monkeypatch, 0)
    assert result.exit_code == 0, result.output
    assert seen == [
        (
            ["my-agent", "--flag"],
            f"{daemon}/v1/workspaces/ws_1/rpc?session_id=agent",
            "tk",
            mcp_server("ws_1", "agent"),
            "/proj",
            {},
        )
    ]


def test_the_exit_status_is_the_agent_s(daemon, tmp_path, monkeypatch):
    result, _seen = _acp(daemon, tmp_path, monkeypatch, 3)
    assert result.exit_code == 3


def test_an_agent_that_is_not_installed_exits_127(
    daemon, tmp_path, monkeypatch
):
    gone = FileNotFoundError("my-agent")
    result, _seen = _acp(daemon, tmp_path, monkeypatch, gone)
    assert result.exit_code == 127
    assert result.stderr == "acp: my-agent: command not found\n"


def test_a_relay_that_breaks_fails_the_run(daemon, tmp_path, monkeypatch):
    broke = RuntimeError("the relay broke")
    result, _seen = _acp(daemon, tmp_path, monkeypatch, broke)
    assert result.exit_code == 1
    assert result.exception is broke
