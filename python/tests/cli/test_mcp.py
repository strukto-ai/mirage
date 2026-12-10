import json
import threading
import time
from collections.abc import Iterator
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import httpx
import pytest
import typer.main
from typer.testing import CliRunner

from mirage.cli import credentials
from mirage.cli.client import DaemonClient, DaemonUnreachable
from mirage.cli.credentials import (
    Context,
    Login,
    remove_login,
    write_context,
    write_login,
)
from mirage.cli.main import app
from mirage.cli.mcp import MCP_ENV_NAMES, has_session, relay_workspace
from mirage.server.mcp import relay as mcp_relay

MINIMAL = "mounts:\n  /:\n    vfs: ram\n    mode: WRITE\n"

runner = CliRunner()


@pytest.fixture
def tree(tmp_path):
    root = tmp_path.resolve()
    (root / "workspace.yaml").write_text(MINIMAL)
    (root / "other.yaml").write_text(MINIMAL)
    return root


def test_mcp_is_registered():
    result = runner.invoke(app, ["--help"])
    assert result.exit_code == 0
    assert "mcp" in result.stdout


def test_mcp_help_describes_stdio():
    # Asserted on the declarations rather than the rendered help: the
    # help box is laid out to the terminal's width, so an assertion
    # against its text passes or fails on how wide the runner's terminal
    # happens to be -- CI's is narrower than a local one, and the flag
    # pair wrapped away there after passing here.
    mcp = typer.main.get_command(app).commands["mcp"]
    assert "stdio" in (mcp.help or "")
    opts = {
        opt
        for param in mcp.params
        for opt in (*param.opts, *param.secondary_opts)
    }
    assert {"--workspace", "-w", "--session", "-s"} <= opts


def test_missing_config_exits_two(tmp_path, monkeypatch):
    empty = (tmp_path / "empty").resolve()
    empty.mkdir()
    monkeypatch.chdir(empty)
    for name in MCP_ENV_NAMES:
        monkeypatch.delenv(name, raising=False)
    result = runner.invoke(app, ["mcp"])
    assert result.exit_code == 2


@pytest.mark.parametrize("flag", ["-w", "--workspace"])
def test_a_config_and_a_workspace_are_exclusive(tree, flag):
    result = runner.invoke(
        app, ["mcp", str(tree / "workspace.yaml"), flag, "ws_1"]
    )
    assert result.exit_code == 2
    assert "pass a config or --workspace, not both" in result.stderr


@pytest.mark.parametrize("flag", ["--workspace_id", "--session_id"])
def test_the_snake_case_spellings_are_usage_errors(flag):
    result = runner.invoke(app, ["mcp", flag, "x"])
    assert result.exit_code == 2
    assert "No such option" in result.stderr


def test_env_names_are_mcp_then_shared():
    assert MCP_ENV_NAMES == ("MIRAGE_MCP_CONFIG", "MIRAGE_CONFIG")


def test_a_refused_session_check_deletes_the_workspace(tree, tmp_path):
    calls: list[str] = []

    class RefusingDaemon(BaseHTTPRequestHandler):
        def answer(self) -> None:
            calls.append(f"{self.command} {self.path}")
            self.rfile.read(int(self.headers.get("Content-Length") or 0))
            refused = self.path.endswith("/sessions")
            status = 500 if refused else 201 if self.command == "POST" else 200
            body = (
                {"error": {"code": "internal", "message": "sessions on fire"}}
                if refused
                else {"id": "minted"}
            )
            data = json.dumps(body).encode()
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

        do_GET = do_POST = do_DELETE = answer

        def log_message(self, format: str, *args: str) -> None:
            pass

    stub = ThreadingHTTPServer(("127.0.0.1", 0), RefusingDaemon)
    threading.Thread(target=stub.serve_forever, daemon=True).start()
    try:
        result = runner.invoke(
            app,
            ["mcp", str(tree / "workspace.yaml"), "-s", "agent"],
            env={
                "MIRAGE_DAEMON_URL": f"http://127.0.0.1:{stub.server_port}",
                "MIRAGE_HOME": str(tmp_path),
            },
        )
    finally:
        stub.shutdown()
        stub.server_close()
    assert result.exit_code == 2
    assert "error 500: sessions on fire" in result.output
    assert "DELETE /v1/workspaces/minted" in calls


