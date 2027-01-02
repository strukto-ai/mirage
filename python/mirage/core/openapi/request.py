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

from collections.abc import Callable, Mapping, Sequence

from mirage.core.openapi.constants import JSON_MEDIA, OCTET_MEDIA
from mirage.core.openapi.form import form_pairs, is_form
from mirage.core.openapi.media import body_kind
from mirage.core.openapi.types import (
    OpenAPIBinding,
    OpenAPIOperation,
    OpenAPIPart,
    OpenAPIRequest,
)
from mirage.core.render.json import compact_json_text, value_text
from mirage.types import JsonValue
from mirage.utils.encoding import percent_encoded


def requires_cli(operation: OpenAPIOperation) -> bool:
    """Whether the operation takes workspace files, which only its command
    reads.

    Args:
        operation (OpenAPIOperation): the selected operation.
    """
    return any(binding.style == "file" for binding in operation.bindings)


def _is_whole(operation: OpenAPIOperation, key: str) -> bool:
    return any(
        b.location == "body_whole" and b.key == key for b in operation.bindings
    )


def request_of(
    operation: OpenAPIOperation,
    arguments: Mapping[str, JsonValue],
    files: Mapping[str, Sequence[tuple[str, bytes]]] | None = None,
    stdin: bytes | None = None,
) -> OpenAPIRequest:
    """Split a command's JSON object into the request it describes.

    A required key must be given, and outside a JSON body not as null; a
    required key the spec gives a default and the command leaves out is
    sent as that default; an
    optional null query or header value is left out, a null body property
    or whole body is sent as null; each param, and each form field, is written in its
    style (a list repeats a ``form`` key, joins with commas in the path
    or a header); a path value is percent-encoded whole and may not be
    empty, ``.`` or ``..``, so it cannot leave its segment; the query and
    form pairs come percent-encoded, each list item before it is joined,
    so an item's own comma stays apart from the delimiter; an empty form
    sends no body. A param written as JSON ``content`` sends its value
    as compact JSON text; cookies go in one ``Cookie`` header, each value
    percent-encoded. A multipart body sends a part per field: a file
    field's files from ``files``, a list of scalars as one part an item,
    an object as a JSON part, and a field with a style of its own as a
    form would; any other body type sends its file's bytes or its text,
    else ``stdin``.

    Args:
        operation (OpenAPIOperation): the operation.
        arguments (Mapping[str, JsonValue]): the command's object.
        files (Mapping[str, Sequence[tuple[str, bytes]]] | None): each
            file field's files, by key, as name and bytes.
        stdin (bytes | None): standard input, the body of an operation
            whose media type is neither JSON, a form nor multipart where
            the command's object gives none.

    Raises:
        ValueError: a key no binding takes, a required key missing, a path
            value empty, ``.`` or ``..``, a header value holding a line break or NUL,
            or a form body that is not an object.
    """
    keys = {binding.key for binding in operation.bindings}
    for key in arguments:
        if key not in keys:
            raise ValueError(f"unknown argument {key!r}")
    kind = body_kind(operation.body)
    bodies = {
        binding.key
        for binding in operation.bindings
        if binding.location in ("body", "body_whole") and kind == "json"
    }
    required = operation.input_schema.get("required")
    properties = operation.input_schema.get("properties")
    for name in map(str, required) if isinstance(required, list) else ():
        if kind == "raw" and stdin is not None and _is_whole(operation, name):
            continue
        prop = properties.get(name) if isinstance(properties, dict) else None
        if (
            name not in arguments
            and isinstance(prop, dict)
            and "default" in prop
        ):
            arguments = {**arguments, name: prop["default"]}
        if name not in arguments or (
            arguments[name] is None and name not in bodies
        ):
            raise ValueError(f"missing {name!r}")
    path = operation.path
    query: list[tuple[str, str]] = []
    headers: dict[str, str] = {}
    cookies: list[str] = []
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
            segment = _written(binding, value, ",")
            if segment in ("", ".", ".."):
                raise ValueError(f"{binding.key!r} cannot be {segment!r}")
            path = path.replace(
                "{" + binding.name + "}", percent_encoded(segment)
            )
        elif value is None:
            continue
        elif binding.location == "query":
            query.extend(_styled_pairs(binding, value))
        elif binding.location == "cookie":
            cookies += _cookie_pairs(binding, value)
        else:
            header = _written(binding, value, ",")
            if any(char in header for char in "\r\n\x00"):
                raise ValueError(
                    f"{binding.key!r} cannot hold a line break or NUL"
                )
            headers[binding.name] = header
    if cookies:
        headers["Cookie"] = "; ".join(cookies)
    whole_body = any(b.location == "body_whole" for b in operation.bindings)
    payload: JsonValue = (
        (whole if whole_given else None) if whole_body else fields
    )
    if kind == "multipart":
        parts = _parts_of(operation, fields, files or {})
        return OpenAPIRequest(
            path, tuple(query), headers, None, None, parts=parts
        )
    if kind == "raw":
        raw = stdin if whole is None else value_text(whole).encode()
        if files:
            raw = next(iter(files.values()))[0][1]
        return OpenAPIRequest(path, tuple(query), headers, None, None, raw=raw)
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
            for pair in _styled_pairs(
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


def _written(binding: OpenAPIBinding, value: JsonValue, sep: str) -> str:
    """A path or header value as one string: JSON text for a param written
    as JSON ``content``, else its items joined by ``sep``."""
    if binding.style == "json":
        return compact_json_text(value)
    return _flat(value, sep, binding.explode)


def _parts_of(
    operation: OpenAPIOperation,
    fields: Mapping[str, JsonValue],
    files: Mapping[str, Sequence[tuple[str, bytes]]],
) -> tuple[OpenAPIPart, ...]:
    """A multipart body's parts, in the operation's field order: a file
    field's files, a field whose encoding names a style one part for each
    pair a form would send, one whose encoding names a JSON type one JSON
    part, a list of scalars one part an item, an object or a list of
    objects one JSON part, any other value its text; a null or absent
    field sends nothing."""
    properties = operation.input_schema.get("properties")
    schemas = properties if isinstance(properties, dict) else {}
    parts: list[OpenAPIPart] = []
    for binding in operation.bindings:
        if binding.location != "body":
            continue
        if binding.style == "file":
            media = binding.content_type or _file_type(
                schemas.get(binding.key)
            )
            parts.extend(
                OpenAPIPart(binding.name, data, filename, media)
                for filename, data in files.get(binding.key, ())
            )
            continue
        value = fields.get(binding.name)
        if value is None:
            continue
        if binding.style is not None:
            parts.extend(
                OpenAPIPart(name, item.encode())
                for name, item in _styled_pairs(binding, value, str)
            )
            continue
        if (
            binding.content_type is not None
            and body_kind(binding.content_type) == "json"
        ):
            parts.append(
                OpenAPIPart(
                    binding.name,
                    compact_json_text(value).encode(),
                    content_type=binding.content_type,
                )
            )
            continue
        if isinstance(value, list) and not any(
            isinstance(item, (dict, list)) for item in value
        ):
            parts.extend(
                OpenAPIPart(
                    binding.name,
                    value_text(item).encode(),
                    content_type=binding.content_type,
                )
                for item in value
                if item is not None
            )
        elif isinstance(value, (dict, list)):
            parts.append(
                OpenAPIPart(
                    binding.name,
                    compact_json_text(value).encode(),
                    content_type=binding.content_type or JSON_MEDIA,
                )
            )
        else:
            parts.append(
                OpenAPIPart(
                    binding.name,
                    value_text(value).encode(),
                    content_type=binding.content_type,
                )
            )
    return tuple(parts)


def _file_type(schema: JsonValue) -> str:
    """The media type a file part is sent as: the schema's
    ``contentMediaType``, or ``application/octet-stream``; a list's,
    one that also allows ``null`` included, is its items'."""
    if not isinstance(schema, dict):
        return OCTET_MEDIA
    kind = schema.get("type")
    if "array" in (kind if isinstance(kind, list) else [kind]):
        return _file_type(schema.get("items"))
    media = schema.get("contentMediaType")
    return (
        media if isinstance(media, str) and "*" not in media else OCTET_MEDIA
    )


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
        return sep.join(encode(value_text(item)) for item in value)
    if isinstance(value, dict):
        if explode:
            return sep.join(
                f"{encode(k)}={encode(value_text(v))}"
                for k, v in value.items()
            )
        return sep.join(
            encode(part)
            for k, v in value.items()
            for part in (k, value_text(v))
        )
    return encode(value_text(value))


def _cookie_pairs(binding: OpenAPIBinding, value: JsonValue) -> list[str]:
    """A cookie param's ``name=value`` pairs, each value percent-encoded:
    JSON text for one written as ``content``; with ``explode``, a list one
    pair an item under its name and an object one pair a key, as OpenAPI
    3.2's ``cookie`` style writes them; else one pair, its items joined by
    commas."""
    if binding.style == "json":
        return [f"{binding.name}={percent_encoded(compact_json_text(value))}"]
    if binding.explode and isinstance(value, list):
        return [
            f"{binding.name}={percent_encoded(value_text(item))}"
            for item in value
        ]
    if binding.explode and isinstance(value, dict):
        return [
            f"{percent_encoded(key)}={percent_encoded(value_text(item))}"
            for key, item in value.items()
        ]
    return [f"{binding.name}={_flat(value, ',', False, percent_encoded)}"]


def _styled_pairs(
    binding: OpenAPIBinding,
    value: JsonValue,
    encode: Callable[[str], str] = percent_encoded,
) -> list[tuple[str, str]]:
    """A query param's or form field's pairs in its style, each name and
    value passed through ``encode``. ``deepObject`` writes a list as it does
    an object, each item under its index (``expand[0]``), as Stripe takes
    one."""
    name, style = binding.name, binding.style
    if style == "json":
        return [(encode(name), encode(compact_json_text(value)))]
    if style == "deepObject" and isinstance(value, (dict, list)):
        pairs = form_pairs({name: value})
    elif style == "form" and binding.explode:
        if isinstance(value, list):
            pairs = [(name, value_text(item)) for item in value]
        elif isinstance(value, dict):
            pairs = [(k, value_text(v)) for k, v in value.items()]
        else:
            pairs = [(name, value_text(value))]
    else:
        joins = {"spaceDelimited": encode(" "), "pipeDelimited": encode("|")}
        sep = joins.get(str(style), ",")
        return [(encode(name), _flat(value, sep, False, encode))]
    return [(encode(k), encode(v)) for k, v in pairs]
