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

from mirage.accessor.hf_hub import HfHubAccessor
from mirage.core.hf_hub.client import (
    HfHubError,
    api_url,
    hub_post,
    rev_segment,
)
from mirage.core.hf_hub.paginate import page_params, truncated, walk_pages
from mirage.core.hf_hub.tree_entry import TreeEntry, collect


def tree_url(accessor: HfHubAccessor, revision: str | None = None) -> str:
    """The tree endpoint for a revision and the mount's key prefix.

    Args:
        accessor (HfHubAccessor): the mount's accessor.
        revision (str | None): the revision to walk at, the mount's own
            when None. A refill passes the commit its head resolved to, so
            the rows it stores are the ones that version names.

    Returns:
        str: the absolute URL.
    """
    suffix = f"/tree/{rev_segment(revision or accessor.revision)}"
    # The prefix is normalized with a trailing slash, which the tree
    # endpoint reads as a path segment of its own.
    stem = accessor.key_prefix.strip("/")
    if stem:
        suffix += "/" + stem
    return api_url(
        accessor.endpoint, accessor.repo_type, accessor.repo_id, suffix
    )


def paths_info_url(accessor: HfHubAccessor) -> str:
    """The paths-info endpoint for the mount's revision.

    Unlike the tree endpoint the key prefix does not ride the route: the
    segment after ``paths-info`` is the whole revision, so the prefix goes
    into each requested path instead.

    Args:
        accessor (HfHubAccessor): the mount's accessor.

    Returns:
        str: the absolute URL.
    """
    return api_url(
        accessor.endpoint,
        accessor.repo_type,
        accessor.repo_id,
        f"/paths-info/{rev_segment(accessor.revision)}",
    )


async def fetch_path(
    accessor: HfHubAccessor, rel: str
) -> dict[str, TreeEntry]:
    """The listing row for one mount-relative path, in one request.

    The row is folded by ``collect``, the same as a tree page, so it keys
    and carries the same oid a whole-tree walk would. Only a row naming
    exactly the asked path counts: an answer about some other path is not
    an answer about this one, and must not read as its absence.

    Args:
        accessor (HfHubAccessor): the mount's accessor.
        rel (str): the path as the mount sees it.

    Returns:
        dict[str, TreeEntry]: the row keyed by ``rel``, or empty when the
        path does not exist.

    Raises:
        HfHubError: the Hub refused, or answered rows for another path.
    """
    asked = accessor.repo_path(rel)
    rows = await hub_post(
        accessor.account,
        paths_info_url(accessor),
        {"paths": [asked], "expand": accessor.expand_commits is True},
    )
    if not isinstance(rows, list):
        # Only an empty list says the path is missing; an answer of any
        # other shape is one the client cannot read, not an absence.
        raise HfHubError(
            f"paths-info answered no list for {asked}", 0, "InvalidResponse"
        )
    matching = [
        row
        for row in rows
        if isinstance(row, dict) and row.get("path") == asked
    ]
    if rows and not matching:
        raise HfHubError(
            f"paths-info answered no row for {asked}", 0, "PathMismatch"
        )
    into: dict[str, TreeEntry] = {}
    collect(matching, accessor.key_prefix, into)
    return into


async def fetch_repo_tree(
    accessor: HfHubAccessor, revision: str | None = None
) -> dict[str, TreeEntry]:
    """Every path under the mount's subtree, in one paged walk.

    ``recursive=true`` returns the whole subtree. Size, oid and the LFS
    and Xet hashes all ride the bare row, so the only thing
    ``expand=true`` adds is the commit that last touched each path --
    a Hub file's only mtime -- and it costs a twentyfold drop in page
    size (1000 rows to 50, with any explicit limit above 100 refused).

    Which one is used is the mount's call, and its default is neither:
    ask for one expanded page, and if the whole repository fit in it,
    that page is the answer and the mtimes came free. Only a repository
    too big for one page falls back to the bare walk, and pays one
    wasted request for the attempt.

    Paging is by cursor, so unlike GitHub's recursive tree there is no
    truncation flag and no per-directory fallback: the walk either
    completes or raises.

    Args:
        accessor (HfHubAccessor): the mount's accessor.
        revision (str | None): the revision to walk at, the mount's own
            when None.

    Returns:
        dict[str, TreeEntry]: entries keyed by path relative to the
        mount's key_prefix, with the prefix stripped.

    Raises:
        HfHubError: the Hub refused for any reason but a missing subtree
            on the first page, or the listing ran past the page ceiling.
    """
    url = tree_url(accessor, revision)
    expand = accessor.expand_commits
    result: dict[str, TreeEntry] = {}
    if expand is not False:
        # One page, and no cursor followed: whether a second page exists
        # is exactly the question being asked.
        left = await walk_pages(
            accessor, url, page_params(True), result, limit=1
        )
        if not left:
            return result
        if expand:
            if await walk_pages(accessor, left, None, result):
                raise truncated(accessor.repo_id)
            return result
        # Too big to expand. The bare walk restarts from the first page
        # rather than continuing from this cursor, because the cursor
        # belongs to the expanded query and its rows carry a different
        # page size.
        result = {}
    if await walk_pages(accessor, url, page_params(False), result):
        raise truncated(accessor.repo_id)
    return result
