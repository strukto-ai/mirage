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
import html
import logging
import secrets
import sys
import threading
import time
import webbrowser
from dataclasses import dataclass, replace
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any, TypedDict
from urllib.parse import parse_qs, urlsplit

import httpx
import typer

from mirage.cli.constants import HOSTED, HOSTED_URL, LOCAL, TEAM_HEADER
from mirage.cli.credentials import (
    Context,
    ContextError,
    Login,
    LoginError,
    check_name,
    chosen_name,
    context_names,
    current_name,
    ends_at,
    fresh_token,
    json_body,
    login_command,
    login_path,
    read_context,
    read_current,
    read_login,
    remove_context,
    remove_login,
    renew_by,
    token_claims,
    write_context,
    write_current,
    write_login,
)
from mirage.cli.output import emit, fail, format_table
from mirage.cli.settings import (
    default_local_url,
    header,
    is_local_url,
    load_daemon_settings,
    local_url,
)
from mirage.server.auth.config import (
    AUTHORIZATION_SERVER_PATH,
    PROTECTED_RESOURCE_PATH,
)
from mirage.server.daemon_config import read_daemon_table
from mirage.server.paths import mirage_home
from mirage.types import JsonValue

CALLBACK_PATH = "/callback"
CALLBACK_TIMEOUT_SECONDS = 300
SCOPE = "profile email offline_access"

context_app = typer.Typer(
    no_args_is_help=True,
    help="The servers the CLI talks to: list, switch, forget.",
)

logger = logging.getLogger(__name__)


def no_login(url: str) -> str:
    return (
        f"{url} publishes no login: a local daemon needs none, and a "
        "server with a shared token takes `mirage login --token`"
    )


def metadata_url(issuer: str) -> str:
    """Where an issuer publishes its endpoints (RFC 8414).

    Args:
        issuer (str): the issuer.

    Returns:
        str: its authorization server metadata URL.
    """
    parts = urlsplit(issuer)
    return (
        f"{parts.scheme}://{parts.netloc}{AUTHORIZATION_SERVER_PATH}"
        f"{parts.path.rstrip('/')}"
    )


def _get_json(url: str) -> dict[str, JsonValue]:
    try:
        reply = httpx.get(url, timeout=30)
    except httpx.RequestError as e:
        raise LoginError(f"could not reach {url}: {e}") from e
    if reply.status_code != 200:
        raise LoginError(f"{url} answered {reply.status_code}")
    return json_body(reply)


def _challenge(verifier: str) -> str:
    digest = hashlib.sha256(verifier.encode()).digest()
    return base64.urlsafe_b64encode(digest).rstrip(b"=").decode()


class QuietHandler(BaseHTTPRequestHandler):
    """A request handler that writes no access log, so the code the
    browser brings back never lands on the terminal."""

    def log_message(self, format: str, *args: Any) -> None:
        return None


@dataclass
class Callback:
    """A one-time listener on 127.0.0.1 that the browser comes back to.

    Args:
        redirect (str): its URL, the OAuth redirect.
        answer (dict[str, str]): the query the browser came back with.
        done (threading.Event): set once the browser came back.
        server (ThreadingHTTPServer): the listener.
    """

    redirect: str
    answer: dict[str, str]
    done: threading.Event
    server: ThreadingHTTPServer

    def close(self) -> None:
        self.server.shutdown()
        self.server.server_close()


def listen(state: str) -> Callback:
    """Start the listener the browser comes back to.

    Args:
        state (str): the state a callback must carry; any other is
            turned away.

    Returns:
        Callback: the running listener.
    """
    answer: dict[str, str] = {}
    done = threading.Event()

    class Handler(QuietHandler):
        def do_GET(self) -> None:
            parts = urlsplit(self.path)
            query = {k: v[0] for k, v in parse_qs(parts.query).items()}
            if parts.path != CALLBACK_PATH or query.get("state") != state:
                self.send_error(404)
                return
            answer.update(query)
            done.set()
            text = (
                "Logged in to Mirage. You can close this tab."
                if "code" in query
                else f"Login failed: {query.get('error', 'no code')}."
            )
            body = f"<!doctype html><p>{html.escape(text)}</p>".encode()
            self.send_response(200)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    return Callback(
        redirect=f"http://127.0.0.1:{server.server_port}{CALLBACK_PATH}",
        answer=answer,
        done=done,
        server=server,
    )


