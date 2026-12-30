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
import logging
import math
import re
from collections.abc import Callable
from urllib.parse import urlsplit

import aiohttp

from mirage.auth.http import basic_authorization
from mirage.auth.oauth.config import OAuthConfig, carries_credentials
from mirage.auth.oauth.refresh import TokenManager
from mirage.core.api.client import api_request
from mirage.core.api.constants import HEADER_VALUE, OAUTH_EARLY
from mirage.core.api.errors import ApiError, error_body
from mirage.core.api.types import ApiResponse
from mirage.secrets.summary import mask_values
from mirage.types import JsonValue
from mirage.utils.encoding import percent_encoded
from mirage.utils.records import string_of

logger = logging.getLogger(__name__)

# The refresh token each registration's configured one has rotated to, for
# the process's life, by client, endpoint (or resource) and that token: a
# manager made later from the same config, as an installed CLI is after the
# one that listed its tools, starts from the newest rather than from one the
# provider has already retired.
_ROTATED: dict[tuple[str, str, str], str] = {}


class OAuthGrantError(ApiError):
    """A token endpoint, or the metadata naming it, refused or answered
    with something no token can be read from."""


def described(text: str) -> str:
    """The OAuth error code a refusal carries and its description
    (RFC 6749, section 5.2), as ``: code (description)``; empty for an
    answer that carries none.

    Args:
        text (str): the refusal's body.
    """
    answer = error_body(text)
    code = string_of(answer, "error")
    if not code:
        return ""
    description = string_of(answer, "error_description")
    return f": {code} ({description})" if description else f": {code}"


def _error_of(response: aiohttp.ClientResponse, text: str) -> Exception:
    return OAuthGrantError(
        f"the token endpoint answered {response.status}{described(text)}",
        response.status,
    )


def _metadata_error_of(
    response: aiohttp.ClientResponse, text: str
) -> Exception:
    return OAuthGrantError(f"answered {response.status}", response.status)


def token_request(
    oauth: OAuthConfig, refresh_token: str | None, resource: str | None = None
) -> tuple[dict[str, str], bytes]:
    """The headers and form body of one token request: the refresh-token
    grant while a refresh token is held, else client credentials; a
    client secret goes as basic auth, a public client's id in the body.
    An MCP server's URL goes as the ``resource`` the token is for (RFC
    8707), as the MCP authorization spec asks.

    Args:
        oauth (OAuthConfig): the credentials.
        refresh_token (str | None): the refresh token held, if any.
        resource (str | None): the MCP server the token is for, if any.
    """
    pairs: list[tuple[str, str]] = (
        [("grant_type", "refresh_token"), ("refresh_token", refresh_token)]
        if refresh_token is not None
        else [("grant_type", "client_credentials")]
    )
    if oauth.scope:
        pairs.append(("scope", oauth.scope))
    if resource is not None:
        pairs.append(("resource", resource))
    headers = {
        "Content-Type": "application/x-www-form-urlencoded",
        "Accept": "application/json",
    }
    if oauth.client_secret is None:
        pairs.append(("client_id", oauth.client_id))
    else:
        secret = oauth.client_secret.get_secret_value()
        headers["Authorization"] = basic_authorization(
            percent_encoded(oauth.client_id), percent_encoded(secret)
        )
    body = "&".join(
        f"{percent_encoded(name)}={percent_encoded(value)}"
        for name, value in pairs
    )
    return headers, body.encode()


def _object_of(body: bytes, what: str) -> dict[str, JsonValue]:
    try:
        value = json.loads(body)
    except ValueError:
        raise OAuthGrantError(f"the {what} is not JSON") from None
    if not isinstance(value, dict):
        raise OAuthGrantError(f"the {what} is not a JSON object")
    return value


def token_answer(body: bytes) -> tuple[str, float, str | None]:
    """What a token endpoint answered: the access token, the seconds it
    lives (forever without ``expires_in``), and a rotated refresh token.

    Args:
        body (bytes): the answer.

    Raises:
        OAuthGrantError: the answer is not JSON or holds no access token.
    """
    answer = _object_of(body, "token answer")
    access = answer.get("access_token")
    if not isinstance(access, str) or not access:
        raise OAuthGrantError("the token answer holds no access_token")
    if not HEADER_VALUE.fullmatch(access):
        raise OAuthGrantError("the access_token cannot be sent in a header")
    expires = answer.get("expires_in")
    lives = (
        float(expires)
        if isinstance(expires, (int, float)) and not isinstance(expires, bool)
        else math.inf
    )
    rotated = answer.get("refresh_token")
    return (
        access,
        lives,
        rotated if isinstance(rotated, str) and rotated else None,
    )


