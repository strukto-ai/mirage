import json
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import pytest
from typer.testing import CliRunner

from mirage.cli.main import app
from mirage.cli.rpc import RPC_ENV_NAMES
from mirage.server.rpc import relay as rpc_relay

MINIMAL = "mounts:\n  /:\n    vfs: ram\n    mode: WRITE\n"

runner = CliRunner()


@pytest.fixture
def tree(tmp_path):
    root = tmp_path.resolve()
    (root / "workspace.yaml").write_text(MINIMAL)
    return root


def test_rpc_is_registered():
    result = runner.invoke(app, ["--help"])
    assert result.exit_code == 0
    assert "rpc" in result.stdout


@pytest.mark.parametrize("flag", ["-w", "--workspace"])
def test_a_config_and_a_workspace_are_exclusive(tree, flag):
    result = runner.invoke(
        app, ["rpc", str(tree / "workspace.yaml"), flag, "ws_1"]
    )
    assert result.exit_code == 2
    assert "pass a config or --workspace, not both" in result.stderr


@pytest.mark.parametrize("flag", ["--workspace_id", "--session_id"])
def test_the_snake_case_spellings_are_usage_errors(flag):
    result = runner.invoke(app, ["rpc", flag, "x"])
    assert result.exit_code == 2
    assert "No such option" in result.stderr


def test_env_names_are_rpc_then_shared():
    assert RPC_ENV_NAMES == ("MIRAGE_RPC_CONFIG", "MIRAGE_CONFIG")


def test_a_missing_config_exits_2(tmp_path):
    result = runner.invoke(app, ["rpc", str(tmp_path / "missing.yaml")])
    assert result.exit_code == 2


def test_a_daemon_workspace_session_is_relayed_to_its_rpc_endpoint(
    tmp_path, monkeypatch
):
    # The relay itself carries stdio, which a CliRunner run does not own:
    # it is stood in for by one that keeps the URL and token it was handed.
    calls: list[str] = []
    relayed: list[str] = []

    class Daemon(BaseHTTPRequestHandler):
        def do_GET(self) -> None:
            if self.path != "/v1/health":
                calls.append(f"GET {self.path}")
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

    async def relay_stdio(url: str, token, headers) -> None:
        relayed.append(f"{url} {token()}")

    monkeypatch.setattr(rpc_relay, "relay_stdio", relay_stdio)
    stub = ThreadingHTTPServer(("127.0.0.1", 0), Daemon)
    threading.Thread(target=stub.serve_forever, daemon=True).start()
    url = f"http://127.0.0.1:{stub.server_port}"
    try:
        result = runner.invoke(
            app,
            ["rpc", "-w", "ws_1", "-s", "agent"],
            env={
                "MIRAGE_DAEMON_URL": url,
                "MIRAGE_HOME": str(tmp_path),
                "MIRAGE_TOKEN": "tk",
                "MIRAGE_CONTEXT": "",
            },
        )
    finally:
        stub.shutdown()
        stub.server_close()
    assert result.exit_code == 0, result.output
    assert relayed == [f"{url}/v1/workspaces/ws_1/rpc?session_id=agent tk"]
    assert calls == [
        "GET /v1/workspaces/ws_1",
        "GET /v1/workspaces/ws_1/sessions",
    ]
