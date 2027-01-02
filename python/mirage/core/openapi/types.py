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

Location = Literal["path", "query", "header", "cookie", "body", "body_whole"]


@dataclass(frozen=True)
class OpenAPIBinding:
    """Where one key of a command's JSON object goes in the request.

    Args:
        key (str): the key in the command's object.
        location (Location): ``path``, ``query``, ``header`` or
            ``cookie`` for a param, ``body`` for a property of the body
            object, ``body_whole`` for the whole body.
        name (str): the param's or property's own name.
        style (str | None): how a param's value is written (``form``,
            ``deepObject``, ``pipeDelimited``, ``spaceDelimited`` in the
            query, ``simple`` in the path or a header, ``form`` in a
            cookie, ``json`` for a param the spec writes as JSON
            ``content``); ``file`` for a workspace file, a multipart part
            or the whole body; None for any other body input.
        explode (bool): whether a list or object spreads over several
            keys (``form``) or values (``simple``).
        content_type (str | None): the media type a multipart part is
            sent as, from its property's ``encoding.contentType``; None
            for the part's own default.
    """

    key: str
    location: Location
    name: str
    style: str | None = None
    explode: bool = False
    content_type: str | None = None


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
        body (str | None): the body's media type as the spec writes it:
            JSON, a form, multipart, or any other, sent as the text or the
            file given; None for an operation without one.
        output_schema (Mapping[str, JsonValue] | None): the schema of an
            unambiguous JSON success response, when declared.
    """

    name: str
    operation_id: str | None
    description: str
    method: str
    path: str
    input_schema: Mapping[str, JsonValue]
    bindings: tuple[OpenAPIBinding, ...]
    body: str | None
    output_schema: Mapping[str, JsonValue] | None = None


@dataclass(frozen=True)
class OpenAPISource:
    """What a CLI is built from: the spec's title and its operations.

    Args:
        title (str): the spec's ``info.title``, the root's description.
        operations (tuple[OpenAPIOperation, ...]): every selected
            operation that became a command, in the spec's order.
    """

    title: str
    operations: tuple[OpenAPIOperation, ...]


@dataclass(frozen=True)
class OpenAPIPart:
    """One part of a multipart body.

    Args:
        name (str): the form field.
        data (bytes): the part's bytes.
        filename (str | None): the file's name, for a file part.
        content_type (str | None): the part's media type; None sends
            none, which reads as text.
    """

    name: str
    data: bytes
    filename: str | None = None
    content_type: str | None = None


@dataclass(frozen=True)
class OpenAPIRequest:
    """One call's request, before the base URL and auth are added.

    Args:
        path (str): the path with its values filled in and encoded.
        query (tuple[tuple[str, str], ...]): query pairs, in order, each
            name and value percent-encoded.
        headers (Mapping[str, str]): header params.
        json_body (JsonValue): the JSON body, sent when ``has_body``.
        form (tuple[tuple[str, str], ...] | None): the form body's pairs,
            percent-encoded; None to send none.
        has_body (bool): whether a JSON body is sent, even a null one.
        parts (tuple[OpenAPIPart, ...] | None): a multipart body's parts;
            None to send none.
        raw (bytes | None): a body of any other media type, as given;
            None to send none.
    """

    path: str
    query: tuple[tuple[str, str], ...]
    headers: Mapping[str, str]
    json_body: JsonValue
    form: tuple[tuple[str, str], ...] | None
    has_body: bool = False
    parts: tuple[OpenAPIPart, ...] | None = None
    raw: bytes | None = None


@dataclass(frozen=True)
class OpenAPIAnswer:
    """What one call answered.

    Args:
        body (bytes): the answer's body.
        headers (Mapping[str, str]): its headers, names lower case, a
            repeated header's values joined by ``, ``.
    """

    body: bytes
    headers: Mapping[str, str]


@dataclass(frozen=True)
class OpenAPIFile:
    """A file a tool call answered with.

    Args:
        url (str): where it is.
        media_type (str): its media type.
        data (bytes): its bytes.
    """

    url: str
    media_type: str
    data: bytes
