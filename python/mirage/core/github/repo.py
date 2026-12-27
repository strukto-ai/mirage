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

from mirage.core.github.client import GitHubClient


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
        listed = await account.transport.request(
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
    me = await account.transport.request("GET", "/user")
    name = me.get("login") if isinstance(me, dict) else None
    return name if isinstance(name, str) else ""
