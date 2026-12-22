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
import logging
import re
from collections.abc import Callable, Mapping, Sequence
from dataclasses import replace
from typing import Any, Literal
from urllib.parse import unquote

from mirage.core.openapi.constants import (
    COOKIE_NAME,
    LITERAL_KEYS,
    MAP_KEYS,
    MAX_OPERATIONS,
    MAX_SCHEMA_DEPTH,
    MAX_SCHEMA_NODES,
    MAX_SPEC_NODES,
    METHODS,
    NODE_CHARS,
    RESERVED_HEADERS,
    STYLES,
)
from mirage.core.openapi.errors import OpenAPISpecError
from mirage.core.openapi.form import is_form
from mirage.core.openapi.media import base_of, body_kind
from mirage.core.openapi.types import (
    Location,
    OpenAPIBinding,
    OpenAPIOperation,
    OpenAPISource,
)
from mirage.types import JsonValue
from mirage.utils.naming import slug

logger = logging.getLogger(__name__)

_Found = tuple[str, str, Mapping[str, Any], Mapping[str, Any]]
_Entry = tuple[str, Location, str, Any, bool]


def load_document(text: str) -> dict[str, Any]:
    """A spec's text, JSON or YAML, as a mapping.

    Args:
        text (str): the spec as fetched or read.

    Raises:
        OpenAPISpecError: the text is not a JSON or YAML mapping.
    """
    try:
        document = json.loads(text)
    except ValueError:
        logger.debug("the spec is not JSON; reading it as YAML", exc_info=True)
    else:
        if not isinstance(document, dict):
            raise OpenAPISpecError("the spec is not a JSON or YAML mapping")
        return document
    import yaml  # noqa: PLC0415 - cold start

    from mirage.utils.yaml import parse_yaml  # noqa: PLC0415 - cold start

    try:
        document = parse_yaml(text)
    except yaml.YAMLError as error:
        raise OpenAPISpecError(
            "the spec is not a JSON or YAML mapping"
        ) from error
    if not isinstance(document, dict):
        raise OpenAPISpecError("the spec is not a JSON or YAML mapping")
    return document


def command_name(operation_id: str | None, method: str, path: str) -> str:
    """The subcommand an operation becomes: its operationId, else its
    method and path, in lower-case words joined by dashes.

    Args:
        operation_id (str | None): the operation's operationId.
        method (str): its HTTP method.
        path (str): its path template.
    """
    name = slug(operation_id) if isinstance(operation_id, str) else ""
    return name or slug(f"{method} {path}")


