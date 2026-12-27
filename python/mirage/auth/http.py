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
import re
from collections.abc import Mapping
from typing import Literal

from pydantic import (
    AnyHttpUrl,
    BaseModel,
    ConfigDict,
    SecretStr,
    ValidationError,
    model_validator,
)

from mirage.core.api.constants import HEADER_NAME, HEADER_VALUE
from mirage.utils.encoding import percent_encoded


def http_endpoint(url: str) -> AnyHttpUrl | None:
    """A validated HTTP(S) endpoint without embedded credentials.

    Args:
        url (str): the unmodified endpoint from the caller.
    """
    # URL parsers silently remove raw control characters. Validate the
    # original endpoint before comparing the normalized host.
    if not url.isprintable() or " " in url:
        return None
    # Reject missing hosts, userinfo and empty ports before URL normalization.
    authority = re.match(r"https?://([^/\\?#@\s]+)(?:[/?#]|$)", url, re.I)
    if not authority or authority[1].endswith(":"):
        return None
    try:
        endpoint = AnyHttpUrl(url)
    except ValidationError:
        return None
    return endpoint if endpoint.port != 0 else None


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


def merged(*layers: Mapping[str, str]) -> dict[str, str]:
    """Header layers merged by name without regard to case, a later layer
    replacing an earlier one."""
    merged: dict[str, tuple[str, str]] = {}
    for layer in layers:
        for name, value in layer.items():
            merged[name.lower()] = (name, value)
    return dict(merged.values())


def basic_authorization(username: str, password: str) -> str:
    """The HTTP Basic Authorization value for the given credential.

    Args:
        username (str): the username or encoded OAuth client ID.
        password (str): the password or encoded OAuth client secret.
    """
    pair = base64.b64encode(f"{username}:{password}".encode()).decode()
    return f"Basic {pair}"


def auth_headers(
    headers: Mapping[str, SecretStr] | None,
    auth: HTTPAuth | None = None,
) -> dict[str, str]:
    """Configured headers with the credential taking precedence in any case.

    Args:
        headers (Mapping[str, SecretStr] | None): the headers to send.
        auth (HTTPAuth | None): the credential for an authenticated call.
    """
    result = {
        name: value.get_secret_value()
        for name, value in (headers or {}).items()
    }
    if auth is None or auth.type == "query":
        return result
    token = auth.token.get_secret_value()
    if auth.type == "header":
        return merged(result, {str(auth.name): token})
    if auth.type == "basic":
        value = basic_authorization(str(auth.username), token)
        return merged(result, {"Authorization": value})
    return merged(result, {"Authorization": f"Bearer {token}"})


def auth_query(auth: HTTPAuth | None) -> list[tuple[str, str]]:
    """The credential as percent-encoded query pairs, if it goes in the URL.

    Args:
        auth (HTTPAuth | None): the configured credential.
    """
    if auth is None or auth.type != "query":
        return []
    return [
        (
            percent_encoded(str(auth.name)),
            percent_encoded(auth.token.get_secret_value()),
        )
    ]
