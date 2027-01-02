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
from collections.abc import Mapping, Sequence
from dataclasses import dataclass, field, replace
from typing import Any, TypeVar

from graphql.error import GraphQLError
from graphql.language import (
    ArgumentNode,
    DefinitionNode,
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
    TokenKind,
    TypeNode,
    VariableNode,
    Visitor,
    parse,
    print_ast,
    visit,
)
from graphql.type import (
    GraphQLArgument,
    GraphQLEnumType,
    GraphQLList,
    GraphQLNonNull,
    GraphQLOutputType,
    GraphQLSchema,
)
from graphql.utilities import (
    TypeInfo,
    TypeInfoVisitor,
    value_from_ast_untyped,
)
from graphql.validation import validate

from mirage.core.graphql.constants import (
    FIELDS_CHARS,
    MAX_ANSWER_NODES,
    MAX_OPERATIONS,
    RESERVED_SELECT,
    SCALARS,
    SELECT,
)
from mirage.core.graphql.errors import GraphQLSpecError
from mirage.core.graphql.generate import Generated, generated
from mirage.core.graphql.schema import (
    default_of,
    input_types,
    nullable,
    scalar_input,
)
from mirage.core.graphql.types import GraphQLOperation, GraphQLSource
from mirage.core.openapi.constants import MAX_INLINE_NODES, MAX_SPEC_NODES
from mirage.core.openapi.schema import SchemaReader, read_schemas
from mirage.types import JsonValue
from mirage.utils.naming import slug
from mirage.utils.records import as_object

logger = logging.getLogger(__name__)

_One = TypeVar("_One")


@dataclass(frozen=True)
class _Typed:
    """What a schema says of the operations read against it.

    Args:
        schema (GraphQLSchema): the API's schema.
        inputs (dict[str, JsonValue]): its input types as JSON Schemas
            (``input_types``).
        budget (list[int]): the schema nodes the operations' inputs may
            still take together.
    """

    schema: GraphQLSchema
    inputs: dict[str, JsonValue]
    budget: list[int] = field(default_factory=lambda: [MAX_SPEC_NODES])


def _typed(schema: GraphQLSchema) -> _Typed:
    return _Typed(schema, input_types(schema))


def _type_schema(
    node: TypeNode, inputs: Mapping[str, JsonValue]
) -> dict[str, JsonValue]:
    """The JSON Schema of a variable's type, null aside; one the schema does
    not have takes any value but null."""
    if isinstance(node, NonNullTypeNode):
        return _type_schema(node.type, inputs)
    if isinstance(node, ListTypeNode):
        items = _type_schema(node.type, inputs)
        if not isinstance(node.type, NonNullTypeNode):
            items = nullable(items)
        return {"type": "array", "items": items}
    assert isinstance(node, NamedTypeNode)
    name = node.name.value
    scalar = scalar_input(name)
    if scalar is not None:
        return scalar
    if name in as_object(inputs.get("types")):
        return {"$ref": f"#/types/{name}"}
    return {"not": {"type": "null"}}


class _Arguments(Visitor):
    """The argument of the schema each variable first goes to.

    Args:
        info (TypeInfo): follows the walk through the schema.
    """

    def __init__(self, info: TypeInfo) -> None:
        super().__init__()
        self.info = info
        self.found: dict[str, GraphQLArgument] = {}

    def enter(self, node: Node, *_: Any) -> None:
        if isinstance(node, ArgumentNode) and isinstance(
            node.value, VariableNode
        ):
            argument = self.info.get_argument()
            if argument is not None:
                self.found.setdefault(node.value.name.value, argument)


def _arguments_of(
    operation: OperationDefinitionNode, schema: GraphQLSchema
) -> dict[str, GraphQLArgument]:
    """The argument of the schema each variable of an operation first goes to."""
    info = TypeInfo(schema)
    arguments = _Arguments(info)
    visit(operation, TypeInfoVisitor(info, arguments))
    return arguments.found


