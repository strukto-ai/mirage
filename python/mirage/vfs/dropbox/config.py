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

from pydantic import ConfigDict, SecretStr, model_validator

from mirage.core.api.config import TimeoutConfig


class DropboxConfig(TimeoutConfig):
    model_config = ConfigDict(frozen=True, extra="forbid")

    client_id: str | None = None
    """Dropbox app key; needed with `refresh_token`."""
    client_secret: SecretStr | None = None
    """Dropbox app secret; needed with `refresh_token`."""
    refresh_token: SecretStr | None = None
    """Long-lived OAuth refresh token; mirage mints short-lived access
    tokens from it."""
    access_token: SecretStr | None = None
    """Dropbox access token, used as is with no refresh; it expires after
    about four hours. It wins over the refresh token."""
    root_path: str = "/"
    """Dropbox folder the mount uses as its root, such as `/Projects`; `/`
    is the account root. `..` segments are rejected."""
    endpoint: str | None = None
    """Base URL that replaces Dropbox's OAuth, API and content hosts, such
    as a test server. Unset uses Dropbox's hosts."""

    @model_validator(mode="after")
    def _one_login(self) -> "DropboxConfig":
        if self.access_token is None and (
            not self.client_id
            or self.client_secret is None
            or self.refresh_token is None
        ):
            raise ValueError(
                "DropboxConfig needs access_token, or client_id, "
                "client_secret and refresh_token"
            )
        return self
