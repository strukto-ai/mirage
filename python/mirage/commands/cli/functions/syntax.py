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

import dataclasses
import logging
from collections.abc import Sequence

from mirage.commands.cli.functions.errors import FunctionsError
from mirage.commands.cli.functions.tokens import (
    joined_string,
    number_value,
    tokens,
)
from mirage.commands.cli.functions.types import (
    Constant,
    Definition,
    Expression,
    Module,
    Name,
    Other,
    Parameter,
    ParameterKind,
    Subscript,
    Token,
    TokenKind,
    Union,
)

logger = logging.getLogger(__name__)

OPENS = "([{"
SHUTS = ")]}"
CONSTANTS = {"None": None, "True": True, "False": False}
ENDS = (TokenKind.NEWLINE, TokenKind.END)


def read_module(source: str) -> Module:
    """What a Python file states at its top level: each ``def`` and
    ``async def`` statement, and the names its ``import`` statements
    bind. A statement nested in another, such as a ``def`` under an
    ``if``, is not read.

    Args:
        source (str): the file's text.

    Raises:
        FunctionsError: the file's tokens do not read (see ``tokens``),
            or a ``def`` statement's header is not one Python takes.
    """
    found = tokens(source)
    definitions: list[Definition] = []
    imports: dict[str, str] = {}
    decorated = False
    at = 0
    while found[at].kind is not TokenKind.END:
        token = found[at]
        if token.kind is TokenKind.INDENT:
            raise FunctionsError(f"line {token.line}: unexpected indent")
        if _is(token, "@"):
            decorated = True
            at = _statement_end(found, at)
            continue
        if _is(token, "def") or (
            _is(token, "async") and _is(found[at + 1], "def")
        ):
            definition, at = _read_definition(found, at, decorated)
            definitions.append(definition)
        else:
            if _is(token, "import") or _is(token, "from"):
                _bind(found, at, imports)
            at = _statement_end(found, at)
        decorated = False
    return Module(tuple(definitions), imports)


def read_annotation(found: Sequence[Token]) -> Expression:
    """An annotation's tokens as the expression they state: a name, a
    subscript, a union with ``|``, a literal, or ``Other`` for anything
    else.

    Args:
        found (Sequence[Token]): the annotation's tokens.
    """
    parsed = _union(found, 0)
    if parsed is None or parsed[1] != len(found):
        return Other(_text(found))
    return parsed[0]


def split_at_commas(found: Sequence[Token]) -> list[Sequence[Token]]:
    """Tokens cut at each comma outside brackets and outside a
    ``lambda``'s parameters, a trailing comma dropped.

    Args:
        found (Sequence[Token]): what a pair of brackets holds.
    """
    parts: list[Sequence[Token]] = []
    at = 0
    while at < len(found):
        end = _extent(found, at, (",",))
        parts.append(found[at:end])
        at = end + 1
    return parts


def closing(found: Sequence[Token], at: int) -> int:
    """Where the bracket at ``at`` closes; the tokenizer has refused a
    file whose brackets do not balance.

    Args:
        found (Sequence[Token]): the tokens.
        at (int): the index of an opening bracket.
    """
    depth = 0
    for index in range(at, len(found)):
        token = found[index]
        if token.kind is TokenKind.OP and token.text in OPENS:
            depth += 1
        elif token.kind is TokenKind.OP and token.text in SHUTS:
            depth -= 1
            if depth == 0:
                return index
    return len(found)


def _read_definition(
    found: list[Token], at: int, decorated: bool
) -> tuple[Definition, int]:
    line = found[at].line
    awaits = _is(found[at], "async")
    at += 2 if awaits else 1
    name = found[at]
    if name.kind is not TokenKind.NAME:
        raise FunctionsError(f"line {line}: invalid syntax")
    at += 1
    if _is(found[at], "["):
        at = closing(found, at) + 1
    if not _is(found[at], "("):
        raise FunctionsError(f"line {line}: invalid syntax")
    shut = closing(found, at)
    parameters = _read_parameters(found[at + 1 : shut], line)
    at = shut + 1
    if _is(found[at], "->"):
        at = _extent(found, at + 1, (":",))
    if not _is(found[at], ":"):
        raise FunctionsError(f"line {line}: expected ':'")
    at += 1
    if found[at].kind is not TokenKind.NEWLINE:
        docstring = _read_docstring(found, at)
        return Definition(
            name.text, awaits, decorated, parameters, docstring, line
        ), _statement_end(found, at)
    if found[at + 1].kind is not TokenKind.INDENT:
        raise FunctionsError(
            f"line {found[at + 1].line}: expected an indented block"
        )
    docstring = _read_docstring(found, at + 2)
    return Definition(
        name.text, awaits, decorated, parameters, docstring, line
    ), _block_end(found, at + 1)