def build_source(
    document: Mapping[str, Any],
    tags: Sequence[str] | None = None,
    operations: Sequence[str] | None = None,
    base_url: str | None = None,
    unsupported: Literal["skip", "refuse"] = "skip",
    check: Callable[[OpenAPIOperation], str | None] | None = None,
) -> OpenAPISource:
    """The operations of an OpenAPI 3 document as commands.

    With neither ``tags`` nor ``operations`` every operation is selected;
    with either, the union of what they select.

    Args:
        document (Mapping[str, Any]): the parsed spec.
        tags (Sequence[str] | None): select operations with any of these
            tags.
        operations (Sequence[str] | None): select these operations, by
            operationId or command name.
        base_url (str | None): where every call goes; an operation whose
            own servers include it is not left out for naming them.
        unsupported (Literal["skip", "refuse"]): ``skip`` leaves out an
            operation that cannot become a command (no description,
            servers of its own, a body or parameter the CLI cannot send,
            or one ``check`` turns down) and logs why; ``refuse`` refuses
            the spec over it.
        check (Callable[[OpenAPIOperation], str | None] | None): why an
            operation still cannot become a command, such as an input
            with no option name of its own; None takes every one.

    Raises:
        OpenAPISpecError: not an OpenAPI 3 document, a selection that is
            empty, unknown or too large, a ``$ref`` outside the document
            or to nothing, an operation named in ``operations`` that
            cannot become a command, any that cannot under ``refuse``,
            no selected operation that can, or selected operations whose
            schemas together expand past ``MAX_SPEC_NODES``.
    """
    version = document.get("openapi")
    if not isinstance(version, str) or not version.startswith("3."):
        if "swagger" in document:
            raise OpenAPISpecError(
                "Swagger 2.0 is not supported; convert the spec to OpenAPI 3"
            )
        raise OpenAPISpecError("not an OpenAPI 3 document")
    selected = _select(_found(document), tags, operations)
    if not selected:
        raise OpenAPISpecError("no operations selected")
    if len(selected) > MAX_OPERATIONS:
        raise OpenAPISpecError(
            f"more than {MAX_OPERATIONS} operations selected; narrow them "
            "with tags or operations"
        )
    wanted = set(operations or ())
    built: list[OpenAPIOperation] = []
    skipped: list[tuple[str, str]] = []
    spent = 0
    output_budget = MAX_SPEC_NODES
    for path, method, item, op in selected:
        name = command_name(op.get("operationId"), method, path)
        budget = [MAX_SCHEMA_NODES]
        made = _command_of(
            document, base_url, name, path, method, item, op, budget
        )
        spent += MAX_SCHEMA_NODES - budget[0]
        if isinstance(made, OpenAPIOperation) and check is not None:
            made = check(made) or made
        if spent > MAX_SPEC_NODES:
            raise OpenAPISpecError(
                f"the selected operations' schemas expand past "
                f"{MAX_SPEC_NODES} nodes; narrow them with tags or operations"
            )
        if isinstance(made, OpenAPIOperation):
            if output_budget > 0:
                budget = [min(output_budget, MAX_SCHEMA_NODES)]
                before = budget[0]
                output = _response_schema(document, op, budget)
                output_budget -= before - budget[0]
                if output is not None:
                    made = replace(made, output_schema=output)
            built.append(made)
            continue
        if _names_of(op, method, path) & wanted:
            raise OpenAPISpecError(
                f"operation {name!r} cannot become a command: {made}"
            )
        skipped.append((name, made))
    problems = ", ".join(f"{name} ({reason})" for name, reason in skipped)
    if not built:
        raise OpenAPISpecError(
            "no selected operation can become a command: " + problems
        )
    if skipped and unsupported == "refuse":
        raise OpenAPISpecError(
            "operations that cannot become commands: " + problems
        )
    for name, reason in skipped:
        logger.debug("skipping operation %r: %s", name, reason)
    return OpenAPISource(
        title=str((document.get("info") or {}).get("title") or ""),
        operations=tuple(built),
    )


def _response_schema(
    document: Mapping[str, Any], op: Mapping[str, Any], budget: list[int]
) -> dict[str, JsonValue] | None:
    """Read one unambiguous JSON success schema without requiring it for CLI use."""
    replies = [
        value
        for key, value in _doc_of(op.get("responses")).items()
        if re.fullmatch(r"2(?:[0-9]{2}|XX)", str(key))
    ]
    if len(replies) != 1:
        return None
    try:
        reply = _doc_of(_expand(document, replies[0], (), budget))
    except (OpenAPISpecError, _TooLarge):
        logger.debug("skipping unsupported OpenAPI response schema")
        return None
    content = _doc_of(reply.get("content"))
    if len(content) != 1:
        return None
    media, value = next(iter(content.items()))
    if not isinstance(media, str) or body_kind(media) != "json":
        return None
    schema = _doc_of(value).get("schema")
    if not isinstance(schema, dict):
        return None
    if document["openapi"].startswith("3.0."):
        _normalize_v30(schema, False)
    return schema


def _normalize_v30(schema: Any, json_body: bool) -> None:
    """Translate OpenAPI 3.0 keywords on the expanded schema only.

    Args:
        schema (Any): a generated schema, independent of the source document.
        json_body (bool): use a JSON option to send an explicit null.
    """
    if not isinstance(schema, dict):
        return
    kind = schema.get("type")
    if schema.pop("nullable", False) is True and isinstance(kind, str):
        if json_body and "anyOf" not in schema:
            del schema["type"]
            schema["anyOf"] = [{"type": kind}, {"const": None}]
        else:
            schema["type"] = [kind, "null"]
    for bound, exclusive in (
        ("minimum", "exclusiveMinimum"),
        ("maximum", "exclusiveMaximum"),
    ):
        if isinstance(schema.get(exclusive), bool):
            if schema.pop(exclusive) and bound in schema:
                schema[exclusive] = schema.pop(bound)
    properties = schema.get("properties")
    if isinstance(properties, dict):
        for child in properties.values():
            _normalize_v30(child, json_body)
    for key in ("items", "additionalProperties", "not"):
        if key in schema:
            _normalize_v30(schema[key], json_body)
    for key in ("allOf", "oneOf", "anyOf"):
        branches = schema.get(key)
        if isinstance(branches, list):
            for child in branches:
                _normalize_v30(child, json_body)


