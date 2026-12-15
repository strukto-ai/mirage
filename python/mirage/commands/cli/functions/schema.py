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
from collections.abc import Iterator, Mapping, Sequence

from mirage.commands.cli.functions.errors import FunctionsError
from mirage.commands.cli.functions.syntax import (
    CONSTANTS,
    closing,
    read_annotation,
    split_at_commas,
    string_constant,
)
from mirage.commands.cli.functions.tokens import number_value, tokens
from mirage.commands.cli.functions.types import (
    Constant,
    Expression,
    Name,
    Other,
    Subscript,
    Token,
    TokenKind,
    Union,
    Unstated,
)
from mirage.types import JsonValue

logger = logging.getLogger(__name__)

KINDS: dict[str, str] = {
    "builtins.str": "string",
    "builtins.int": "integer",
    "builtins.float": "number",
    "builtins.bool": "boolean",
    "builtins.object": "any",
    "typing.Any": "any",
    "builtins.list": "list",
    "typing.List": "list",
    "typing.Sequence": "list",
    "typing.MutableSequence": "list",
    "typing.Iterable": "list",
    "typing.Collection": "list",
    "collections.abc.Sequence": "list",
    "collections.abc.MutableSequence": "list",
    "collections.abc.Iterable": "list",
    "collections.abc.Collection": "list",
    "builtins.tuple": "tuple",
    "typing.Tuple": "tuple",
    "builtins.set": "set",
    "builtins.frozenset": "set",
    "typing.Set": "set",
    "typing.FrozenSet": "set",
    "typing.AbstractSet": "set",
    "typing.MutableSet": "set",
    "collections.abc.Set": "set",
    "collections.abc.MutableSet": "set",
    "builtins.dict": "dict",
    "typing.Dict": "dict",
    "typing.Mapping": "dict",
    "typing.MutableMapping": "dict",
    "collections.abc.Mapping": "dict",
    "collections.abc.MutableMapping": "dict",
    "typing.Optional": "optional",
    "typing.Union": "union",
    "typing.Literal": "literal",
    "typing.Annotated": "annotated",
}
SCALARS = ("string", "integer", "number", "boolean")
UNBOUND = ("builtins", "typing")
CODE = (TokenKind.NAME, TokenKind.NUMBER, TokenKind.STRING, TokenKind.OP)
ELLIPSIS = Other("...")
EMPTY_TUPLE = Other("()")
NULL: dict[str, JsonValue] = {"type": "null"}


def schema_of(
    annotation: Expression | None, imports: Mapping[str, str]
) -> dict[str, JsonValue]:
    """The JSON schema an annotation states, as the MCP Python SDK
    states it for the same parameter, less its titles.

    A name means what the file's imports bind it to, and a name they do
    not bind means the builtin or ``typing`` name it spells, as Monty,
    which never evaluates an annotation, runs it. ``str``, ``int``,
    ``float`` and ``bool`` are their JSON types; a list, sequence or
    set is an array of what it holds, a set's items unique; a tuple an
    array of its items; a dict or mapping an object of its values;
    ``Optional`` and ``|`` or ``Union`` are ``anyOf``; ``Literal`` is an
    ``enum``, or a ``const`` for one value; ``Annotated`` is what it
    annotates; a string is the annotation it holds. Anything else, and
    no annotation, takes any value.

    Args:
        annotation (Expression | None): the parameter's annotation.
        imports (Mapping[str, str]): what the file's imports bind.
    """
    if annotation is None or isinstance(annotation, Other):
        return {}
    if isinstance(annotation, Constant):
        if annotation.value is None:
            return {"type": "null"}
        if isinstance(annotation.value, str):
            return schema_of(_forward(annotation.value), imports)
        return {}
    if isinstance(annotation, Union):
        return _either(
            [schema_of(member, imports) for member in annotation.members]
        )
    if isinstance(annotation, Name):
        return _bare(KINDS.get(_qualified(annotation, imports), ""))
    return _subscripted(annotation, imports)


