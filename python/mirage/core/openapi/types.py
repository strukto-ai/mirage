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
from dataclasses import dataclass
from typing import Literal

from mirage.types import JsonValue

Location = Literal["path", "query", "header", "body", "body_whole"]


@dataclass(frozen=True)
class OpenAPIBinding:
    """Where one key of a command's JSON object goes in the request.

    Args:
        key (str): the key in the command's object.
        location (Location): ``path``, ``query`` or ``header`` for a
            param, ``body`` for a property of the body object,
            ``body_whole`` for the whole body.
        name (str): the param's or property's own name.
        style (str | None): how a param's value is written (``form``,
            ``deepObject``, ``pipeDelimited``, ``spaceDelimited`` in the
            query, ``simple`` in the path or a header); None for the body.
        explode (bool): whether a list or object spreads over several
            keys (``form``) or values (``simple``).
    """

    key: str
    location: Location
    name: str
    style: str | None = None
    explode: bool = False


@dataclass(frozen=True)
class OpenAPIOperation:
    """One operation as the command it becomes.

    Args:
        name (str): the subcommand.
        operation_id (str | None): the spec's operationId, if any.
        description (str): its summary, then its description.
        method (str): the HTTP method, upper case.
        path (str): the path template, ``{name}`` per path param.
        input_schema (Mapping[str, JsonValue]): the JSON schema of the
            command's object, params and body flattened.
        bindings (tuple[OpenAPIBinding, ...]): where each key goes.
        body (str | None): the body's media type as the spec writes it,
            JSON or a form; None for an operation without one.
    """

    name: str
    operation_id: str | None
    description: str
    method: str
    path: str
    input_schema: Mapping[str, JsonValue]
    bindings: tuple[OpenAPIBinding, ...]
    body: str | None


@dataclass(frozen=True)
class OpenAPISource:
    """What a CLI is built from: the spec's title and its operations.

    Args:
        title (str): the spec's ``info.title``, the root's description.
        operations (tuple[OpenAPIOperation, ...]): every selected
            operation that became a command, in the spec's order.
        flags (bool): each subcommand takes one option per argument
            instead of one JSON object.
        skipped (tuple[tuple[str, str], ...]): every selected operation
            that did not, as its command name and why, in the spec's
            order.
    """

    title: str
    operations: tuple[OpenAPIOperation, ...]
    flags: bool = False
    skipped: tuple[tuple[str, str], ...] = ()


@dataclass(frozen=True)
class OpenAPIRequest:
    """One call's request, before the base URL and auth are added.

    Args:
        path (str): the path with its values filled in and encoded.
        query (tuple[tuple[str, str], ...]): query pairs, in order.
        headers (Mapping[str, str]): header params.
        json_body (JsonValue): the JSON body, sent when ``has_body``.
        form (tuple[tuple[str, str], ...] | None): the form body's pairs;
            None to send none.
        has_body (bool): whether a JSON body is sent, even a null one.
    """

    path: str
    query: tuple[tuple[str, str], ...]
    headers: Mapping[str, str]
    json_body: JsonValue
    form: tuple[tuple[str, str], ...] | None
    has_body: bool = False