def open_browser(url: str) -> None:
    """Open a URL in the browser: ``$BROWSER`` when set, else the
    system's. The printed URL is the way in when none opens.

    Args:
        url (str): the URL.
    """
    webbrowser.open(url)


def browser_login(url: str) -> Login | None:
    """Log in through the server's issuer in the browser.

    The server names its issuer and OAuth client; the browser signs in
    there (or is already signed in) and comes back to a one-time
    listener on 127.0.0.1 with a code, which is swapped for the tokens
    with PKCE, so no secret is kept on this machine.

    Args:
        url (str): the server.

    Returns:
        Login | None: the login, or None when the server publishes none.

    Raises:
        LoginError: the server, the issuer or the browser refused, or
            no answer came back in time.
    """
    try:
        found = httpx.get(url + PROTECTED_RESOURCE_PATH, timeout=30)
    except httpx.RequestError as e:
        if is_local_url(url):
            return None
        raise LoginError(f"could not reach {url}: {e}") from e
    if found.status_code == 404:
        return None
    resource = json_body(found)
    servers = resource.get("authorization_servers")
    client_id = resource.get("client_id")
    if not isinstance(servers, list) or not servers or not client_id:
        raise LoginError(f"{url} published no issuer to log in through")
    issuer = str(servers[0])
    meta = _get_json(metadata_url(issuer))
    if meta.get("issuer") != issuer:
        raise LoginError(f"{issuer} published another issuer's endpoints")
    verifier = secrets.token_urlsafe(48)
    state = secrets.token_urlsafe(16)
    callback = listen(state)
    try:
        authorize = httpx.URL(
            str(meta["authorization_endpoint"])
        ).copy_merge_params(
            {
                "response_type": "code",
                "client_id": str(client_id),
                "redirect_uri": callback.redirect,
                "scope": SCOPE,
                "state": state,
                "code_challenge": _challenge(verifier),
                "code_challenge_method": "S256",
            }
        )
        typer.echo(
            f"Log in to {url} in your browser. If it does not open, "
            f"go to:\n\n  {authorize}\n",
            err=True,
        )
        open_browser(str(authorize))
        if not callback.done.wait(CALLBACK_TIMEOUT_SECONDS):
            raise LoginError("the browser did not come back in time")
    finally:
        callback.close()
    answer = callback.answer
    if "code" not in answer:
        raise LoginError(
            f"the issuer refused the login: {answer.get('error', 'no code')}"
        )
    token_endpoint = str(meta["token_endpoint"])
    signed_in = time.time()
    try:
        reply = httpx.post(
            token_endpoint,
            data={
                "grant_type": "authorization_code",
                "code": answer["code"],
                "redirect_uri": callback.redirect,
                "client_id": str(client_id),
                "code_verifier": verifier,
            },
            timeout=30,
        )
    except httpx.RequestError as e:
        raise LoginError(f"could not reach the issuer: {e}") from e
    body = json_body(reply)
    if reply.status_code != 200 or "access_token" not in body:
        raise LoginError(
            f"the issuer refused the code: "
            f"{body.get('error', reply.status_code)}"
        )
    refresh = body.get("refresh_token")
    return Login(
        url=url,
        access_token=str(body["access_token"]),
        logged_in_at=signed_in,
        refresh_token=str(refresh) if refresh else None,
        expires_at=ends_at(body, signed_in),
        client_id=str(client_id),
        token_endpoint=token_endpoint,
    )