def _input_schema(
    operation: OperationDefinitionNode, types: _Typed | None
) -> dict[str, JsonValue]:
    """An operation's variables as one object, each described by its own text
    or that of the argument it goes to."""
    inputs = types.inputs if types else {}
    arguments = _arguments_of(operation, types.schema) if types else {}
    budget = types.budget if types else [MAX_SPEC_NODES]

    def make(reader: SchemaReader) -> dict[str, JsonValue]:
        properties: dict[str, JsonValue] = {}
        required: list[JsonValue] = []
        for variable in operation.variable_definitions or ():
            name = variable.variable.name.value
            if name in properties:
                raise GraphQLSpecError("duplicate GraphQL variable")
            argument = arguments.get(name)
            non_null = isinstance(variable.type, NonNullTypeNode)
            schema = reader.read(_type_schema(variable.type, inputs))
            if not non_null:
                schema = nullable(schema)
            text = argument.description if argument else None
            if variable.description is not None:
                text = variable.description.value
            if text:
                schema["description"] = text
            if variable.default_value is not None:
                schema["default"] = value_from_ast_untyped(
                    variable.default_value
                )
            elif non_null:
                required.append(name)
            elif argument is not None:
                schema.update(default_of(argument.default, argument.type))
            properties[name] = schema
        defs = reader.definitions()
        return {
            "type": "object",
            "properties": properties,
            **({"required": required} if required else {}),
            **({"$defs": {**defs}} if defs else {}),
        }

    return read_schemas(inputs, "readOnly", budget, MAX_INLINE_NODES, make)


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


def _check_document(document: DocumentNode, schema: GraphQLSchema) -> None:
    """Check a document against a schema.

    Args:
        document (DocumentNode): the parsed document.
        schema (GraphQLSchema): the API's schema.

    Raises:
        GraphQLSpecError: it does not match; says the first thing wrong.
    """
    _check_validation_work(document)
    try:
        errors = validate(schema, document)
    except (GraphQLError, TypeError, ValueError, RecursionError):
        raise GraphQLSpecError("invalid GraphQL schema") from None
    if errors:
        raise GraphQLSpecError(
            f"GraphQL document does not match schema: {errors[0].message}"
        )


class _AnswerTooLarge(Exception):
    """An answer whose description would take more than ``MAX_ANSWER_NODES``."""


