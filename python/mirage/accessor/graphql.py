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

from yarl import URL

from mirage.accessor.http import HTTPAccessor
from mirage.core.api.errors import ApiError, ResponseTooLargeError
from mirage.core.graphql.config import GraphQLConfig
from mirage.core.graphql.errors import GraphQLRequestError
from mirage.core.render.json import compact_json_bytes
from mirage.io.errors import MemoryExhausted
from mirage.types import JsonValue


def _no_constant(name: str) -> JsonValue:
    # NaN and Infinity are Python's words, not JSON's.
    raise ValueError(f"{name} is not JSON")


class GraphQLAccessor(HTTPAccessor[GraphQLConfig]):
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
            raise GraphQLRequestError("GraphQL response too large") from None
        except ApiError as error:
            if error.status is not None:
                raise GraphQLRequestError(f"HTTP {error.status}") from None
            raise GraphQLRequestError("GraphQL request failed") from None
        except Exception:
            raise GraphQLRequestError("GraphQL request failed") from None

        try:
            reply = json.loads(
                answer.data.decode("utf-8-sig"), parse_constant=_no_constant
            )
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
