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

from mirage.core.api.client import api_request
from mirage.core.api.errors import error_body, mask_error
from mirage.core.api.session import SessionPool
from mirage.core.linear.config import LinearConfig
from mirage.core.linear.errors import LinearAPIError
from mirage.vfs.secrets import reveal_secret


def _error_of(
    errors: Any, key: str, status: int | None = None
) -> LinearAPIError:
    safe = mask_error(errors, (key,)) if isinstance(errors, list) else []
    message = (
        safe[0].get("message") if safe and isinstance(safe[0], dict) else None
    )
    fallback = "Linear API error"
    if status is not None:
        fallback += f": HTTP {status}"
    return LinearAPIError(
        message if isinstance(message, str) and message else fallback,
        errors=safe,
        status=status,
    )


class HttpLinearTransport:
    """Send GraphQL requests for one Linear account."""

    def __init__(self, config: LinearConfig, pool: SessionPool) -> None:
        self.config = config
        self.pool = pool

    async def graphql(
        self,
        query: str,
        variables: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        key = reveal_secret(self.config.api_key)
        answer = await api_request(
            "POST",
            self.config.base_url,
            error_of=lambda resp, text: _error_of(
                error_body(text).get("errors"), key, resp.status
            ),
            headers={"Authorization": key, "Content-Type": "application/json"},
            json_body={"query": query, "variables": variables or {}},
            session=self.pool,
        )
        return _checked(answer, key=key)


def _checked(answer: Any, *, key: str) -> dict[str, Any]:
    """An answer's data, or the failure it reports. GraphQL reports one
    in-band: a 200 whose body carries an errors array is still a failed call.

    Args:
        answer (Any): the decoded body.
        key (str): the credential to mask in failure details.
    """
    if not isinstance(answer, dict):
        raise LinearAPIError("Linear API response has no data object")
    errors = answer.get("errors")
    if errors is not None and errors != []:
        raise _error_of(errors, key)
    result = answer.get("data")
    if not isinstance(result, dict):
        raise LinearAPIError("Linear API response has no data object")
    return result
