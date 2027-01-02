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

import logging
import re
from collections.abc import Callable, Mapping, Sequence, Set
from typing import Any, Literal, TypeVar

from mirage.core.openapi.constants import (
    ANNOTATION_KEYS,
    LITERAL_KEYS,
    MAP_KEYS,
    MAX_INLINE_NODES,
    MAX_SCHEMA_DEPTH,
    NODE_CHARS,
    SAFE_NAME,
)
from mirage.core.openapi.errors import OpenAPISpecError
from mirage.core.openapi.pointer import decoded_pointer, pointer, resolved
from mirage.utils.records import as_array, as_object, is_record

logger = logging.getLogger(__name__)

# What a property marked so is left out of: a request, or an answer.
Mark = Literal["readOnly", "writeOnly"]
_Made = TypeVar("_Made")


class TooLarge(Exception):
    """Schemas read past their limit or nested past ``MAX_SCHEMA_DEPTH``;
    its text says which."""


def _safe_name(name: str, taken: set[str]) -> str:
    """``name`` in the characters every tool API takes, and with a number
    where ``taken`` holds it, which then holds the result too.

    Args:
        name (str): the name as the spec writes it.
        taken (set[str]): the names in use.
    """
    words = re.sub(r"[^a-zA-Z0-9_.-]+", "_", name).strip("_")
    base = name if re.fullmatch(SAFE_NAME, name) else words[:60] or "input"
    other = base
    count = 2
    while other in taken:
        other = f"{base[:60]}_{count}"
        count += 1
    taken.add(other)
    return other


def safe_names(names: Sequence[str]) -> list[str]:
    """Names as every tool API takes them: letters, digits, ``_``, ``.``
    and ``-``, at most 64. One that is so already keeps its spelling, and no
    other becomes it.

    Args:
        names (Sequence[str]): the names as the spec writes them.
    """
    taken = {name for name in names if re.fullmatch(SAFE_NAME, name)}
    return [
        name if re.fullmatch(SAFE_NAME, name) else _safe_name(name, taken)
        for name in names
    ]


def _name_of(ref: str) -> str:
    """What a reference calls its type: the last part of its pointer."""
    return decoded_pointer(ref).split("/")[-1]


def _parts_of(schema: dict[str, Any]) -> list[dict[str, Any]]:
    """A schema and every member of its ``allOf``s: together they describe
    one object."""
    members = [one for one in as_array(schema.get("allOf")) if is_record(one)]
    return [schema, *(part for one in members for part in _parts_of(one))]


def _marked(schema: Any, mark: Mark) -> bool:
    return is_record(schema) and any(
        part.get(mark) is True for part in _parts_of(schema)
    )


def _drop_marked(
    schema: Any, mark: Mark, outer: Set[str] = frozenset()
) -> None:
    """Take a read schema's ``readOnly`` properties out of a request, or its
    ``writeOnly`` ones out of an answer, at any depth, and out of what is
    required there: OpenAPI counts each in the other direction only. A
    property that some part of an ``allOf`` declares without the mark stays.

    Args:
        schema (Any): the schema, independent of the document.
        mark (Mark): the mark of the properties to take out.
        outer (Set[str]): properties taken out of the object ``schema`` is a
            ``oneOf`` or ``anyOf`` branch of.
    """
    if not is_record(schema):
        return
    parts = _parts_of(schema)
    declared = [
        pair
        for part in parts
        for pair in as_object(part.get("properties")).items()
    ]
    kept = {name for name, prop in declared if not _marked(prop, mark)}
    gone = {*outer, *(name for name, _ in declared)} - kept
    for part in parts:
        properties = {
            name: prop
            for name, prop in as_object(part.get("properties")).items()
            if name not in gone
        }
        if is_record(part.get("properties")):
            part["properties"] = properties
        if isinstance(part.get("required"), list):
            part["required"] = [
                name for name in part["required"] if str(name) not in gone
            ]
            if not part["required"]:
                del part["required"]
        for prop in properties.values():
            _drop_marked(prop, mark)
        for key in ("items", "additionalProperties", "not"):
            _drop_marked(part.get(key), mark)
        for key in ("oneOf", "anyOf"):
            for branch in as_array(part.get(key)):
                _drop_marked(branch, mark, gone)


