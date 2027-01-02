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

from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from typing import Literal

from graphql.type import (
    GraphQLArgument,
    GraphQLField,
    GraphQLInterfaceType,
    GraphQLNamedType,
    GraphQLObjectType,
    GraphQLOutputType,
    GraphQLSchema,
    GraphQLUnionType,
    get_named_type,
    get_nullable_type,
    is_leaf_type,
    is_required_argument,
)

from mirage.core.graphql.constants import MAX_SELECTION_DEPTH


def _askable(one: GraphQLNamedType) -> dict[str, GraphQLField]:
    """The fields of a type a call can ask for with no argument, those the
    schema has retired left out."""
    if not isinstance(one, (GraphQLObjectType, GraphQLInterfaceType)):
        return {}
    return {
        name: field
        for name, field in one.fields.items()
        if field.deprecation_reason is None
        and not any(map(is_required_argument, field.args.values()))
    }


def _union_selection(members: Sequence[GraphQLNamedType]) -> str:
    """A union's fields: what every member has under one name and type,
    asked for on each."""
    first, *others = (
        {
            name: str(field.type)
            for name, field in _askable(member).items()
            if is_leaf_type(get_named_type(field.type))
        }
        for member in members
    )
    shared = [
        name
        for name, kind in first.items()
        if all(fields.get(name) == kind for fields in others)
    ]
    if not shared:
        return "{ __typename }"
    fields = " ".join(shared)
    asked = " ".join(
        f"... on {member.name} {{ {fields} }}" for member in members
    )
    return f"{{ __typename {asked} }}"


def _selection_of(
    output: GraphQLOutputType,
    further: dict[str, tuple[str, ...]],
    above: tuple[str, ...] = (),
) -> str | None:
    """The fields a generated operation asks a type for: its own scalars and
    enums. A type with no ``id`` holds others, as a connection, its edges and
    a mutation's payload do, and is looked through to what it holds; a
    connection that lists its ``nodes`` is not asked for its ``edges``. None
    for a scalar.

    Args:
        output (GraphQLOutputType): the type.
        further (dict[str, tuple[str, ...]]): filled with what each type met
            offers besides, by its name.
        above (tuple[str, ...]): the types being looked through.
    """
    one = get_named_type(output)
    if is_leaf_type(one):
        return None
    if isinstance(one, GraphQLUnionType):
        return _union_selection(one.types)
    fields = _askable(one)
    holds = "id" not in fields and len(above) < MAX_SELECTION_DEPTH
    parts: list[str] = []
    left: list[str] = []
    for name, field in fields.items():
        inner = get_named_type(field.type)
        if is_leaf_type(inner):
            parts.append(name)
        elif (
            holds
            and not field.args
            and not (name == "edges" and "nodes" in fields)
            and inner.name not in (*above, one.name)
        ):
            held = _selection_of(field.type, further, (*above, one.name))
            parts.append(f"{name} {held}")
        else:
            left.append(name)
    if left:
        further[one.name] = tuple(left)
    return f"{{ {' '.join(parts) or '__typename'} }}"


def _variable_type(argument: GraphQLArgument) -> str:
    """A variable's type: its argument's, null allowed where that has a default."""
    return str(
        argument.type
        if is_required_argument(argument)
        else get_nullable_type(argument.type)
    )


@dataclass(frozen=True)
class Generated:
    """One query or mutation of a schema as an operation of its own.

    Args:
        kind (Literal["query", "mutation"]): which of the two.
        name (str): the field's name.
        document (str): the operation, up to the fields it asks for.
        selection (str | None): those fields; None for a scalar.
        further (Mapping[str, tuple[str, ...]]): the fields each type it asks
            offers besides, by the type's name.
    """

    kind: Literal["query", "mutation"]
    name: str
    document: str
    selection: str | None
    further: Mapping[str, tuple[str, ...]]


def generated(schema: GraphQLSchema) -> list[Generated]:
    """An operation for each query and mutation of a schema, each taking its
    field's arguments as variables.

    Args:
        schema (GraphQLSchema): the API's schema.
    """
    roots: tuple[
        tuple[Literal["query", "mutation"], GraphQLObjectType | None], ...
    ] = (("query", schema.query_type), ("mutation", schema.mutation_type))
    made = []
    for kind, root in roots:
        for name, field in (root.fields if root else {}).items():
            head = call = name
            if field.args:
                variables = ", ".join(
                    f"${key}: {_variable_type(argument)}"
                    for key, argument in field.args.items()
                )
                passed = ", ".join(f"{key}: ${key}" for key in field.args)
                head, call = f"{name}({variables})", f"{name}({passed})"
            further: dict[str, tuple[str, ...]] = {}
            selection = _selection_of(field.type, further)
            document = f"{kind} {head} {{ {call}"
            made.append(Generated(kind, name, document, selection, further))
    return made