def test_has_session_reads_the_session_list_items(tmp_path, monkeypatch):
    class Sessions(BaseHTTPRequestHandler):
        def do_GET(self) -> None:
            data = json.dumps(
                {"items": [{"session_id": "agent", "cwd": "/"}]}
            ).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

        def log_message(self, format: str, *args: str) -> None:
            pass

    stub = ThreadingHTTPServer(("127.0.0.1", 0), Sessions)
    threading.Thread(target=stub.serve_forever, daemon=True).start()
    monkeypatch.setenv("MIRAGE_HOME", str(tmp_path))
    monkeypatch.setenv(
        "MIRAGE_DAEMON_URL", f"http://127.0.0.1:{stub.server_port}"
    )
    try:
        assert has_session("/v1/workspaces/w", "agent")
        assert not has_session("/v1/workspaces/w", "other")
    finally:
        stub.shutdown()
        stub.server_close()


@contextmanager
def stub_daemon(
    refused: frozenset[str] = frozenset(),
) -> Iterator[tuple[str, list[str]]]:
    """A daemon that makes every workspace ``minted``; it records each
    request with the bearer it carried and the team it named, and refuses
    a delete sent with a bearer in ``refused``."""
    calls: list[str] = []

    class Daemon(BaseHTTPRequestHandler):
        def answer(self) -> None:
            sent = self.headers.get("Authorization", "")
            team = self.headers.get("x-strukto-team")
            named = f" team={team}" if team else ""
            calls.append(f"{self.command} {self.path} {sent}{named}")
            self.rfile.read(int(self.headers.get("Content-Length") or 0))
            status = 201 if self.command == "POST" else 200
            if self.command == "DELETE" and sent in refused:
                status = 401
            data = json.dumps({"id": "minted"}).encode()
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

        do_GET = do_POST = do_DELETE = answer

        def log_message(self, format: str, *args: str) -> None:
            pass

    stub = ThreadingHTTPServer(("127.0.0.1", 0), Daemon)
    threading.Thread(target=stub.serve_forever, daemon=True).start()
    try:
        yield f"http://127.0.0.1:{stub.server_port}", calls
    finally:
        stub.shutdown()
        stub.server_close()


def _logged_in(url: str, monkeypatch, tmp_path, **fields) -> Login:
    monkeypatch.setenv("MIRAGE_HOME", str(tmp_path))
    monkeypatch.setenv("MIRAGE_DAEMON_URL", url)
    monkeypatch.delenv("MIRAGE_TOKEN", raising=False)
    login = Login(
        url=url, access_token="from-login", logged_in_at=time.time(), **fields
    )
    write_login(login)
    return login


def test_a_relay_that_outlives_its_login_still_deletes_its_workspace(
    tree, tmp_path, monkeypatch
):
    with stub_daemon() as (url, calls):
        _logged_in(url, monkeypatch, tmp_path)

        async def relay(endpoint: str, token, headers) -> None:
            assert token() == "from-login"
            remove_login()

        relay_workspace(tree / "workspace.yaml", None, None, "mcp", relay)
    assert "DELETE /v1/workspaces/minted Bearer from-login" in calls


def test_a_relay_acts_in_its_login_team_and_deletes_there(
    tree, tmp_path, monkeypatch
):
    handed: list[dict[str, str]] = []
    with stub_daemon() as (url, calls):
        _logged_in(url, monkeypatch, tmp_path)
        write_context("local", Context(team="team_acme"))

        async def relay(endpoint: str, token, headers) -> None:
            handed.append(headers)

        relay_workspace(tree / "workspace.yaml", None, None, "mcp", relay)
    assert handed == [{"x-strukto-team": "team_acme"}]
    assert (
        "DELETE /v1/workspaces/minted Bearer from-login team=team_acme"
        in calls
    )


def test_a_relay_deletes_its_workspace_on_its_own_server(
    tree, tmp_path, monkeypatch
):
    with stub_daemon() as (url, calls), stub_daemon() as (other, elsewhere):
        _logged_in(url, monkeypatch, tmp_path)

        async def relay(endpoint: str, token, headers) -> None:
            token()
            monkeypatch.setenv("MIRAGE_DAEMON_URL", other)

        relay_workspace(tree / "workspace.yaml", None, None, "mcp", relay)
    assert "DELETE /v1/workspaces/minted Bearer from-login" in calls
    assert elsewhere == []


