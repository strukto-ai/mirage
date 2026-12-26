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

from typing import Any, cast

from mirage.core.github.client import GitHubClient, GitHubRepository
from mirage.core.github.constants import GRAPHQL_PATH
from mirage.core.github.transport import github_get, github_request
from mirage.types import JsonValue


async def fetch_default_branch(
    account: GitHubClient, owner: str, repo: str
) -> str:
    data = await github_get(
        account, "/repos/{owner}/{repo}", owner=owner, repo=repo
    )
    return cast(str, data["default_branch"])


async def ensure_default_branch(
    client: GitHubRepository,
) -> str:
    """Fetch the repo's default branch once, on the first read needing it.

    The mount names a repository without contacting it, so this is the
    hydration point for the one caller that compares against the default
    branch (grep's code-search push-down, which GitHub only serves
    there).

    Args:
        client (GitHubRepository): the mount's client.

    Returns:
        str: the repository's default branch.
    """
    if client.default_branch is not None:
        return client.default_branch
    async with client.branch_lock:
        if client.default_branch is None:
            client.default_branch = await fetch_default_branch(
                client.account, client.owner, client.repo
            )
        return client.default_branch


async def ensure_ref(client: GitHubRepository) -> str:
    """Settle which ref this mount reads, fetching the default branch once.

    A mount that named no ref follows the repository's default branch, and
    learning that costs a request the constructor cannot make. Every reader
    that needs a concrete ref -- the tree fetches, the delta walk, readdir's
    per-directory descent -- goes through here instead of reading
    ``client.ref`` directly, so an unpinned mount resolves exactly once and
    then behaves like a pinned one.

    Defaulting to the string ``"main"`` instead was the bug this replaces: a
    repository whose default branch is ``master`` (or anything else) 404s on
    every tree fetch, so the whole mount reads as empty.

    Args:
        client (GitHubRepository): the mount's client.

    Returns:
        str: the ref to read, as named by the mount or as resolved from the
        repository's default branch.
    """
    if client.ref is not None:
        return client.ref
    resolved = await ensure_default_branch(client)
    client.ref = resolved
    return resolved


async def login(account: GitHubClient) -> str:
    """The authenticated account's login name: for an App, the account
    the installation is on, read off a repository it reaches, since an
    installation token cannot ask `/user`.

    Args:
        account (GitHubClient): the credential, API base and pool to ride.

    Returns:
        str: the login, empty when the account reports none.

    Raises:
        ValueError: an App installation that reaches no repository.
    """
    if account.config.app is not None:
        listed = await github_request(
            account,
            "GET",
            "/installation/repositories",
            params={"per_page": "1"},
        )
        repos = (
            listed.get("repositories") if isinstance(listed, dict) else None
        )
        first = repos[0] if isinstance(repos, list) and repos else None
        owner = first.get("owner") if isinstance(first, dict) else None
        name = owner.get("login") if isinstance(owner, dict) else None
        if not isinstance(name, str):
            raise ValueError(
                "a GitHub App installation that reaches no repository has "
                'no owner to clone from; use the "OWNER/REPO" format'
            )
        return name
    me = await github_request(account, "GET", "/user")
    name = me.get("login") if isinstance(me, dict) else None
    return name if isinstance(name, str) else ""


async def graphql_data(
    account: GitHubClient, query: str, variables: dict[str, JsonValue]
) -> dict[str, Any]:
    """Run one GraphQL query and return its data, refusing the way gh does.

    gh names each error with the path of the field that raised it and
    joins them: ``GraphQL: Could not resolve to a Repository with the
    name 'o/r'. (repository)``.

    Args:
        account (GitHubClient): the token, API base and pool to ride.
        query (str): the GraphQL document.
        variables (dict[str, JsonValue]): its variables.
    """
    response = await github_request(
        account, "POST", GRAPHQL_PATH, {"query": query, "variables": variables}
    )
    payload = (
        cast(dict[str, Any], response) if isinstance(response, dict) else {}
    )
    errors = cast(list[dict[str, Any]], payload.get("errors") or [])
    if errors:
        messages: list[str] = []
        for error in errors:
            path = ".".join(str(part) for part in error.get("path") or [])
            message = str(error.get("message") or "")
            messages.append(f"{message} ({path})" if path else message)
        raise ValueError(f"GraphQL: {', '.join(messages)}")
    data = payload.get("data")
    return data if isinstance(data, dict) else {}
