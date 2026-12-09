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
    SecretStr,
    field_validator,
    model_validator,
)

from mirage.core.api.constants import HEADER_NAME, HEADER_VALUE


class OpenAPIAuth(BaseModel):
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
    def _v_fields(self) -> "OpenAPIAuth":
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


class OpenAPIConfig(BaseModel):
    """Where an API's spec is, where its requests go and how they
    authenticate.

    Args:
        spec (str): the spec's http(s) URL, or in YAML a path to it.
        base_url (str): every request goes here plus the operation's
            path; the spec's ``servers`` are never used.
        tags (list[str] | None): select the operations with any of these
            tags.
        operations (list[str] | None): select these operations, by
            operationId or command name.
        headers (dict[str, SecretStr] | None): headers every call and the
            spec fetch carry, such as a User-Agent; auth wins over one of
            the same name.
        auth (OpenAPIAuth | None): how requests authenticate; none for a
            public API.
        flags (bool): each subcommand takes one option per argument;
            false takes one JSON object instead.
        unsupported (Literal["skip", "refuse"]): what a selected
            operation that cannot become a command does: ``skip`` leaves
            it out, ``refuse`` refuses the whole spec.
    """

    model_config = ConfigDict(
        frozen=True, extra="forbid", hide_input_in_errors=True
    )

    spec: str
    base_url: str
    tags: list[str] | None = None
    operations: list[str] | None = None
    headers: dict[str, SecretStr] | None = None
    auth: OpenAPIAuth | None = None
    flags: bool = True
    unsupported: Literal["skip", "refuse"] = "skip"

    @field_validator("headers")
    @classmethod
    def _v_headers(
        cls, value: dict[str, SecretStr] | None
    ) -> dict[str, SecretStr] | None:
        for name, secret in (value or {}).items():
            if not HEADER_NAME.fullmatch(name):
                raise ValueError(f"{name!r} is not a header name")
            if not HEADER_VALUE.fullmatch(secret.get_secret_value()):
                raise ValueError(
                    f"header {name!r} holds a character no header carries"
                )
        return value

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
    def _v_plain_http(self) -> "OpenAPIConfig":
        host = urlsplit(self.base_url).hostname or ""
        local = host in ("localhost", "127.0.0.1", "::1") or host.endswith(
            ".localhost"
        )
        if (
            urlsplit(self.base_url).scheme == "http"
            and not local
            and (self.auth is not None or self.headers)
        ):
            raise ValueError(
                "auth and headers need an https base_url unless its host is "
                "local"
            )
        return self
