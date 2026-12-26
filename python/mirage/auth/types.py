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


from dataclasses import dataclass, field
from typing import Literal, NotRequired, TypedDict

from mirage.types import JsonValue


@dataclass(frozen=True)
class ConnectionProvider:
    """The credential and public settings each consumer may use.

    A missing mount means the provider supports tools only. An empty tuple
    means a mount needs no settings besides the connection. For HTTP
    providers the first auth type is the default.
    """

    credential: str
    cli: str | None = None
    mount: tuple[str, ...] | None = None
    tool: tuple[str, ...] = ()
    endpoints: tuple[str, ...] = ()
    auth_types: tuple[str, ...] = ()


@dataclass(frozen=True)
class Connection:
    """Credentials a trusted host supplies to matching tools and mounts."""

    type: str
    fields: dict[str, JsonValue] = field(repr=False)


type _Secret = str | dict[str, str]


class _Token(TypedDict):
    type: Literal["token"]
    token: _Secret


class _ApiKey(TypedDict):
    type: Literal["api_key"]
    api_key: _Secret


class _GitHubApp(TypedDict):
    type: Literal["github_app"]
    app_id: str | int
    installation_id: int
    private_key: _Secret
    repositories: NotRequired[list[str]]
    permissions: NotRequired[dict[str, str]]


class _Bearer(TypedDict):
    type: Literal["bearer"]
    token: _Secret


class _Header(TypedDict):
    type: Literal["header"]
    name: str
    token: _Secret


class _Basic(TypedDict):
    type: Literal["basic"]
    username: str
    token: _Secret


class _OAuth2(TypedDict):
    type: Literal["oauth2"]
    client_id: str
    client_secret: NotRequired[_Secret]
    refresh_token: NotRequired[_Secret]
    token_url: NotRequired[str]
    scope: NotRequired[str]


type Auth = (
    _Token | _ApiKey | _GitHubApp | _Bearer | _Header | _Basic | _OAuth2
)
"""One per-instance SDK credential. Only secret fields take pointers."""
