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
from collections import Counter
from collections.abc import Callable, Iterable, Mapping, Sequence, Set
from dataclasses import dataclass, replace
from typing import Any, Literal

from mirage.core.openapi.constants import (
    COOKIE_NAME,
    MAX_ANSWER_NODES,
    MAX_OPERATIONS,
    MAX_SCHEMA_NODES,
    MAX_SPEC_NODES,
    METHODS,
    RESERVED_HEADERS,
    STYLES,
)
from mirage.core.openapi.errors import (
    OpenAPISelectionError,
    OpenAPISpecError,
)
from mirage.core.openapi.form import is_form
from mirage.core.openapi.media import base_of, body_kind, is_text, sent_type
from mirage.core.openapi.pointer import resolved
from mirage.core.openapi.schema import (
    SchemaReader,
    TooLarge,
    read_schemas,
    safe_names,
)
from mirage.core.openapi.swagger import answer_content, upgraded
from mirage.core.openapi.types import (
    Location,
    OpenAPIBinding,
    OpenAPIOperation,
    OpenAPISource,
)
from mirage.io.memory import JsonMemory
from mirage.types import JsonValue
from mirage.utils.naming import UniqueNames, slug
from mirage.utils.records import as_array, as_object, pick_string

logger = logging.getLogger(__name__)


@dataclass(frozen=True)
class _Found:
    """One operation the document holds.

    Args:
        name (str): the command name it gets.
        path (str): its path template.
        method (str): its method, lower case.
        item (Mapping[str, Any]): its path item, references followed.
        op (Mapping[str, Any]): the operation as written.
    """

    name: str
    path: str
    method: str
    item: Mapping[str, Any]
    op: Mapping[str, Any]


@dataclass(frozen=True)
class _Body:
    """The body an operation sends.

    Args:
        media (str): its media type.
        schema (dict[str, Any]): that type's schema, as read.
        encoding (Mapping[str, Any]): how each field is encoded.
        required (bool): whether a call must send one.
    """

    media: str
    schema: dict[str, Any]
    encoding: Mapping[str, Any]
    required: bool


@dataclass(frozen=True)
class _Entry:
    """One input of a command: where it goes, and its schema.

    Args:
        name (str): what the service calls it.
        location (Location): where it goes.
        schema (dict[str, Any]): its schema, as read.
        required (bool): whether a call must give it.
        style (str | None): how its value is written.
        explode (bool): whether a list or object spreads.
        content_type (str | None): a multipart part's media type.
    """

    name: str
    location: Location
    schema: dict[str, Any]
    required: bool
    style: str | None = None
    explode: bool = False
    content_type: str | None = None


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


def _is_swagger(document: Mapping[str, Any]) -> bool:
    """Whether a document is Swagger 2.0, whose version YAML may read as a
    number.

    Args:
        document (Mapping[str, Any]): the spec.

    Raises:
        OpenAPISpecError: it is not OpenAPI 3 either.
    """
    version = document.get("openapi")
    if isinstance(version, str) and version.startswith("3."):
        return False
    if re.fullmatch(r"2(?:\.0)?", str(document.get("swagger"))):
        return True
    raise OpenAPISpecError("not an OpenAPI 3 or Swagger 2.0 document")


