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
from graphql.error import GraphQLError
from graphql.language import (
    FieldNode,
    FragmentDefinitionNode,
    ListTypeNode,
    NamedTypeNode,
    NonNullTypeNode,
    OperationDefinitionNode,
    OperationType,
    TypeNode,
    parse,
)
from graphql.utilities import value_from_ast_untyped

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


def _type_schema(node: TypeNode) -> dict[str, JsonValue]:
    """Typed flags express omission through required, never through null."""
    inner = node.type if isinstance(node, NonNullTypeNode) else node
    if isinstance(inner, ListTypeNode):
        return {"type": "array", "items": _type_schema(inner.type)}
    assert isinstance(inner, NamedTypeNode)
    scalar = _SCALARS.get(inner.name.value)
    if scalar is not None:
        return {"type": scalar}
    if isinstance(node, NonNullTypeNode):
        return {"not": {"type": "null"}}
    return {}


def _flag_default(schema: dict[str, JsonValue], value: JsonValue) -> bool:
    """An omitted variable keeps its server default even if no flag can send it."""
    if value is None:
        return not schema
    items = schema.get("items")
    if not isinstance(items, dict):
        return True
    return isinstance(value, list) and all(
        _flag_default(items, item) for item in value
    )


def _input_schema(query: OperationDefinitionNode) -> dict[str, JsonValue]:
    properties: dict[str, JsonValue] = {}
    required: list[JsonValue] = []
    for variable in query.variable_definitions or ():
        if getattr(variable, "description", None) is not None:
            raise GraphQLSpecError("invalid GraphQL document")
        name = variable.variable.name.value
        if name in properties:
            raise GraphQLSpecError("duplicate GraphQL variable")
        schema = _type_schema(variable.type)
        if variable.default_value is not None:
            default = value_from_ast_untyped(variable.default_value)
            if _flag_default(schema, default):
                schema["default"] = default
        elif isinstance(variable.type, NonNullTypeNode):
            required.append(name)
        properties[name] = schema
    result: dict[str, JsonValue] = {"type": "object", "properties": properties}
    if required:
        result["required"] = required
    return result


def _output_schema(
    query: OperationDefinitionNode,
) -> dict[str, JsonValue] | None:
    properties: dict[str, JsonValue] = {}
    for field in query.selection_set.selections:
        if isinstance(field, FieldNode):
            key = (field.alias or field.name).value
            properties[key] = (
                {"type": "string"} if field.name.value == "__typename" else {}
            )
    return {"type": "object", "properties": properties} if properties else None


def build_source(document: str) -> GraphQLSource:
    """Read named queries without a server schema or introspection.

    Args:
        document (str): the fixed GraphQL document sent with each call.
    """
    try:
        parsed = parse(document, no_location=True)
    except (GraphQLError, RecursionError):
        raise GraphQLSpecError("invalid GraphQL document") from None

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
                input_schema=_input_schema(definition),
                output_schema=_output_schema(definition),
            )
        )
    if not operations:
        raise GraphQLSpecError("a named GraphQL query is required")
    return GraphQLSource(document=document, operations=tuple(operations))
