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
from typing import Any

from graphql.error import GraphQLError
from graphql.language import (
    DocumentNode,
    FieldNode,
    FragmentDefinitionNode,
    FragmentSpreadNode,
    InlineFragmentNode,
    ListTypeNode,
    NamedTypeNode,
    Node,
    NonNullTypeNode,
    OperationDefinitionNode,
    OperationType,
    SelectionSetNode,
    TypeNode,
    Visitor,
    parse,
    visit,
)
from graphql.type import (
    GraphQLEnumType,
    GraphQLList,
    GraphQLNonNull,
    GraphQLOutputType,
)
from graphql.utilities import (
    TypeInfo,
    TypeInfoVisitor,
    build_schema,
    value_from_ast_untyped,
)
from graphql.validation import validate

from mirage.core.graphql.errors import GraphQLSpecError
from mirage.core.graphql.types import GraphQLOperation, GraphQLSource
from mirage.types import JsonValue
from mirage.utils.naming import slug

_SCALARS = {
    "String": "string",
    "ID": "string",
    "Int": "integer",
    "Float": "number",
    "Boolean": "boolean",
}


def _type_schema(node: TypeNode, *, flags: bool) -> dict[str, JsonValue]:
    """Each GraphQL type, including each list element, is nullable unless marked !."""
    inner = node.type if isinstance(node, NonNullTypeNode) else node
    non_null = inner is not node
    if isinstance(inner, ListTypeNode):
        return {
            "type": "array" if non_null else ["array", "null"],
            "items": _type_schema(inner.type, flags=flags),
        }
    assert isinstance(inner, NamedTypeNode)
    if inner.name.value == "ID" and not flags:
        return {
            "type": ["string", "integer"]
            if non_null
            else ["string", "integer", "null"],
        }
    scalar = _SCALARS.get(inner.name.value)
    if scalar is None:
        return {"not": {"type": "null"}} if non_null else {}
    return {"type": scalar if non_null else [scalar, "null"]}


def _input_schema(
    query: OperationDefinitionNode, *, flags: bool
) -> dict[str, JsonValue]:
    properties: dict[str, JsonValue] = {}
    required: list[JsonValue] = []
    for variable in query.variable_definitions or ():
        if getattr(variable, "description", None) is not None:
            raise GraphQLSpecError("invalid GraphQL document")
        name = variable.variable.name.value
        if name in properties:
            raise GraphQLSpecError("duplicate GraphQL variable")
        schema = _type_schema(variable.type, flags=flags)
        if variable.default_value is not None:
            schema["default"] = value_from_ast_untyped(variable.default_value)
        elif isinstance(variable.type, NonNullTypeNode):
            required.append(name)
        properties[name] = schema
    result: dict[str, JsonValue] = {"type": "object", "properties": properties}
    if required:
        result["required"] = required
    return result


def _check_validation_work(document: DocumentNode) -> None:
    """Bound pairwise field and fragment checks before schema validation.

    Count response names across scopes so inline fragments cannot hide
    repeated keys. All spreads share one bucket. Walk each definition once,
    without following potentially cyclic spreads.

    Args:
        document (DocumentNode): the parsed query document.
    """
    pending = [
        node.selection_set
        for node in document.definitions
        if isinstance(node, (OperationDefinitionNode, FragmentDefinitionNode))
    ]
    counts: dict[str, int] = {}
    remaining = 25_000
    while pending:
        for selection in pending.pop().selections:
            if isinstance(selection, FieldNode):
                key = (selection.alias or selection.name).value
                if selection.selection_set:
                    pending.append(selection.selection_set)
            elif isinstance(selection, InlineFragmentNode):
                pending.append(selection.selection_set)
                continue
            else:
                key = ""
            prior = counts.get(key, 0)
            remaining -= prior
            if remaining < 0:
                raise GraphQLSpecError(
                    "GraphQL validation comparison limit exceeded"
                )
            counts[key] = prior + 1