def token_login(url: str, token: str) -> Login:
    """Keep a pasted token, once the server takes it.

    Args:
        url (str): the server.
        token (str): the token.

    Returns:
        Login: the login.

    Raises:
        LoginError: the server is out of reach or did not take the
            token.
    """
    try:
        reply = httpx.get(
            f"{url}/v1/workspaces",
            headers={"Authorization": f"Bearer {token}"},
            timeout=30,
        )
    except httpx.RequestError as e:
        raise LoginError(f"could not reach {url}: {e}") from e
    if reply.status_code == 401:
        raise LoginError(f"{url} refused the token")
    if not reply.is_success:
        raise LoginError(f"{url} answered {reply.status_code}")
    exp = token_claims(token).get("exp")
    return Login(
        url=url,
        access_token=token,
        logged_in_at=time.time(),
        expires_at=float(exp) if isinstance(exp, (int, float)) else None,
    )


def context_name(url: str) -> str:
    """The context a login makes when given no ``--name``.

    Args:
        url (str): the server.

    Returns:
        str: ``strukto`` for the hosted API, ``local`` for this
            machine, else the server's host.
    """
    if url == HOSTED_URL:
        return HOSTED
    if is_local_url(url):
        return LOCAL
    return (urlsplit(url).hostname or "").lower()


class Team(TypedDict):
    """One of the teams a login can act in, as the server's ``/v1/me``
    lists it."""

    id: str
    name: str
    slug: str
    kind: str
    role: str


def me(
    url: str, token: str, team: str | None = None
) -> dict[str, JsonValue] | None:
    """The server's ``/v1/me`` for a token.

    Args:
        url (str): the server.
        token (str): the login's token.
        team (str | None): the team to ask as.

    Returns:
        dict[str, JsonValue] | None: the answer, or None when it answers
            none, as a server without teams does.
    """
    headers = {"Authorization": f"Bearer {token}"}
    if team is not None:
        headers[TEAM_HEADER] = team
    try:
        reply = httpx.get(f"{url}/v1/me", headers=headers, timeout=30)
    except httpx.RequestError as e:
        logger.debug("%s/v1/me is out of reach: %s", url, e)
        return None
    return json_body(reply) if reply.is_success else None


def text_of(value: JsonValue) -> str:
    """A field of a server's answer as text.

    Args:
        value (JsonValue): the field.

    Returns:
        str: the field, or empty when it is not a string.
    """
    return value if isinstance(value, str) else ""


def teams_of(body: dict[str, JsonValue] | None) -> list[Team]:
    """The teams a ``/v1/me`` answer lists.

    Args:
        body (dict[str, JsonValue] | None): the answer.

    Returns:
        list[Team]: its teams.
    """
    teams = body.get("teams") if body else None
    if not isinstance(teams, list):
        return []
    found: list[Team] = []
    for t in teams:
        team_id = t.get("id") if isinstance(t, dict) else None
        if isinstance(t, dict) and isinstance(team_id, str):
            found.append(
                Team(
                    id=team_id,
                    name=text_of(t.get("name")),
                    slug=text_of(t.get("slug")),
                    kind=text_of(t.get("kind")),
                    role=text_of(t.get("role")),
                )
            )
    return found


def pick_team(teams: list[Team], named: str, url: str) -> Team:
    """The one team ``named`` answers to among ``teams``.

    Args:
        teams (list[Team]): the teams.
        named (str): a team's ID, slug or name.
        url (str): the server, to name in a refusal.

    Returns:
        Team: the team.

    Raises:
        ContextError: none answers to it, or more than one.
    """
    found = [t for t in teams if named in (t["id"], t["slug"], t["name"])]
    if len(found) == 1:
        return found[0]
    if not found:
        known = ", ".join(t["slug"] or t["id"] for t in teams)
        raise ContextError(f"no team {named!r} at {url}; its teams: {known}")
    among = ", ".join(t["slug"] or t["id"] for t in found)
    raise ContextError(
        f"{named!r} names {len(found)} teams; give one of {among}"
    )


