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

from urllib.parse import urlsplit

from pydantic import (
    BaseModel,
    ConfigDict,
    Field,
    SecretStr,
    field_validator,
    model_validator,
)

from mirage.auth.http import HTTPAuth, check_headers
from mirage.auth.oauth.config import OAuthConfig
from mirage.core.api.constants import DEFAULT_TIMEOUT, LOOPBACK_HOSTS


class TimeoutConfig(BaseModel):
    timeout: float = Field(default=DEFAULT_TIMEOUT, gt=0)
    """Seconds a request may wait to connect, or between two reads of its
    answer, before it fails; a download that keeps flowing is never cut
    off."""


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
