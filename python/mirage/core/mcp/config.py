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

from pydantic import (
    BaseModel,
    ConfigDict,
    SecretStr,
    field_validator,
    model_validator,
)

from mirage.core.api.config import OAuthConfig, check_headers
from mirage.core.api.constants import HEADER_NAME, HEADER_VALUE


class MCPAuth(BaseModel):
    """How a request to the server authenticates: one header.

    Args:
        type (Literal["bearer", "header", "basic"]): ``bearer`` sends
            ``Authorization: Bearer <token>``; ``header`` sends
            ``<name>: <token>``; ``basic`` sends ``<username>:<token>``
            as basic auth.
        token (SecretStr): the credential.
        name (str | None): the header ``header`` sends; refused for
            the others.
        username (str | None): only ``basic`` takes one.
    """

    model_config = ConfigDict(
        frozen=True, extra="forbid", hide_input_in_errors=True
    )

    type: Literal["bearer", "header", "basic"]
    token: SecretStr
    name: str | None = None
    username: str | None = None

    @model_validator(mode="after")
    def _v_header(self) -> "MCPAuth":
        basic = self.type == "basic"
        if not basic and not HEADER_VALUE.fullmatch(
            self.token.get_secret_value()
        ):
            raise ValueError("the token holds a character no header carries")
        if basic != (self.username is not None):
            raise ValueError(
                "basic auth needs a username"
                if basic
                else f"{self.type} auth takes no username"
            )
        if self.username is not None and ":" in self.username:
            raise ValueError("a basic auth username cannot hold ':'")
        if self.type != "header" and self.name is not None:
            raise ValueError(
                f"{self.type} auth sends Authorization; it takes no name"
            )
        if self.type == "header":
            if self.name is None:
                raise ValueError("header auth needs the header's name")
            if not HEADER_NAME.fullmatch(self.name):
                raise ValueError(f"{self.name!r} is not a header name")
        return self


class MCPConfig(BaseModel):
    """Where an MCP server is and how to authenticate to it: a URL, or a
    command a machine runs that speaks MCP on its stdin and stdout.

    Args:
        url (str | None): the server's streamable-HTTP endpoint.
        command (str | None): the program that serves MCP over stdio.
        args (list[str] | None): its arguments, each passed as one word.
        cwd (str | None): the folder on the machine it starts in; None
            for where the machine starts a command.
        env (dict[str, SecretStr] | None): its environment, over the
            machine's own ``env``.
        machine (str | None): the named machine that runs ``command``.
        headers (dict[str, SecretStr] | None): headers every request
            carries, such as a second key; auth wins over one of the same
            name.
        auth (MCPAuth | None): the header every request carries; none
            for a public server.
        oauth (OAuthConfig | None): OAuth 2 credentials traded for the
            bearer token every request carries; the token endpoint, when
            not given, is the one the server's metadata names. Exclusive
            with ``auth``.
    """

    model_config = ConfigDict(
        frozen=True, extra="forbid", hide_input_in_errors=True
    )

    url: str | None = None
    """The server's Streamable HTTP endpoint."""
    command: str | None = None
    """A program that serves MCP on its stdin and stdout, which `machine`
    runs."""
    args: list[str] | None = None
    """The command's arguments, each passed as one word."""
    cwd: str | None = None
    """The folder on the machine the command starts in; unset, it starts
    where the machine starts a command."""
    env: dict[str, SecretStr] | None = None
    """The command's environment, such as its token, over the machine's
    own `env`."""
    machine: str | None = None
    """The named machine that runs `command`, never the host."""
    headers: dict[str, SecretStr] | None = None
    """Headers every request carries, such as a second key; `auth` wins
    over one of the same name."""
    auth: MCPAuth | None = None
    """The one header that authenticates every request: `bearer` with a
    `token`, `header` with a `name` and a `token`, or `basic` with a
    `username` and a `token`."""
    oauth: OAuthConfig | None = None
    """OAuth 2 credentials traded for the bearer token every request
    carries: `client_id`, and `client_secret`, `refresh_token` or both."""

    @field_validator("headers")
    @classmethod
    def _v_headers(
        cls, value: dict[str, SecretStr] | None
    ) -> dict[str, SecretStr] | None:
        return check_headers(value)

    @model_validator(mode="after")
    def _v_one_credential(self) -> "MCPConfig":
        if (self.url is None) == (self.command is None):
            raise ValueError("set url or command, not both")
        if self.command is None:
            if (self.args, self.cwd, self.env, self.machine) != (
                None,
                None,
                None,
                None,
            ):
                raise ValueError(
                    "args, cwd, env and machine go with a command"
                )
        else:
            if not self.command.strip():
                raise ValueError("command must not be empty")
            if self.machine is None or not self.machine.strip():
                raise ValueError("a command runs on a named machine")
            if (self.headers, self.auth, self.oauth) != (None, None, None):
                raise ValueError(
                    "headers, auth and oauth go with a url, not a command"
                )
        if self.auth is not None and self.oauth is not None:
            raise ValueError("set auth or oauth, not both")
        return self


class MCPMountConfig(MCPConfig):
    """An MCP server mounted as files: the server, reached by its URL,
    and what the mount shows of it. A mount runs no command, so it takes
    no ``command``, ``args``, ``cwd``, ``env`` or ``machine``.

    Args:
        url (str): the server's streamable-HTTP endpoint.
        view (Literal["all", "skills"]): ``all`` shows ``resources/`` and
            ``skills/``; ``skills`` shows only the skills, each one's
            directory at the mount's root.
    """

    url: str
    """The server's Streamable HTTP endpoint."""
    command: None = None
    args: None = None
    cwd: None = None
    env: None = None
    machine: None = None
    view: Literal["all", "skills"] = "all"
    """What the mount shows: `all`, the `resources/` and `skills/`
    directories; `skills`, only the skills, each at the mount's root."""
