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

import base64
import hashlib
import json
import socket
import threading
import time
from collections.abc import Iterator
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from types import SimpleNamespace
from typing import Any
from urllib.parse import parse_qs, urlencode, urlsplit

import httpx
import pytest
from typer.testing import CliRunner

from mirage.cli import login as login_module
from mirage.cli import output as output_module
from mirage.cli import settings as settings_module
from mirage.cli.credentials import (
    Context,
    ContextError,
    Login,
    LoginError,
    login_path,
    read_context,
    read_current,
    read_login,
    write_context,
    write_login,
)
from mirage.cli.login import (
    browser_login,
    metadata_url,
    pick_team,
    teams_of,
    token_login,
)
from mirage.cli.main import app
from mirage.cli.settings import load_daemon_settings
from mirage.types import JsonValue

CLIENT_ID = "client_cli"


def _jwt(claims: dict) -> str:
    def part(value: dict) -> str:
        raw = json.dumps(value).encode()
        return base64.urlsafe_b64encode(raw).rstrip(b"=").decode()

    return f"{part({'alg': 'RS256'})}.{part(claims)}.sig"


class FakeClerk:
    """A Mirage server's login metadata and a Clerk-shaped issuer, on
    one port: the authorize step acts as an already signed-in user.

    Args:
        publishes (bool): whether the server publishes a login.
        deny (bool): whether the user turns the login down.
        issuer (str | None): the issuer its metadata names; None names
            itself.
        resource (dict | None): replaces the server's login metadata.
        meta_status (int): the issuer metadata's status.
        token_endpoint (str | None): the token endpoint the issuer
            names; None names its own.
        refuse_code (bool): whether the issuer refuses every code.
    """

    def __init__(
        self,
        publishes: bool = True,
        deny: bool = False,
        issuer: str | None = None,
        resource: dict | None = None,
        meta_status: int = 200,
        token_endpoint: str | None = None,
        refuse_code: bool = False,
    ) -> None:
        self.publishes = publishes
        self.deny = deny
        self.named = issuer
        self.resource = resource
        self.meta_status = meta_status
        self.token_endpoint = token_endpoint
        self.refuse_code = refuse_code
        self.codes: dict[str, dict[str, str]] = {}
        self.url = ""

    @contextmanager
    def serving(self) -> Iterator["FakeClerk"]:
        clerk = self

        class Handler(BaseHTTPRequestHandler):
            def reply(
                self, status: int, body: JsonValue, **headers: str
            ) -> None:
                data = json.dumps(body).encode()
                self.send_response(status)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(data)))
                for name, value in headers.items():
                    self.send_header(name, value)
                self.end_headers()
                self.wfile.write(data)

            def do_GET(self) -> None:
                parts = urlsplit(self.path)
                query = {k: v[0] for k, v in parse_qs(parts.query).items()}
                if parts.path == "/.well-known/oauth-protected-resource":
                    if not clerk.publishes:
                        self.reply(404, {"detail": "no login"})
                        return
                    self.reply(
                        200,
                        clerk.resource
                        if clerk.resource is not None
                        else {
                            "resource": clerk.url,
                            "authorization_servers": [clerk.url],
                            "client_id": CLIENT_ID,
                        },
                    )
                elif parts.path == "/.well-known/oauth-authorization-server":
                    self.reply(
                        clerk.meta_status,
                        {
                            "issuer": clerk.named or clerk.url,
                            "authorization_endpoint": f"{clerk.url}/oauth/authorize",
                            "token_endpoint": clerk.token_endpoint
                            or f"{clerk.url}/oauth/token",
                        },
                    )
                elif parts.path == "/oauth/authorize":
                    answer = {"state": query["state"]}
                    if clerk.deny:
                        answer["error"] = "access_denied"
                    else:
                        code = f"code{len(clerk.codes)}"
                        clerk.codes[code] = query
                        answer["code"] = code
                    location = f"{query['redirect_uri']}?{urlencode(answer)}"
                    self.reply(302, {}, Location=location)
                elif parts.path == "/v1/workspaces":
                    sent = self.headers.get("Authorization")
                    status = {"Bearer good": 200, "Bearer boom": 500}
                    self.reply(status.get(sent, 401), [])
                else:
                    self.reply(404, {})

            def do_POST(self) -> None:
                size = int(self.headers.get("Content-Length", "0"))
                form = {
                    k: v[0]
                    for k, v in parse_qs(
                        self.rfile.read(size).decode()
                    ).items()
                }
                asked = clerk.codes.pop(form.get("code", ""), None)
                digest = hashlib.sha256(
                    form.get("code_verifier", "").encode()
                ).digest()
                proof = base64.urlsafe_b64encode(digest).rstrip(b"=").decode()
                if (
                    clerk.refuse_code
                    or asked is None
                    or form.get("grant_type") != "authorization_code"
                    or form.get("client_id") != asked["client_id"]
                    or form.get("redirect_uri") != asked["redirect_uri"]
                    or asked["code_challenge_method"] != "S256"
                    or proof != asked["code_challenge"]
                ):
                    self.reply(400, {"error": "invalid_grant"})
                    return
                self.reply(
                    200,
                    {
                        "access_token": _jwt({"sub": "user_alice"}),
                        "refresh_token": "r1",
                        "expires_in": 86400,
                        "token_type": "Bearer",
                    },
                )

            def log_message(self, format: str, *args: Any) -> None:
                return None

        server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        self.url = f"http://127.0.0.1:{server.server_port}"
        try:
            yield self
        finally:
            server.shutdown()
            server.server_close()


