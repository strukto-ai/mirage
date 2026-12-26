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
import binascii
import json
import logging
import os
import time
from dataclasses import asdict, dataclass, fields
from pathlib import Path

import httpx

from mirage.cli.constants import (
    CONTEXT_NAME,
    CONTEXTS_DIR,
    CURRENT_FILE,
    LOCAL,
    LOGINS_DIR,
)
from mirage.cli.env import ENV_CONTEXT
from mirage.server.paths import mirage_home
from mirage.types import JsonValue

LOGIN_MAX_AGE_SECONDS = 30 * 24 * 60 * 60
REFRESH_MARGIN_SECONDS = 60

logger = logging.getLogger(__name__)


class ContextError(RuntimeError):
    """A context that does not exist, or one that cannot be changed."""


class LoginError(RuntimeError):
    """The login cannot give a token: it is too old, or the issuer
    refused to refresh it."""


@dataclass
class Login:
    """What ``mirage login`` keeps, for the one server a context is.

    Args:
        url (str): the server the token is for; it goes nowhere else.
        access_token (str): the bearer token.
        logged_in_at (float): when the user signed in; the login ends
            30 days later, however often it was refreshed.
        refresh_token (str | None): swaps for a new access token; None
            for a pasted token.
        expires_at (float | None): when the access token ends, if known.
        client_id (str | None): the OAuth client that signed in.
        token_endpoint (str | None): where a refresh goes.
    """

    url: str
    access_token: str
    logged_in_at: float
    refresh_token: str | None = None
    expires_at: float | None = None
    client_id: str | None = None
    token_endpoint: str | None = None


@dataclass
class Context:
    """One server the CLI talks to, with what it remembers there.

    Args:
        url (str): the server; empty for ``local``, whose URL follows
            the daemon's port.
        team (str | None): the team the login acts for, if the server
            names one.
    """

    url: str = ""
    team: str | None = None