def _command_of(
    document: Mapping[str, Any],
    base_url: str | None,
    name: str,
    path: str,
    method: str,
    item: Mapping[str, Any],
    op: Mapping[str, Any],
    budget: list[int],
) -> OpenAPIOperation | str:
    """The command an operation becomes, or why it cannot become one;
    expanding its schemas spends ``budget``."""
    text = "\n".join(
        part
        for part in (
            str(op.get("summary") or "").strip(),
            str(op.get("description") or "").strip(),
        )
        if part
    )
    if not text:
        return "no description"
    if _own_servers(document, item, op, base_url):
        return "names its own servers"
    try:
        params = _params_of(document, item, op, budget)
        body = _expand(document, op.get("requestBody") or {}, (), budget)
    except _TooLarge as error:
        return str(error)
    params += _undeclared(path, params)
    content = body.get("content") or {}
    if (
        method.upper() in ("GET", "HEAD")
        and body.get("required") is not True
        and not any(
            isinstance(media, Mapping) and "schema" in media
            for media in content.values()
        )
    ):
        content = {}
    unsendable = _unsendable(method, path, params, content)
    if unsendable is not None:
        return unsendable
    operation_id = op.get("operationId")
    operation = _operation(
        name,
        operation_id if isinstance(operation_id, str) else None,
        text,
        method,
        path,
        params,
        body,
        content,
        document["openapi"].startswith("3.0."),
    )
    keys = [binding.key for binding in operation.bindings]
    doubled = next((key for key in keys if keys.count(key) > 1), None)
    if doubled is not None:
        return f"two inputs become {doubled!r}"
    return operation


def _own_servers(
    document: Mapping[str, Any],
    item: Mapping[str, Any],
    op: Mapping[str, Any],
    base_url: str | None,
) -> bool:
    """Whether an operation's or its path's servers name a URL the spec's
    own do not: its calls belong elsewhere, never at ``base_url``. One of
    them being ``base_url`` itself, trailing ``/`` aside, keeps them."""
    shared = {
        server.get("url")
        for server in document.get("servers") or ()
        if isinstance(server, dict)
    }
    servers = op.get("servers") or item.get("servers") or ()
    if base_url is not None and any(
        isinstance(server, dict)
        and str(server.get("url")).rstrip("/") == base_url.rstrip("/")
        for server in servers
    ):
        return False
    return any(
        not isinstance(server, dict) or server.get("url") not in shared
        for server in servers
    )


def _found(document: Mapping[str, Any]) -> list[_Found]:
    found: list[_Found] = []
    for path, item in (document.get("paths") or {}).items():
        if path.startswith("x-"):
            continue
        if not isinstance(item, dict):
            raise OpenAPISpecError(f"path {path!r} is not a mapping")
        if "$ref" in item:
            item = _path_item(document, item)
        for method in METHODS:
            op = item.get(method)
            if op is None:
                continue
            if not isinstance(op, dict):
                raise OpenAPISpecError(
                    f"{method.upper()} {path} is not an operation"
                )
            found.append((path, method, item, op))
    return found


def _path_item(
    document: Mapping[str, Any],
    item: Mapping[str, Any],
    seen: tuple[str, ...] = (),
) -> dict[str, Any]:
    """A referenced path item, its chain of references followed and its
    operations left as written so only the selected ones are expanded."""
    ref = item["$ref"]
    if not isinstance(ref, str) or not ref.startswith("#/"):
        raise OpenAPISpecError(f"only local $ref is supported: {ref!r}")
    if ref in seen:
        raise OpenAPISpecError(
            f"path item $ref {seen[0]!r} refers back to itself"
        )
    target = _pointer(document, ref)
    if not isinstance(target, dict):
        raise OpenAPISpecError(f"$ref {ref!r} is not a path item")
    if "$ref" in target:
        target = _path_item(document, target, (*seen, ref))
    return {**target, **{k: v for k, v in item.items() if k != "$ref"}}


