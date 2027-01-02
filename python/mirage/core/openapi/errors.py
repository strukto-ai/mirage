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


from collections.abc import Mapping

from mirage.core.api.errors import brief_error, http_message
from mirage.core.openapi.constants import MAX_OPERATIONS, TAGS_NAMED


class OpenAPISpecError(ValueError):
    """The spec could not be read or made into a CLI."""


class OpenAPISelectionError(OpenAPISpecError):
    """More operations are selected than one tool may hold.

    Args:
        tags (Mapping[str, int]): how many are under each tag, the most
            first.
    """

    def __init__(self, tags: Mapping[str, int]) -> None:
        named = [f"{tag} ({count})" for tag, count in tags.items()]
        shown = ", ".join(named[:TAGS_NAMED])
        if len(named) > TAGS_NAMED:
            shown += f" and {len(named) - TAGS_NAMED} more"
        super().__init__(
            f"more than {MAX_OPERATIONS} operations selected; narrow them "
            "with tags or operations" + (f". Tags: {shown}" if shown else "")
        )
        self.tags = tags


class OpenAPIHTTPError(Exception):
    """The service answered a call with an error status or a redirect. Its
    message quotes the whole body, ``brief`` as much as a tool's answer does.

    Args:
        status (int): the HTTP status.
        body (str): the answer's body.
        retry_after (str | None): how long the service asks to wait.
    """

    def __init__(
        self, status: int, body: str, retry_after: str | None = None
    ) -> None:
        super().__init__(http_message(status, body, retry_after))
        self.status = status
        self.brief = http_message(status, brief_error(body), retry_after)


class OpenAPIRequestError(Exception):
    """A structured operation failed. Its message is safe for the caller."""
