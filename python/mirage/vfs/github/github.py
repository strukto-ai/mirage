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

from typing import Any

from mirage.auth.input import validate_resolved_auth, vfs_input
from mirage.auth.types import Auth
from mirage.cache.index import NULL_INDEX, IndexCacheStore
from mirage.core.github.client import GitHubClient, GitHubRepository
from mirage.core.github.config import GhConfig, GitHubConfig
from mirage.core.github.constants import COMMIT_SHA, WALK_LIMIT
from mirage.core.github.fs.read import batch_read as _batch_read
from mirage.core.github.fs.read import read_stream as _read_stream
from mirage.core.github.fs.readdir import read_tree as _read_tree
from mirage.core.github.fs.readdir import readdir as _readdir
from mirage.core.github.fs.stat import stat as _stat
from mirage.core.github.search import files_containing as _files_containing
from mirage.core.github.tree_entry import TreeEntry
from mirage.io.types import ByteSource
from mirage.types import (
    DirListing,
    FileStat,
    ListingVersion,
    PathSpec,
    VFSName,
)
from mirage.vfs.base import VFS


def _pin_of(ref: str | None) -> str | None:
    """The commit a ref pins every listing at, when it names one outright.

    Only a full 40- or 64-hex string can be a commit. GitHub answers shas in
    lowercase, so the pin is lowercased to compare with what it stores.
    Listings are stored at the head their tree answered, so a ref is served
    unchecked only when its listing was fetched at that sha. github.com
    refuses a branch or tag named with 40 or 64 hex characters (HTTP 422),
    so such a ref always names a commit, which cannot move; a GitHub
    Enterprise host behind ``base_url`` is assumed to refuse them too.

    Args:
        ref (str | None): the mount's effective ref.
    """
    if ref is None:
        return None
    lowered = ref.lower()
    return lowered if COMMIT_SHA.fullmatch(lowered) else None