def _select(
    found: list[_Found],
    tags: Sequence[str] | None,
    operations: Sequence[str] | None,
) -> list[_Found]:
    if tags is None and operations is None:
        return found
    wanted = set(operations or ())
    tagged = set(tags or ())
    known: set[str] = set()
    seen_tags: set[str] = set()
    selected: list[_Found] = []
    for entry in found:
        path, method, _, op = entry
        names = _names_of(op, method, path)
        known |= names
        op_tags = {str(tag) for tag in op.get("tags") or ()}
        seen_tags |= op_tags
        if names & wanted or tagged & op_tags:
            selected.append(entry)
    for name in operations or ():
        if name not in known:
            raise OpenAPISpecError(f"no operation named {name!r}")
    for tag in tags or ():
        if tag not in seen_tags:
            raise OpenAPISpecError(f"no operation tagged {tag!r}")
    return selected


def _names_of(op: Mapping[str, Any], method: str, path: str) -> set[str]:
    """What ``operations`` may call an operation: its command name, and
    its operationId when it has one."""
    operation_id = op.get("operationId")
    names = {command_name(operation_id, method, path)}
    if isinstance(operation_id, str):
        names.add(operation_id)
    return names


def _params_of(
    document: Mapping[str, Any],
    item: Mapping[str, Any],
    op: Mapping[str, Any],
    budget: list[int],
) -> list[dict[str, Any]]:
    merged: dict[tuple[str, str], dict[str, Any]] = {}
    for raw in [
        *(item.get("parameters") or ()),
        *(op.get("parameters") or ()),
    ]:
        param = _expand(document, raw, (), budget)
        merged[(str(param.get("in")), str(param.get("name")))] = param
    return [
        param
        for param in merged.values()
        if not (
            param.get("in") == "header"
            and str(param.get("name")).lower() in RESERVED_HEADERS
        )
    ]


def _undeclared(
    path: str, params: list[dict[str, Any]]
) -> list[dict[str, Any]]:
    """A required string path parameter for each placeholder the spec's
    path holds but no parameter declares, as LangSmith's ``{owner}``:
    the call cannot be made without a value for it.

    Args:
        path (str): the path template.
        params (list[dict[str, Any]]): the declared parameters.
    """
    declared = {str(p.get("name")) for p in params if p.get("in") == "path"}
    return [
        {
            "name": placeholder,
            "in": "path",
            "required": True,
            "schema": {"type": "string"},
            "description": f"The {{{placeholder}}} part of the path.",
        }
        for placeholder in dict.fromkeys(re.findall(r"\{([^}]+)\}", path))
        if placeholder not in declared
    ]


def _media_of(content: Mapping[str, Any]) -> tuple[str, Any] | None:
    """The body media type the CLI sends: JSON or a form first, then
    multipart, then the first of any other type, whose bytes come from
    standard input."""
    for wanted in (("json", "form"), ("multipart",), ("raw",)):
        for media, value in content.items():
            if body_kind(media) in wanted:
                return media, value
    return None


def _param_content(param: Mapping[str, Any]) -> tuple[str, Any] | None:
    """A parameter written as ``content``: its one media type and that
    type's entry; None for one written with a schema."""
    content = param.get("content")
    if not isinstance(content, Mapping) or len(content) != 1:
        return None
    media, value = next(iter(content.items()))
    return str(media), value


def _part_type(encoding: Any) -> str | None:
    """The first concrete media type a multipart field's ``encoding``
    names (``contentType`` may list several, or a range such as
    ``image/*``), if any."""
    listed = _doc_of(encoding).get("contentType")
    for media in str(listed or "").split(","):
        media = media.strip()
        if media and "*" not in media:
            return media
    return None