def test_a_relay_refreshes_an_ended_token_to_delete_its_workspace(
    tree, tmp_path, monkeypatch
):
    def post(url, data, timeout):
        return httpx.Response(
            200,
            json={"access_token": "fresh", "expires_in": 86400},
            request=httpx.Request("POST", url),
        )

    monkeypatch.setattr(credentials.httpx, "post", post)
    with stub_daemon(frozenset({"Bearer from-login"})) as (url, calls):
        login = _logged_in(
            url,
            monkeypatch,
            tmp_path,
            refresh_token="r1",
            expires_at=time.time() + 3600,
            client_id="client_cli",
            token_endpoint="https://clerk.example.com/oauth/token",
        )

        async def relay(endpoint: str, token, headers) -> None:
            assert token() == "from-login"
            login.expires_at = time.time() - 1
            write_login(login)

        relay_workspace(tree / "workspace.yaml", None, None, "mcp", relay)
    assert "DELETE /v1/workspaces/minted Bearer fresh" in calls


def test_a_relay_deletes_its_workspace_without_waiting_on_a_refresh(
    tree, tmp_path, monkeypatch
):
    def post(url, data, timeout):
        raise httpx.ConnectError("issuer down")

    monkeypatch.setattr(credentials.httpx, "post", post)
    with stub_daemon() as (url, calls):
        login = _logged_in(
            url,
            monkeypatch,
            tmp_path,
            refresh_token="r1",
            expires_at=time.time() + 3600,
            client_id="client_cli",
            token_endpoint="https://clerk.example.com/oauth/token",
        )

        async def relay(endpoint: str, token, headers) -> None:
            assert token() == "from-login"
            login.expires_at = time.time() + 10
            write_login(login)

        relay_workspace(tree / "workspace.yaml", None, None, "mcp", relay)
    assert "DELETE /v1/workspaces/minted Bearer from-login" in calls


TOKEN = "mcp-test-token"


@contextmanager
def mcp_daemon(
    sessions: tuple[int, object] = (200, {"items": []}),
    deleted: int = 200,
    created: object = None,
) -> Iterator[tuple[str, list[str]]]:
    """The daemon ``mirage mcp`` reaches. It answers a create with
    ``created`` (``minted`` when None), the session list with
    ``sessions``, a delete with ``deleted`` and every other call with
    ``{"id": "minted"}``; it keeps every call but the health check."""
    calls: list[str] = []

    class Daemon(BaseHTTPRequestHandler):
        def answer(self) -> None:
            if self.path != "/v1/health":
                calls.append(f"{self.command} {self.path}")
            self.rfile.read(int(self.headers.get("Content-Length") or 0))
            if self.path.endswith("/sessions"):
                status, body = sessions
            elif self.command == "DELETE":
                status, body = deleted, {}
            elif self.command == "POST":
                status = 201
                body = {"id": "minted"} if created is None else created
            else:
                status, body = 200, {"id": "minted"}
            data = json.dumps(body).encode()
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

        do_GET = do_POST = do_DELETE = answer

        def log_message(self, format: str, *args: str) -> None:
            pass

    stub = ThreadingHTTPServer(("127.0.0.1", 0), Daemon)
    threading.Thread(target=stub.serve_forever, daemon=True).start()
    try:
        yield f"http://127.0.0.1:{stub.server_port}", calls
    finally:
        stub.shutdown()
        stub.server_close()


@pytest.fixture
def relayed(monkeypatch):
    """The relay itself carries stdio, which a CliRunner run does not
    own: it is stood in for by one that keeps the URL and token it was
    handed."""
    seen: list[str] = []

    async def relay_stdio(url: str, token, headers) -> None:
        seen.append(f"{url} {token()}")

    monkeypatch.setattr(mcp_relay, "relay_stdio", relay_stdio)
    return seen


def _mcp(url: str, tmp_path, *args: str):
    return runner.invoke(
        app,
        ["mcp", *args],
        env={
            "MIRAGE_DAEMON_URL": url,
            "MIRAGE_HOME": str(tmp_path),
            "MIRAGE_TOKEN": TOKEN,
            "MIRAGE_CONTEXT": "",
        },
    )