def conversion_of(
    annotation: Expression | None,
    imports: Mapping[str, str],
    value: str,
    depth: int = 0,
) -> str:
    """Restore the containers whose JSON schema alone loses their type.

    Args:
        annotation (Expression | None): the parameter's annotation.
        imports (Mapping[str, str]): the file's import bindings.
        value (str): a generated reference to the decoded argument.
        depth (int): nesting depth for comprehension variables.
    """
    if isinstance(annotation, Constant) and isinstance(annotation.value, str):
        annotation = _forward(annotation.value)
    if isinstance(annotation, Union):
        kind, items = "union", annotation.members
    elif isinstance(annotation, (Subscript, Name)):
        name = (
            annotation.value
            if isinstance(annotation, Subscript)
            else annotation
        )
        qualified = _qualified(name, imports)
        kind = KINDS.get(qualified, "")
        if qualified in ("builtins.frozenset", "typing.FrozenSet"):
            kind = "frozenset"
        items = annotation.items if isinstance(annotation, Subscript) else ()
    else:
        return value
    if kind == "annotated" and items:
        return conversion_of(items[0], imports, value, depth)
    if kind in ("optional", "union"):
        return _union_conversion(items, imports, value, depth)
    member = f"_v{depth}"
    if kind == "dict" and len(items) == 2:
        cast = conversion_of(items[1], imports, member, depth + 1)
        if cast != member:
            return f"{{_k: {cast} for _k, {member} in {value}.items()}}"
    if kind == "tuple" and items and items[-1] != ELLIPSIS:
        parts = [f"{value}[{index}]" for index in range(len(items))]
        casts = [
            conversion_of(item, imports, part, depth + 1)
            for item, part in zip(items, parts)
        ]
        if casts != parts:
            return f"({', '.join(casts)},)"
    elif kind in ("list", "set", "frozenset", "tuple") and items:
        cast = conversion_of(items[0], imports, member, depth + 1)
        if cast != member:
            value = f"[{cast} for {member} in {value}]"
    if kind == "set":
        return f"{{*{value}}}"
    if kind == "frozenset":
        return f"frozenset({value})"
    if kind == "tuple":
        return f"(*{value},)"
    return value


def _union_members(
    items: tuple[Expression, ...], imports: Mapping[str, str]
) -> Iterator[Expression]:
    """Flatten nested alternatives without losing their Python annotations."""
    for member in items:
        if isinstance(member, Constant) and isinstance(member.value, str):
            member = _forward(member.value)
        if isinstance(member, Union):
            yield from _union_members(member.members, imports)
            continue
        if isinstance(member, Subscript) and member.items:
            kind = KINDS.get(_qualified(member.value, imports))
            if kind in ("union", "optional"):
                yield from _union_members(member.items, imports)
                continue
            if kind == "annotated":
                yield from _union_members(member.items[:1], imports)
                continue
        yield member


def _union_conversion(
    items: tuple[Expression, ...],
    imports: Mapping[str, str],
    value: str,
    depth: int,
) -> str:
    """Prefer the decoded JSON value if accepted, then declaration order."""
    casts: dict[str, str] = {}
    for member in _union_members(items, imports):
        schema = schema_of(member, imports)
        if not schema:
            return value
        shape = schema.get("type")
        if shape == "null":
            continue
        key = shape if isinstance(shape, str) else "enum"
        cast = conversion_of(member, imports, value, depth)
        if key not in casts or cast == value:
            casts[key] = cast
    result = value
    for key, cast in casts.items():
        if cast == value:
            continue
        if len(casts) == 1:
            return f"({cast} if {value} is not None else None)"
        start = "{" if key == "object" else "["
        check = f"{{p}}json.dumps({value}).startswith('{start}')"
        result = f"({cast} if {check} else {result})"
    return result


def literal_value(found: Sequence[Token]) -> "JsonValue | Unstated":
    """The JSON value a default states when it is a literal: a string, a
    number both hosts hold exactly, ``True``, ``False``, ``None``, or a
    list, tuple or string-keyed dict of those. ``UNSTATED`` for any other
    expression, whose value only running the file tells.

    Args:
        found (Sequence[Token]): the default's tokens.
    """
    parsed = _literal(found, 0)
    if parsed is None or parsed[1] != len(found):
        return Unstated.UNSTATED
    return parsed[0]


def _subscripted(
    annotation: Subscript, imports: Mapping[str, str]
) -> dict[str, JsonValue]:
    kind = KINDS.get(_qualified(annotation.value, imports), "")
    items = annotation.items
    if kind == "annotated" and items:
        return schema_of(items[0], imports)
    if kind == "optional" and len(items) == 1:
        return _either([schema_of(items[0], imports), {"type": "null"}])
    if kind == "union" and items:
        return _either([schema_of(item, imports) for item in items])
    if kind == "literal" and items:
        return _literal_schema(items)
    if kind in ("list", "set") and len(items) == 1:
        array: dict[str, JsonValue] = {
            "type": "array",
            "items": schema_of(items[0], imports),
        }
        if kind == "set":
            array["uniqueItems"] = True
        return array
    if kind == "tuple":
        return _tuple_schema(items, imports)
    if kind == "dict" and len(items) == 2:
        value = schema_of(items[1], imports)
        return {"type": "object", "additionalProperties": value or True}
    return {}


def _bare(kind: str) -> dict[str, JsonValue]:
    if kind in SCALARS:
        return {"type": kind}
    if kind in ("list", "tuple"):
        return {"type": "array", "items": {}}
    if kind == "set":
        return {"type": "array", "items": {}, "uniqueItems": True}
    if kind == "dict":
        return {"type": "object", "additionalProperties": True}
    return {}


