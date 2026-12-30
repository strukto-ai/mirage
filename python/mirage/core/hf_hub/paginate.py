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

import logging
import re
from typing import Any

from mirage.core.hf_hub.client import HfHubClient
from mirage.core.hf_hub.constants import (
    MAX_TREE_PAGES,
    TREE_PAGE_SIZE,
    TREE_PAGE_SIZE_EXPANDED,
)
from mirage.core.hf_hub.errors import HfHubError
from mirage.core.hf_hub.transport import hub_get_response
from mirage.core.hf_hub.tree_entry import TreeEntry, collect

logger = logging.getLogger(__name__)

# `Link: <url>; rel="next"`, which is how the tree endpoint hands back its
# cursor. Bounded repetition on the URL body so a pathological header
# cannot backtrack quadratically.
_NEXT_LINK = re.compile(r'<([^>]{1,4096})>\s*;\s*rel="next"')

# The one refusal that means "nothing to list": the mount's key_prefix names
# no folder. Every other refusal (401 for a bad token or an unknown repo, 403
# for a gated one, 404 for a missing repo or revision) is an error, because
# this listing is the mount's whole listing and an empty one would read
# every file as deleted.
_MISSING_SUBTREE = "EntryNotFound"


def next_cursor(headers: Any) -> str:
    """The next page's URL, read out of the Link header.

    The Hub pages the tree with an opaque cursor rather than a page
    number, so the only way to ask for page two is to follow the URL it
    handed back.

    Args:
        headers (Any): the response's lower-cased header mapping.

    Returns:
        str: the next URL, or "" when this was the last page.
    """
    link = headers.get("link", "") if hasattr(headers, "get") else ""
    match = _NEXT_LINK.search(link) if link else None
    return match.group(1) if match else ""


def page_params(expand: bool) -> dict[str, Any]:
    """Query for one tree page.

    Args:
        expand (bool): whether to ask for each path's last commit.

    Returns:
        dict[str, Any]: the query parameters.
    """
    return {
        "recursive": "true",
        "expand": "true" if expand else "false",
        "limit": str(TREE_PAGE_SIZE_EXPANDED if expand else TREE_PAGE_SIZE),
    }


def truncated(repo_id: str) -> HfHubError:
    """The refusal for a listing the page ceiling cut short.

    Raised rather than returned because this listing is the mount's whole
    listing: a partial one reads as a complete one, so every file past the
    ceiling becomes a confident false absence and `hf download` silently
    omits it. An error the caller can see is the lesser failure.

    Args:
        repo_id (str): the repository being walked.

    Returns:
        HfHubError: carrying the ceiling in its message.
    """
    return HfHubError(
        f"hf: {repo_id}: listing exceeds {MAX_TREE_PAGES} pages", 0
    )


async def walk_pages(
    client: HfHubClient,
    url: str,
    params: dict[str, Any] | None,
    into: dict[str, TreeEntry],
    limit: int = MAX_TREE_PAGES,
) -> str:
    """Follow the cursor from one page to the last, folding as it goes.

    Args:
        client (HfHubClient): the mount's client.
        url (str): the first page's URL.
        params (dict[str, Any] | None): the first page's query; every
            page after it carries its own inside the cursor URL.
        into (dict[str, TreeEntry]): the listing being built.
        limit (int): how many pages to follow.

    Returns:
        str: the cursor left unfollowed when the limit ran out, "" when
        the walk reached the end.

    Raises:
        HfHubError: a malformed page or a Hub refusal other than a
            missing subtree on the first page.
    """
    for _ in range(limit):
        try:
            response = await hub_get_response(client.account, url, params)
        except HfHubError as exc:
            # Only a request carrying first-page params can learn that the
            # subtree is missing; a cursor page failing means the listing
            # broke part way, and keeping what came before would pass a
            # partial tree off as the whole one.
            if (
                params is not None
                and exc.status == 404
                and exc.error_code == _MISSING_SUBTREE
            ):
                logger.debug(
                    "hf tree %s answered %s: %s", url, exc.status, exc
                )
                return ""
            raise
        if not isinstance(response.data, list):
            raise HfHubError(
                "tree endpoint did not return a list", 0, "InvalidResponse"
            )
        collect(response.data, client.key_prefix, into)
        url = next_cursor(response.headers)
        if not url:
            return ""
        # The cursor URL carries the whole query already; sending the
        # first page's params alongside it duplicates them.
        params = None
    return url
