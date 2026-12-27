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

import pytest

from mirage.auth.github_config import GitHubAppAuth
from mirage.core.api.base import BackendClient
from mirage.core.github.client import GitHubClient
from mirage.core.github.config import GhConfig


@pytest.mark.asyncio
async def test_only_the_original_app_scope_can_share_a_transport():
    app = GitHubAppAuth(
        app_id=7,
        private_key="key",
        installation_id=42,
        repositories=["r"],
        permissions={"contents": "read", "issues": "read"},
    )
    config = GhConfig(app=app)
    original = config.model_copy(deep=True)
    async with GitHubClient(config) as account:
        app.repositories.append("another")
        async with GitHubClient(config) as broader:
            broader.join([account])
            assert broader.transport is not account.transport
        app.repositories.pop()
        app.permissions["contents"] = "write"
        async with GitHubClient(config) as writer:
            writer.join([account])
            assert writer.transport is not account.transport
        async with GitHubClient(original) as peer:
            peer.join([account])
            assert peer.transport is account.transport


@pytest.mark.asyncio
async def test_gh_clients_share_only_with_matching_credentials_and_api_base():
    async with (
        GitHubClient(GhConfig(token="t")) as account,
        GitHubClient(
            GhConfig(token="t", base_url="https://api.github.com/")
        ) as peer,
        GitHubClient(GhConfig(token="u")) as other,
        GitHubClient(
            GhConfig(token="t", base_url="https://ghe.test/api")
        ) as enterprise,
    ):
        for client in (peer, other, enterprise):
            client.join([account])
        assert account.reaches(peer)
        assert account.reaches(other)
        assert not account.reaches(enterprise)
        assert not account.reaches(BackendClient())
        assert peer.pool is account.pool
        assert peer.transport is account.transport
        assert other.pool is not account.pool
        assert enterprise.pool is not account.pool