def test_a_minted_workspace_is_relayed_as_its_session_then_deleted(
    tree, tmp_path, relayed
):
    listed = (200, {"items": [{"session_id": "agent", "cwd": "/"}]})
    with mcp_daemon(listed) as (url, calls):
        config = str(tree / "workspace.yaml")
        result = _mcp(url, tmp_path, config, "-s", "agent", "--all-calls")
    assert result.exit_code == 0, result.output
    assert relayed == [
        f"{url}/v1/workspaces/minted/mcp?session_id=agent&calls=all {TOKEN}"
    ]
    assert calls == [
        "POST /v1/workspaces",
        "GET /v1/workspaces/minted/sessions",
        "DELETE /v1/workspaces/minted",
    ]


def test_a_daemon_workspace_or_a_named_config_is_served_and_left(
    tree, tmp_path, relayed
):
    named = tree / "named.yaml"
    named.write_text("workspace_id: named\n" + MINIMAL)
    with mcp_daemon() as (url, calls):
        assert _mcp(url, tmp_path, "-w", "ws_1").exit_code == 0
        assert _mcp(url, tmp_path, str(named)).exit_code == 0
    assert relayed == [
        f"{url}/v1/workspaces/ws_1/mcp {TOKEN}",
        f"{url}/v1/workspaces/minted/mcp {TOKEN}",
    ]
    assert calls == ["GET /v1/workspaces/ws_1", "POST /v1/workspaces"]


@pytest.mark.parametrize(
    ("sessions", "message"),
    [
        ((200, [{"session_id": "agent"}]), "the server answered no list"),
        (
            (200, {"items": [{"session_id": "other"}]}),
            "session not found: agent",
        ),
    ],
)
def test_a_session_it_cannot_find_deletes_the_workspace_and_exits_2(
    tree, tmp_path, relayed, sessions, message
):
    with mcp_daemon(sessions) as (url, calls):
        config = str(tree / "workspace.yaml")
        result = _mcp(url, tmp_path, config, "-s", "agent")
    assert result.exit_code == 2
    assert result.stderr == f"{message}\n"
    assert relayed == []
    assert "DELETE /v1/workspaces/minted" in calls


def test_a_delete_the_server_refuses_is_reported(tree, tmp_path, relayed):
    with mcp_daemon(deleted=500) as (url, _calls):
        result = _mcp(url, tmp_path, str(tree / "workspace.yaml"))
    assert result.exit_code == 0
    assert result.stderr == "could not delete workspace minted: error 500\n"


def test_a_delete_it_cannot_refresh_a_token_for_is_reported(
    tree, tmp_path, monkeypatch, capsys
):
    with stub_daemon(frozenset({"Bearer from-login"})) as (url, calls):
        login = _logged_in(
            url, monkeypatch, tmp_path, expires_at=time.time() + 3600
        )

        async def relay(endpoint: str, token, headers) -> None:
            assert token() == "from-login"
            login.expires_at = time.time() - 1
            write_login(login)

        relay_workspace(tree / "workspace.yaml", None, None, "mcp", relay)
    assert calls[-1] == "DELETE /v1/workspaces/minted Bearer from-login"
    err = capsys.readouterr().err
    assert "could not delete workspace minted: the token has expired" in err


def test_an_unreachable_daemon_fails_before_any_request(
    tmp_path, monkeypatch, relayed
):
    def down(self, allow_spawn: bool = True) -> None:
        raise DaemonUnreachable("daemon not reachable at the url")

    monkeypatch.setattr(DaemonClient, "ensure_running", down)
    result = _mcp("http://127.0.0.1:9", tmp_path, "-w", "ws_1")
    assert result.exit_code == 1
    assert result.stderr == "daemon not reachable at the url\n"
    assert relayed == []


def test_a_create_answered_without_an_id_mapping_fails(
    tree, tmp_path, relayed
):
    with mcp_daemon(created=["minted"]) as (url, _calls):
        result = _mcp(url, tmp_path, str(tree / "workspace.yaml"))
    assert result.exit_code == 1
    assert "unexpected daemon response: ['minted']" in result.stderr
    assert relayed == []
