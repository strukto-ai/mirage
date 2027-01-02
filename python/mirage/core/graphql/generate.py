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

from mirage.core.graphql.constants import (
    MAX_SELECTION_DEPTH,
    MAX_SELECTION_FIELDS,
    MAX_SELECTION_LOOKS,
)
from mirage.core.openapi.constants import NODE_CHARS


@dataclass
class _Budget:
    """What an operation may still ask for or look through, and go over to
    find it.

    Args:
        fields (int): the fields it may ask for or look through.
        looks (int): those it may go over, each with its arguments.
    """

    fields: int = MAX_SELECTION_FIELDS
    looks: int = MAX_SELECTION_LOOKS


def _cost_of(name: str) -> int:
    """What a name counts for: one, and one more for each ``NODE_CHARS``
    letters."""
    return 1 + len(name) // NODE_CHARS


def _askable(
    one: GraphQLNamedType, budget: _Budget
) -> dict[str, GraphQLField]:
    """The fields of a type a call can ask for with no argument, those the
    schema has retired left out, as far as ``budget`` goes."""
    found: dict[str, GraphQLField] = {}
    if not isinstance(one, (GraphQLObjectType, GraphQLInterfaceType)):
        return found
    for name, field in one.fields.items():
        budget.looks -= _cost_of(name) + len(field.args)
        if budget.looks < 0:
            break
        if field.deprecation_reason is None and not any(
            map(is_required_argument, field.args.values())
        ):
            found[name] = field
    return found


def _union_selection(
    members: Sequence[GraphQLNamedType], budget: _Budget
) -> str:
    """A union's fields: what every member has under one name and type,
    asked for on each while ``budget`` lasts."""
    budget.looks -= sum(_cost_of(member.name) for member in members)
    if budget.looks < 0:
        return "{ __typename }"
    first, *others = (
        {
            name: str(field.type)
            for name, field in _askable(member, budget).items()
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
    asked = sum(map(_cost_of, shared))
    budget.fields -= sum(_cost_of(member.name) + asked for member in members)
    if budget.fields < 0:
        return "{ __typename }"
    fields = " ".join(shared)
    parts = " ".join(
        f"... on {member.name} {{ {fields} }}" for member in members
    )
    return f"{{ __typename {parts} }}"


def _selection_of(
    output: GraphQLOutputType,
    further: dict[str, tuple[str, ...]],
    budget: _Budget,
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
        budget (_Budget): what is left of the operation's.
        above (tuple[str, ...]): the types being looked through.
    """
    one = get_named_type(output)
    if is_leaf_type(one):
        return None
    if isinstance(one, GraphQLUnionType):
        return _union_selection(one.types, budget)
    fields = _askable(one, budget)
    holds = "id" not in fields and len(above) < MAX_SELECTION_DEPTH
    met = (*above, one.name)
    parts: list[str] = []
    left: list[str] = []
    for name, field in fields.items():
        inner = get_named_type(field.type)
        cost = _cost_of(name)
        through = (
            holds
            and not field.args
            and not (name == "edges" and "nodes" in fields)
            and inner.name not in met
        )
        if cost > budget.fields or not (through or is_leaf_type(inner)):
            left.append(name)
            continue
        budget.fields -= cost
        held = _selection_of(field.type, further, budget, met)
        parts.append(name if held is None else f"{name} {held}")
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
class RootField:
    """One query or mutation a schema has.

    Args:
        kind (Literal["query", "mutation"]): which of the two.
        name (str): the field's name.
        field (GraphQLField): the field itself.
    """

    kind: Literal["query", "mutation"]
    name: str
    field: GraphQLField


def root_fields(schema: GraphQLSchema) -> list[RootField]:
    """Every query and mutation of a schema, in its order.

    Args:
        schema (GraphQLSchema): the API's schema.
    """
    roots: tuple[
        tuple[Literal["query", "mutation"], GraphQLObjectType | None], ...
    ] = (("query", schema.query_type), ("mutation", schema.mutation_type))
    return [
        RootField(kind, name, field)
        for kind, root in roots
        for name, field in (root.fields if root else {}).items()
    ]


@dataclass(frozen=True)
class Generated:
    """A query or mutation as an operation of its own.

    Args:
        document (str): the operation, up to the fields it asks for.
        selection (str | None): those fields; None for a scalar.
        further (Mapping[str, tuple[str, ...]]): the fields each type it asks
            offers besides, by the type's name.
    """

    document: str
    selection: str | None
    further: Mapping[str, tuple[str, ...]]


def generated(root: RootField) -> Generated:
    """The operation for one query or mutation, which takes its field's
    arguments as variables.

    Args:
        root (RootField): the query or mutation.
    """
    head = call = root.name
    if arguments := root.field.args:
        variables = ", ".join(
            f"${key}: {_variable_type(one)}" for key, one in arguments.items()
        )
        passed = ", ".join(f"{key}: ${key}" for key in arguments)
        head, call = f"{head}({variables})", f"{call}({passed})"
    further: dict[str, tuple[str, ...]] = {}
    selection = _selection_of(root.field.type, further, _Budget())
    return Generated(f"{root.kind} {head} {{ {call}", selection, further)