def _origin_and_path(url: str) -> tuple[str, str]:
    """A URL's origin, without the credentials it may carry, and its
    path without a trailing slash; a scheme's default port is left out."""
    parts = urlsplit(url)
    host = parts.hostname or ""
    if ":" in host:
        host = f"[{host}]"
    port = parts.port
    if port is not None and port != {"http": 80, "https": 443}.get(
        parts.scheme
    ):
        host = f"{host}:{port}"
    return f"{parts.scheme}://{host}", parts.path.rstrip("/")


def resource_metadata_urls(url: str) -> list[str]:
    """Where a protected resource's metadata may live (RFC 9728), in the
    order MCP clients try them: ``/.well-known/oauth-protected-resource``
    with the resource's path after it, then at the origin alone.

    Args:
        url (str): the resource, an MCP server's endpoint.
    """
    origin, path = _origin_and_path(url)
    root = f"{origin}/.well-known/oauth-protected-resource"
    return [f"{root}{path}", root] if path else [root]


def server_metadata_urls(issuer: str) -> list[str]:
    """Where an authorization server's metadata may live, in the order
    MCP clients try them: OAuth metadata (RFC 8414), then OpenID Connect
    discovery, each with the issuer's path after the well-known name,
    then OpenID Connect's own form, the path before it.

    Args:
        issuer (str): the authorization server's issuer URL.
    """
    origin, path = _origin_and_path(issuer)
    server = f"{origin}/.well-known/oauth-authorization-server"
    provider = f"{origin}/.well-known/openid-configuration"
    if not path:
        return [server, provider]
    return [
        f"{server}{path}",
        f"{provider}{path}",
        f"{origin}{path}/.well-known/openid-configuration",
    ]


def issuer_of(body: bytes) -> str:
    """The first authorization server a protected resource names.

    Args:
        body (bytes): the protected-resource metadata.

    Raises:
        OAuthGrantError: it names none.
    """
    servers = _object_of(body, "resource metadata").get(
        "authorization_servers"
    )
    first = servers[0] if isinstance(servers, list) and servers else None
    if not isinstance(first, str) or not first:
        raise OAuthGrantError("the resource names no authorization server")
    return first


def token_endpoint_of(body: bytes, issuer: str | None = None) -> str:
    """The token endpoint an authorization server's metadata names; with
    ``issuer``, only from metadata that names that issuer, as RFC 8414
    asks, a trailing slash aside: Google's resource metadata names
    ``https://accounts.google.com/``, its own the issuer without it.

    Args:
        body (bytes): the authorization server metadata.
        issuer (str | None): the issuer the resource named.

    Raises:
        OAuthGrantError: it names no endpoint, or another issuer.
    """
    document = _object_of(body, "server metadata")
    named = document.get("issuer")
    if issuer is not None and (
        not isinstance(named, str) or named.rstrip("/") != issuer.rstrip("/")
    ):
        raise OAuthGrantError(
            f"the authorization server metadata does not name issuer {issuer}"
        )
    endpoint = document.get("token_endpoint")
    if not isinstance(endpoint, str) or not endpoint:
        raise OAuthGrantError(
            "the authorization server names no token endpoint"
        )
    return endpoint