def _read_parameters(
    found: Sequence[Token], line: int
) -> tuple[Parameter, ...]:
    parameters: list[Parameter] = []
    keyword_only = False
    for part in split_at_commas(found):
        if not part:
            raise FunctionsError(f"line {line}: invalid syntax")
        first = part[0]
        if _is(first, "/") and len(part) == 1:
            parameters = [
                dataclasses.replace(one, kind=ParameterKind.POSITIONAL_ONLY)
                for one in parameters
            ]
            continue
        if _is(first, "*") and len(part) == 1:
            keyword_only = True
            continue
        star = first.text if _is(first, "*") or _is(first, "**") else ""
        rest = part[1:] if star else part
        if not rest or rest[0].kind is not TokenKind.NAME:
            raise FunctionsError(f"line {line}: invalid syntax")
        annotation_end = _extent(rest, 1, ("=",))
        annotation = (
            read_annotation(rest[2:annotation_end])
            if len(rest) > 1 and _is(rest[1], ":")
            else None
        )
        if star == "*":
            kind = ParameterKind.VAR_POSITIONAL
            keyword_only = True
        elif star == "**":
            kind = ParameterKind.VAR_KEYWORD
        elif keyword_only:
            kind = ParameterKind.KEYWORD_ONLY
        else:
            kind = ParameterKind.POSITIONAL_OR_KEYWORD
        default = (
            tuple(rest[annotation_end + 1 :])
            if annotation_end < len(rest)
            else None
        )
        parameters.append(Parameter(rest[0].text, kind, annotation, default))
    return tuple(parameters)


def _read_docstring(found: list[Token], at: int) -> tuple[Token, ...] | None:
    end = at
    while found[end].kind not in ENDS and not _is(found[end], ";"):
        end += 1
    statement: Sequence[Token] = found[at:end]
    while (
        len(statement) > 1
        and _is(statement[0], "(")
        and closing(statement, 0) == len(statement) - 1
    ):
        statement = statement[1:-1]
    if statement and all(
        token.kind is TokenKind.STRING for token in statement
    ):
        return tuple(statement)
    return None


def _bind(found: list[Token], at: int, imports: dict[str, str]) -> None:
    end = at
    while found[end].kind not in ENDS:
        end += 1
    statement: list[Token] = []
    for token in [*found[at:end], Token(TokenKind.OP, ";", 0)]:
        if not _is(token, ";"):
            statement.append(token)
            continue
        if statement and _is(statement[0], "import"):
            for part in split_at_commas(statement[1:]):
                _bind_import(part, imports)
        elif statement and _is(statement[0], "from"):
            _bind_from(statement, imports)
        statement = []


def _bind_import(part: Sequence[Token], imports: dict[str, str]) -> None:
    words = [token.text for token in part]
    if "as" in words:
        alias = words.index("as")
        if alias + 1 < len(words):
            imports[words[alias + 1]] = "".join(words[:alias])
    elif words:
        imports[words[0]] = words[0]


def _bind_from(statement: Sequence[Token], imports: dict[str, str]) -> None:
    words = [token.text for token in statement]
    if "import" not in words:
        return
    split = words.index("import")
    source = "".join(words[1:split])
    names = [
        token
        for token in statement[split + 1 :]
        if not (_is(token, "(") or _is(token, ")"))
    ]
    for part in split_at_commas(names):
        held = [token.text for token in part]
        if not held or held == ["*"]:
            continue
        bound = held[2] if len(held) == 3 and held[1] == "as" else held[0]
        imports[bound] = f"{source}.{held[0]}"


def _union(found: Sequence[Token], at: int) -> tuple[Expression, int] | None:
    first = _primary(found, at)
    if first is None:
        return None
    members = [first[0]]
    at = first[1]
    while at < len(found) and _is(found[at], "|"):
        following = _primary(found, at + 1)
        if following is None:
            return None
        members.append(following[0])
        at = following[1]
    if len(members) == 1:
        return members[0], at
    return Union(tuple(members)), at


