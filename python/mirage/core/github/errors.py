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

from mirage.core.api.errors import ApiError


class GitHubApiError(ApiError):
    """A GitHub call that answered with a status the caller cannot use.

    Args:
        message (str): what GitHub said, its own wording where it gave one.
        status (int): the HTTP status.
        body (str): the response text, preserved for CLI output.
        url (str): the final request URL, including query parameters.
        headers (dict[str, str] | None): the response's headers,
            lowercased, which `gh api -i` prints for a failing response as
            for any other.
    """

    status: int

    def __init__(
        self,
        message: str,
        status: int,
        *,
        body: str = "",
        url: str = "",
        headers: dict[str, str] | None = None,
    ) -> None:
        super().__init__(message, status)
        self.body = body
        self.url = url
        self.headers = headers or {}


class GitHubConnectionError(Exception):
    """A GitHub call that got no response.

    The connection was refused, the host did not resolve, or the
    transport failed before any status arrived. It is not a
    ``GitHubApiError``, because there is no status to report, and it is
    never retried. The wording is gh's: a host that does not resolve
    reads "error connecting to HOST" with a pointer at GitHub's status
    page (gh's ``printError``), a refused connection reads as Go's client
    reports one, ``Get "URL": dial tcp ADDR: connect: connection
    refused``, and anything else as the transport said it.

    Args:
        message (str): the failure, as gh would print it.
    """
