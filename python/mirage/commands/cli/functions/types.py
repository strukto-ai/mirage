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

from collections.abc import Mapping
from dataclasses import dataclass, field
from enum import Enum

from mirage.types import JsonValue


class TokenKind(Enum):
    """What a token of Python source is, as Python's tokenizer names it."""

    NAME = "name"
    NUMBER = "number"
    STRING = "string"
    OP = "op"
    NEWLINE = "newline"
    INDENT = "indent"
    DEDENT = "dedent"
    END = "end"


@dataclass(frozen=True)
class Token:
    """One token of Python source.

    Args:
        kind (TokenKind): what it is.
        text (str): its text: a name normalized as Python normalizes it, a
            string literal whole, its prefix and quotes included, and empty
            for a ``NEWLINE``, ``INDENT``, ``DEDENT`` or ``END``.
        line (int): the line it starts on, counted from 1.
    """

    kind: TokenKind
    text: str
    line: int


@dataclass(frozen=True)
class Name:
    """A name in an annotation, dotted or not: ``typing.Optional``.

    Args:
        parts (tuple[str, ...]): its words, ``("typing", "Optional")``.
    """

    parts: tuple[str, ...]


@dataclass(frozen=True)
class Subscript:
    """A name with its arguments in brackets: ``list[str]``.

    Args:
        value (Name): the name subscripted.
        items (tuple[Expression, ...]): what its brackets hold, in order.
    """

    value: Name
    items: tuple["Expression", ...]


@dataclass(frozen=True)
class Union:
    """Annotations joined with ``|``: ``int | None``.

    Args:
        members (tuple[Expression, ...]): each side, in order.
    """

    members: tuple["Expression", ...]


@dataclass(frozen=True)
class Constant:
    """A literal in an annotation: a string, a number, ``True``,
    ``False`` or ``None``.

    Args:
        value (JsonValue): its value.
    """

    value: JsonValue


@dataclass(frozen=True)
class Other:
    """An expression the annotation reader leaves unread: ``...``, a
    call, a list.

    Args:
        text (str): its tokens' text, joined.
    """

    text: str


Expression = Name | Subscript | Union | Constant | Other


class ParameterKind(Enum):
    """How a parameter is passed, as ``inspect.Parameter`` names it."""

    POSITIONAL_ONLY = "positional-only"
    POSITIONAL_OR_KEYWORD = "positional-or-keyword"
    VAR_POSITIONAL = "var-positional"
    KEYWORD_ONLY = "keyword-only"
    VAR_KEYWORD = "var-keyword"


@dataclass(frozen=True)
class Parameter:
    """One parameter of a function's signature.

    Args:
        name (str): its name.
        kind (ParameterKind): how it is passed.
        annotation (Expression | None): its annotation, None when it has
            none.
        default (tuple[Token, ...] | None): its default's tokens, None when
            it has none.
    """

    name: str
    kind: ParameterKind
    annotation: Expression | None
    default: tuple[Token, ...] | None


@dataclass(frozen=True)
class Definition:
    """A ``def`` or ``async def`` statement at a file's top level.

    Args:
        name (str): the function's name.
        awaits (bool): it is an ``async def``.
        decorated (bool): a decorator stands above it.
        parameters (tuple[Parameter, ...]): its signature, in order.
        docstring (tuple[Token, ...] | None): the string literals its
            body opens with, the docstring Python reads from them; None
            when the body opens with anything else.
        line (int): the line its ``def`` is on.
    """

    name: str
    awaits: bool
    decorated: bool
    parameters: tuple[Parameter, ...]
    docstring: tuple[Token, ...] | None
    line: int


@dataclass(frozen=True)
class Module:
    """What a Python file states at its top level.

    Args:
        definitions (tuple[Definition, ...]): its ``def`` statements, in
            order.
        imports (Mapping[str, str]): each name its ``import`` statements
            bind, to the dotted name it binds: ``{"t": "typing"}`` for
            ``import typing as t``.
    """

    definitions: tuple[Definition, ...]
    imports: Mapping[str, str]


class Unstated(Enum):
    """The JSON value a default that is not a literal states: none."""

    UNSTATED = "unstated"


@dataclass(frozen=True)
class ScriptFunction:
    """One function a script file defines, as the command it becomes.

    Args:
        name (str): the function's name in the file.
        description (str): its docstring, less the ``Args:`` section.
        input_schema (Mapping[str, JsonValue]): the JSON schema of its
            keyword arguments, read from its signature.
        awaits (bool): it is an ``async def``, so a call awaits it.
        conversions (Mapping[str, str]): expressions restoring Python
            containers that JSON represents as arrays.
    """

    name: str
    description: str
    input_schema: Mapping[str, JsonValue]
    awaits: bool
    conversions: Mapping[str, str] = field(default_factory=dict)


@dataclass(frozen=True)
class FunctionsSource:
    """What a CLI is built from: a script file and the functions it
    defines.

    Args:
        source (str): the file's text, a Python program.
        functions (tuple[ScriptFunction, ...]): every public function at
            its top level, in the file's order.
    """

    source: str
    functions: tuple[ScriptFunction, ...]