@pytest.fixture
def browser(monkeypatch):
    """A browser where the user is already signed in: it follows the
    issuer's redirect back to the CLI."""
    opened: list[str] = []

    def visit(url: str) -> bool:
        opened.append(url)
        httpx.get(url, follow_redirects=True, timeout=10)
        return True

    monkeypatch.setattr(login_module.webbrowser, "open", visit)
    return opened


@pytest.fixture
def clerk() -> Iterator[FakeClerk]:
    with FakeClerk().serving() as fake:
        yield fake


def test_browser_login_signs_in_with_pkce_and_keeps_the_tokens(clerk, browser):
    login = browser_login(clerk.url)
    assert login is not None
    assert login.url == clerk.url
    assert login.refresh_token == "r1"
    assert login.client_id == CLIENT_ID
    assert login.token_endpoint == f"{clerk.url}/oauth/token"
    assert login.expires_at - login.logged_in_at == pytest.approx(86400)
    sent = dict(parse_qs(urlsplit(browser[0]).query))
    assert sent["scope"] == ["profile email offline_access"]
    assert sent["redirect_uri"][0].startswith("http://127.0.0.1:")


def test_a_callback_with_another_state_is_turned_away(clerk, monkeypatch):
    forged: list[int] = []

    def visit(url: str) -> bool:
        redirect = parse_qs(urlsplit(url).query)["redirect_uri"][0]
        forged.append(
            httpx.get(f"{redirect}?code=forged&state=other").status_code
        )
        httpx.get(url, follow_redirects=True, timeout=10)
        return True

    monkeypatch.setattr(login_module.webbrowser, "open", visit)
    login = browser_login(clerk.url)
    assert forged == [404]
    assert login is not None
    assert login.refresh_token == "r1"


def test_a_server_that_publishes_no_login_needs_none(browser):
    with FakeClerk(publishes=False).serving() as fake:
        assert browser_login(fake.url) is None
    assert browser == []


def test_a_local_server_that_is_down_needs_no_login(browser):
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        port = s.getsockname()[1]
    assert browser_login(f"http://127.0.0.1:{port}") is None


def test_a_turned_down_login_fails(browser):
    with FakeClerk(deny=True).serving() as fake:
        with pytest.raises(LoginError, match="access_denied"):
            browser_login(fake.url)


def test_metadata_naming_another_issuer_is_refused(browser):
    with FakeClerk(issuer="https://elsewhere.test").serving() as fake:
        with pytest.raises(LoginError, match="another issuer"):
            browser_login(fake.url)
    assert browser == []


@pytest.fixture
def closed_url() -> Iterator[str]:
    """A URL nothing answers, its port held bound but not listening for the
    whole test: a released port can go to the next server a test starts,
    which would then answer in its place."""
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        yield f"http://127.0.0.1:{s.getsockname()[1]}"


