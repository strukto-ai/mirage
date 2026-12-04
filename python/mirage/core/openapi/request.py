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

from collections.abc import Callable, Mapping
from urllib.parse import quote

from mirage.core.openapi.form import form_pairs, is_form, scalar
from mirage.core.openapi.types import (
    OpenAPIBinding,
    OpenAPIOperation,
    OpenAPIRequest,
)
from mirage.types import JsonValue


def request_of(
    operation: OpenAPIOperation, arguments: Mapping[str, JsonValue]
) -> OpenAPIRequest:
    """Split a command's JSON object into the request it describes.

    A required key must be given, and outside a JSON body not as null; an
    optional null query or header value is left out, a null body property
    or whole body is sent as null; each param, and each form field, is written in its
    style (a list repeats a ``form`` key, joins with commas in the path
    or a header); a path value is percent-encoded whole and may not be
    empty, ``.`` or ``..``, so it cannot leave its segment; the query and
    form pairs come percent-encoded, each list item before it is joined,
    so an item's own comma stays apart from the delimiter; an empty form
    sends no body.

    Args:
        operation (OpenAPIOperation): the operation.
        arguments (Mapping[str, JsonValue]): the command's object.

    Raises:
        ValueError: a key no binding takes, a required key missing, a path
            value empty, ``.`` or ``..``, a header value holding a line break or NUL,
            or a form body that is not an object.
    """
    keys = {binding.key for binding in operation.bindings}
    for key in arguments:
        if key not in keys:
            raise ValueError(f"unknown argument {key!r}")
    bodies = {
        binding.key
        for binding in operation.bindings
        if binding.location in ("body", "body_whole")
        and not is_form(operation.body)
    }
    required = operation.input_schema.get("required")
    for name in map(str, required) if isinstance(required, list) else ():
        if name not in arguments or (
            arguments[name] is None and name not in bodies
        ):
            raise ValueError(f"missing {name!r}")
    path = operation.path
    query: list[tuple[str, str]] = []
    headers: dict[str, str] = {}
    fields: dict[str, JsonValue] = {}
    whole: JsonValue = None
    whole_given = False
    for binding in operation.bindings:
        value = arguments.get(binding.key)
        if binding.location == "body":
            if binding.key in arguments:
                fields[binding.name] = value
        elif binding.location == "body_whole":
            whole_given = binding.key in arguments
            whole = value
        elif binding.location == "path":
            segment = _flat(value, ",", binding.explode)
            if segment in ("", ".", ".."):
                raise ValueError(f"{binding.key!r} cannot be {segment!r}")
            path = path.replace(
                "{" + binding.name + "}", percent_encoded(segment)
            )
        elif value is None:
            continue
        elif binding.location == "query":
            query.extend(_query_pairs(binding, value))
        else:
            header = _flat(value, ",", binding.explode)
            if any(char in header for char in "\r\n\x00"):
                raise ValueError(
                    f"{binding.key!r} cannot hold a line break or NUL"
                )
            headers[binding.name] = header
    whole_body = any(b.location == "body_whole" for b in operation.bindings)
    payload: JsonValue = (
        (whole if whole_given else None) if whole_body else fields
    )
    if is_form(operation.body) and payload is not None:
        if not isinstance(payload, dict):
            raise ValueError("a form body must be an object")
        encodings = {
            b.name: b for b in operation.bindings if b.location == "body"
        }
        pairs = tuple(
            pair
            for name, item in payload.items()
            if item is not None
            for pair in _query_pairs(
                encodings.get(name)
                or OpenAPIBinding(name, "body", name, "form", True),
                item,
            )
        )
        return OpenAPIRequest(path, tuple(query), headers, None, pairs or None)
    has_body = operation.body is not None and (whole_given or not whole_body)
    return OpenAPIRequest(
        path,
        tuple(query),
        headers,
        payload if has_body else None,
        None,
        has_body,
    )


def percent_encoded(text: str) -> str:
    """Percent-encode every byte but letters, digits and ``-._~``, RFC
    3986's unreserved characters.

    Args:
        text (str): the text.
    """
    return quote(text, safe="")


def _flat(
    value: JsonValue,
    sep: str,
    explode: bool,
    encode: Callable[[str], str] = str,
) -> str:
    """A list or object written as one value: items, each passed through
    ``encode``, joined by ``sep``; an object's keys and values alternate,
    or with ``explode`` read ``k=v``.
    """
    if isinstance(value, list):
        return sep.join(encode(scalar(item)) for item in value)
    if isinstance(value, dict):
        if explode:
            return sep.join(
                f"{encode(k)}={encode(scalar(v))}" for k, v in value.items()
            )
        return sep.join(
            encode(part) for k, v in value.items() for part in (k, scalar(v))
        )
    return encode(scalar(value))


def _query_pairs(
    binding: OpenAPIBinding, value: JsonValue
) -> list[tuple[str, str]]:
    """A query param's pairs in its style, percent-encoded."""
    if binding.style == "deepObject" and isinstance(value, dict):
        pairs = form_pairs({binding.name: value})
    elif binding.style == "form" and binding.explode:
        if isinstance(value, list):
            pairs = [(binding.name, scalar(item)) for item in value]
        elif isinstance(value, dict):
            pairs = [(k, scalar(v)) for k, v in value.items()]
        else:
            pairs = [(binding.name, scalar(value))]
    else:
        sep = {"spaceDelimited": "%20", "pipeDelimited": "%7C"}.get(
            str(binding.style), ","
        )
        return [
            (
                percent_encoded(binding.name),
                _flat(value, sep, False, percent_encoded),
            )
        ]
    return [(percent_encoded(k), percent_encoded(v)) for k, v in pairs]