def _allow_null(schema: dict[str, Any], json_input: bool) -> None:
    """Let a read schema be null. One made of others becomes a union with
    null, its description kept beside it. A plain type lists null, or with
    ``json_input`` becomes a union too, so its option takes JSON and can
    send one.

    Args:
        schema (dict[str, Any]): the schema, independent of the document.
        json_input (bool): whether it is an input of a JSON body.
    """
    if {"$ref", "allOf", "oneOf", "anyOf"} & schema.keys():
        own = {
            key: schema.pop(key)
            for key in list(schema)
            if key not in ANNOTATION_KEYS
        }
        schema["anyOf"] = [own, {"type": "null"}]
        return
    members = schema.get("enum")
    if isinstance(members, list) and None not in members:
        schema["enum"] = [*members, None]
    kind = schema.get("type")
    if not isinstance(kind, str):
        return
    if json_input:
        del schema["type"]
        schema["anyOf"] = [{"type": kind}, {"const": None}]
    else:
        schema["type"] = [kind, "null"]


def _normalize_v30(schema: Any, json_levels: int = -1) -> None:
    """Translate a read schema's OpenAPI 3.0 and Swagger keywords to JSON
    Schema's.

    Args:
        schema (Any): the schema, independent of the document.
        json_levels (int): how many levels of a JSON body are inputs of
            their own: 1 for its schema and the properties right under it,
            none below 0.
    """
    if not is_record(schema):
        return
    for child in as_object(schema.get("properties")).values():
        _normalize_v30(child, json_levels - 1)
    for key in ("items", "additionalProperties", "not"):
        _normalize_v30(schema.get(key))
    for key in ("allOf", "oneOf", "anyOf"):
        for branch in as_array(schema.get(key)):
            _normalize_v30(branch)
    for bound, exclusive in (
        ("minimum", "exclusiveMinimum"),
        ("maximum", "exclusiveMaximum"),
    ):
        if isinstance(schema.get(exclusive), bool):
            if schema.pop(exclusive) and bound in schema:
                schema[exclusive] = schema.pop(bound)
    marks = [schema.pop(key, None) for key in ("nullable", "x-nullable")]
    if any(mark is True for mark in marks):
        _allow_null(schema, json_levels >= 0)