def team_of(
    url: str,
    token: str,
    named: str | None = None,
    kept: str | None = None,
) -> str | None:
    """The ID of the team a login acts in at ``url``.

    ``named``, by its ID, slug or name among the teams the server's
    ``/v1/me`` lists, else the context's ``kept`` team while the login
    still acts in it, else the login's own.

    Args:
        url (str): the server.
        token (str): the login's token.
        named (str | None): the team asked for.
        kept (str | None): the context's team before this login.

    Returns:
        str | None: the team's ID, or None when the server names no team.

    Raises:
        ContextError: a team is named on a server that names none, one it
            does not list, or one it will not act in for this token: an
            API key, or a token that names its own organization, keeps its
            own team.
    """
    body = me(url, token)
    found = body.get("team_id") if body else None
    own = found if isinstance(found, str) and found else None
    if named is None:
        if (
            kept is None
            or kept == own
            or not any(t["id"] == kept for t in teams_of(body))
        ):
            return own
        asked = me(url, token, kept)
        return kept if asked and asked.get("team_id") == kept else own
    if body is None:
        raise ContextError(f"{url} names no teams to act in")
    team = pick_team(teams_of(body), named, url)
    if team["id"] != own:
        asked = me(url, token, team["id"])
        if not asked or asked.get("team_id") != team["id"]:
            raise ContextError(
                f"{url} will not act in team {named!r} for this login: an "
                "API key, or a token that names its own organization, "
                "keeps its own team"
            )
    return team["id"]


def save_context(
    name: str, url: str, login: Login | None, named: str | None = None
) -> None:
    """Keep a context for ``url`` and make it current.

    ``local`` keeps no URL when ``url`` is the one it follows anyway. Its
    team is ``named``, else the one it had, as ``team_of`` picks it.

    Args:
        name (str): the context.
        url (str): the server.
        login (Login | None): the login, when the server has one.
        named (str | None): the team asked for.
    """
    before = read_context(name)
    kept = before.team if before else None
    team = team_of(url, login.access_token, named, kept) if login else None
    stored = url
    if name == LOCAL and url == default_local_url(
        read_daemon_table(mirage_home())
    ):
        stored = ""
    write_context(
        name,
        Context(url=stored, team=team),
    )
    write_current(name)


def login_cmd(
    url: str | None = typer.Argument(
        None, help="The server; the hosted API when left out."
    ),
    name: str | None = typer.Option(
        None,
        "--name",
        help="Name the context; by default strukto for the hosted "
        "API, local for this machine, else the server's host.",
    ),
    token: str | None = typer.Option(
        None,
        "--token",
        help="Keep this token instead of using the browser; - reads it "
        "from stdin.",
    ),
    team: str | None = typer.Option(
        None,
        "--team",
        help="Act in this team, by its name, slug or ID; by default the "
        "context's team, else the login's own.",
    ),
) -> None:
    """Log in to a server and make it the current context.

    Opens the browser on the server's sign-in, or keeps ``--token``
    (``-`` reads it from stdin, out of the shell's history). Every
    command in the context then sends the login's token to that
    server, and to no other; the login lasts 30 days.
    """
    if token == "-":
        token = sys.stdin.read().strip()
        if not token:
            fail("no token on stdin")
    target = (url or HOSTED_URL).rstrip("/")
    context = check_name(name or context_name(target))
    login = token_login(target, token) if token else browser_login(target)
    if login is None and team is not None:
        raise ContextError(
            f"{target} publishes no login to act in a team with"
        )
    save_context(context, target, login, team)
    if login is None:
        remove_login(login_path(context))
        typer.echo(no_login(target))
        return
    write_login(login, login_path(context))
    header("logged in", context)
    account = token_claims(login.access_token).get("sub")
    typer.echo(
        f"Logged in to {target}" + (f" as {account}." if account else ".")
    )