def test_each_failure_on_the_way_to_a_login_is_named(browser, closed_url):
    down = closed_url
    cases = [
        ({"resource": {}}, "published no issuer to log in through"),
        (
            {
                "resource": {
                    "authorization_servers": [down],
                    "client_id": CLIENT_ID,
                }
            },
            f"could not reach {down}/.well-known/oauth-authorization-server",
        ),
        ({"meta_status": 500}, "oauth-authorization-server answered 500"),
        (
            {"token_endpoint": f"{down}/oauth/token"},
            "could not reach the issuer",
        ),
        ({"refuse_code": True}, "the issuer refused the code: invalid_grant"),
    ]
    for opts, message in cases:
        with FakeClerk(**opts).serving() as fake:
            with pytest.raises(LoginError, match=message):
                browser_login(fake.url)


def test_a_remote_server_out_of_reach_is_named(monkeypatch):
    def down(url, **kwargs):
        raise httpx.ConnectError("refused")

    monkeypatch.setattr(login_module.httpx, "get", down)
    remote = "https://mirage.example"
    with pytest.raises(LoginError, match=f"could not reach {remote}"):
        browser_login(remote)
    with pytest.raises(LoginError, match=f"could not reach {remote}"):
        token_login(remote, "good")
    assert login_module.team_of(remote, "good") is None


def test_a_remote_login_is_named_after_its_host_with_no_team_out_of_reach(
    home, monkeypatch
):
    def get(url, **kwargs):
        if url.endswith("/v1/workspaces"):
            return httpx.Response(
                200, json=[], request=httpx.Request("GET", url)
            )
        raise httpx.ConnectError("refused")

    monkeypatch.setattr(login_module.httpx, "get", get)
    done = CliRunner().invoke(
        app, ["login", "https://Mirage.Example:8443/", "--token", "good"]
    )
    assert done.exit_code == 0, done.output
    assert read_context("mirage.example") == Context(
        url="https://Mirage.Example:8443", team=None
    )


def test_a_login_s_context_is_named_after_its_server():
    assert login_module.context_name(login_module.HOSTED_URL) == (
        login_module.HOSTED
    )
    assert login_module.context_name("http://127.0.0.1:8765") == "local"
    assert login_module.context_name("https://Dev.Example:8443/x") == (
        "dev.example"
    )


def test_metadata_url_goes_before_the_issuer_path():
    assert (
        metadata_url("https://clerk.example.com")
        == "https://clerk.example.com/.well-known/oauth-authorization-server"
    )
    assert (
        metadata_url("https://auth.example.com/tenant/")
        == "https://auth.example.com/.well-known/oauth-authorization-server/tenant"
    )


def test_a_pasted_token_is_kept_once_the_server_takes_it(clerk):
    login = token_login(clerk.url, "good")
    assert login.access_token == "good"
    assert login.refresh_token is None
    with pytest.raises(LoginError, match="refused the token"):
        token_login(clerk.url, "bad")
    with pytest.raises(LoginError, match="answered 500"):
        token_login(clerk.url, "boom")


def test_login_reads_a_dash_token_from_stdin(clerk, tmp_path, monkeypatch):
    monkeypatch.setenv("MIRAGE_HOME", str(tmp_path))
    monkeypatch.setenv("MIRAGE_DAEMON_URL", clerk.url)
    done = CliRunner().invoke(
        app, ["login", clerk.url, "--token", "-"], input="good\n"
    )
    assert done.exit_code == 0, done.output
    assert read_login().access_token == "good"
    empty = CliRunner().invoke(
        app, ["login", clerk.url, "--token", "-"], input=""
    )
    assert empty.exit_code == 1
    assert "no token on stdin" in empty.output


def test_login_whoami_logout(clerk, browser, tmp_path, monkeypatch):
    monkeypatch.setenv("MIRAGE_HOME", str(tmp_path))
    monkeypatch.setenv("MIRAGE_DAEMON_URL", clerk.url)
    monkeypatch.delenv("MIRAGE_TOKEN", raising=False)
    runner = CliRunner()
    done = runner.invoke(app, ["login", clerk.url])
    assert done.exit_code == 0, done.output
    assert f"Logged in to {clerk.url} as user_alice." in done.output
    assert read_login().refresh_token == "r1"
    who = runner.invoke(app, ["whoami"])
    assert who.exit_code == 0
    row = json.loads(who.stdout)
    assert (row["context"], row["user"]) == ("local", "user_alice")
    out = runner.invoke(app, ["logout"])
    assert out.stdout == f"Logged out of {clerk.url}.\n"
    assert read_login() is None
    after = runner.invoke(app, ["whoami"])
    assert after.exit_code == 0
    assert json.loads(after.stdout)["user"] is None


