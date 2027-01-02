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

from typing import cast

from graphql.error import GraphQLError
from graphql.pyutils import Undefined
from graphql.type import (
    GraphQLDefaultInput,
    GraphQLEnumType,
    GraphQLInputObjectType,
    GraphQLInputType,
    GraphQLList,
    GraphQLNamedInputType,
    GraphQLNonNull,
    GraphQLScalarType,
    GraphQLSchema,
    is_required_input_field,
)
from graphql.utilities import (
    IntrospectionQuery,
    build_client_schema,
    build_schema,
    coerce_input_literal,
)

from mirage.core.graphql.constants import SCALARS
from mirage.core.graphql.errors import GraphQLSpecError
from mirage.types import JsonValue


def schema_from_sdl(sdl: str) -> GraphQLSchema:
    """A schema from its SDL.

    Args:
        sdl (str): the schema in GraphQL's schema definition language.

    Raises:
        GraphQLSpecError: the text is no schema.
    """
    try:
        return build_schema(sdl, no_location=True)
    except (GraphQLError, TypeError, ValueError, RecursionError):
        raise GraphQLSpecError("invalid GraphQL schema") from None


def schema_from_introspection(data: dict[str, JsonValue]) -> GraphQLSchema:
    """A schema from what its endpoint answers to an introspection query.

    Args:
        data (dict[str, JsonValue]): the answer's data.

    Raises:
        GraphQLSpecError: the answer holds no schema.
    """
    try:
        return build_client_schema(cast(IntrospectionQuery, data))
    except Exception:
        raise GraphQLSpecError("invalid GraphQL schema") from None


def nullable(schema: dict[str, JsonValue]) -> dict[str, JsonValue]:
    """A JSON Schema that null matches too.

    Args:
        schema (dict[str, JsonValue]): the schema without null.
    """
    if "not" in schema:
        return {key: value for key, value in schema.items() if key != "not"}
    if "$ref" in schema:
        return {"anyOf": [schema, {"type": "null"}]}
    kind, members = schema.get("type"), schema.get("enum")
    if kind is None:
        return schema
    kinds = kind if isinstance(kind, list) else [kind]
    read: dict[str, JsonValue] = {**schema, "type": [*kinds, "null"]}
    if isinstance(members, list):
        read["enum"] = [*members, None]
    return read


def scalar_input(name: str) -> dict[str, JsonValue] | None:
    """The JSON Schema of one of GraphQL's own scalars as an input, an ID
    being text or a number; None for another type.

    Args:
        name (str): the type's name.
    """
    kind = SCALARS.get(name)
    if kind is None:
        return None
    return {"type": ["string", "integer"] if name == "ID" else kind}


def _input_of(one: GraphQLInputType) -> dict[str, JsonValue]:
    """An input's JSON Schema, every type of the schema's own by reference."""
    if isinstance(one, GraphQLNonNull):
        return _strict_input(one.of_type)
    return nullable(_strict_input(one))


def _strict_input(one: GraphQLInputType) -> dict[str, JsonValue]:
    if isinstance(one, GraphQLNonNull):
        return _strict_input(one.of_type)
    if isinstance(one, GraphQLList):
        return {"type": "array", "items": _input_of(one.of_type)}
    return scalar_input(one.name) or type_reference(one)


def type_reference(one: GraphQLNamedInputType) -> dict[str, JsonValue]:
    """A type of the schema's own by reference. A scalar of its own takes any
    value but null.

    Args:
        one (GraphQLNamedInputType): the type.
    """
    own: dict[str, JsonValue] = {"$ref": f"#/types/{one.name}"}
    if isinstance(one, GraphQLScalarType):
        own["not"] = {"type": "null"}
    return own


def default_of(
    default: GraphQLDefaultInput | None, one: GraphQLInputType
) -> dict[str, JsonValue]:
    """A JSON Schema's default, where JSON can write the GraphQL value.

    Args:
        default (GraphQLDefaultInput | None): an argument's or a field's.
        one (GraphQLInputType): its type.
    """
    literal = default.literal if default is not None else None
    if literal is None or literal is Undefined:
        return {}
    value = coerce_input_literal(literal, one)
    return {} if value is None or value is Undefined else {"default": value}


def input_types(schema: GraphQLSchema) -> dict[str, JsonValue]:
    """A schema's input types as a document of JSON Schemas, each at
    ``#/types/<name>`` and naming the others there, which an operation's
    variables are read from.

    Args:
        schema (GraphQLSchema): the API's schema.
    """
    types: dict[str, JsonValue] = {}
    for name, one in schema.type_map.items():
        if name in SCALARS:
            continue
        about: dict[str, JsonValue] = (
            {"description": one.description} if one.description else {}
        )
        if isinstance(one, GraphQLScalarType):
            types[name] = {"title": name, **about}
        elif isinstance(one, GraphQLEnumType):
            types[name] = {"type": "string", "enum": [*one.values], **about}
        elif isinstance(one, GraphQLInputObjectType):
            properties: dict[str, JsonValue] = {
                key: {
                    **_input_of(field.type),
                    **(
                        {"description": field.description}
                        if field.description
                        else {}
                    ),
                    **default_of(field.default, field.type),
                }
                for key, field in one.fields.items()
            }
            required: list[JsonValue] = [
                key
                for key, field in one.fields.items()
                if is_required_input_field(field)
            ]
            types[name] = {
                "type": "object",
                "properties": properties,
                **({"required": required} if required else {}),
                **about,
            }
    return {"types": types}
