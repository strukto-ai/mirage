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
from mirage.utils.records import as_array, as_object, pick_string, string_of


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
        listed = await account.transport.get(
            "/installation/repositories", {"per_page": "1"}
        )
        repos = as_array(listed.get("repositories"))
        owner = as_object(repos[0]).get("owner") if repos else None
        name = pick_string(as_object(owner), "login")
        if name is None:
            raise ValueError(
                "a GitHub App installation that reaches no repository has "
                'no owner to clone from; use the "OWNER/REPO" format'
            )
        return name
    return string_of(await account.transport.get("/user"), "login")