class _ResultTypes(Visitor):
    """Collect the validated field types once, before expanding fragments."""

    def __init__(self, document: DocumentNode, sdl: str) -> None:
        super().__init__()
        if not isinstance(sdl, str):
            raise GraphQLSpecError("invalid GraphQL schema")
        _check_validation_work(document)
        try:
            schema = build_schema(sdl, no_location=True)
            errors = validate(schema, document)
        except (GraphQLError, TypeError, ValueError, RecursionError):
            raise GraphQLSpecError("invalid GraphQL schema") from None
        if errors:
            raise GraphQLSpecError("GraphQL document does not match schema")
        self._types: dict[int, GraphQLOutputType] = {}
        self._fragments: dict[str, SelectionSetNode] = {}
        self._info = TypeInfo(schema)
        visit(document, TypeInfoVisitor(self._info, self))
        self._remaining = 10_000

    def enter(self, node: Node, *_: Any) -> None:
        if isinstance(node, FragmentDefinitionNode):
            self._fragments[node.name.value] = node.selection_set
        elif isinstance(node, FieldNode):
            field = self._info.get_type()
            if field is None:
                raise GraphQLSpecError(
                    "GraphQL document does not match schema"
                )
            self._types[id(node)] = field

    def _charge(self, count: int) -> None:
        self._remaining -= count
        if self._remaining < 0:
            raise GraphQLSpecError("GraphQL result schema is too large")

    def properties(
        self, groups: list[SelectionSetNode]
    ) -> dict[str, JsonValue]:
        """Merge selections by response key, keeping conditional fields optional."""
        fields: dict[str, list[FieldNode]] = {}
        seen: set[str] = set()
        pending = [node for group in groups for node in group.selections]
        pending.reverse()
        while pending:
            node = pending.pop()
            self._charge(1)
            if isinstance(node, FieldNode):
                key = (node.alias or node.name).value
                fields.setdefault(key, []).append(node)
            elif isinstance(node, InlineFragmentNode):
                pending.extend(reversed(node.selection_set.selections))
            elif (
                isinstance(node, FragmentSpreadNode)
                and node.name.value not in seen
            ):
                seen.add(node.name.value)
                pending.extend(
                    reversed(self._fragments[node.name.value].selections)
                )
        return {
            key: self._result(self._types[id(nodes[0])], nodes)
            for key, nodes in fields.items()
        }

    def _result(
        self, field: GraphQLOutputType, nodes: list[FieldNode]
    ) -> dict[str, JsonValue]:
        non_null = isinstance(field, GraphQLNonNull)
        inner = field.of_type if isinstance(field, GraphQLNonNull) else field
        result: dict[str, JsonValue] = {}
        if isinstance(inner, GraphQLList):
            self._charge(1)
            kind = "array"
            result["items"] = self._result(inner.of_type, nodes)
        elif isinstance(inner, GraphQLEnumType):
            self._charge(len(inner.values))
            kind = "string"
            result["enum"] = [*inner.values, *([] if non_null else [None])]
        elif groups := [
            node.selection_set for node in nodes if node.selection_set
        ]:
            kind = "object"
            result["properties"] = self.properties(groups)
        else:
            scalar = _SCALARS.get(inner.name)
            if scalar is None:
                return {"not": {"type": "null"}} if non_null else {}
            kind = scalar
        result["type"] = kind if non_null else [kind, "null"]
        return result


def _output_schema(
    query: OperationDefinitionNode,
    types: _ResultTypes | None,
) -> dict[str, JsonValue] | None:
    if types is not None:
        try:
            return {
                "type": "object",
                "properties": types.properties([query.selection_set]),
            }
        except RecursionError:
            raise GraphQLSpecError(
                "GraphQL result schema is too deep"
            ) from None
    properties: dict[str, JsonValue] = {}
    for field in query.selection_set.selections:
        if isinstance(field, FieldNode):
            key = (field.alias or field.name).value
            properties[key] = (
                {"type": "string"} if field.name.value == "__typename" else {}
            )
    return {"type": "object", "properties": properties} if properties else None


def build_source(
    document: str, schema_sdl: str | None = None
) -> GraphQLSource:
    """Read named queries locally, optionally checking them against a schema.

    Args:
        document (str): the fixed GraphQL document sent with each call.
        schema_sdl (str | None): the API schema in GraphQL schema definition language.
    """
    try:
        parsed = parse(document, no_location=True)
    except (GraphQLError, RecursionError):
        raise GraphQLSpecError("invalid GraphQL document") from None

    types = (
        _ResultTypes(parsed, schema_sdl) if schema_sdl is not None else None
    )
    operations: list[GraphQLOperation] = []
    fragments: set[str] = set()
    commands: set[str] = set()
    for definition in parsed.definitions:
        if getattr(definition, "description", None) is not None:
            raise GraphQLSpecError("invalid GraphQL document")
        if isinstance(definition, FragmentDefinitionNode):
            fragment = definition.name.value
            if fragment in fragments:
                raise GraphQLSpecError("duplicate GraphQL fragment")
            fragments.add(fragment)
            continue
        if (
            not isinstance(definition, OperationDefinitionNode)
            or definition.operation != OperationType.QUERY
        ):
            raise GraphQLSpecError(
                "only GraphQL queries and fragments are supported"
            )
        if definition.name is None:
            raise GraphQLSpecError("GraphQL queries must be named")
        operation_id = definition.name.value
        name = slug(operation_id)
        if not name:
            raise GraphQLSpecError("GraphQL query has no command name")
        if name in commands:
            raise GraphQLSpecError("duplicate GraphQL query command")
        commands.add(name)
        operations.append(
            GraphQLOperation(
                name=name,
                operation_id=operation_id,
                description=f"GraphQL query {operation_id}",
                input_schema=_input_schema(definition, flags=False),
                flag_schema=_input_schema(definition, flags=True),
                output_schema=_output_schema(definition, types),
            )
        )
    if not operations:
        raise GraphQLSpecError("a named GraphQL query is required")
    return GraphQLSource(
        document=document, operations=tuple(operations), schema_sdl=schema_sdl
    )
