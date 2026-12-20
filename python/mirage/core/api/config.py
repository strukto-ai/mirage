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

from typing import Literal
from urllib.parse import urlsplit

from pydantic import (
    BaseModel,
    ConfigDict,
    Field,
    SecretStr,
    field_validator,
    model_validator,
)

from mirage.core.api.constants import (
    DEFAULT_TIMEOUT,
    HEADER_NAME,
    HEADER_VALUE,
    LOOPBACK_HOSTS,
)


def carries_credentials(url: str) -> bool:
    """Whether a token endpoint may be sent a client secret or a refresh
    token: over https, or over http to this machine only.

    Args:
        url (str): the endpoint.
    """
    parts = urlsplit(url)
    return parts.scheme == "https" or (
        parts.scheme == "http" and parts.hostname in LOOPBACK_HOSTS
    )


def check_headers(
    value: dict[str, SecretStr] | None,
) -> dict[str, SecretStr] | None:
    """Headers a config sends on every request, each a valid name and value.

    Args:
        value (dict[str, SecretStr] | None): the headers, by name.

    Raises:
        ValueError: a name or a value no header can carry.
    """
    for name, secret in (value or {}).items():
        if not HEADER_NAME.fullmatch(name):
            raise ValueError(f"{name!r} is not a header name")
        if not HEADER_VALUE.fullmatch(secret.get_secret_value()):
            raise ValueError(
                f"header {name!r} holds a character no header carries"
            )
    return value


class OAuthConfig(BaseModel):
    """OAuth 2 credentials Mirage trades for an access token, which every
    request then carries as ``Authorization: Bearer``; Mirage renews it
    before it expires, and once more when the server answers 401. With a
    ``refresh_token`` it uses the refresh-token grant, else the
    client-credentials grant. No browser takes part.

    Args:
        client_id (str): the client's id.
        client_secret (SecretStr | None): the client's secret, sent as
            basic auth; none for a public client with a refresh token.
        refresh_token (SecretStr | None): a refresh token issued to the
            client; a rotated one replaces it for the process's life.
        token_url (str | None): the token endpoint; an MCP server's is
            discovered from its protected-resource metadata when unset.
        scope (str | None): the scopes asked for, space-separated.
    """

    model_config = ConfigDict(
        frozen=True, extra="forbid", hide_input_in_errors=True
    )

    client_id: str
    client_secret: SecretStr | None = None
    refresh_token: SecretStr | None = None
    token_url: str | None = None
    scope: str | None = None

    @model_validator(mode="after")
    def _v_grant(self) -> "OAuthConfig":
        if self.client_secret is None and self.refresh_token is None:
            raise ValueError(
                "oauth needs a client_secret, a refresh_token, or both"
            )
        if self.token_url is not None and not carries_credentials(
            self.token_url
        ):
            raise ValueError(
                "token_url must be an https URL, or http on this machine"
            )
        return self


class TimeoutConfig(BaseModel):
    timeout: float = Field(default=DEFAULT_TIMEOUT, gt=0)
    """Seconds a request may wait to connect, or between two reads of its
    answer, before it fails; a download that keeps flowing is never cut
    off."""


class HTTPAuth(BaseModel):
    """How a request authenticates, as one flat block.

    Args:
        type (Literal["bearer", "header", "query", "basic"]): ``bearer``
            sends ``Authorization: Bearer <token>``; ``header`` sends
            ``<name>: <token>``; ``query`` adds ``<name>=<token>`` to the
            query; ``basic`` sends ``<username>:<token>`` as basic auth.
        token (SecretStr): the credential.
        name (str | None): the header or query param; only ``header``
            and ``query`` take one.
        username (str | None): only ``basic`` takes one.
    """

    model_config = ConfigDict(
        frozen=True, extra="forbid", hide_input_in_errors=True
    )

    type: Literal["bearer", "header", "query", "basic"]
    token: SecretStr
    name: str | None = None
    username: str | None = None

    @model_validator(mode="after")
    def _v_fields(self) -> "HTTPAuth":
        named = self.type in ("header", "query")
        if named != (self.name is not None):
            raise ValueError(
                f"{self.type} auth needs a name"
                if named
                else f"{self.type} auth takes no name"
            )
        if (self.type == "basic") != (self.username is not None):
            raise ValueError(
                "basic auth needs a username"
                if self.type == "basic"
                else f"{self.type} auth takes no username"
            )
        if self.type in ("bearer", "header") and not HEADER_VALUE.fullmatch(
            self.token.get_secret_value()
        ):
            raise ValueError("the token holds a character no header carries")
        if self.username is not None and ":" in self.username:
            raise ValueError("a basic auth username cannot hold ':'")
        if self.type == "header" and not HEADER_NAME.fullmatch(str(self.name)):
            raise ValueError(f"{self.name!r} is not a header name")
        return self


class HTTPConfig(BaseModel):
    """The fixed endpoint and credentials of an HTTP API.

    Args:
        base_url (str): the endpoint with no query, fragment or credentials.
        headers (dict[str, SecretStr] | None): headers carried on each call.
        auth (HTTPAuth | None): credentials that take precedence over headers.
        oauth (OAuthConfig | None): OAuth 2 grant, exclusive with auth.
    """

    model_config = ConfigDict(
        frozen=True, extra="forbid", hide_input_in_errors=True
    )

    base_url: str
    headers: dict[str, SecretStr] | None = None
    auth: HTTPAuth | None = None
    oauth: OAuthConfig | None = None

    @field_validator("headers")
    @classmethod
    def _v_headers(
        cls, value: dict[str, SecretStr] | None
    ) -> dict[str, SecretStr] | None:
        return check_headers(value)

    @field_validator("base_url")
    @classmethod
    def _v_base_url(cls, value: str) -> str:
        parts = urlsplit(value)
        if (
            parts.scheme not in ("http", "https")
            or not parts.hostname
            or parts.query
            or parts.fragment
            or parts.username is not None
        ):
            raise ValueError(
                "base_url must be an http(s) URL with a host and no query, "
                "fragment or credentials"
            )
        return value

    @model_validator(mode="after")
    def _v_plain_http(self) -> "HTTPConfig":
        host = urlsplit(self.base_url).hostname or ""
        local = host in LOOPBACK_HOSTS or host.endswith(".localhost")
        if self.auth is not None and self.oauth is not None:
            raise ValueError("set auth or oauth, not both")
        if (
            urlsplit(self.base_url).scheme == "http"
            and not local
            and (
                self.auth is not None or self.oauth is not None or self.headers
            )
        ):
            raise ValueError(
                "auth and headers need an https base_url unless its host is "
                "local"
            )
        return self