def _write_owner_only(path: Path, text: str) -> None:
    """Replace ``path`` whole, readable by this user only.

    Args:
        path (Path): the file.
        text (str): its new content.
    """
    path.parent.mkdir(parents=True, exist_ok=True)
    staged = path.with_name(f".{path.name}.{os.getpid()}")
    fd = os.open(staged, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w") as f:
        f.write(text)
    os.replace(staged, path)


def context_path(name: str) -> Path:
    """Where a context is kept: one file each, so changing one never
    touches another.

    Args:
        name (str): the context.

    Returns:
        Path: its file.

    Raises:
        ContextError: the name is not safe as a file name.
    """
    return mirage_home() / CONTEXTS_DIR / f"{check_name(name)}.json"


def login_path(name: str) -> Path:
    """Where a context's login is kept.

    Args:
        name (str): the context.

    Returns:
        Path: its login file.

    Raises:
        ContextError: the name is not safe as a file name.
    """
    return mirage_home() / LOGINS_DIR / f"{check_name(name)}.json"


def login_command(url: str, name: str) -> str:
    """The command that logs a context in again.

    Args:
        url (str): the context's server.
        name (str): the context.

    Returns:
        str: ``mirage login URL --name NAME``.
    """
    return f"mirage login {url} --name {name}"


def check_name(name: str) -> str:
    """A context name, refused unless it is safe as a file name.

    Args:
        name (str): the name.

    Returns:
        str: the name.

    Raises:
        ContextError: it is not lowercase letters, digits, ``.``, ``_``
            and ``-``.
    """
    if not CONTEXT_NAME.match(name):
        raise ContextError(
            f"invalid context name {name!r}: use lowercase letters, "
            "digits, '.', '_' and '-'"
        )
    return name


def read_context(name: str) -> Context | None:
    """Read a context; ``local`` is there even with no file.

    Args:
        name (str): the context.

    Returns:
        Context | None: the context, or None when there is none.
    """
    path = context_path(name)
    if not path.exists():
        return Context() if name == LOCAL else None
    try:
        raw = json.loads(path.read_text())
    except ValueError as e:
        raise ContextError(f"malformed {path}: {e}") from e
    if not isinstance(raw, dict):
        raise ContextError(f"malformed {path}: not a JSON object")
    unknown = sorted(set(raw) - {f.name for f in fields(Context)})
    if unknown:
        raise ContextError(f"malformed {path}: unknown {', '.join(unknown)}")
    return Context(**raw)


def write_context(name: str, context: Context) -> None:
    """Store a context whole, readable by this user only.

    Args:
        name (str): the context.
        context (Context): what it holds.
    """
    _write_owner_only(
        context_path(name), json.dumps(asdict(context), indent=2) + "\n"
    )


def remove_context(name: str) -> None:
    """Forget a context and its login.

    Args:
        name (str): the context.
    """
    context_path(name).unlink(missing_ok=True)
    login_path(name).unlink(missing_ok=True)


def context_names() -> list[str]:
    """Every context, ``local`` among them, sorted.

    Returns:
        list[str]: their names.
    """
    folder = mirage_home() / CONTEXTS_DIR
    found = (
        {p.stem for p in folder.glob("*.json")} if folder.exists() else set()
    )
    return sorted({n for n in found if CONTEXT_NAME.match(n)} | {LOCAL})


def read_current() -> str:
    """The saved current context, ``local`` when none is saved.

    Returns:
        str: its name.
    """
    path = mirage_home() / CURRENT_FILE
    stored = path.read_text().strip() if path.exists() else ""
    return stored or LOCAL


def write_current(name: str) -> None:
    """Make a context the current one.

    Args:
        name (str): the context.
    """
    _write_owner_only(mirage_home() / CURRENT_FILE, name + "\n")


def chosen_name() -> str:
    """The context this command asks for: ``--context`` or
    ``$MIRAGE_CONTEXT``, else the current one, else ``local``; it may
    not exist.

    Returns:
        str: its name.
    """
    return os.environ.get(ENV_CONTEXT) or read_current()


def current_name() -> str:
    """The context this command uses, as ``chosen_name`` picks it.

    Returns:
        str: its name.

    Raises:
        ContextError: there is no context by that name.
    """
    name = chosen_name()
    if read_context(name) is None:
        raise ContextError(f"no context {name!r}; run `mirage context list`")
    return name


def renew_by(login: Login) -> float:
    """When the user has to log in again.

    Args:
        login (Login): the login.

    Returns:
        float: 30 days after sign-in, or the pasted token's end if
            sooner.
    """
    ends = login.logged_in_at + LOGIN_MAX_AGE_SECONDS
    if login.refresh_token is None and login.expires_at is not None:
        return min(ends, login.expires_at)
    return ends


def current_login_path() -> Path:
    """The current context's login file."""
    return login_path(current_name())


def read_login(path: Path | None = None) -> Login | None:
    """Read the stored login.

    Args:
        path (Path | None): the login file; defaults to the current
            context's.

    Returns:
        Login | None: the login, or None when there is none.
    """
    use = path if path is not None else current_login_path()
    if not use.exists():
        return None
    return Login(**json.loads(use.read_text()))


def write_login(login: Login, path: Path | None = None) -> None:
    """Store a login, readable by this user only.

    Args:
        login (Login): the login.
        path (Path | None): the login file; defaults to the current
            context's.
    """
    use = path if path is not None else current_login_path()
    _write_owner_only(use, json.dumps(asdict(login), indent=2))


def remove_login(path: Path | None = None) -> Login | None:
    """Forget the stored login.

    Args:
        path (Path | None): the login file; defaults to the current
            context's.

    Returns:
        Login | None: the login removed, or None when there was none.
    """
    use = path if path is not None else current_login_path()
    login = read_login(use)
    use.unlink(missing_ok=True)
    return login


def token_claims(token: str) -> dict[str, JsonValue]:
    """Read a JWT's claims without checking them, to show and to time.

    Args:
        token (str): the token.

    Returns:
        dict[str, JsonValue]: its claims; empty when it is not a JWT.
    """
    parts = token.split(".")
    if len(parts) != 3:
        return {}
    try:
        payload = base64.urlsafe_b64decode(
            parts[1] + "=" * (-len(parts[1]) % 4)
        )
        claims = json.loads(payload)
    except (binascii.Error, ValueError):
        return {}
    return claims if isinstance(claims, dict) else {}


def json_body(reply: httpx.Response) -> dict[str, JsonValue]:
    """An OAuth endpoint's JSON object, or empty when it sent none.

    Args:
        reply (httpx.Response): the endpoint's reply.

    Returns:
        dict[str, JsonValue]: the object.
    """
    try:
        body = reply.json()
    except ValueError:
        logger.debug(
            "%s answered %d without JSON", reply.url, reply.status_code
        )
        return {}
    return body if isinstance(body, dict) else {}


def issued_tokens(body: dict[str, JsonValue]) -> tuple[str, str | None]:
    access = body.get("access_token")
    if not isinstance(access, str) or not access.strip():
        raise LoginError("the issuer did not return a valid access token")
    refresh = body.get("refresh_token")
    return access, refresh if isinstance(
        refresh, str
    ) and refresh.strip() else None


def ends_at(body: dict[str, JsonValue], now: float) -> float | None:
    """When a token endpoint's access token ends.

    Args:
        body (dict[str, JsonValue]): the endpoint's answer.
        now (float): when it was asked.

    Returns:
        float | None: the end, or None when it gave no ``expires_in``.
    """
    expires_in = body.get("expires_in")
    if isinstance(expires_in, (int, float)) and expires_in > 0:
        return now + expires_in
    return None


def fresh_token(login: Login, path: Path | None = None) -> str:
    """The login's access token, refreshed first when it is about to end.

    Args:
        login (Login): the login; updated in place on a refresh.
        path (Path | None): the login file a refresh is stored in;
            defaults to the current context's.

    Returns:
        str: a token to send.

    Raises:
        LoginError: the login is over 30 days old, its token ended with
            nothing to refresh it, or the issuer refused the refresh.
    """
    use = path if path is not None else current_login_path()
    again = f"run `{login_command(login.url, use.stem)}` to log in again"
    now = time.time()
    if now >= login.logged_in_at + LOGIN_MAX_AGE_SECONDS:
        raise LoginError(f"the login is 30 days old; {again}")
    if login.expires_at is None or now < (
        login.expires_at - REFRESH_MARGIN_SECONDS
    ):
        return login.access_token
    if (
        login.refresh_token is None
        or login.token_endpoint is None
        or login.client_id is None
    ):
        raise LoginError(f"the token has expired; {again}")
    try:
        reply = httpx.post(
            login.token_endpoint,
            data={
                "grant_type": "refresh_token",
                "refresh_token": login.refresh_token,
                "client_id": login.client_id,
            },
            timeout=30,
        )
    except httpx.RequestError as e:
        raise LoginError(f"could not reach the issuer: {e}") from e
    body = json_body(reply)
    if reply.status_code != 200:
        raise LoginError(
            f"the issuer refused to refresh the login "
            f"({body.get('error', reply.status_code)}); {again}"
        )
    access, refresh = issued_tokens(body)
    login.access_token = access
    if refresh is not None:
        login.refresh_token = refresh
    login.expires_at = ends_at(body, now)
    write_login(login, use)
    return login.access_token