class GitHubVFS(VFS):
    client: GitHubRepository
    name: str = VFSName.GITHUB
    caches_reads: bool = True
    # The git tree API reports the exact blob size for every file; the
    # blob read returns those same bytes, and submodule gitlinks (which
    # have no size and no blob) are excluded from the tree.
    sizes_always_known: bool = True
    # stat and a read both stamp the content-addressed blob sha.
    supports_snapshot: bool = True
    read_revalidatable: bool = True
    # One version covers every listing: the head commit the ref resolves
    # to, which the tree response names as its top-level sha and the root
    # stat answers with one shallow request.
    listing_version: ListingVersion = ListingVersion.MOUNT
    # An API-backed tree that changes rarely; a day-long index spares the
    # provider a full re-walk every 10 minutes. Mirrors the TypeScript
    # VFS.
    index_ttl: float = 86_400
    whole_word_search: bool = True
    search_needs_walk_limit: bool = True
    walk_limit: int = WALK_LIMIT

    def __init__(
        self,
        config: GitHubConfig | None = None,
        owner: str | None = None,
        repo: str | None = None,
        ref: str | None = None,
        default_branch: str | None = None,
        tree: dict[str, TreeEntry] | None = None,
        truncated: bool = False,
        *,
        auth: Auth | None = None,
    ) -> None:
        """Name the repository. Fetch nothing.

        **Do not fetch here, and do not add an async factory in front of
        this.** A constructor cannot await, so network in one means a
        blocking client, which stalls whatever event loop the caller is
        on; the daemon's ``load_workspace`` froze for two GitHub round
        trips that way. The alternative tried in 0.0.5 was to make
        :func:`mirage.vfs.registry.build_vfs` async, which
        broke every out-of-tree caller for the sake of this one backend.
        So the tree and the default branch hydrate on first use instead,
        through ``ensure_tree`` and ``ensure_default_branch``.

        Hydrating lazily also removes a wasted round trip rather than
        adding one: the first ``readdir`` fetches the whole tree anyway.

        ``default_branch``, ``tree`` and ``truncated`` stay accepted so a
        caller holding the answers (a test, a snapshot restore) can skip
        the hydration; they are not fetched when omitted.

        The account's ``GhConfig`` is built from ``config`` unvalidated:
        ``config`` was checked already, and a mount, unlike a ``gh``
        install, may name neither credential to read a public repository.

        Args:
            config (GitHubConfig | None): backend settings and defaults.
            owner (str | None): repository owner; falls back to
                ``config.owner``.
            repo (str | None): repository name; falls back to
                ``config.repo``.
            ref (str | None): branch, tag or commit the mount is pinned
                to; falls back to ``config.ref``, and when neither names
                one the mount follows the repository's default branch,
                resolved on first read by ``ensure_ref``.
            default_branch (str | None): the repo's default branch.
                Fetched on first use when None.
            tree (dict[str, TreeEntry] | None): the recursive git tree,
                keyed by repo-relative path. Fetched on first use when
                None.
            truncated (bool): whether GitHub truncated that tree, in
                which case readdir falls back to per-directory fetches.
            auth (Auth | None): a resolved token or GitHub App credential.
                Omit it for a public repository or a configured account.

        Raises:
            ValueError: neither the kwargs nor the config name a repo.
        """
        if config is None or auth is not None:
            fields = (
                config.model_dump(exclude_none=True)
                if config is not None
                else {"owner": owner, "repo": repo, "ref": ref}
            )
            if auth is not None:
                fields = vfs_input("github", {**fields, "auth": auth})
                validate_resolved_auth("github", fields)
            config = GitHubConfig.model_validate(fields)
        owner = owner or config.owner
        repo = repo or config.repo
        ref = ref or config.ref
        if owner is None or repo is None:
            raise ValueError(
                "GitHubVFS requires owner and repo, either as "
                "constructor kwargs or in GitHubConfig"
            )
        self.config = config
        self._configured_ref = ref
        self.client = GitHubRepository(
            GitHubClient(
                GhConfig.model_construct(
                    token=config.token,
                    app=config.app,
                    base_url=config.base_url,
                    timeout=config.timeout,
                )
            ),
            owner,
            repo,
            ref,
            default_branch,
            tree=tree,
            truncated=truncated,
        )
        super().__init__()
        self.listings_pin = _pin_of(ref)

    async def readdir(
        self, path: PathSpec, entry: FileStat | None = None
    ) -> DirListing:
        return await _readdir(self.client, path, entry)

    async def read(
        self, path: PathSpec, entry: FileStat | None = None
    ) -> ByteSource:
        return _read_stream(self.client, path, entry)

    async def batch_read(
        self,
        paths: list[PathSpec],
        limit: int,
        entries: list[FileStat | None] | None = None,
    ) -> dict[str, bytes]:
        return await _batch_read(
            self.client, paths, limit, entries or [None] * len(paths)
        )

    async def stat(
        self,
        path: PathSpec,
        entry: FileStat | None = None,
        index: IndexCacheStore = NULL_INDEX,
    ) -> FileStat:
        return await _stat(self.client, path, entry, index)

    async def read_tree(self, path: PathSpec) -> dict[str, FileStat] | None:
        return await _read_tree(self.client, path)

    async def files_containing(
        self,
        path: PathSpec,
        text: str,
        *,
        whole_word: bool,
        ignore_case: bool,
    ) -> list[PathSpec] | None:
        if not whole_word or self.walk_limit < 0:
            return None
        return await _files_containing(self.client, text, [path])

    def get_state(self) -> dict[str, Any]:
        return self.config_state(
            self.config.model_copy(
                update={
                    "owner": self.client.owner,
                    "repo": self.client.repo,
                    "ref": self._configured_ref,
                }
            ),
            owner=self.client.owner,
            repo=self.client.repo,
            ref=self.client.ref,
            default_branch=self.client.default_branch,
            truncated=self.client.truncated,
        )
