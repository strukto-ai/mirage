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
import json
import re
from collections.abc import AsyncGenerator
from contextlib import aclosing
from datetime import datetime
from enum import Enum
from typing import Any, Literal, NotRequired, TypedDict, cast
from urllib.parse import quote, urlencode

import aiohttp
from pydantic import SecretStr

from mirage.auth.github_app import AppTokens, MintedToken, app_jwt
from mirage.core.api.client import (
    ApiResponse,
    SessionPool,
    api_request,
    api_stream,
    lowered_headers,
    merge_headers,
)
from mirage.core.api.errors import ApiError
from mirage.core.github.config import GhConfig
from mirage.core.github.constants import (
    API_BASE,
    API_VERSION,
    GRAPHQL_PATH,
    RAW_MEDIA_TYPE,
)
from mirage.types import JsonValue
from mirage.vfs.secrets import reveal_secret


class GitHubTreeItem(TypedDict):
    path: str
    type: Literal["commit", "blob", "tree"]
    sha: str
    size: NotRequired[int]


class _NoBody(Enum):
    TOKEN = 0


def github_headers(token: SecretStr | str | None) -> dict[str, str]:
    """The headers an API call carries, an Authorization only with a token.

    Args:
        token (SecretStr | str | None): the token, None for an anonymous
            call.
    """
    headers = {
        "Accept": "application/vnd.github+json",
        "X-GitHub-Api-Version": API_VERSION,
    }
    if token is not None:
        headers["Authorization"] = f"Bearer {reveal_secret(token)}"
    return headers


def graphql_url(base_url: str | None = None) -> str:
    """The GraphQL endpoint of the install whose REST base is ``base_url``.

    gh pairs the two by host (internal/ghinstance, GraphQLEndpoint and
    RESTPrefix): github.com serves REST at https://api.github.com/ and
    GraphQL at https://api.github.com/graphql, while a GitHub Enterprise
    Server serves REST at https://HOST/api/v3/ and GraphQL at
    https://HOST/api/graphql, which is not under the REST base.
    Octokit's own graphql client draws the same line.

    Args:
        base_url (str | None): the REST base, defaulting to github.com's.
    """
    base = (base_url or API_BASE).rstrip("/")
    if base.endswith("/api/v3"):
        return base.removesuffix("/v3") + "/graphql"
    return base + "/graphql"


class GitHubApiError(ApiError):
    """A GitHub call that answered with a status the caller cannot use.

    Args:
        message (str): what GitHub said, its own wording where it gave one.
        status (int): the HTTP status.
        body (str): the response text, preserved for CLI output.
        url (str): the final request URL, including query parameters.
        headers (dict[str, str] | None): the response's headers,
            lowercased, which `gh api -i` prints for a failing response as
            for any other.
    """

    status: int

    def __init__(
        self,
        message: str,
        status: int,
        *,
        body: str = "",
        url: str = "",
        headers: dict[str, str] | None = None,
    ) -> None:
        super().__init__(message, status)
        self.body = body
        self.url = url
        self.headers = headers or {}
        self.data = _decoded_body(body)


def _decoded_body(body: str) -> JsonValue:
    if not body:
        return None
    try:
        return cast(JsonValue, json.loads(body))
    except ValueError:
        return body


class GitHubConnectionError(Exception):
    """A GitHub call that got no response.

    The connection was refused, the host did not resolve, or the
    transport failed before any status arrived. It is not a
    ``GitHubApiError``, because there is no status to report, and it is
    never retried. The wording is gh's: a host that does not resolve
    reads "error connecting to HOST" with a pointer at GitHub's status
    page (gh's ``printError``), a refused connection reads as Go's client
    reports one, ``Get "URL": dial tcp ADDR: connect: connection
    refused``, and anything else as the transport said it.

    Args:
        message (str): the failure, as gh would print it.
    """