class _ResultTypes(Visitor):
    """Collect the field types once, before expanding fragments.

    Args:
        document (DocumentNode): the parsed document.
        schema (GraphQLSchema): the API's schema.
        fragments (Mapping[str, FragmentDefinitionNode]): its fragments.
    """

    def __init__(
        self,
        document: DocumentNode,
        schema: GraphQLSchema,
        fragments: Mapping[str, FragmentDefinitionNode],
    ) -> None:
        super().__init__()
        self._types: dict[int, GraphQLOutputType] = {}
        self._fragments = fragments
        self._remaining = MAX_ANSWER_NODES
        self._info = TypeInfo(schema)
        visit(document, TypeInfoVisitor(self._info, self))

    def enter(self, node: Node, *_: Any) -> None:
        if isinstance(node, FieldNode):
            kind = self._info.get_type()
            if kind is not None:
                self._types[id(node)] = kind

    def answer(
        self, operation: OperationDefinitionNode
    ) -> dict[str, JsonValue] | None:
        """What one operation's answer holds; None where it takes too much
        to say.

        Args:
            operation (OperationDefinitionNode): one of the document's.
        """
        self._remaining = MAX_ANSWER_NODES
        try:
            return {
                "type": "object",
                "properties": self._properties([operation.selection_set]),
            }
        except (_AnswerTooLarge, RecursionError) as error:
            logger.debug("leaving out the schema of an answer: %s", error)
            return None

    def _charge(self, count: int) -> None:
        self._remaining -= count
        if self._remaining < 0:
            raise _AnswerTooLarge("it asks for too many fields")

    def _properties(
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
                spread = self._fragments[node.name.value].selection_set
                pending.extend(reversed(spread.selections))
        return {
            key: self._result(self._types[id(nodes[0])], nodes)
            for key, nodes in fields.items()
        }

    def _result(
        self, kind: GraphQLOutputType, nodes: list[FieldNode]
    ) -> dict[str, JsonValue]:
        non_null = isinstance(kind, GraphQLNonNull)
        inner = kind.of_type if isinstance(kind, GraphQLNonNull) else kind
        result: dict[str, JsonValue] = {}
        if isinstance(inner, GraphQLList):
            self._charge(1)
            name = "array"
            result["items"] = self._result(inner.of_type, nodes)
        elif isinstance(inner, GraphQLEnumType):
            self._charge(len(inner.values))
            name = "string"
            result["enum"] = [*inner.values, *([] if non_null else [None])]
        elif groups := [
            node.selection_set for node in nodes if node.selection_set
        ]:
            name = "object"
            result["properties"] = self._properties(groups)
        else:
            scalar = SCALARS.get(inner.name)
            if scalar is None:
                return {"not": {"type": "null"}} if non_null else {}
            name = scalar
        result["type"] = name if non_null else [name, "null"]
        return result


def _answer_keys(
    operation: OperationDefinitionNode,
) -> dict[str, JsonValue] | None:
    """The top-level keys of an operation's answer, when no schema says more."""
    properties: dict[str, JsonValue] = {}
    for node in operation.selection_set.selections:
        if isinstance(node, FieldNode):
            key = (node.alias or node.name).value
            named = node.name.value == "__typename"
            properties[key] = {"type": "string"} if named else {}
    return {"type": "object", "properties": properties} if properties else None


def _comment_above(definition: DefinitionNode) -> str:
    """The comment lines right above a definition."""
    lines: list[str] = []
    token = definition.loc.start_token if definition.loc else None
    while (
        token is not None
        and (above := token.prev) is not None
        and above.kind is TokenKind.COMMENT
        and above.line == token.line - 1
    ):
        lines.insert(0, (above.value or "").strip())
        token = above
    return "\n".join(lines)


def _description_of(
    operation: OperationDefinitionNode, schema: GraphQLSchema | None
) -> str:
    """What an operation does: its own description, the comment above it, or
    what the schema says of the one field it asks for."""
    texts = [
        operation.description.value if operation.description else None,
        _comment_above(operation),
    ]
    first, *others = operation.selection_set.selections
    root = schema.get_root_type(operation.operation) if schema else None
    if root is not None and isinstance(first, FieldNode) and not others:
        asked = root.fields.get(first.name.value)
        texts.append(asked.description if asked else None)
    for text in texts:
        if text and text.strip():
            return text.strip()
    name = operation.name.value if operation.name else ""
    return f"GraphQL {operation.operation.value} {name}"


def _sent_text(
    operation: OperationDefinitionNode,
    fragments: Mapping[str, FragmentDefinitionNode],
) -> str:
    """An operation as sent: without its descriptions, which older services
    refuse, and with the fragments it uses."""
    used: dict[str, FragmentDefinitionNode] = {}
    pending = [operation.selection_set]
    while pending:
        for node in pending.pop(0).selections:
            if isinstance(node, FragmentSpreadNode):
                name = node.name.value
                if name in fragments and name not in used:
                    used[name] = fragments[name]
                    pending.append(fragments[name].selection_set)
            elif (
                isinstance(node, (FieldNode, InlineFragmentNode))
                and node.selection_set is not None
            ):
                pending.append(node.selection_set)
    bare = replace(
        operation,
        description=None,
        variable_definitions=tuple(
            replace(variable, description=None)
            for variable in operation.variable_definitions or ()
        ),
    )
    return "\n\n".join(map(print_ast, [bare, *used.values()]))


def _chosen(
    every: Sequence[tuple[str, str, _One]], selected: Sequence[str] | None
) -> list[tuple[str, _One]]:
    """The operations ``selected`` names, by command or by their own name;
    every one when it is None.

    Args:
        every (Sequence[tuple[str, str, _One]]): each one's command, own
            name, and the rest of it.
        selected (Sequence[str] | None): the names to keep.

    Raises:
        GraphQLSpecError: none has a name, or more than ``MAX_OPERATIONS``
            are kept.
    """
    known = {name for command, own, _ in every for name in (command, own)}
    for name in selected or ():
        if name not in known:
            raise GraphQLSpecError(f"no operation named {name!r}")
    kept = [
        (command, one)
        for command, own, one in every
        if selected is None or command in selected or own in selected
    ]
    if len(kept) > MAX_OPERATIONS:
        raise GraphQLSpecError(
            f"more than {MAX_OPERATIONS} operations selected; narrow them "
            "with operations"
        )
    return kept


def build_source(
    document: str,
    schema: GraphQLSchema | None = None,
    selected: Sequence[str] | None = None,
) -> GraphQLSource:
    """The named operations of a document.

    Args:
        document (str): the GraphQL document.
        schema (GraphQLSchema | None): the API's schema, which types them.
        selected (Sequence[str] | None): those to keep, by command or by
            their own name; every one when None.

    Raises:
        GraphQLSpecError: the document is not GraphQL, holds anything but
            named queries, mutations and fragments, or does not match the
            schema.
    """
    try:
        parsed = parse(document)
    except GraphQLError as error:
        raise GraphQLSpecError(
            f"invalid GraphQL document: {error.message}"
        ) from None
    except RecursionError as error:
        raise GraphQLSpecError(f"invalid GraphQL document: {error}") from None
    fragments: dict[str, FragmentDefinitionNode] = {}
    named: dict[str, tuple[str, str, OperationDefinitionNode]] = {}
    for definition in parsed.definitions:
        if isinstance(definition, FragmentDefinitionNode):
            fragment = definition.name.value
            if fragment in fragments:
                raise GraphQLSpecError("duplicate GraphQL fragment")
            fragments[fragment] = definition
            continue
        if (
            not isinstance(definition, OperationDefinitionNode)
            or definition.operation is OperationType.SUBSCRIPTION
        ):
            raise GraphQLSpecError(
                "only GraphQL queries, mutations and fragments are supported"
            )
        if definition.name is None:
            raise GraphQLSpecError("GraphQL operations must be named")
        own = definition.name.value
        command = slug(own)
        if not command:
            raise GraphQLSpecError("GraphQL operation has no command name")
        if command in named:
            raise GraphQLSpecError("duplicate GraphQL operation command")
        named[command] = (command, own, definition)
    if not named:
        raise GraphQLSpecError("a named GraphQL operation is required")
    if schema is not None:
        _check_document(parsed, schema)
    types = _typed(schema) if schema else None
    results = _ResultTypes(parsed, schema, fragments) if schema else None
    operations = tuple(
        GraphQLOperation(
            name=name,
            operation_id=definition.name.value if definition.name else "",
            description=_description_of(definition, schema),
            document=_sent_text(definition, fragments),
            selection=None,
            write=definition.operation is OperationType.MUTATION,
            input_schema=_input_schema(definition, types),
            output_schema=results.answer(definition)
            if results
            else _answer_keys(definition),
        )
        for name, definition in _chosen(list(named.values()), selected)
    )
    return GraphQLSource(document=document, operations=operations)


def _select_help(one: Generated) -> str:
    """What the ``select`` input of a generated operation says: how to fill
    it, what a call gets without it, and what else there is to ask for."""
    text = " ".join(
        [
            "Fields to return, as GraphQL writes them: `id owner { name }`.",
            f"Without it, `{one.selection}`.",
            *(
                f"{kind} also has {', '.join(names)}."
                for kind, names in one.further.items()
            ),
        ]
    )
    return text if len(text) <= FIELDS_CHARS else f"{text[:FIELDS_CHARS]}…"


def generate_source(
    endpoint: str,
    schema: GraphQLSchema,
    selected: Sequence[str] | None = None,
) -> GraphQLSource:
    """An operation for each query and mutation of the schema an endpoint
    has: its command is the field's name, its inputs are the field's
    arguments and the fields to return. A mutation named as a query is
    ``mutation-<name>``.

    Args:
        endpoint (str): the API's URL.
        schema (GraphQLSchema): its schema.
        selected (Sequence[str] | None): those to keep, by command or by the
            field's name; every one when None.

    Raises:
        GraphQLSpecError: as ``build_source``.
    """
    types = _typed(schema)
    every = generated(schema)
    taken = {slug(one.name) for one in every}
    given: set[str] = set()
    named: list[tuple[str, str, Generated]] = []
    for one in every:
        command = slug(one.name) or one.kind
        if command in given:
            own = command = f"{one.kind}-{command}"
            count = 2
            while command in taken:
                command = f"{own}-{count}"
                count += 1
            taken.add(command)
        given.add(command)
        named.append((command, one.name, one))
    if not named:
        raise GraphQLSpecError("the GraphQL schema has no query or mutation")
    operations = []
    for name, one in _chosen(named, selected):
        text = one.document if one.selection else f"{one.document} }}"
        parsed = parse(f"{text} {one.selection} }}" if one.selection else text)
        definition = parsed.definitions[0]
        assert isinstance(definition, OperationDefinitionNode)
        inputs = _input_schema(definition, types)
        properties = as_object(inputs["properties"])
        if one.selection is not None:
            key = RESERVED_SELECT if SELECT in properties else SELECT
            properties[key] = {
                "type": "string",
                "description": _select_help(one),
            }
        operations.append(
            GraphQLOperation(
                name=name,
                operation_id=one.name,
                description=_description_of(definition, schema),
                document=text,
                selection=one.selection,
                write=one.kind == "mutation",
                input_schema=inputs,
                output_schema=_ResultTypes(parsed, schema, {}).answer(
                    definition
                ),
            )
        )
    return GraphQLSource(document=endpoint, operations=tuple(operations))
