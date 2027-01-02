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
import re
from collections.abc import Mapping

from yarl import URL

from mirage.core.api.errors import (
    ApiError,
    ResponseTooLargeError,
    brief_error,
    error_body,
    http_message,
)
from mirage.core.api.http import HTTPClient
from mirage.core.graphql.config import GraphQLConfig
from mirage.core.graphql.errors import GraphQLRequestError
from mirage.core.graphql.request import request_of
from mirage.core.graphql.types import GraphQLAnswer, GraphQLOperation
from mirage.core.render.json import compact_json_bytes, compact_json_text
from mirage.io.errors import MemoryExhausted
from mirage.observe.trace import fail_operation, operation_span
from mirage.types import JsonValue
from mirage.utils.json import strict_json
from mirage.utils.records import as_object

# Pydantic, which writes the server's answers, stops at 255 levels, a few of
# them the answer's own.
MAX_DEPTH = 200
SURROGATE_ESCAPE = re.compile(r"\\u[dD][89a-fA-F]")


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
    value: JsonValue = strict_json(text, finite=True)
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


class _GraphQLHTTPError(ApiError):
    """The endpoint answered with an error status; its message quotes as
    much of the reply as a tool's answer does."""


def _errors_in(reply: JsonValue) -> str | None:
    """What a reply says went wrong, its places in a document the caller
    never sees left out; None when it says nothing did."""
    errors = as_object(reply).get("errors")
    if not isinstance(errors, list) or not errors:
        return None
    return compact_json_text(
        [
            {key: value for key, value in error.items() if key != "locations"}
            if isinstance(error, dict)
            else error
            for error in errors
        ]
    )


class GraphQLClient(HTTPClient[GraphQLConfig]):
    """Send operations to the account's fixed GraphQL endpoint."""

    async def execute(
        self,
        operation: GraphQLOperation,
        arguments: Mapping[str, JsonValue],
    ) -> GraphQLAnswer:
        """Run one operation and return its data, with what the service said
        went wrong beside it.

        Args:
            operation (GraphQLOperation): the installed operation.
            arguments (Mapping[str, JsonValue]): the validated inputs.

        Raises:
            GraphQLRequestError: the reply holds no data; says why.
        """
        try:
            document, variables = request_of(operation, arguments)
        except ValueError as error:
            raise GraphQLRequestError(str(error)) from None
        return await self.query(document, operation.operation_id, variables)

    async def query(
        self,
        document: str,
        operation_name: str,
        variables: Mapping[str, JsonValue],
    ) -> GraphQLAnswer:
        """Send one GraphQL document.

        Args:
            document (str): the GraphQL text.
            operation_name (str): the operation of it to run.
            variables (Mapping[str, JsonValue]): that operation's variables.

        Raises:
            GraphQLRequestError: as ``execute``.
        """
        attributes = {
            "mirage.api.kind": "graphql",
            "http.request.method": "POST",
        }
        with operation_span("api.request", attributes) as span:
            try:
                answer, sent = await self._request(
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
                            "operationName": operation_name,
                            "variables": variables,
                        }
                    ),
                )
            except MemoryExhausted:
                raise
            except _GraphQLHTTPError as error:
                if error.status:
                    span.set_attribute(
                        "http.response.status_code", error.status
                    )
                raise GraphQLRequestError(str(error)) from None
            except ResponseTooLargeError:
                raise GraphQLRequestError(
                    "GraphQL response too large"
                ) from None
            except Exception:
                raise GraphQLRequestError("GraphQL request failed") from None

            span.set_attribute("http.response.status_code", answer.status)
            try:
                reply = _parsed(answer.data)
            except (ValueError, RecursionError):
                raise GraphQLRequestError("invalid GraphQL response") from None
            said = _errors_in(reply)
            errors = (
                None
                if said is None
                else f"GraphQL errors: {brief_error(self._masked(said, sent))}"
            )
            data = as_object(reply).get("data")
            if isinstance(data, dict):
                if errors is not None:
                    fail_operation(span)
                return GraphQLAnswer(data, errors)
            raise GraphQLRequestError(errors or "invalid GraphQL response")

    def _http_error(
        self,
        status: int,
        body: str,
        retry_after: str | None = None,
        sent: tuple[str, ...] = (),
    ) -> _GraphQLHTTPError:
        # Reading JSON undoes its escapes, and so may write a credential out.
        said = self._masked(_errors_in(error_body(body)) or body, sent)
        return _GraphQLHTTPError(
            http_message(status, brief_error(said), retry_after), status
        )
