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

import aiohttp

from mirage.accessor.linear import LinearAccessor
from mirage.core.api.client import ReadMode, api_request
from mirage.core.api.errors import error_body
from mirage.core.linear.errors import LinearAPIError
from mirage.vfs.secrets import reveal_secret


def _error_of(resp: aiohttp.ClientResponse, text: str) -> Exception:
    errors = error_body(text).get("errors")
    message = _error_message(errors) or f"Linear API error: HTTP {resp.status}"
    return LinearAPIError(message, errors=errors, status=resp.status)


class GraphQLResponse(TypedDict, total=False):
    data: dict[str, Any] | None
    errors: list[dict[str, Any]]


async def graphql_request(
    accessor: LinearAccessor,
    query: str,
    variables: dict[str, Any] | None = None,
) -> dict[str, Any]:
    payload: dict[str, Any] = {
        "query": query,
        "variables": variables or {},
    }

    async def send(read: ReadMode) -> Any:
        return await api_request(
            "POST",
            accessor.config.base_url,
            error_of=_error_of,
            headers={
                "Authorization": reveal_secret(accessor.config.api_key),
                "Content-Type": "application/json",
            },
            json_body=payload,
            read=read,
            session=accessor.pool,
        )

    return _checked(
        await accessor.answers.change(partial(send, "json"))
        if re.search(r"\bmutation\b", query)
        else await accessor.answers.ask(payload, send, _checked)
    )


def _checked(answer: Any) -> dict[str, Any]:
    """An answer's data, or the failure it reports. GraphQL reports one
    in-band: a 200 whose body carries an errors array is still a failed call.

    Args:
        answer (Any): the decoded body.
    """
    data: GraphQLResponse = answer
    if not isinstance(data, dict):
        raise LinearAPIError("Linear API response has no data object")
    if data.get("errors"):
        message = _error_message(data["errors"]) or "Linear API error"
        raise LinearAPIError(message, errors=data["errors"])
    result = data.get("data")
    if not isinstance(result, dict):
        raise LinearAPIError("Linear API response has no data object")
    return result


def _error_message(errors: list[dict[str, Any]] | None) -> str | None:
    if not errors:
        return None
    first = errors[0]
    if isinstance(first, dict):
        msg = first.get("message")
        if isinstance(msg, str):
            return msg
    return None