class HttpGitHubTransport:
    """GitHub REST and GraphQL requests share a pool and installation token.

    Args:
        config (GhConfig): the account credentials.
        base_url (str): the account’s resolved REST endpoint.
        pool (SessionPool): the owning client's keep-alive sessions.
    """

    def __init__(
        self, config: GhConfig, base_url: str, pool: SessionPool
    ) -> None:
        self.base_url = base_url
        self.pool = pool
        self._fixed_token = config.token
        self._app_tokens: AppTokens | None = (
            None
            if config.app is None
            else AppTokens(config.app.model_copy(deep=True))
        )

    @property
    def anonymous(self) -> bool:
        return self._fixed_token is None and self._app_tokens is None

    def same_credentials(self, other: "HttpGitHubTransport") -> bool:
        """Compare the credentials used to send requests and mint tokens.

        Args:
            other (HttpGitHubTransport): a peer on the same API base.
        """
        if self._fixed_token != other._fixed_token:
            return False
        if self._app_tokens is None or other._app_tokens is None:
            return self._app_tokens is other._app_tokens
        return self._app_tokens.app == other._app_tokens.app

    async def token(self) -> str | None:
        """The token the account's calls ride: its fixed one, or its App
        installation's current one, minted when there is none or it is about
        to expire; None for an anonymous account.
        """
        if self._fixed_token is not None:
            return self._fixed_token.get_secret_value()
        if self._app_tokens is None:
            return None
        return await self._app_tokens.token(self._mint)

    async def _mint(self) -> MintedToken:
        """Mint an installation token, narrowed to the App config's
        repositories and permissions when it names them.

        Returns:
            MintedToken: the token and its expiry, in epoch seconds.
        """
        assert self._app_tokens is not None
        app = self._app_tokens.app
        body: dict[str, JsonValue] = {}
        if app.repositories is not None:
            body["repositories"] = list(app.repositories)
        if app.permissions is not None:
            body["permissions"] = dict(app.permissions)
        data = await api_request(
            "POST",
            self.base_url
            + f"/app/installations/{app.installation_id}/access_tokens",
            error_of=_error_of,
            headers=github_headers(app_jwt(app)),
            json_body=body,
            session=self.pool,
        )
        expires = datetime.fromisoformat(data["expires_at"])
        return data["token"], expires.timestamp()

    async def get(
        self,
        path: str,
        params: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        data: dict[str, Any] = await api_request(
            "GET",
            self.base_url + path,
            error_of=_error_of,
            headers=github_headers(await self.token()),
            params=params,
            session=self.pool,
        )
        return data

    async def request(
        self,
        method: str,
        path: str,
        body: "JsonValue | _NoBody" = _NoBody.TOKEN,
        params: dict[str, str] | None = None,
        *,
        headers: dict[str, str] | None = None,
    ) -> "JsonValue":
        """One arbitrary API call, the shape `gh api` needs.

        A GET carries its fields in the query string and every other method in
        a JSON body, which is gh's own rule; a call with neither sends no body
        at all, so a bare DELETE stays a bare DELETE rather than an empty JSON
        object. The path is used verbatim, never format-expanded, because it
        arrives from a command line and may hold braces of its own.

        Args:
            method (str): the HTTP method.
            path (str): the endpoint path, leading slash included.
            body (JsonValue | _NoBody): the JSON body; omitted sends none, while
                an explicit None sends JSON null.
            params (dict[str, str] | None): query parameters.
            headers (dict[str, str] | None): headers to set over the defaults.

        Returns:
            JsonValue: the decoded body, None for an empty one.

        Raises:
            GitHubApiError: the call answered with a non-2xx status.
        """
        response = await self.request_with_response(
            method, path, body, params, headers=headers
        )
        return cast(JsonValue, response.data)

    async def request_with_response(
        self,
        method: str,
        path: str,
        body: "JsonValue | _NoBody" = _NoBody.TOKEN,
        params: dict[str, str] | None = None,
        *,
        headers: dict[str, str] | None = None,
    ) -> ApiResponse:
        """One GitHub call retaining status and headers for CLI pagination."""
        raw = await self.request_raw(
            method, path, body, params, headers=headers
        )
        return ApiResponse(
            _decoded(raw.data, raw.headers.get("content-type", "")),
            raw.status,
            raw.headers,
        )

    async def request_raw(
        self,
        method: str,
        path: str,
        body: "JsonValue | bytes | _NoBody" = _NoBody.TOKEN,
        params: dict[str, str] | None = None,
        *,
        headers: dict[str, str] | None = None,
    ) -> ApiResponse:
        """One GitHub call and its body as bytes, for a caller that reads the
        body by its own rules.

        Args:
            method (str): the HTTP method.
            path (str): the endpoint path.
            body (JsonValue | bytes | _NoBody): the JSON body, or bytes sent as
                they are; omitted sends none.
            params (dict[str, str] | None): query parameters.
            headers (dict[str, str] | None): headers to set over the defaults.
        """
        url = (
            graphql_url(self.base_url)
            if path == GRAPHQL_PATH
            else self.base_url + path
        )
        # A caller's own Authorization wins, as gh adds its token only to a
        # request without one, so no token is minted for it.
        own = any(key.lower() == "authorization" for key in headers or {})
        merged = merge_headers(
            github_headers(None if own else await self.token()), headers
        )
        data = body if isinstance(body, bytes) else None
        present = body is not _NoBody.TOKEN and data is None
        try:
            raw: ApiResponse = await api_request(
                method.upper(),
                url,
                error_of=_error_of,
                headers=merged,
                params=params,
                json_body=None if not present else cast(JsonValue, body),
                json_body_present=present,
                data=data,
                read="bytes_response",
                session=self.pool,
            )
        except aiohttp.ClientConnectionError as exc:
            raise _connection_error(exc, method, url, params) from exc
        return raw


def _connection_error(
    exc: aiohttp.ClientConnectionError,
    method: str,
    url: str,
    params: dict[str, str] | None,
) -> GitHubConnectionError:
    if isinstance(exc, aiohttp.ClientConnectorDNSError):
        return GitHubConnectionError(
            f"error connecting to {exc.host}\n"
            "check your internet connection or https://githubstatus.com"
        )
    if isinstance(exc, aiohttp.ClientConnectorError) and isinstance(
        exc.os_error, ConnectionRefusedError
    ):
        target = (
            f"{url}{'&' if '?' in url else '?'}{urlencode(params)}"
            if params
            else url
        )
        host = f"[{exc.host}]" if ":" in exc.host else exc.host
        return GitHubConnectionError(
            f'{method.capitalize()} "{target}": dial tcp {host}:{exc.port}: '
            "connect: connection refused"
        )
    return GitHubConnectionError(str(exc))


async def upload_attachment(
    transport: HttpGitHubTransport,
    name: str,
    content_type: str,
    repository_id: str,
    data: bytes,
) -> str:
    """Upload one PR artifact attachment to GitHub's fixed upload endpoint.

    Args:
        transport (HttpGitHubTransport): the install that owns the credential.
        name (str): the attachment's basename.
        content_type (str): the media type of the file.
        repository_id (str): the base repository's numeric ID.
        data (bytes): the contents of the file.
    """
    if transport.base_url != API_BASE:
        raise GitHubApiError(
            "attaching files is not supported on GitHub Enterprise Server", 0
        )
    try:
        token = await transport.token()
        if not token:
            raise GitHubApiError("attaching files requires authentication", 0)
        response: ApiResponse = await api_request(
            "POST",
            "https://uploads.github.com/user-attachments/assets",
            headers={
                "Accept": "application/vnd.github+json",
                "Authorization": f"Bearer {token}",
                "Content-Type": "application/octet-stream",
            },
            params={
                "name": name,
                "content_type": content_type,
                "repository_id": repository_id,
            },
            data=data,
            read="response",
            error_of=_error_of,
            session=transport.pool,
            allow_redirects=False,
        )
    except (aiohttp.ClientError, TimeoutError):
        raise GitHubConnectionError(
            "error connecting to uploads.github.com"
        ) from None
    if not 200 <= response.status < 300:
        raise GitHubApiError("redirect not followed", 0)
    body = response.data
    url = body.get("url") if isinstance(body, dict) else None
    if not isinstance(url, str) or not re.fullmatch(
        r"https://github\.com/user-attachments/assets/[a-fA-F0-9-]+", url
    ):
        raise GitHubApiError("the server returned no valid asset URL", 0)
    return url


def _decoded(body: bytes, content_type: str) -> "JsonValue | bytes":
    """A body as the caller reads it, decided by its type as Octokit does.

    JSON is decoded (and read as text when it does not parse), no type, a
    text type or a UTF-8 charset reads as text, and anything else, such as
    a run's log archive, stays bytes. An empty body is None.

    Args:
        body (bytes): the body as it arrived.
        content_type (str): the response's Content-Type, empty if none.
    """
    if not body:
        return None
    mime, _, rest = content_type.partition(";")
    mime = mime.strip().lower()
    charset = next(
        (
            part.split("=", 1)[1].strip().strip('"').lower()
            for part in rest.split(";")
            if part.strip().lower().startswith("charset=")
        ),
        "",
    )
    if not mime:
        return body.decode("utf-8", errors="replace")
    if mime in ("application/json", "application/scim+json"):
        text = body.decode("utf-8", errors="replace")
        try:
            return cast(JsonValue, json.loads(text))
        except ValueError:
            return text
    if mime.startswith("text/") or charset == "utf-8":
        return body.decode("utf-8", errors="replace")
    return body


def _error_of(resp: aiohttp.ClientResponse, text: str) -> Exception:
    return GitHubApiError(
        _api_message(text, resp.reason),
        resp.status,
        body=text,
        url=str(resp.url),
        headers=lowered_headers(resp.headers),
    )


def _api_message(text: str, reason: str | None) -> str:
    """GitHub's own wording for a failure, or the status reason.

    Args:
        text (str): the response body.
        reason (str | None): the HTTP reason phrase.

    Returns:
        str: the message to report.
    """
    payload = _decoded_body(text)
    if isinstance(payload, dict):
        message = payload.get("message")
        if isinstance(message, str):
            return message
    return reason or text


def blob_path(owner: str, repo: str, sha: str) -> str:
    """The blob endpoint for ``sha`` in ``owner/repo``.

    Args:
        owner (str): the repository's owner.
        repo (str): the repository.
        sha (str): the blob's sha.
    """
    return f"/repos/{owner}/{repo}/git/blobs/{sha}"


async def fetch_blob(
    transport: HttpGitHubTransport, owner: str, repo: str, sha: str
) -> bytes:
    data = await transport.get(blob_path(owner, repo, sha))
    return base64.b64decode(data["content"])


def raw_url(base: str, owner: str, repo: str, commit: str, path: str) -> str:
    """The download URL of ``path`` at ``commit``, each segment of the path
    percent-encoded as JavaScript's ``encodeURIComponent`` encodes it.

    Args:
        base (str): the raw host, such as ``RAW_BASE``.
        owner (str): the repository's owner.
        repo (str): the repository.
        commit (str): the commit sha the file is read at.
        path (str): the file, repo-relative.
    """
    encoded = quote(path, safe="/!*'()")
    return f"{base}/{owner}/{repo}/{commit}/{encoded}"


async def stream_raw(
    transport: HttpGitHubTransport, url: str
) -> AsyncGenerator[bytes, None]:
    """A file's bytes from its download URL as they arrive, asked with no
    credential and no API header, as a page asks it.

    Args:
        transport (HttpGitHubTransport): the account whose pool the download
            rides.
        url (str): the download URL, from :func:`raw_url`.
    """
    async with aclosing(
        api_stream(url, error_of=_error_of, session=transport.pool)
    ) as source:
        async for chunk in source:
            yield chunk


async def stream_blob(
    transport: HttpGitHubTransport, owner: str, repo: str, sha: str
) -> AsyncGenerator[bytes, None]:
    """A blob's bytes as they download, in GitHub's raw media type.

    Args:
        transport (HttpGitHubTransport): the credential, API base and pool.
        owner (str): the repository's owner.
        repo (str): the repository.
        sha (str): the blob's sha.
    """
    token = await transport.token()
    async with aclosing(
        api_stream(
            transport.base_url + blob_path(owner, repo, sha),
            error_of=_error_of,
            headers={**github_headers(token), "Accept": RAW_MEDIA_TYPE},
            session=transport.pool,
        )
    ) as source:
        async for chunk in source:
            yield chunk