def test_whoami_ignores_a_login_for_another_server(
    clerk, tmp_path, monkeypatch
):
    monkeypatch.setenv("MIRAGE_HOME", str(tmp_path))
    monkeypatch.setenv("MIRAGE_DAEMON_URL", clerk.url)
    login = token_login(clerk.url, "good")
    login.url = "https://elsewhere.test"
    write_login(login)
    who = CliRunner().invoke(app, ["whoami"])
    assert who.exit_code == 0
    assert json.loads(who.stdout)["user"] is None


def test_login_to_a_server_without_one_says_so(browser, tmp_path, monkeypatch):
    monkeypatch.setenv("MIRAGE_HOME", str(tmp_path))
    with FakeClerk(publishes=False).serving() as fake:
        monkeypatch.setenv("MIRAGE_DAEMON_URL", fake.url)
        write_login(
            Login(url=fake.url, access_token="old", logged_in_at=time.time()),
            login_path("local"),
        )
        done = CliRunner().invoke(app, ["login", fake.url])
    assert done.exit_code == 0
    assert "publishes no login" in done.output
    assert not login_path("local").exists()


def test_switch_run_once_elsewhere_and_forget(home, monkeypatch):
    write_context("dev", Context(url="https://dev.example", team="acme"))
    write_login(
        Login(
            url="https://dev.example",
            access_token="from-login",
            logged_in_at=time.time(),
        ),
        login_path("dev"),
    )
    runner = CliRunner()
    once = runner.invoke(app, ["--context", "dev", "whoami"])
    assert json.loads(once.stdout) | {"renew_by": None} == {
        "context": "dev",
        "url": "https://dev.example",
        "team": "acme",
        "user": None,
        "renew_by": None,
    }
    monkeypatch.setenv("MIRAGE_CONTEXT", "")
    assert read_current() == "local"
    assert runner.invoke(app, ["context", "use", "dev"]).exit_code == 0
    assert read_current() == "dev"
    refused = runner.invoke(app, ["context", "use", "nope"])
    assert isinstance(refused.exception, ContextError)
    local = runner.invoke(app, ["context", "delete", "local"])
    assert isinstance(local.exception, ContextError)
    assert runner.invoke(app, ["context", "delete", "dev"]).exit_code == 0
    assert read_current() == "local"
    assert not (home / "logins" / "dev.json").exists()
    assert not (home / "contexts" / "dev.json").exists()


def test_a_context_it_does_not_have_is_not_deleted(home):
    gone = CliRunner().invoke(app, ["context", "delete", "nope"])
    assert isinstance(gone.exception, ContextError)
    assert str(gone.exception) == (
        "no context 'nope'; run `mirage context list`"
    )


def test_daemon_config_holds_the_daemon_settings(home):
    runner = CliRunner()
    done = runner.invoke(app, ["daemon", "config", "set", "port", "9100"])
    assert done.exit_code == 0, done.output
    assert "port = 9100" in (home / "config.toml").read_text()
    assert load_daemon_settings().url == "http://127.0.0.1:9100"
    assert runner.invoke(app, ["config", "list"]).exit_code == 2


def test_a_name_that_is_no_safe_file_name_is_refused_everywhere(home):
    runner = CliRunner()
    write_context("local", Context(team="acme"))
    for args in (
        ["context", "delete", "./local"],
        ["context", "use", "../up"],
        ["--context", "../up", "whoami"],
    ):
        done = runner.invoke(app, args)
        assert isinstance(done.exception, ContextError), args
    assert (home / "contexts" / "local.json").exists()


def test_list_works_when_the_current_context_is_gone(home):
    (home / "current_context").write_text("gone\n")
    done = CliRunner().invoke(app, ["context", "list"])
    assert done.exit_code == 0, done.output
    assert [row["name"] for row in json.loads(done.stdout)] == ["local"]