def _primary(found: Sequence[Token], at: int) -> tuple[Expression, int] | None:
    start = at
    atom = _atom(found, at)
    if atom is None:
        return None
    value, at = atom
    while at < len(found):
        token = found[at]
        if (
            _is(token, ".")
            and isinstance(value, Name)
            and at + 1 < len(found)
            and found[at + 1].kind is TokenKind.NAME
        ):
            value = Name((*value.parts, found[at + 1].text))
            at += 2
        elif _is(token, "[") or _is(token, "("):
            shut = closing(found, at)
            if _is(token, "[") and isinstance(value, Name):
                value = Subscript(
                    value,
                    tuple(
                        read_annotation(part)
                        for part in split_at_commas(found[at + 1 : shut])
                    ),
                )
            else:
                value = Other(_text(found[start : shut + 1]))
            at = shut + 1
        else:
            break
    return value, at


def _atom(found: Sequence[Token], at: int) -> tuple[Expression, int] | None:
    if at >= len(found):
        return None
    token = found[at]
    if token.kind is TokenKind.NAME:
        if token.text in CONSTANTS:
            return Constant(CONSTANTS[token.text]), at + 1
        return Name((token.text,)), at + 1
    if token.kind is TokenKind.STRING:
        end = at
        while end < len(found) and found[end].kind is TokenKind.STRING:
            end += 1
        text = string_constant(found[at:end])
        if text is None:
            return Other(_text(found[at:end])), end
        return Constant(text), end
    signed = _is(token, "-") or _is(token, "+")
    number = found[at + 1] if signed and at + 1 < len(found) else token
    if number.kind is TokenKind.NUMBER:
        value = number_value(number.text)
        end = at + 2 if signed else at + 1
        if value is None:
            return Other(_text(found[at:end])), end
        return Constant(-value if _is(token, "-") else value), end
    if _is(token, "..."):
        return Other("..."), at + 1
    if _is(token, "("):
        shut = closing(found, at)
        inside = found[at + 1 : shut]
        if not inside:
            return Other("()"), shut + 1
        parsed = _union(inside, 0)
        if parsed is None or parsed[1] != len(inside):
            return Other(_text(found[at : shut + 1])), shut + 1
        return parsed[0], shut + 1
    if _is(token, "["):
        shut = closing(found, at)
        return Other(_text(found[at : shut + 1])), shut + 1
    return None


def string_constant(found: Sequence[Token]) -> str | None:
    """The ``str`` adjacent string literals make, as ``joined_string``
    reads it; None when they make none, or hold an escape it does not
    decode.

    Args:
        found (Sequence[Token]): the literals' tokens.
    """
    try:
        return joined_string(found)
    except ValueError as error:
        logger.debug("a string literal is left unread: %s", error)
        return None


def _extent(found: Sequence[Token], at: int, stops: tuple[str, ...]) -> int:
    depth = 0
    lambdas = 0
    while at < len(found) and found[at].kind not in ENDS:
        token = found[at]
        if token.kind is TokenKind.NAME and token.text == "lambda":
            lambdas += depth == 0
        elif token.kind is TokenKind.OP:
            if token.text in OPENS:
                depth += 1
            elif token.text in SHUTS:
                if depth == 0:
                    return at
                depth -= 1
            elif depth == 0 and token.text == ":" and lambdas:
                lambdas -= 1
            elif depth == 0 and not lambdas and token.text in stops:
                return at
        at += 1
    return at


def _statement_end(found: list[Token], at: int) -> int:
    while found[at].kind not in ENDS:
        at += 1
    if found[at].kind is TokenKind.NEWLINE:
        at += 1
    if found[at].kind is TokenKind.INDENT:
        return _block_end(found, at)
    return at


def _block_end(found: list[Token], at: int) -> int:
    depth = 0
    while found[at].kind is not TokenKind.END:
        if found[at].kind is TokenKind.INDENT:
            depth += 1
        elif found[at].kind is TokenKind.DEDENT:
            depth -= 1
        at += 1
        if depth == 0:
            break
    return at


def _is(token: Token, text: str) -> bool:
    return token.kind in (TokenKind.OP, TokenKind.NAME) and token.text == text


def _text(found: Sequence[Token]) -> str:
    return " ".join(token.text for token in found)
