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

import re
from functools import partial
from typing import Any, TypedDict

from mirage.core.api.client import ReadMode, SessionPool, api_request
from mirage.core.api.errors import error_body, mask_error
from mirage.core.api.responses import CommandAnswers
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


class GraphQLResponse(TypedDict, total=False):
    data: dict[str, Any] | None
    errors: list[dict[str, Any]]


class HttpLinearTransport:
    """Send requests and cache command-scoped answers for one Linear account."""

    def __init__(self, config: LinearConfig, pool: SessionPool) -> None:
        self.config = config
        self.pool = pool
        self.answers = CommandAnswers()

    async def graphql(
        self,
        query: str,
        variables: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        key = reveal_secret(self.config.api_key)
        payload: dict[str, Any] = {
            "query": query,
            "variables": variables or {},
        }

        async def send(read: ReadMode) -> Any:
            return await api_request(
                "POST",
                self.config.base_url,
                error_of=lambda resp, text: _error_of(
                    error_body(text).get("errors"), key, resp.status
                ),
                headers={
                    "Authorization": key,
                    "Content-Type": "application/json",
                },
                json_body=payload,
                read=read,
                session=self.pool,
            )

        checked = partial(_checked, key=key)
        return checked(
            await self.answers.change(partial(send, "json"))
            if re.search(r"\bmutation\b", query)
            else await self.answers.ask(payload, send, checked)
        )


def _checked(answer: Any, *, key: str) -> dict[str, Any]:
    """An answer's data, or the failure it reports. GraphQL reports one
    in-band: a 200 whose body carries an errors array is still a failed call.

    Args:
        answer (Any): the decoded body.
        key (str): the credential to mask in failure details.
    """
    data: GraphQLResponse = answer
    if not isinstance(data, dict):
        raise LinearAPIError("Linear API response has no data object")
    if data.get("errors"):
        raise _error_of(data["errors"], key)
    result = data.get("data")
    if not isinstance(result, dict):
        raise LinearAPIError("Linear API response has no data object")
    return result
