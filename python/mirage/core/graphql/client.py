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

import json
import math
import re

from yarl import URL

from mirage.core.api.errors import ApiError, ResponseTooLargeError
from mirage.core.api.http import HTTPClient
from mirage.core.graphql.config import GraphQLConfig
from mirage.core.graphql.errors import GraphQLRequestError
from mirage.core.render.json import compact_json_bytes
from mirage.io.errors import MemoryExhausted
from mirage.observe.trace import operation_span
from mirage.types import JsonValue

# Pydantic, which writes the server's answers, stops at 255 levels, a few of
# them the answer's own.
MAX_DEPTH = 200
SURROGATE_ESCAPE = re.compile(r"\\u[dD][89a-fA-F]")


def _finite(number: str) -> float:
    value = float(number)
    if not math.isfinite(value):
        raise ValueError(f"{number} is not a JSON number")
    return value


def _parsed(body: bytes) -> JsonValue:
    """The JSON value a reply holds, refusing one that could not be written
    back out: a number past a double, a lone surrogate, or more than
    ``MAX_DEPTH`` levels.

    Args:
        body (bytes): the reply.

    Raises:
        ValueError: the reply is not JSON, or is refused.
        RecursionError: it nests past what the parser can follow.
    """
    text = body.decode("utf-8-sig")
    value: JsonValue = json.loads(
        text, parse_constant=_finite, parse_float=_finite
    )
    # Only an escape can spell a surrogate, and only a lone one fails here.
    if SURROGATE_ESCAPE.search(text):
        json.dumps(value, ensure_ascii=False).encode()
    level: list[JsonValue] = [value]
    for _ in range(MAX_DEPTH):
        level = [
            item
            for held in level
            if isinstance(held, (dict, list))
            for item in (held.values() if isinstance(held, dict) else held)
            if isinstance(item, (dict, list))
        ]
        if not level:
            return value
    raise ValueError("the reply nests too deep")


class GraphQLClient(HTTPClient[GraphQLConfig]):
    """Send a named operation to the account's fixed GraphQL endpoint."""

    async def execute(
        self,
        document: str,
        operation_id: str,
        variables: dict[str, JsonValue],
    ) -> dict[str, JsonValue]:
        """Return only a complete GraphQL data object.

        Args:
            document (str): the installed query document.
            operation_id (str): the operation selected in that document.
            variables (dict[str, JsonValue]): the caller's inputs.

        Raises:
            GraphQLRequestError: the call failed or returned errors,
                partial data or an invalid response.
        """
        attributes = {
            "mirage.api.kind": "graphql",
            "http.request.method": "POST",
        }
        with operation_span("api.request", attributes) as span:
            try:
                answer = await self._request(
                    "POST",
                    URL(self.config.base_url),
                    (),
                    {
                        "Content-Type": "application/json",
                        "Accept": "application/graphql-response+json, application/json",
                    },
                    compact_json_bytes(
                        {
                            "query": document,
                            "operationName": operation_id,
                            "variables": variables,
                        }
                    ),
                )
            except MemoryExhausted:
                raise
            except ResponseTooLargeError:
                raise GraphQLRequestError(
                    "GraphQL response too large"
                ) from None
            except ApiError as error:
                if error.status is not None:
                    if error.status:
                        span.set_attribute(
                            "http.response.status_code", error.status
                        )
                    raise GraphQLRequestError(f"HTTP {error.status}") from None
                raise GraphQLRequestError("GraphQL request failed") from None
            except Exception:
                raise GraphQLRequestError("GraphQL request failed") from None

            span.set_attribute("http.response.status_code", answer.status)
            try:
                reply = _parsed(answer.data)
            except (ValueError, RecursionError):
                raise GraphQLRequestError("invalid GraphQL response") from None
            if not isinstance(reply, dict):
                raise GraphQLRequestError("invalid GraphQL response")
            if "errors" in reply:
                raise GraphQLRequestError("GraphQL response contains errors")
            data = reply.get("data")
            if (
                not isinstance(data, dict)
                or (
                    "extensions" in reply
                    and not isinstance(reply["extensions"], dict)
                )
                or reply.keys() - {"data", "extensions"}
            ):
                raise GraphQLRequestError("invalid GraphQL response")
            return data