def build_source(
    document: Mapping[str, Any],
    tags: Sequence[str] | None = None,
    operations: Sequence[str] | None = None,
    base_url: str | None = None,
    unsupported: Literal["skip", "refuse"] = "skip",
    check: Callable[[OpenAPIOperation], str | None] | None = None,
    supplied: Set[str] = frozenset(),
) -> OpenAPISource:
    """The operations of an OpenAPI 3 or Swagger 2.0 document as commands.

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
            operation that cannot become a command (servers of its own, a
            body or parameter the CLI cannot send, a ``$ref`` to nothing,
            or one ``check`` turns down) and logs why; ``refuse`` refuses
            the spec over it.
        check (Callable[[OpenAPIOperation], str | None] | None): why an
            operation still cannot become a command, such as an input
            with no option name of its own; None takes every one.
        supplied (Set[str]): what every call already carries, each as its
            place and lower-case name (``header x-api-key``), which no
            command then asks for.

    Raises:
        OpenAPISpecError: not such a document, a selection that is empty or
            unknown, an operation named in ``operations`` that cannot
            become a command, any that cannot under ``refuse``, or no
            selected operation that can.
        OpenAPISelectionError: more operations than ``MAX_OPERATIONS``, or
            ones that take more than ``MAX_SPEC_NODES`` or the running
            workspace's budget has left.
    """
    swagger = _is_swagger(document)
    every, broken = _found(document)
    everything = tags is None and operations is None
    selected = every if everything else _select(every, tags, operations)
    skipped = broken if everything else []
    if not selected and not skipped:
        raise OpenAPISpecError("no operations selected")
    if len(selected) > MAX_OPERATIONS:
        raise OpenAPISelectionError(
            f"more than {MAX_OPERATIONS} operations selected",
            _tag_counts(selected),
        )
    wanted = set(operations or ())
    built: list[OpenAPIOperation] = []
    inputs = [MAX_SPEC_NODES]
    answers = [MAX_SPEC_NODES]
    memory = JsonMemory()
    for one in selected:
        made = _command_of(document, swagger, base_url, supplied, one, inputs)
        if inputs[0] < 0:
            raise OpenAPISelectionError(
                "the selected operations' schemas expand past "
                f"{MAX_SPEC_NODES} nodes",
                _tag_counts(selected),
            )
        if isinstance(made, OpenAPIOperation) and check is not None:
            made = check(made) or made
        if isinstance(made, OpenAPIOperation):
            output = _answer_schema(document, swagger, one.op, answers)
            if not memory.fits(made.input_schema, output):
                raise OpenAPISelectionError(
                    "the selected operations take more memory than is left",
                    _tag_counts(selected),
                )
            built.append(replace(made, output_schema=output))
            continue
        if not wanted.isdisjoint(_names_of(one)):
            raise OpenAPISpecError(
                f"operation {one.name!r} cannot become a command: {made}"
            )
        skipped.append((one.name, made))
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


def _tag_counts(operations: Iterable[_Found]) -> dict[str, int]:
    """How many of ``operations`` are under each tag, the most first."""
    counts = Counter(
        tag
        for one in operations
        for tag in dict.fromkeys(map(str, as_array(one.op.get("tags"))))
    )
    return dict(counts.most_common())


def _answer_schema(
    document: Mapping[str, Any],
    swagger: bool,
    op: Mapping[str, Any],
    budget: list[int],
) -> dict[str, JsonValue] | None:
    """The schema of an operation's one JSON success answer, for whoever
    reads the tool's types; None for an answer that is ambiguous, or whose
    type the document does not hold."""
    answers = [
        value
        for key, value in as_object(op.get("responses")).items()
        if re.fullmatch(r"2(?:[0-9]{2}|XX)", str(key))
    ]
    if len(answers) != 1:
        return None
    try:
        answer = resolved(document, answers[0])
        content = (
            answer_content(document, op, answer)
            if swagger
            else as_object(answer.get("content"))
        )
        if len(content) != 1:
            return None
        media, value = next(iter(content.items()))
        schema = as_object(value).get("schema")
        if body_kind(str(media)) != "json" or not isinstance(schema, dict):
            return None
        resolved(document, schema)
        return read_schemas(
            document,
            "writeOnly",
            budget,
            min(MAX_ANSWER_NODES, budget[0]),
            lambda reader: _with_definitions(reader.read(schema, 1), reader),
        )
    except (OpenAPISpecError, TooLarge) as error:
        logger.debug("leaving out the schema of an answer: %s", error)
        return None