def _is_file(schema: Any) -> bool:
    """Whether a multipart property is a file: a binary string
    (``format: binary``, or 3.1's ``contentMediaType`` with no
    ``contentEncoding``), or a list of them; a 3.1 type list that also
    allows ``null`` reads as its one other type."""
    if not isinstance(schema, Mapping):
        return False
    kind = schema.get("type", "string")
    if isinstance(kind, list):
        others = [item for item in kind if item != "null"]
        kind = others[0] if len(others) == 1 else None
    if kind == "array":
        return _is_file(schema.get("items"))
    return kind == "string" and (
        schema.get("format") == "binary"
        or ("contentMediaType" in schema and "contentEncoding" not in schema)
    )


def _unsendable(
    method: str,
    path: str,
    params: list[dict[str, Any]],
    content: Mapping[str, Any],
) -> str | None:
    """Why an operation cannot be sent as written, or None; TypeScript's
    fetch sends neither TRACE nor a body on GET or HEAD, so neither host
    does, unless that body is a form that can carry no field: no
    properties and ``additionalProperties: false``, as Stripe declares on
    every GET, which sends nothing. An optional GET or HEAD body with no
    schema (GitHub's ``repos-get-content``) is read as none before this
    check."""
    if method.upper() == "TRACE":
        return "TRACE method"
    if not path.startswith("/"):
        return f"path {path!r} does not start with /"
    for param in params:
        name = param.get("name")
        if not isinstance(name, str) or not name:
            return "parameter without a name"
        if param.get("in") not in ("path", "query", "header", "cookie"):
            return (
                f"parameter {name!r} is not in path, query, header or cookie"
            )
        if param.get("in") == "cookie" and not re.fullmatch(COOKIE_NAME, name):
            return f"cookie parameter {name!r} is not a cookie name"
        if "content" in param:
            written = _param_content(param)
            if written is None:
                return (
                    f"parameter {name!r} in {param['in']} is written as "
                    "content of other than one media type"
                )
            if body_kind(written[0]) != "json" and not base_of(
                written[0]
            ).startswith("text/"):
                return (
                    f"parameter {name!r} in {param['in']} is written as "
                    f"{written[0]}"
                )
            continue
        style, _ = _style_of(param)
        if style not in STYLES[param["in"]]:
            return f"parameter {name!r} in {param['in']} uses style {style!r}"
    media = _media_of(content)
    if media is not None and method.upper() in ("GET", "HEAD"):
        schema = _doc_of((media[1] or {}).get("schema"))
        if not (
            is_form(media[0])
            and _flattens(schema)
            and not schema["properties"]
            and schema.get("additionalProperties") is False
        ):
            return f"body on {method.upper()}"
    if media is not None and body_kind(media[0]) == "multipart":
        if not _flattens(_doc_of((media[1] or {}).get("schema"))):
            return "multipart body that is not an object of named fields"
    if media is not None and is_form(media[0]):
        schema = _doc_of((media[1] or {}).get("schema"))
        if schema.get("type", "object") != "object":
            return "form body that is not an object"
        for prop, encoding in ((media[1] or {}).get("encoding") or {}).items():
            style, explode = _style_of({"in": "query", **encoding})
            if style not in STYLES["query"]:
                return f"form field {prop!r} uses style {style!r}"
            if (style, explode) != ("form", True) and not _flattens(schema):
                return f"form field {prop!r} sets an encoding on a body taken whole"
    return None


def _doc_of(value: Any) -> dict[str, Any]:
    """A copy of a mapping, or ``{}``: a boolean schema (3.1) reads as any
    value."""
    return dict(value) if isinstance(value, Mapping) else {}


def _closed(extra: Any) -> bool:
    """Whether a keyword that may open an object to more keys leaves it
    closed."""
    return extra in (None, False)


def _flattens(schema: Mapping[str, Any]) -> bool:
    """Whether a body's properties become the command's own keys: an
    object of fixed properties, open to no other key and never null."""
    return (
        isinstance(schema.get("properties"), dict)
        and schema.get("type", "object") == "object"
        and _closed(schema.get("additionalProperties"))
        and _closed(schema.get("unevaluatedProperties"))
        and not schema.get("patternProperties")
        and not schema.get("nullable")
        and not {"allOf", "oneOf", "anyOf"} & schema.keys()
    )