class GrantTokenManager(TokenManager):
    """Access tokens from an OAuth 2 grant: client credentials, or a
    refresh token while one is held, at the configured token endpoint or
    the one ``resource``'s metadata names (RFC 9728, then RFC 8414). A
    rotated refresh token replaces the configured one for the process's
    life, in every manager made from that config, read again before each
    refresh so a manager picks up a rotation another one made.

    Args:
        oauth (OAuthConfig): the credentials.
        resource (str | None): the protected resource whose metadata
            names the token endpoint when ``oauth`` gives none.
        timeout (float): seconds a token request may wait.
    """

    def __init__(
        self,
        oauth: OAuthConfig,
        resource: str | None = None,
        timeout: float = 30.0,
    ) -> None:
        super().__init__(OAUTH_EARLY, timeout=timeout)
        self.oauth = oauth
        self.resource = resource
        self.token_url = oauth.token_url
        secret = oauth.refresh_token
        configured = None if secret is None else secret.get_secret_value()
        self.rotation = (
            None
            if configured is None
            else (
                oauth.client_id,
                oauth.token_url or resource or "",
                configured,
            )
        )
        self.refresh_token = (
            None
            if self.rotation is None
            else _ROTATED.get(self.rotation, configured)
        )

    async def bearer(self) -> tuple[str, int]:
        """The Authorization value and the generation a 401 can expire."""
        return f"Bearer {await self.get_token()}", self._generation

    async def _first(
        self, urls: list[str], read: Callable[[bytes], str], what: str
    ) -> str:
        """What ``read`` finds in the first of ``urls`` that answers with
        it; a URL that refuses, answers without it, redirects or is not
        https (or http on this machine) passes to the next, since its
        answer decides where the credentials go.

        Args:
            urls (list[str]): where the metadata may live, in order.
            read (Callable[[bytes], str]): reads the value from a body.
            what (str): the metadata, for the error.

        Raises:
            OAuthGrantError: no URL answers with the value.
        """
        for url in urls:
            try:
                if not carries_credentials(url):
                    raise OAuthGrantError(f"{url} is not https")
                answer: ApiResponse = await api_request(
                    "GET",
                    url,
                    error_of=_metadata_error_of,
                    headers={"Accept": "application/json"},
                    read="bytes_response",
                    session=self.pool,
                    allow_redirects=False,
                )
                if 300 <= answer.status < 400:
                    raise OAuthGrantError(
                        f"{url} answered {answer.status}: redirect not followed",
                        answer.status,
                    )
                return read(bytes(answer.data))
            except OAuthGrantError as error:
                logger.debug("no %s at %s: %s", what, url, error)
        raise OAuthGrantError(f"no {what} at {' or '.join(urls)}")

    async def endpoint(self) -> str:
        """The token endpoint: the configured one, else the one the
        resource's metadata names, found once.

        Raises:
            OAuthGrantError: neither is known, or no metadata names it.
        """
        if self.token_url is None:
            if self.resource is None:
                raise OAuthGrantError("oauth needs a token_url")
            issuer = await self._first(
                resource_metadata_urls(self.resource),
                issuer_of,
                "resource metadata",
            )
            found = await self._first(
                server_metadata_urls(issuer),
                lambda body: token_endpoint_of(body, issuer),
                "authorization server metadata",
            )
            if not carries_credentials(found):
                raise OAuthGrantError(
                    f"the token endpoint {found} is not https; "
                    "no credentials go to it"
                )
            self.token_url = found
        return self.token_url

    def _secrets(self, authorization: str) -> list[str]:
        """Credentials as held and as sent in the header and form.

        Args:
            authorization (str): the token request's Authorization value.
        """
        held = [self.refresh_token or "", authorization.removeprefix("Basic ")]
        for secret in (self.oauth.client_secret, self.oauth.refresh_token):
            if secret is not None:
                held.append(secret.get_secret_value())
        return [
            form
            for text in held
            for form in (
                text,
                percent_encoded(text),
                re.sub(
                    r"%[0-9A-F]{2}",
                    lambda m: m.group().lower(),
                    percent_encoded(text),
                ),
            )
        ]

    async def refresh_pair(self) -> tuple[str, float]:
        """A new access token and its life, from the newest refresh token
        any manager of this registration holds; a refusal of a token that
        another manager rotated meanwhile is tried once more with the
        replacement.

        Raises:
            OAuthGrantError: the endpoint refused the grant, redirected,
                or answered without a token.
        """
        url = await self.endpoint()
        if self.rotation is not None:
            self.refresh_token = _ROTATED.get(
                self.rotation, self.refresh_token
            )
        sent = self.refresh_token
        try:
            return await self._exchange(url)
        except OAuthGrantError:
            newer = (
                None if self.rotation is None else _ROTATED.get(self.rotation)
            )
            if newer is None or newer == sent:
                raise
            self.refresh_token = newer
            return await self._exchange(url)

    async def _exchange(self, url: str) -> tuple[str, float]:
        """One token request with the refresh token held. A redirect is
        refused, not followed: a 307 or 308 would send the body, and the
        refresh token in it, to wherever it points.

        Args:
            url (str): the token endpoint.
        """
        headers, body = token_request(
            self.oauth, self.refresh_token, self.resource
        )
        try:
            answer: ApiResponse = await api_request(
                "POST",
                url,
                error_of=_error_of,
                headers=headers,
                data=body,
                read="bytes_response",
                session=self.pool,
                allow_redirects=False,
            )
        except OAuthGrantError as error:
            secrets = self._secrets(headers.get("Authorization", ""))
            raise OAuthGrantError(
                mask_values(str(error), secrets), error.status
            ) from None
        if 300 <= answer.status < 400:
            raise OAuthGrantError(
                f"the token endpoint answered {answer.status}: "
                "redirect not followed",
                answer.status,
            )
        access, lives, rotated = token_answer(bytes(answer.data))
        if rotated is not None:
            self.refresh_token = rotated
            if self.rotation is not None:
                _ROTATED[self.rotation] = rotated
        return access, lives
