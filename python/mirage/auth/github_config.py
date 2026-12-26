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

from pydantic import BaseModel, ConfigDict, SecretStr


class GitHubAppAuth(BaseModel):
    """A GitHub App installation that mirage mints tokens for.

    Each token lasts an hour; mirage mints the next one before the last
    expires, so a long-lived VFS or `gh` install keeps working.
    """

    model_config = ConfigDict(frozen=True, extra="forbid")

    app_id: int | str
    """The App's ID, or its client ID."""
    private_key: SecretStr
    """The App's private key, PEM, PKCS#1 as GitHub downloads it or
    PKCS#8."""
    installation_id: int
    """The installation the tokens act for."""
    repositories: list[str] | None = None
    """Repository names the tokens are narrowed to. Unset reaches every
    repository the installation does."""
    permissions: dict[str, str] | None = None
    """Permissions the tokens are narrowed to, such as
    `{"contents": "read"}`. Unset grants all the installation has."""