def _style_of(param: Mapping[str, Any]) -> tuple[str, bool]:
    """How a parameter's value is written, and whether a list or object
    spreads; ``json`` for one written as JSON ``content``."""
    written = _param_content(param)
    if written is not None and body_kind(written[0]) == "json":
        return "json", False
    style = str(
        param.get("style")
        or ("form" if param["in"] in ("query", "cookie") else "simple")
    )
    return style, bool(param.get("explode", style == "form"))


def _operation(
    name: str,
    operation_id: str | None,
    text: str,
    method: str,
    path: str,
    params: list[dict[str, Any]],
    body: Mapping[str, Any],
    content: Mapping[str, Any],
    openapi_30: bool,
) -> OpenAPIOperation:
    styles = {
        (param["in"], str(param["name"])): _style_of(param) for param in params
    }
    entries: list[_Entry] = []
    for param in params:
        written = _param_content(param)
        schema = _doc_of(
            param.get("schema")
            if written is None
            else (written[1] or {}).get("schema")
        )
        if written is not None and body_kind(written[0]) != "json":
            schema = {"type": "string"}
        if param.get("description"):
            schema["description"] = param["description"]
        entries.append(
            (
                str(param["name"]),
                param["in"],
                str(param["name"]),
                schema,
                bool(param.get("required")) or param["in"] == "path",
            )
        )
    media = _media_of(content)
    kind = media[0] if media is not None else None
    if media is not None and is_form(media[0]):
        for prop, encoding in ((media[1] or {}).get("encoding") or {}).items():
            styles[("body", prop)] = _style_of({"in": "query", **encoding})
    part_types: dict[str, str] = {}
    if media is not None and body_kind(media[0]) == "multipart":
        schema = _doc_of((media[1] or {}).get("schema"))
        encodings = _doc_of((media[1] or {}).get("encoding"))
        for prop, value in schema["properties"].items():
            if _is_file(value):
                styles[("body", prop)] = ("file", False)
            part_type = _part_type(encodings.get(prop))
            if part_type is not None:
                part_types[prop] = part_type
    if media is not None and body_kind(media[0]) != "raw":
        schema = _doc_of((media[1] or {}).get("schema"))
        needed = bool(body.get("required"))
        if _flattens(schema):
            wanted = set(schema.get("required") or ()) if needed else set()
            entries += [
                (prop, "body", prop, value, prop in wanted)
                for prop, value in schema["properties"].items()
            ]
        else:
            entries.append(("body", "body_whole", "body", schema, needed))
    if openapi_30:
        for _, location, own, prop, _ in entries:
            if styles.get((location, own), (None, False))[0] == "file":
                prop.pop("nullable", None)
                continue
            _normalize_v30(
                prop, location in ("body", "body_whole") and not is_form(kind)
            )
    counts: dict[str, int] = {}
    for key, *_ in entries:
        counts[key] = counts.get(key, 0) + 1
    entries = [
        (
            f"{key}__{location}"
            if counts[key] > 1 and location not in ("body", "body_whole")
            else key,
            location,
            own,
            schema,
            required,
        )
        for key, location, own, schema, required in entries
    ]
    input_schema: dict[str, JsonValue] = {
        "type": "object",
        "properties": {key: schema for key, _, _, schema, _ in entries},
    }
    required_keys: list[JsonValue] = [
        key for key, *_, required in entries if required
    ]
    if required_keys:
        input_schema["required"] = required_keys
    bindings: list[OpenAPIBinding] = []
    for key, location, own, _, _ in entries:
        style, explode = styles.get(
            (location, own),
            ("form", True)
            if location == "body" and is_form(kind)
            else (None, False),
        )
        content_type = part_types.get(own) if location == "body" else None
        bindings.append(
            OpenAPIBinding(key, location, own, style, explode, content_type)
        )
    return OpenAPIOperation(
        name=name,
        operation_id=operation_id,
        description=text,
        method=method.upper(),
        path=path,
        input_schema=input_schema,
        bindings=tuple(bindings),
        body=kind,
    )


class _TooLarge(Exception):
    """An operation's schemas expanded past ``MAX_SCHEMA_NODES`` or nested
    past ``MAX_SCHEMA_DEPTH``; its text says which."""