def logout_cmd() -> None:
    """Sign out of the current context; the context stays."""
    login = remove_login()
    typer.echo(f"Logged out of {login.url}." if login else "Not logged in.")


def whoami_cmd() -> None:
    """Print the current context: its server, team and user, and when
    to log in again."""
    url = load_daemon_settings().url.rstrip("/")
    name = current_name()
    context = read_context(name)
    login = read_login(login_path(name))
    if login is not None and login.url != url:
        login = None
    renew = (
        datetime.fromtimestamp(renew_by(login), timezone.utc).strftime(
            "%Y-%m-%d"
        )
        if login
        else None
    )
    emit(
        {
            "context": name,
            "url": url,
            "team": context.team if context else None,
            "user": token_claims(login.access_token).get("sub")
            if login
            else None,
            "renew_by": renew,
        },
        human=lambda row: "\n".join(
            f"{k}: {'-' if v is None else v}" for k, v in row.items()
        ),
    )


@context_app.command("list")
def list_cmd() -> None:
    """List the contexts; the current one is marked."""
    current = chosen_name()
    table = read_daemon_table(mirage_home())
    rows = []
    for name in context_names():
        entry = read_context(name) or Context()
        rows.append(
            {
                "name": name,
                "url": entry.url or local_url(table),
                "team": entry.team,
                "current": name == current,
            }
        )
    emit(
        rows,
        human=lambda items: format_table(
            ["", "NAME", "URL", "TEAM"],
            [
                [
                    "*" if r["current"] else "",
                    r["name"],
                    r["url"],
                    r["team"] or "",
                ]
                for r in items
            ],
        ),
    )


@context_app.command("use")
def use_cmd(name: str = typer.Argument(..., help="Context name.")) -> None:
    """Make a context the current one."""
    if read_context(name) is None:
        raise ContextError(f"no context {name!r}; run `mirage context list`")
    write_current(name)
    header("now current", name)
    emit({"current": name}, human=lambda d: f"Using context {name}.")


@context_app.command("team")
def team_cmd(
    named: str | None = typer.Argument(
        None, help="The team's name, slug or ID."
    ),
) -> None:
    """List the teams the current context's login can act in, or act in
    one."""
    settings = load_daemon_settings()
    name, url, login = settings.context, settings.url, settings.login
    if login is None:
        hint = (
            "" if is_local_url(url) else f"; run `{login_command(url, name)}`"
        )
        raise ContextError(
            f"context {name} has no login to act in a team with{hint}"
        )
    token = fresh_token(login, login_path(name))
    context = read_context(name) or Context()
    if named is not None:
        team = team_of(url, token, named)
        write_context(name, replace(context, team=team))
        header("team set", name)
        emit(
            {"context": name, "team": team},
            human=lambda d: f"Using team {named} in context {name}.",
        )
        return
    body = me(url, token)
    if body is None:
        raise ContextError(f"{url} names no teams to act in")
    current = context.team or body.get("team_id")
    emit(
        [{**t, "current": t["id"] == current} for t in teams_of(body)],
        human=lambda rows: format_table(
            ["", "NAME", "SLUG", "KIND", "ROLE", "ID"],
            [
                [
                    "*" if r["current"] else "",
                    r["name"],
                    r["slug"],
                    r["kind"],
                    r["role"],
                    r["id"],
                ]
                for r in rows
            ],
        ),
    )


@context_app.command("delete")
def delete_cmd(
    name: str = typer.Argument(..., help="Context name."),
) -> None:
    """Forget a context and its login; ``local`` stays."""
    if name == LOCAL:
        raise ContextError("the local context cannot be deleted")
    if read_context(name) is None:
        raise ContextError(f"no context {name!r}; run `mirage context list`")
    if read_current() == name:
        write_current(LOCAL)
    remove_context(name)
    emit({"deleted": name}, human=lambda d: f"Deleted context {name}.")
