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

from collections.abc import Iterable

from mirage.core.api.base import BackendClient, SessionClient
from mirage.core.github.config import GhConfig
from mirage.core.github.constants import API_BASE
from mirage.core.github.transport import HttpGitHubTransport


class GitHubClient(SessionClient):
    """The GitHub account for a gh install.

    Args:
        config (GhConfig): credentials, API base and repository defaults.
    """

    def __init__(self, config: GhConfig) -> None:
        super().__init__(config.timeout)
        self.config = config.model_copy(deep=True)
        base_url = (config.base_url or API_BASE).rstrip("/")
        self.transport = HttpGitHubTransport(config, base_url, self.pool)

    @property
    def api_base(self) -> str:
        """The REST base its calls go to: github.com's when none is set."""
        return self.transport.base_url

    def join(self, peers: Iterable[BackendClient]) -> None:
        """Ride the pool, and an App's tokens, of a peer account on the
        same credential and API base.

        Args:
            peers (Iterable[BackendClient]): the workspace's other clients.
        """
        for account in peers:
            if (
                isinstance(account, GitHubClient)
                and account.api_base == self.api_base
                and account is not self
                and self.transport.same_credentials(account.transport)
            ):
                if self.pool is not account.pool:
                    self.pool = account.pool.share()
                self.transport = account.transport
                return

    def reaches(self, peer: BackendClient) -> bool:
        """Two accounts on the same API base may reach the same repository.

        Args:
            peer (BackendClient): another of the workspace's clients.
        """
        return (
            isinstance(peer, GitHubClient) and peer.api_base == self.api_base
        )