def _with_definitions(
    schema: dict[str, Any], reader: SchemaReader
) -> dict[str, JsonValue]:
    """A schema with the types it refers to under ``$defs``."""
    defs = reader.definitions()
    return {**schema, "$defs": {**defs}} if defs else schema


def _command_of(
    document: Mapping[str, Any],
    swagger: bool,
    base_url: str | None,
    supplied: Set[str],
    one: _Found,
    budget: list[int],
) -> OpenAPIOperation | str:
    """The command an operation becomes, or why it cannot become one; its
    schemas are charged to ``budget``."""
    verb = one.method.upper()
    if _own_servers(document, one.item, one.op, base_url):
        return "names its own servers"
    try:
        op = upgraded(document, one.item, one.op) if swagger else one.op
        item = {} if swagger else one.item
        params = _params_of(document, item, op, supplied)
        params += _undeclared(one.path, params)
        request = resolved(document, op.get("requestBody") or {})

        def make(reader: SchemaReader) -> OpenAPIOperation | str:
            body = _body_of(verb, request, reader)
            reason = _unsendable(verb, one.path, params, body)
            if reason is not None:
                return reason
            entries = _inputs_of(params, body, reader)
            return _operation_of(one, entries, body, reader)

        return read_schemas(
            document, "readOnly", budget, MAX_SCHEMA_NODES, make
        )
    except (TooLarge, OpenAPISpecError) as error:
        return str(error)


def _names_of(one: _Found) -> set[str]:
    """What ``operations`` may call an operation: its command name, and its
    operationId when it has one."""
    operation_id = pick_string(one.op, "operationId")
    return {one.name} if operation_id is None else {one.name, operation_id}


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


def _found(
    document: Mapping[str, Any],
) -> tuple[list[_Found], list[tuple[str, str]]]:
    """Every operation of a document in its order, and each path it cannot
    read, with why. An operation whose command name another already took is
    named by its method and path instead."""
    out: list[tuple[str, str, dict[str, Any], dict[str, Any]]] = []
    broken: list[tuple[str, str]] = []
    for path, raw in as_object(document.get("paths")).items():
        if path.startswith("x-"):
            continue
        try:
            item = resolved(document, raw)
        except OpenAPISpecError as error:
            broken.append((path, str(error)))
            continue
        for method in METHODS:
            op = item.get(method)
            if isinstance(op, dict):
                out.append((path, method, item, op))
            elif op is not None:
                broken.append((f"{method.upper()} {path}", "not a mapping"))
    names = [
        command_name(pick_string(op, "operationId"), method, path)
        for path, method, _, op in out
    ]
    others = UniqueNames(set(names), "-")
    given: set[str] = set()
    found: list[_Found] = []
    for name, (path, method, item, op) in zip(names, out, strict=True):
        if name in given:
            name = others.give(slug(f"{method} {path}"))
        given.add(name)
        found.append(_Found(name, path, method, item, op))
    return found, broken


def _select(
    found: list[_Found],
    tags: Sequence[str] | None,
    operations: Sequence[str] | None,
) -> list[_Found]:
    wanted = set(operations or ())
    tagged = set(tags or ())
    known: set[str] = set()
    seen_tags: set[str] = set()
    selected: list[_Found] = []
    for entry in found:
        names = _names_of(entry)
        known |= names
        op_tags = {str(tag) for tag in as_array(entry.op.get("tags"))}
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


def _params_of(
    document: Mapping[str, Any],
    item: Mapping[str, Any],
    op: Mapping[str, Any],
    supplied: Set[str],
) -> list[dict[str, Any]]:
    """An operation's parameters and its path's, references followed, less
    the headers a client sets itself and what every call already carries."""
    merged: dict[tuple[str, str], dict[str, Any]] = {}
    for raw in [
        *as_array(item.get("parameters")),
        *as_array(op.get("parameters")),
    ]:
        param = resolved(document, raw)
        merged[(str(param.get("in")), str(param.get("name")))] = param
    kept: list[dict[str, Any]] = []
    for (location, name), param in merged.items():
        name = name.lower() if location == "header" else name
        if location == "header" and name in RESERVED_HEADERS:
            continue
        if f"{location} {name}" not in supplied:
            kept.append(param)
    return kept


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