class SchemaReader:
    """Reads one operation's schemas out of a document, as plain JSON Schema
    and without the properties ``mark`` keeps out.

    What a ``$ref`` points at is written in its place, as some MCP clients
    follow none, but a type that contains itself is kept once under
    ``$defs``. With ``shared`` so is every type below an input's own, for an
    operation that would pass ``limit`` nodes otherwise. A type the document
    does not hold is given by its name.
    """

    def __init__(
        self,
        document: Mapping[str, Any],
        mark: Mark,
        shared: bool,
        limit: int,
    ) -> None:
        """Args:
        document (Mapping[str, Any]): the spec.
        mark (Mark): the mark of the properties to leave out.
        shared (bool): whether to keep every nested type under ``$defs``.
        limit (int): the nodes the schemas may take.
        """
        # The nodes read so far.
        self.spent = 0
        self._document = document
        self._mark = mark
        self._shared = shared
        self._limit = limit
        self._kept: list[tuple[str, str]] = []
        self._taken: set[str] = set()
        # Whether the document writes OpenAPI 3.0's keywords, which are
        # Swagger's too.
        version = str(document.get("openapi"))
        self._v30 = re.match(r"3\.[1-9]", version) is None

    def read(
        self, schema: Any, levels: int = 0, json_body: bool = False
    ) -> dict[str, Any]:
        """``schema`` read.

        Args:
            schema (Any): the schema as the document writes it.
            levels (int): how far below it types are always written in
                place: 0 for an input's own schema, 1 for a body whose
                properties are inputs.
            json_body (bool): whether it is such a body's, sent as JSON.

        Raises:
            TooLarge: the schemas pass the limit.
        """
        return self._finished(
            schema,
            levels if self._shared else MAX_SCHEMA_DEPTH,
            levels if json_body else -1,
        )

    def definitions(self) -> dict[str, dict[str, Any]]:
        """The types kept under ``$defs``, each naming its own there; called
        once every schema is read. Those nearest an input come first, and
        from the one that would pass the limit on, each is given by its name,
        type and description."""
        defs: dict[str, dict[str, Any]] = {}
        full = False
        for ref, name in self._kept:
            schema = pointer(self._document, ref)
            known = len(self._kept)
            try:
                if not full:
                    defs[name] = self._finished(schema, -1, -1)
            except TooLarge:
                full = True
                del self._kept[known:]
            if full:
                about = {
                    key: value
                    for key in ("type", "description")
                    if isinstance(value := as_object(schema).get(key), str)
                }
                defs[name] = {"title": name, **about}
        return defs

    def _finished(
        self, schema: Any, levels: int, json_levels: int
    ) -> dict[str, Any]:
        read = as_object(self._expand(schema, levels, (), 0))
        _drop_marked(read, self._mark)
        if self._v30:
            _normalize_v30(read, json_levels)
        return read

    def _keep(self, ref: str) -> str:
        """The reference to a type kept under ``$defs``."""
        name = next((name for known, name in self._kept if known == ref), None)
        if name is None:
            name = _safe_name(_name_of(ref), self._taken)
            self._kept.append((ref, name))
        return f"#/$defs/{name}"

    def _mark_of(self, target: Any) -> dict[str, Any]:
        """The mark of a type that is only referred to, which is its
        property's too."""
        try:
            read = resolved(self._document, target)
        except OpenAPISpecError as error:
            logger.debug("a type has no mark to read: %s", error)
            return {}
        return {self._mark: True} if _marked(read, self._mark) else {}

    def _spend(self, node: Any) -> None:
        """Charge one node, and one more per ``NODE_CHARS`` of a string or of
        a mapping's keys: every operation keeps its own copy."""
        chars = 0
        if isinstance(node, str):
            chars = len(node)
        elif isinstance(node, dict):
            chars = sum(len(str(key)) for key in node)
        self.spent += 1 + chars // NODE_CHARS
        if self.spent > self._limit:
            raise TooLarge(f"its schemas expand past {self._limit} nodes")

    def _spend_all(self, value: Any) -> None:
        """Charge every node of instance data, kept as written."""
        stack = [value]
        while stack:
            node = stack.pop()
            self._spend(node)
            if isinstance(node, dict):
                stack.extend(node.values())
            elif isinstance(node, list):
                stack.extend(node)

    def _expand(
        self,
        node: Any,
        levels: int,
        stack: tuple[tuple[str, int], ...],
        depth: int,
    ) -> Any:
        """``node`` with its references read, the keys beside one kept over
        its target's. ``stack`` holds each reference being written in place
        with the level it was met at: met again further down it is a type
        within itself, and at the same level, as by an ``allOf`` of its own,
        it adds nothing."""
        self._spend(node)
        if depth > MAX_SCHEMA_DEPTH:
            raise TooLarge(f"its schemas nest past {MAX_SCHEMA_DEPTH} levels")
        if isinstance(node, list):
            return [
                self._expand(item, levels, stack, depth + 1) for item in node
            ]
        if not isinstance(node, dict):
            return node
        own = {
            key: self._child(str(key), value, levels, stack, depth)
            for key, value in node.items()
            if key != "$ref"
        }
        if "$ref" not in node:
            return own
        ref = node["$ref"]
        try:
            target = pointer(self._document, ref)
        except OpenAPISpecError as error:
            logger.debug("giving a type by its name: %s", error)
            return {"title": _name_of(str(ref)), **own}
        met = next((level for name, level in stack if name == ref), None)
        if met == levels:
            return own
        if met is not None or levels < 0:
            return {**self._mark_of(target), **own, "$ref": self._keep(ref)}
        inlined = self._expand(
            target, levels, (*stack, (ref, levels)), depth + 1
        )
        return {**inlined, **own} if isinstance(inlined, dict) else inlined

    def _child(
        self,
        key: str,
        value: Any,
        levels: int,
        stack: tuple[tuple[str, int], ...],
        depth: int,
    ) -> Any:
        """One keyword's value: instance data (``example``, ``default``, ...)
        is kept as written, and a property map's names are names, never
        keywords."""
        if key in LITERAL_KEYS or key.startswith("x-"):
            self._spend_all(value)
            return value
        below = levels if key == "allOf" else max(levels - 1, -1)
        if key not in MAP_KEYS or not isinstance(value, dict):
            return self._expand(value, below, stack, depth + 1)
        self._spend(value)
        return {
            str(name): self._expand(schema, below, stack, depth + 1)
            for name, schema in value.items()
        }


def read_schemas(
    document: Mapping[str, Any],
    mark: Mark,
    budget: list[int],
    limit: int,
    make: Callable[[SchemaReader], _Made],
) -> _Made:
    """What ``make`` builds from the schemas of one operation's request or
    answer. Every type is written in place, or, where that takes more than
    ``MAX_INLINE_NODES``, kept once under ``$defs``.

    Args:
        document (Mapping[str, Any]): the spec.
        mark (Mark): ``readOnly`` for a request, ``writeOnly`` for an answer.
        budget (list[int]): the nodes left, charged for what is read.
        limit (int): the nodes the schemas may take.
        make (Callable[[SchemaReader], _Made]): reads the schemas.

    Raises:
        TooLarge: the schemas pass the limit even so.
    """
    reader = SchemaReader(document, mark, False, min(MAX_INLINE_NODES, limit))
    try:
        return make(reader)
    except TooLarge:
        reader = SchemaReader(document, mark, True, limit)
        return make(reader)
    finally:
        budget[0] -= reader.spent
