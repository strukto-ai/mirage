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

import asyncio
from collections.abc import Iterable

from mirage.auth.github_app import AppTokens
from mirage.core.api.base import BackendClient, SessionClient
from mirage.core.github.config import GhConfig
from mirage.core.github.constants import API_BASE, RAW_BASE
from mirage.core.github.tree_entry import TreeEntry


class GitHubClient(SessionClient):
    """One GitHub account: credential, API base and the pool its calls
    ride.

    A gh install's client, and the account a github mount holds.

    Args:
        config (GhConfig): the token or App and the API base; a gh
            install's also names its default repository and branch, and a
            github mount's may name neither credential, to read a public
            repository anonymously.
    """

    def __init__(self, config: GhConfig) -> None:
        super().__init__(config.timeout)
        self.config = config
        # An App's installation token, minted on the first call and
        # replaced before it expires; None for a fixed token.
        self.app_tokens: AppTokens | None = (
            None if config.app is None else AppTokens(config.app)
        )

    @property
    def api_base(self) -> str:
        """The REST base its calls go to: github.com's when none is set."""
        return (self.config.base_url or API_BASE).rstrip("/")

    @property
    def anonymous(self) -> bool:
        """Whether it holds neither a token nor an App, so its calls carry
        no Authorization."""
        return self.config.token is None and self.config.app is None

    @property
    def raw_base(self) -> str | None:
        """Where a file's bytes are downloaded instead of asked by blob:
        raw.githubusercontent.com for an anonymous account on github.com,
        whose blob requests would each spend the REST limit; None for an
        account with a credential, or on a GitHub Enterprise host."""
        if self.anonymous and self.api_base == API_BASE:
            return RAW_BASE
        return None

    def _peer(self, peer: BackendClient) -> "GitHubClient | None":
        """The account behind a peer (a gh install's, or a github
        mount's) on this API base; None for any other.

        Args:
            peer (BackendClient): another of the workspace's clients.
        """
        account = peer.account if isinstance(peer, GitHubRepository) else peer
        if (
            isinstance(account, GitHubClient)
            and account.api_base == self.api_base
        ):
            return account
        return None

    def join(self, peers: Iterable[BackendClient]) -> None:
        """Ride the pool, and an App's tokens, of a peer account on the
        same credential and API base.

        Args:
            peers (Iterable[BackendClient]): the workspace's other clients.
        """
        for peer in peers:
            account = self._peer(peer)
            if (
                account is not None
                and account is not self
                and account.config.token == self.config.token
                and account.config.app == self.config.app
            ):
                self.share(account)
                self.app_tokens = account.app_tokens
                return

    def reaches(self, peer: BackendClient) -> bool:
        """Whether a write through this account may change what ``peer``
        reads: only a GitHub account or repository on the same API base,
        whatever token it reads with, since two tokens can reach one
        repository.

        Args:
            peer (BackendClient): another of the workspace's clients.
        """
        return self._peer(peer) is not None


class GitHubRepository(BackendClient):
    """A github mount's repository, reached through the account it holds.

    Args:
        account (GitHubClient): the account, closed with the mount.
        owner (str): the repository's owner.
        repo (str): the repository.
        ref (str | None): the pinned ref; None follows the default branch.
        default_branch (str | None): None until fetched.
        tree (dict[str, TreeEntry] | None): the recursive tree, None
            until fetched.
        truncated (bool): whether GitHub truncated that tree.
        head (str | None): the commit that tree was listed at, None until
            a listing names one.
    """

    def __init__(
        self,
        account: GitHubClient,
        owner: str,
        repo: str,
        ref: str | None = None,
        default_branch: str | None = None,
        tree: dict[str, TreeEntry] | None = None,
        truncated: bool = False,
        head: str | None = None,
    ) -> None:
        self.account = account
        self.owner = owner
        self.repo = repo
        # None until resolved: an unpinned mount follows the repository's
        # default branch, which costs a request to learn, so the ref is
        # settled on the first read that needs one (`ensure_ref`).
        self.ref: str | None = ref
        # None until hydrated: the mount is constructed without touching
        # the network, so the repo's default branch is fetched on the
        # first read that needs it (`ensure_default_branch`).
        self.default_branch: str | None = default_branch
        # Guard the two lazy fetches so concurrent first reads make one
        # request each rather than one per caller. Constructed outside a
        # running loop on purpose; asyncio.Lock has not bound to a loop
        # at construction since 3.10.
        self.tree_lock = asyncio.Lock()
        self.branch_lock = asyncio.Lock()
        # The recursive git tree, keyed repo-relative with no leading
        # slash, which is this mount's whole listing. grep's scope counter
        # and code search read it straight. Reseated by every listing, so
        # it is as fresh as the last one.
        self.tree: dict[str, TreeEntry] = tree if tree is not None else {}
        # Whether that tree is an answer or just the empty default, which
        # is not the same question as whether it holds anything: an empty
        # repository, or one holding only excluded gitlinks, hydrates to
        # {}. Reading emptiness as "not hydrated yet" made every
        # direct-tree command refetch such a repo forever, twice per call
        # once an index was wired.
        self.tree_loaded: bool = tree is not None
        self.truncated = truncated
        self.head = head
        # Bumped by forget, so a tree GitHub answered before the drop is
        # handed back to its caller but not reseated.
        self.generation = 0

    def join(self, peers: Iterable[BackendClient]) -> None:
        """Use the connection's shared pool and App token for this repository.

        Args:
            peers (Iterable[BackendClient]): the other clients on this connection.
        """
        self.account.join(peers)

    async def close(self) -> None:
        await self.account.close()

    def forget(self) -> None:
        """Drop the tree with the mount's caches, so the next listing
        fetches it again."""
        super().forget()
        self.generation += 1
        self.tree = {}
        self.tree_loaded = False
        self.truncated = False
        self.head = None