def test_relogin_to_local_writes_its_context_once(home, monkeypatch):
    write_context("local", Context(url="http://127.0.0.1:9100"))
    writes: list[tuple[str, Context]] = []
    real = login_module.write_context

    def record(name: str, context: Context) -> None:
        writes.append((name, context))
        real(name, context)

    monkeypatch.setattr(login_module, "write_context", record)
    login_module.save_context("local", "http://127.0.0.1:9100", None)
    assert writes == [("local", Context(url="http://127.0.0.1:9100"))]
    writes.clear()
    login_module.save_context("local", "http://127.0.0.1:8765", None)
    assert writes == [("local", Context())]


class FakeTeams:
    """A server's ``/v1/me`` for a person in two teams, their own and acme.

    The team header names the team a call acts in, refused for one they
    are not in, while the token ``key`` acts as an API key and keeps its
    own team whatever the header says. ``me`` False answers as a server
    without teams.
    """

    def __init__(self) -> None:
        self.url = ""
        self.me = True
        self.asked: list[str | None] = []
        self.teams: list[JsonValue] = [
            {
                "id": "team_own",
                "kind": "personal",
                "name": "Personal",
                "slug": "personal",
                "role": "owner",
            },
            {
                "id": "team_acme",
                "kind": "org",
                "name": "acme",
                "slug": "acme-1",
                "role": "admin",
            },
        ]

    def answer(
        self, path: str, auth: str, team: str | None
    ) -> tuple[int, JsonValue]:
        if path == "/v1/workspaces":
            ok = auth in ("Bearer person", "Bearer key")
            return (200 if ok else 401), {"items": []}
        if path != "/v1/me" or not self.me:
            return 404, {"detail": "Not Found"}
        self.asked.append(team)
        if auth == "Bearer key":
            return 200, {"team_id": "team_own", "teams": self.teams}
        ids = [t["id"] for t in self.teams if isinstance(t, dict)]
        if team is not None and team not in ids:
            return 403, {"detail": "not a member of that team"}
        return 200, {
            "team_id": team or "team_own",
            "teams": [*self.teams, "junk"],
        }

    @contextmanager
    def serving(self) -> Iterator["FakeTeams"]:
        fake = self

        class Handler(BaseHTTPRequestHandler):
            def do_GET(self) -> None:
                status, body = fake.answer(
                    urlsplit(self.path).path,
                    self.headers.get("Authorization", ""),
                    self.headers.get("x-strukto-team"),
                )
                data = json.dumps(body).encode()
                self.send_response(status)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)

            def log_message(self, format: str, *args: Any) -> None:
                return None

        server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        self.url = f"http://127.0.0.1:{server.server_port}"
        try:
            yield self
        finally:
            server.shutdown()
            server.server_close()


@pytest.fixture
def teams(home) -> Iterator[FakeTeams]:
    with FakeTeams().serving() as fake:
        yield fake


runner = CliRunner()


def _login(fake: FakeTeams, *extra: str, token: str = "person") -> Any:
    return runner.invoke(
        app, ["login", fake.url, "--token", token, "--name", "hosted", *extra]
    )


def _team() -> str | None:
    context = read_context("hosted")
    return context.team if context else None


def _refusal(done: Any) -> str:
    assert isinstance(done.exception, ContextError), done.output
    return str(done.exception)


@pytest.mark.parametrize(
    "named,team",
    [
        ("acme-1", "team_acme"),
        ("Personal", "team_own"),
        ("team_acme", "team_acme"),
    ],
)
def test_login_acts_in_the_team_named_by_slug_name_or_id(teams, named, team):
    done = _login(teams, "--team", named)
    assert done.exit_code == 0, done.output
    assert _team() == team
    assert teams.asked == ([None, team] if team != "team_own" else [None])


def test_login_refuses_a_team_it_is_not_in_and_keeps_nothing(teams):
    done = _login(teams, "--team", "nope")
    assert _refusal(done) == (
        f"no team 'nope' at {teams.url}; its teams: personal, acme-1"
    )
    assert read_context("hosted") is None
    assert not login_path("hosted").exists()


def test_login_refuses_a_name_two_teams_share(teams):
    teams.teams.append(
        {
            "id": "team_acme2",
            "kind": "org",
            "name": "acme",
            "slug": "acme-2",
            "role": "member",
        }
    )
    done = _login(teams, "--team", "acme")
    assert _refusal(done) == "'acme' names 2 teams; give one of acme-1, acme-2"