def _body_of(
    verb: str, request: Mapping[str, Any], reader: SchemaReader
) -> _Body | None:
    """The body an operation sends, its schema read: JSON or a form first,
    then multipart, then the first of any other type. None for none, as is
    an optional one on GET or HEAD with no schema (GitHub's
    ``repos-get-content``)."""
    content = [
        (str(media), as_object(value))
        for media, value in as_object(request.get("content")).items()
    ]
    required = request.get("required") is True
    if (
        verb in ("GET", "HEAD")
        and not required
        and not any("schema" in value for _, value in content)
    ):
        return None
    for wanted in (("json", "form"), ("multipart",), ("raw",)):
        for media, value in content:
            kind = body_kind(media)
            if kind not in wanted:
                continue
            schema = value.get("schema")
            about = {"description": request.get("description")}
            read = (
                {**about, **as_object(schema)}
                if kind == "raw"
                else reader.read(schema, 1, kind == "json")
            )
            encoding = as_object(value.get("encoding"))
            return _Body(media, read, encoding, required)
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
    listed = as_object(encoding).get("contentType")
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
    verb: str,
    path: str,
    params: Sequence[Mapping[str, Any]],
    body: _Body | None,
) -> str | None:
    """Why an operation cannot be sent as written, or None; TypeScript's
    fetch sends neither TRACE nor a body on GET or HEAD, so neither host
    does, unless that body is a form that can carry no field: no
    properties and ``additionalProperties: false``, as Stripe declares on
    every GET, which sends nothing."""
    if verb == "TRACE":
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
    if body is None:
        return None
    schema = body.schema
    if verb in ("GET", "HEAD") and not (
        is_form(body.media)
        and _flattens(schema)
        and not schema["properties"]
        and schema.get("additionalProperties") is False
    ):
        return f"body on {verb}"
    multipart = body_kind(body.media) == "multipart"
    if multipart and not _flattens(schema):
        return "multipart body that is not an object of named fields"
    if not multipart and not is_form(body.media):
        return None
    if schema.get("type", "object") != "object":
        return "form body that is not an object"
    for prop, encoding in body.encoding.items():
        style, explode = _style_of({"in": "query", **as_object(encoding)})
        if style not in STYLES["query"]:
            return f"form field {prop!r} uses style {style!r}"
        plain = multipart or (style, explode) == ("form", True)
        if not plain and not _flattens(schema):
            return (
                f"form field {prop!r} sets an encoding on a body taken whole"
            )
    return None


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


def _inputs_of(
    params: Sequence[Mapping[str, Any]],
    body: _Body | None,
    reader: SchemaReader,
) -> list[_Entry]:
    """What an operation takes: each parameter, then each property of a body
    that has its own, or else the whole body."""
    entries: list[_Entry] = []
    for param in params:
        written = _param_content(param)
        if written is not None and body_kind(written[0]) != "json":
            schema: dict[str, Any] = {"type": "string"}
        elif written is not None:
            schema = reader.read(as_object(written[1]).get("schema"))
        else:
            schema = reader.read(param.get("schema"))
        if param.get("description"):
            schema["description"] = param["description"]
        location = param["in"]
        required = param.get("required") is True or location == "path"
        entries.append(
            _Entry(
                str(param["name"]),
                location,
                schema,
                required,
                *_style_of(param),
            )
        )
    if body is None:
        return entries
    kind = body_kind(body.media)
    if kind == "raw":
        style = None if is_text(body.media) else "file"
        raw = _raw_input(body)
        entries.append(_Entry("body", "body_whole", raw, body.required, style))
        return entries
    if not _flattens(body.schema):
        entries.append(
            _Entry("body", "body_whole", body.schema, body.required)
        )
        return entries
    named = as_array(body.schema.get("required")) if body.required else []
    for prop, value in body.schema["properties"].items():
        schema = as_object(value)
        needed = prop in named
        written_as = as_object(body.encoding.get(prop))
        if kind == "form":
            form_style = _style_of({"in": "query", **written_as})
            entries.append(_Entry(prop, "body", schema, needed, *form_style))
            continue
        if kind != "multipart":
            entries.append(_Entry(prop, "body", schema, needed))
            continue
        part_style, explode = _part_style(schema, written_as)
        if part_style == "file":
            note = _file_note(schema.get("description"))
            schema = {**schema, "description": note}
        part_type = (
            _part_type(written_as) if part_style in (None, "file") else None
        )
        entries.append(
            _Entry(
                prop, "body", schema, needed, part_style, explode, part_type
            )
        )
    return entries


