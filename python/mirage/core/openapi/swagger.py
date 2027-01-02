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
from typing import Any

from mirage.core.openapi.constants import (
    FORM_MEDIA,
    JSON_MEDIA,
    MULTIPART_MEDIA,
)
from mirage.core.openapi.media import body_kind
from mirage.core.openapi.pointer import resolved
from mirage.utils.records import as_array

# The OpenAPI styles of the list formats no comma joins; any other format
# keeps its name, which no style has.
STYLES = {"ssv": "spaceDelimited", "pipes": "pipeDelimited"}
# A parameter's own keys. Swagger writes its schema's keys among them.
PARAMETER_KEYS = frozenset(
    {"name", "in", "required", "collectionFormat", "allowEmptyValue"}
)


def _styled(param: Mapping[str, Any]) -> dict[str, Any]:
    """How a parameter's list is written, as an OpenAPI ``style`` and
    ``explode``."""
    if param.get("type") != "array":
        return {}
    named = param.get("collectionFormat")
    format_ = named if isinstance(named, str) else "csv"
    if format_ == "multi":
        return {"style": "form", "explode": True}
    if format_ == "csv" and param.get("in") in ("path", "header"):
        return {"explode": False}
    style = "form" if format_ == "csv" else STYLES.get(format_, format_)
    return {"style": style, "explode": False}


def _schema_of(param: Mapping[str, Any]) -> dict[str, Any]:
    """A parameter's schema; a file's is a binary string."""
    schema = {k: v for k, v in param.items() if k not in PARAMETER_KEYS}
    if schema.get("type") == "file":
        return {**schema, "type": "string", "format": "binary"}
    return schema


def _content_of(
    document: Mapping[str, Any],
    op: Mapping[str, Any],
    key: str,
    entry: dict[str, Any],
) -> dict[str, Any]:
    """The media types an operation names, else the document's, else JSON,
    each with ``entry``."""
    listed = op.get(key)
    listed = document.get(key) if listed is None else listed
    named = [media for media in as_array(listed) if isinstance(media, str)]
    return {media: entry for media in named or [JSON_MEDIA]}


def _form_body(
    content: Mapping[str, Any], fields: Sequence[Mapping[str, Any]]
) -> dict[str, Any]:
    """The body a form's fields make: multipart where one is a file, or the
    operation takes no other form."""
    kinds = [body_kind(media) for media in content]
    multipart = any(field.get("type") == "file" for field in fields) or (
        "multipart" in kinds and "form" not in kinds
    )
    required = [f.get("name") for f in fields if f.get("required") is True]

    def named(value_of: Callable[[Mapping[str, Any]], Any]) -> dict[str, Any]:
        return {str(field.get("name")): value_of(field) for field in fields}

    schema = {
        "type": "object",
        "properties": named(_schema_of),
        "required": required,
    }
    media = MULTIPART_MEDIA if multipart else FORM_MEDIA
    return {
        "required": bool(required),
        "content": {media: {"schema": schema, "encoding": named(_styled)}},
    }


def upgraded(
    document: Mapping[str, Any],
    item: Mapping[str, Any],
    op: Mapping[str, Any],
) -> dict[str, Any]:
    """A Swagger 2.0 operation's request as OpenAPI 3.0 writes one, its
    path's parameters joined with its own: a ``body`` parameter, or the
    ``formData`` ones together, become its ``requestBody``, and every other
    takes its keywords under ``schema``. Schemas keep their references and
    their keywords.

    Args:
        document (Mapping[str, Any]): the spec.
        item (Mapping[str, Any]): the operation's path item.
        op (Mapping[str, Any]): the operation.

    Raises:
        OpenAPISpecError: a parameter's reference points at none.
    """
    parameters: list[dict[str, Any]] = []
    fields: dict[str, dict[str, Any]] = {}
    out: dict[str, Any] = {**op, "parameters": parameters}
    for raw in [
        *as_array(item.get("parameters")),
        *as_array(op.get("parameters")),
    ]:
        param = resolved(document, raw)
        location = param.get("in")
        if location == "formData":
            fields[str(param.get("name"))] = param
        elif location == "body":
            media = {"schema": param.get("schema")}
            out["requestBody"] = {
                "description": param.get("description"),
                "required": param.get("required"),
                "content": _content_of(document, op, "consumes", media),
            }
        else:
            parameters.append(
                {
                    "name": param.get("name"),
                    "in": location,
                    "description": param.get("description"),
                    "required": param.get("required"),
                    "schema": _schema_of(param),
                    **_styled(param),
                }
            )
    if fields:
        out["requestBody"] = _form_body(
            _content_of(document, op, "consumes", {}), list(fields.values())
        )
    return out


def answer_content(
    document: Mapping[str, Any],
    op: Mapping[str, Any],
    answer: Mapping[str, Any],
) -> dict[str, Any]:
    """A Swagger 2.0 answer's ``content``, as OpenAPI 3.0 writes it: its
    schema under each type the operation produces.

    Args:
        document (Mapping[str, Any]): the spec.
        op (Mapping[str, Any]): the operation.
        answer (Mapping[str, Any]): one of its answers.
    """
    entry = {"schema": answer.get("schema")}
    return _content_of(document, op, "produces", entry)
