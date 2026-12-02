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

    A null query or header value is left out, a null body property or
    whole body is sent as null; each param, and each form field, is written in its
    style (a list repeats a ``form`` key, joins with commas in the path
    or a header); a path value is percent-encoded whole and may not be
    empty, ``.`` or ``..``, so it cannot leave its segment; an empty form
    sends no body.

    Args:
        operation (OpenAPIOperation): the operation.
        arguments (Mapping[str, JsonValue]): the command's object.

    Raises:
        ValueError: a key no binding takes, a path value missing, empty,
            ``.`` or ``..``, or a form body that is not an object.
    """
    keys = {binding.key for binding in operation.bindings}
    for key in arguments:
        if key not in keys:
            raise ValueError(f"unknown argument {key!r}")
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
            if value is None:
                raise ValueError(f"missing {binding.key!r}")
            segment = _flat(value, ",", binding.explode)
            if segment in ("", ".", ".."):
                raise ValueError(f"{binding.key!r} cannot be {segment!r}")
            path = path.replace(
                "{" + binding.name + "}", quote(segment, safe="")
            )
        elif value is None:
            continue
        elif binding.location == "query":
            query.extend(_query_pairs(binding, value))
        else:
            headers[binding.name] = _flat(value, ",", binding.explode)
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


def _flat(value: JsonValue, sep: str, explode: bool) -> str:
    """A list or object written as one value: items joined by ``sep``; an
    object's keys and values alternate, or with ``explode`` read ``k=v``.
    """
    if isinstance(value, list):
        return sep.join(scalar(item) for item in value)
    if isinstance(value, dict):
        if explode:
            return sep.join(f"{k}={scalar(v)}" for k, v in value.items())
        return sep.join(
            part for k, v in value.items() for part in (k, scalar(v))
        )
    return scalar(value)


def _query_pairs(
    binding: OpenAPIBinding, value: JsonValue
) -> list[tuple[str, str]]:
    """A query param's pairs in its style."""
    if binding.style == "deepObject" and isinstance(value, dict):
        return form_pairs({binding.name: value})
    if binding.style == "form" and binding.explode:
        if isinstance(value, list):
            return [(binding.name, scalar(item)) for item in value]
        if isinstance(value, dict):
            return [(k, scalar(v)) for k, v in value.items()]
        return [(binding.name, scalar(value))]
    sep = {"spaceDelimited": " ", "pipeDelimited": "|"}.get(
        str(binding.style), ","
    )
    return [(binding.name, _flat(value, sep, False))]
