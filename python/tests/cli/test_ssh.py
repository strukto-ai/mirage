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

from types import SimpleNamespace
from typing import Any

import pytest
from typer.testing import CliRunner

from mirage.cli import ssh as ssh_cli
from mirage.cli.client import DaemonUnreachable
from mirage.cli.main import app
from mirage.server.ssh import relay


class _Client:
    """The daemon client the two relays ask for a URL, a token and the
    team the login acts in."""

    def __init__(
        self, token: str = "tk", down: bool = False, team: str = ""
    ) -> None:
        self.settings = SimpleNamespace(url="http://127.0.0.1:8765")
        self.held = token
        self.down = down
        self.team = team

    def __enter__(self):
        return self

    def __exit__(self, *_):
        return False

    def ensure_running(self, allow_spawn: bool = True) -> None:
        if self.down:
            raise DaemonUnreachable("daemon not reachable at the url")

    def token(self) -> str:
        return self.held

    def team_header(self) -> dict[str, str]:
        return {"x-strukto-team": self.team} if self.team else {}


@pytest.fixture()
def relays(monkeypatch):
    """Keep what each relay was handed, instead of opening a socket."""
    seen: list[tuple[str, Any]] = []

    async def relay_ssh(url, headers):
        seen.append(("ssh", (url, headers)))

    async def relay_codex(host, port, url, token, headers):
        seen.append(("codex", (host, port, url, token(), headers)))

    monkeypatch.setattr(relay, "relay_ssh", relay_ssh)
    monkeypatch.setattr(relay, "relay_codex", relay_codex)
    return seen


def _invoke(monkeypatch, client: _Client, *args: str):
    monkeypatch.setattr(ssh_cli, "make_client", lambda: client)
    return CliRunner().invoke(app, list(args))


def test_ssh_proxy_carries_the_token_to_the_workspace_route(
    monkeypatch, relays
):
    result = _invoke(monkeypatch, _Client(), "ssh-proxy", "a/b")
    assert result.exit_code == 0, result.output
    assert relays == [
        (
            "ssh",
            (
                "ws://127.0.0.1:8765/v1/workspaces/a%2Fb/ssh",
                {"Authorization": "Bearer tk"},
            ),
        )
    ]
    assert _invoke(monkeypatch, _Client(""), "ssh-proxy", "w").exit_code == 0
    assert relays[1][1][1] == {}
    team = _Client(team="team_acme")
    assert _invoke(monkeypatch, team, "ssh-proxy", "w").exit_code == 0
    assert relays[2][1][1] == {
        "x-strukto-team": "team_acme",
        "Authorization": "Bearer tk",
    }


def test_ssh_proxy_reports_a_refused_tunnel_or_an_unreachable_daemon(
    monkeypatch,
):
    async def refused(url, headers):
        raise relay.TunnelRefused("the server refused: 404 no workspace")

    monkeypatch.setattr(relay, "relay_ssh", refused)
    result = _invoke(monkeypatch, _Client(), "ssh-proxy", "w")
    assert result.exit_code == 1
    assert "ssh-proxy: the server refused: 404 no workspace" in result.output
    down = _invoke(monkeypatch, _Client(down=True), "ssh-proxy", "w")
    assert down.exit_code == 1
    assert "daemon not reachable at the url" in down.output


def test_codex_exec_serves_the_address_it_was_given(monkeypatch, relays):
    result = _invoke(
        monkeypatch, _Client(), "codex-exec", "w", "--listen", "[::1]:9000"
    )
    assert result.exit_code == 0, result.output
    assert relays == [
        (
            "codex",
            (
                "::1",
                9000,
                "ws://127.0.0.1:8765/v1/workspaces/w/codex-exec",
                "tk",
                {},
            ),
        )
    ]
    team = _Client(team="team_acme")
    assert _invoke(monkeypatch, team, "codex-exec", "w").exit_code == 0
    assert relays[1][1][4] == {"x-strukto-team": "team_acme"}


@pytest.mark.parametrize("listen", ["9000", ":9000", "host:", "host:port"])
def test_codex_exec_refuses_an_address_that_is_not_host_port(
    monkeypatch, relays, listen
):
    result = _invoke(
        monkeypatch, _Client(), "codex-exec", "w", "--listen", listen
    )
    assert result.exit_code == 1
    assert "codex-exec: --listen takes HOST:PORT" in result.output
    assert relays == []


def test_codex_exec_fails_for_an_unreachable_daemon(monkeypatch, relays):
    result = _invoke(monkeypatch, _Client(down=True), "codex-exec", "w")
    assert result.exit_code == 1
    assert "daemon not reachable at the url" in result.output
    assert relays == []