def _part_style(
    schema: Mapping[str, Any], encoding: Mapping[str, Any]
) -> tuple[str | None, bool]:
    """How a multipart field is written, and whether a list of it spreads: as
    a file, in the style its ``encoding`` names, which counts over a type
    beside it, or, for None, by what its value is."""
    if _is_file(schema):
        return "file", False
    if {"style", "explode"} & encoding.keys():
        return _style_of({"in": "query", **encoding})
    return None, False


def _file_note(description: Any) -> str:
    """A file input's description, which says the value is a path."""
    return f"{description or ''} (a workspace file)".strip()


def _raw_input(body: _Body) -> dict[str, Any]:
    """The input a body of any other type becomes: its text, or the workspace
    file that holds its bytes."""
    own = body.schema.get("description") or ""
    about = f"{own} Sent as {sent_type(body.media)}.".strip()
    description = about if is_text(body.media) else _file_note(about)
    return {"type": "string", "description": description}


def _operation_of(
    one: _Found,
    entries: Sequence[_Entry],
    body: _Body | None,
    reader: SchemaReader,
) -> OpenAPIOperation | str:
    """The command an operation's inputs make. Each input is keyed by its own
    name, or one that names its place, or that every tool API takes, where
    that will not do."""
    verb = one.method.upper()
    text = "\n".join(
        part
        for part in (
            str(one.op.get("summary") or "").strip(),
            str(one.op.get("description") or "").strip(),
        )
        if part
    )
    names = Counter(entry.name for entry in entries)
    keys = [
        f"{entry.name}__{entry.location}"
        if names[entry.name] > 1
        and entry.location not in ("body", "body_whole")
        else entry.name
        for entry in entries
    ]
    doubled = next((key for key, n in Counter(keys).items() if n > 1), None)
    if doubled is not None:
        return f"two inputs become {doubled!r}"
    properties: dict[str, Any] = {}
    required: list[JsonValue] = []
    bindings: list[OpenAPIBinding] = []
    for entry, own, key in zip(entries, keys, safe_names(keys), strict=True):
        schema = entry.schema
        if key != own:
            told = f"{schema.get('description') or ''} Sent as `{entry.name}`."
            schema = {**schema, "description": told.strip()}
        properties[key] = schema
        if entry.required:
            required.append(key)
        bindings.append(
            OpenAPIBinding(
                key,
                entry.location,
                entry.name,
                entry.style,
                entry.explode,
                entry.content_type,
            )
        )
    input_schema: dict[str, Any] = {
        "type": "object",
        "properties": properties,
        **({"required": required} if required else {}),
    }
    return OpenAPIOperation(
        name=one.name,
        operation_id=pick_string(one.op, "operationId"),
        description=text or f"{verb} {one.path}",
        method=verb,
        path=one.path,
        input_schema=_with_definitions(input_schema, reader),
        bindings=tuple(bindings),
        body=None if body is None else body.media,
    )