def _tuple_schema(
    items: tuple[Expression, ...], imports: Mapping[str, str]
) -> dict[str, JsonValue]:
    if len(items) == 2 and items[1] == ELLIPSIS:
        return {"type": "array", "items": schema_of(items[0], imports)}
    if items == (EMPTY_TUPLE,):
        return {"type": "array", "minItems": 0, "maxItems": 0}
    if not items or ELLIPSIS in items:
        return {}
    return {
        "type": "array",
        "prefixItems": [schema_of(item, imports) for item in items],
        "minItems": len(items),
        "maxItems": len(items),
    }


def _literal_schema(items: tuple[Expression, ...]) -> dict[str, JsonValue]:
    values: list[JsonValue] = []
    for item in items:
        if not isinstance(item, Constant):
            return {}
        values.append(item.value)
    kinds = {_json_type(value) for value in values}
    schema: dict[str, JsonValue] = {}
    if len(kinds) == 1:
        schema["type"] = kinds.pop()
    if len(values) == 1:
        schema["const"] = values[0]
    else:
        schema["enum"] = values
    return schema


def _either(schemas: list[dict[str, JsonValue]]) -> dict[str, JsonValue]:
    branches: list[JsonValue] = []
    seen: set[str] = set()
    for schema in schemas:
        nested = schema.get("anyOf")
        flat = isinstance(nested, list) and schema.keys() == {"anyOf"}
        for branch in (
            nested if isinstance(nested, list) and flat else [schema]
        ):
            text = json.dumps(branch)
            if text not in seen:
                seen.add(text)
                branches.append(branch)
    if NULL in branches:
        branches = [*(one for one in branches if one != NULL), NULL]
    if len(branches) == 1 and isinstance(branches[0], dict):
        return branches[0]
    return {"anyOf": branches}


def _json_type(value: JsonValue) -> str:
    if value is None:
        return "null"
    if isinstance(value, bool):
        return "boolean"
    if isinstance(value, (int, float)):
        return "integer" if float(value).is_integer() else "number"
    return "string"


def _qualified(name: Name, imports: Mapping[str, str]) -> str:
    head, *rest = name.parts
    bound = imports.get(head)
    if bound is None and not rest:
        return next(
            (
                f"{space}.{head}"
                for space in UNBOUND
                if f"{space}.{head}" in KINDS
            ),
            head,
        )
    dotted = ".".join([bound or head, *rest])
    if dotted.startswith("typing_extensions."):
        return "typing." + dotted.removeprefix("typing_extensions.")
    return dotted


def _forward(text: str) -> Expression:
    try:
        found = tokens(text.strip())
    except FunctionsError as error:
        logger.debug("a string annotation is left unread: %s", error)
        return Other(text)
    return read_annotation([token for token in found if token.kind in CODE])


def _literal(found: Sequence[Token], at: int) -> tuple[JsonValue, int] | None:
    if at >= len(found):
        return None
    token = found[at]
    if token.kind is TokenKind.STRING:
        end = at
        while end < len(found) and found[end].kind is TokenKind.STRING:
            end += 1
        text = string_constant(found[at:end])
        return None if text is None else (text, end)
    if token.kind is TokenKind.NAME and token.text in CONSTANTS:
        return CONSTANTS[token.text], at + 1
    signed = _is(token, "-") or _is(token, "+")
    number = found[at + 1] if signed and at + 1 < len(found) else token
    if number.kind is TokenKind.NUMBER:
        value = number_value(number.text)
        if value is None:
            return None
        return (-value if _is(token, "-") else value), at + (
            2 if signed else 1
        )
    if _is(token, "[") or _is(token, "("):
        shut = closing(found, at)
        values: list[JsonValue] = []
        parts = split_at_commas(found[at + 1 : shut])
        for part in parts:
            parsed = _literal(part, 0)
            if parsed is None or parsed[1] != len(part):
                return None
            values.append(parsed[0])
        grouped = len(parts) == 1 and not _is(found[shut - 1], ",")
        if _is(token, "(") and grouped:
            return values[0], shut + 1
        return values, shut + 1
    if _is(token, "{"):
        shut = closing(found, at)
        held: dict[str, JsonValue] = {}
        for part in split_at_commas(found[at + 1 : shut]):
            colon = next(
                (
                    index
                    for index, one in enumerate(part)
                    if _is(one, ":") and _depth(part, index) == 0
                ),
                -1,
            )
            named = _literal(part[:colon], 0) if colon > 0 else None
            given = _literal(part[colon + 1 :], 0) if colon > 0 else None
            if (
                named is None
                or given is None
                or not isinstance(named[0], str)
                or named[1] != colon
                or given[1] != len(part) - colon - 1
            ):
                return None
            held[named[0]] = given[0]
        return held, shut + 1
    return None


def _depth(found: Sequence[Token], at: int) -> int:
    depth = 0
    for token in found[:at]:
        if token.kind is TokenKind.OP and token.text in "([{":
            depth += 1
        elif token.kind is TokenKind.OP and token.text in ")]}":
            depth -= 1
    return depth


def _is(token: Token, text: str) -> bool:
    return token.kind is TokenKind.OP and token.text == text
