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

import typing

import pytest
from mcp.server.mcpserver.utilities.func_metadata import func_metadata

from mirage.commands.cli.functions.schema import literal_value, schema_of
from mirage.commands.cli.functions.syntax import read_module
from mirage.commands.cli.functions.tokens import tokens
from mirage.commands.cli.functions.types import TokenKind, Unstated

IMPORTS = (
    "import typing\n"
    "import typing as t\n"
    "import collections.abc\n"
    "from collections import abc\n"
    "from typing import Annotated, Any, Dict, FrozenSet, Iterable, List, "
    "Literal, Mapping, MutableMapping, Optional, Sequence, Set, Tuple, Union\n"
)


def _fresh_typing() -> None:
    """Empty ``typing``'s cache of subscripted forms, so a case is built as
    a fresh interpreter, the functions file's own, builds it. The cache
    keys ``Optional[int | str]`` by arguments that compare equal to
    ``Optional[str | int]``'s, so without this the SDK reads the order of
    whichever spelling an earlier test in the process built first."""
    for clear in typing._cleanups:
        clear()


@pytest.mark.parametrize(
    "annotation,default",
    [
        ("str", None),
        ("int", None),
        ("float", None),
        ("bool", None),
        ("list", None),
        ("list[int]", None),
        ("List[list[str]]", None),
        ("dict", None),
        ("dict[str, int]", None),
        ("Dict[str, Any]", None),
        ("Mapping[str, float]", None),
        ("MutableMapping[str, bool]", None),
        ("tuple", None),
        ("tuple[int, ...]", None),
        ("tuple[int, str]", None),
        ("tuple[()]", None),
        ("Tuple[int, ...]", None),
        ("set[str]", None),
        ("frozenset[int]", None),
        ("Set[int]", None),
        ("FrozenSet[str]", None),
        ("Sequence[str]", None),
        ("Iterable[int]", None),
        ("collections.abc.Sequence[int]", None),
        ("abc.Mapping[str, str]", None),
        ("str | None", "None"),
        ("None | int", "None"),
        ("Optional[bool]", "None"),
        ("int | str", None),
        ("Union[None, int, str]", "None"),
        ("Optional[int | str]", "None"),
        ("typing.Optional[int]", "None"),
        ("t.Optional[int]", "None"),
        ("t.List[str]", None),
        ("Literal['a', 'b']", "'a'"),
        ("Literal[1, 2]", "1"),
        ("Literal['only']", "'only'"),
        ("Literal['a', 1]", "'a'"),
        ("Literal[True]", "True"),
        ("Literal[None]", "None"),
        ("Literal['a', None]", "None"),
        ("Literal[-1, 2]", "-1"),
        ("Optional[Literal['a', 'b']]", "None"),
        ("Annotated[int, 'n']", "1"),
        ("Annotated[list[str], 'tags']", None),
        ("Any", None),
        ("object", None),
        ("'int'", None),
        ("'int | None'", "None"),
        ("list['int']", None),
        ("Optional[Any]", "None"),
        ("Union[int, Any]", None),
        ("int | int", None),
        ("Optional[dict]", "None"),
        ("str", "'a=b, (c)'"),
        ("float", "1.5"),
        ("float", "1e16"),
        ("int", "-2"),
        ("int", "0x1F"),
        ("bool", "False"),
        ("list[int]", "[1, 2]"),
        ("tuple[int, ...]", "(1, 2)"),
        ("dict[str, int]", "{'a': 1}"),
        ("list[str]", "[]"),
        ("dict", "{}"),
        ("str", "'a' 'b'"),
        ("str", "r'\\d+'"),
        ("int", "1_000"),
    ],
)
def test_a_parameter_s_schema_is_the_one_the_mcp_sdk_publishes(
    annotation, default
):
    tail = "" if default is None else f" = {default}"
    source = f'{IMPORTS}def f(x: {annotation}{tail}):\n    """F."""\n'
    namespace: dict[str, typing.Any] = {}
    _fresh_typing()
    exec(compile(source, "<case>", "exec"), namespace)
    published = func_metadata(namespace["f"]).arg_model.model_json_schema()[
        "properties"
    ]["x"]
    published.pop("title")
    module = read_module(source)
    (parameter,) = module.definitions[0].parameters
    schema = schema_of(parameter.annotation, module.imports)
    if parameter.default is not None:
        schema["default"] = literal_value(parameter.default)
    assert schema == published


@pytest.mark.parametrize(
    "source,schema",
    [
        (
            "def f(x: Optional[int]): pass\n",
            {"anyOf": [{"type": "integer"}, {"type": "null"}]},
        ),
        ("from mylib import Optional\ndef f(x: Optional[int]): pass\n", {}),
        ("def f(x: t.Optional[int]): pass\n", {}),
        (
            "import typing_extensions as te\ndef f(x: te.Literal['a']): pass\n",
            {"type": "string", "const": "a"},
        ),
        (
            "from typing import List as L\ndef f(x: L[str]): pass\n",
            {"type": "array", "items": {"type": "string"}},
        ),
        ("def f(x: Decimal): pass\n", {}),
        ("def f(x): pass\n", {}),
        ("def f(x: bytes): pass\n", {}),
        ("def f(x: 'not valid ('): pass\n", {}),
        ("def f(x: Callable[[int], str]): pass\n", {}),
        ("def f(x: 1): pass\n", {}),
    ],
)
def test_a_name_means_what_the_file_imports_or_the_name_it_spells(
    source, schema
):
    module = read_module(source)
    (parameter,) = module.definitions[0].parameters
    assert schema_of(parameter.annotation, module.imports) == schema


def test_a_dict_default_whose_key_sits_in_brackets_is_read():
    found = [
        token
        for token in tokens('{("k"): (1, [2])}')
        if token.kind not in (TokenKind.NEWLINE, TokenKind.END)
    ]
    assert literal_value(found) == {"k": [1, [2]]}


@pytest.mark.parametrize(
    "text",
    [
        "set()",
        "DEFAULT",
        "f'{x}'",
        "b'x'",
        str(2**60),
        "1j",
        "{1, 2}",
        "{1: 'a'}",
        "-x",
        "lambda: 0",
        "'\\N{BULLET}'",
    ],
)
def test_a_default_that_is_no_literal_states_no_value(text):
    found = [
        token
        for token in tokens(text)
        if token.kind not in (TokenKind.NEWLINE, TokenKind.END)
    ]
    assert literal_value(found) is Unstated.UNSTATED
