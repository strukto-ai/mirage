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
                input_schema=_input_schema(definition, flags=False),
                flag_schema=_input_schema(definition, flags=True),
                output_schema=_output_schema(definition),
            )
        )
    if not operations:
        raise GraphQLSpecError("a named GraphQL query is required")
    return GraphQLSource(document=document, operations=tuple(operations))