def _spend(budget: list[int], node: Any) -> None:
    """Charge one node, and one more per ``NODE_CHARS`` of a string or of
    a mapping's keys: every operation keeps its own expansion.

    Args:
        budget (list[int]): the nodes the operation has left.
        node (Any): the value expanded or kept.

    Raises:
        _TooLarge: the budget is spent.
    """
    if isinstance(node, str):
        budget[0] -= 1 + len(node) // NODE_CHARS
    elif isinstance(node, dict):
        budget[0] -= 1 + sum(len(str(key)) for key in node) // NODE_CHARS
    else:
        budget[0] -= 1
    if budget[0] < 0:
        raise _TooLarge(f"its schemas expand past {MAX_SCHEMA_NODES} nodes")


def _spend_all(budget: list[int], value: Any) -> None:
    """Charge every node of instance data kept as written.

    Args:
        budget (list[int]): the nodes the operation has left.
        value (Any): the instance data.

    Raises:
        _TooLarge: the budget is spent.
    """
    stack = [value]
    while stack:
        node = stack.pop()
        _spend(budget, node)
        if isinstance(node, dict):
            stack.extend(node.values())
        elif isinstance(node, list):
            stack.extend(node)


def _expand(
    document: Mapping[str, Any],
    node: Any,
    stack: tuple[str, ...],
    budget: list[int],
    depth: int = 0,
) -> Any:
    """``node`` with every local ``$ref`` replaced by what it points at; a
    ref already being expanded (a cycle) keeps only its sibling keys.
    Instance data (``example``, ``default``, ...) is kept as written, and a
    property map's names are names, never references; both are charged.
    """
    _spend(budget, node)
    if depth > MAX_SCHEMA_DEPTH:
        raise _TooLarge(f"its schemas nest past {MAX_SCHEMA_DEPTH} levels")
    if isinstance(node, list):
        return [
            _expand(document, item, stack, budget, depth + 1) for item in node
        ]
    if not isinstance(node, dict):
        return node
    ref = node.get("$ref")
    siblings = {
        key: _child(document, key, value, stack, budget, depth)
        for key, value in node.items()
        if ref is None or key != "$ref"
    }
    if ref is None:
        return siblings
    if not isinstance(ref, str) or not ref.startswith("#/"):
        raise OpenAPISpecError(f"only local $ref is supported: {ref!r}")
    if ref in stack:
        return siblings
    target = _expand(
        document, _pointer(document, ref), (*stack, ref), budget, depth + 1
    )
    return {**target, **siblings} if isinstance(target, dict) else target


def _child(
    document: Mapping[str, Any],
    key: str,
    value: Any,
    stack: tuple[str, ...],
    budget: list[int],
    depth: int,
) -> Any:
    if key in LITERAL_KEYS or key.startswith("x-"):
        _spend_all(budget, value)
        return value
    if key in MAP_KEYS and isinstance(value, dict):
        _spend(budget, value)
        return {
            name: _expand(document, schema, stack, budget, depth + 1)
            for name, schema in value.items()
        }
    return _expand(document, value, stack, budget, depth + 1)


def decoded_pointer(pointer: str) -> str:
    """A JSON pointer percent-decoded (RFC 6901 in a URI fragment); one that
    is not valid UTF-8, or holds a stray ``%``, stays as written.

    Args:
        pointer (str): the pointer as the ``$ref`` spells it.
    """
    if re.search(r"%(?![0-9A-Fa-f]{2})", pointer):
        return pointer
    try:
        return unquote(pointer, errors="strict")
    except UnicodeDecodeError as error:
        logger.debug("keeping $ref %s as written: %s", pointer, error)
        return pointer


def _pointer(document: Mapping[str, Any], ref: str) -> Any:
    current: Any = document
    for part in decoded_pointer(ref[2:]).split("/"):
        key = part.replace("~1", "/").replace("~0", "~")
        if isinstance(current, dict) and key in current:
            current = current[key]
        elif (
            isinstance(current, list)
            and len(key) <= len(str(len(current)))
            and re.fullmatch(r"0|[1-9][0-9]*", key)
            and (index := int(key)) < len(current)
        ):
            current = current[index]
        else:
            raise OpenAPISpecError(f"$ref {ref!r} points at nothing")
    return current
