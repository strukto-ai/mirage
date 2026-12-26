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

import re

from pydantic import (
    AnyHttpUrl,
    BaseModel,
    ConfigDict,
    SecretStr,
    ValidationError,
    model_validator,
)

from mirage.core.api.constants import LOOPBACK_HOSTS


def carries_credentials(url: str) -> bool:
    """Whether a token endpoint may be sent a client secret or a refresh
    token: over https, or over http to this machine only.

    Args:
        url (str): the endpoint.
    """
    # Reject missing hosts, userinfo and empty ports before URL normalization.
    authority = re.match(r"https?://([^/\\?#@\s]+)(?:[/?#]|$)", url, re.I)
    if not authority or authority[1].endswith(":"):
        return False
    try:
        endpoint = AnyHttpUrl(url)
    except ValidationError:
        return False
    host = (endpoint.host or "").strip("[]")
    return endpoint.port != 0 and (
        endpoint.scheme == "https" or host in LOOPBACK_HOSTS
    )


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
        for value in (self.client_secret, self.refresh_token):
            if value is not None and not value.get_secret_value().strip():
                raise ValueError("oauth credentials must not be blank")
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