def test_an_api_key_keeps_its_own_team(teams):
    done = _login(teams, "--team", "acme", token="key")
    assert _refusal(done) == (
        f"{teams.url} will not act in team 'acme' for this login: an API "
        "key, or a token that names its own organization, keeps its own "
        "team"
    )


def test_a_new_login_keeps_the_context_team_while_it_acts_in_it(teams):
    assert _login(teams, "--team", "acme").exit_code == 0
    assert _login(teams).exit_code == 0
    assert _team() == "team_acme"
    assert _login(teams, token="key").exit_code == 0
    assert _team() == "team_own"
    write_context("hosted", Context(url=teams.url, team="team_gone"))
    assert _login(teams).exit_code == 0
    assert _team() == "team_own"
    assert _login(teams).exit_code == 0
    assert _team() == "team_own"
    assert "team_gone" not in teams.asked


def test_team_wants_a_login_and_a_server_that_names_teams(teams):
    browser = runner.invoke(app, ["login", teams.url, "--team", "acme"])
    assert _refusal(browser) == (
        f"{teams.url} publishes no login to act in a team with"
    )
    teams.me = False
    none = _login(teams, "--team", "acme")
    assert _refusal(none) == f"{teams.url} names no teams to act in"


def test_context_team_lists_the_teams_and_switches_to_one(teams, monkeypatch):
    assert _login(teams).exit_code == 0
    listed = runner.invoke(app, ["context", "team"])
    assert listed.exit_code == 0, listed.output
    assert json.loads(listed.stdout) == [
        {
            "id": "team_own",
            "name": "Personal",
            "slug": "personal",
            "kind": "personal",
            "role": "owner",
            "current": True,
        },
        {
            "id": "team_acme",
            "name": "acme",
            "slug": "acme-1",
            "kind": "org",
            "role": "admin",
            "current": False,
        },
    ]
    switched = runner.invoke(app, ["context", "team", "acme-1"])
    assert json.loads(switched.stdout) == {
        "context": "hosted",
        "team": "team_acme",
    }
    assert _team() == "team_acme"
    monkeypatch.setattr(
        output_module,
        "sys",
        SimpleNamespace(stdout=SimpleNamespace(isatty=lambda: True)),
    )
    monkeypatch.setattr(
        settings_module,
        "sys",
        SimpleNamespace(stderr=SimpleNamespace(isatty=lambda: True)),
    )
    human = runner.invoke(app, ["context", "team", "Personal"])
    assert human.stdout == "Using team Personal in context hosted.\n"
    assert human.stderr == "hosted · team team_own · team set\n"
    write_context("hosted", Context(url=teams.url, team=None))
    table = runner.invoke(app, ["context", "team"])
    assert table.stdout == (
        "   NAME      SLUG      KIND      ROLE   ID\n"
        "*  Personal  personal  personal  owner  team_own\n"
        "   acme      acme-1    org       admin  team_acme\n"
    )


def test_context_team_without_a_login_or_teams_says_so(teams, monkeypatch):
    local = runner.invoke(app, ["context", "team"])
    assert (
        _refusal(local) == "context local has no login to act in a team with"
    )
    write_context("dev", Context(url="https://dev.example"))
    remote = runner.invoke(
        app, ["--context", "dev", "context", "team", "acme"]
    )
    assert _refusal(remote) == (
        "context dev has no login to act in a team with; run "
        "`mirage login https://dev.example --name dev`"
    )
    monkeypatch.setenv("MIRAGE_CONTEXT", "")
    assert _login(teams).exit_code == 0
    teams.me = False
    none = runner.invoke(app, ["context", "team"])
    assert _refusal(none) == f"{teams.url} names no teams to act in"


def test_only_the_teams_a_me_answer_lists_are_read():
    assert teams_of(None) == []
    assert teams_of({"teams": "none"}) == []
    assert teams_of(
        {"teams": [None, {"id": 1}, {"id": "team_x", "name": 7}]}
    ) == [{"id": "team_x", "name": "", "slug": "", "kind": "", "role": ""}]
    only = teams_of({"teams": [{"id": "team_x"}]})
    with pytest.raises(
        ContextError, match="no team 'y' at u; its teams: team_x"
    ):
        pick_team(only, "y", "u")
