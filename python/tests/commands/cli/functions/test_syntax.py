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

import ast
from pathlib import Path

import pytest

import mirage
from mirage.commands.cli.functions.errors import FunctionsError
from mirage.commands.cli.functions.syntax import read_annotation, read_module
from mirage.commands.cli.functions.tokens import joined_string, tokens
from mirage.commands.cli.functions.types import (
    Constant,
    Name,
    Other,
    Subscript,
    TokenKind,
    Union,
)

SOURCE = '''import typing as t, collections.abc
from typing import (Optional as Maybe, Literal)
from . import sibling

@decorate
def wrapped(x): pass

async def fetch[T](url: str, /, retries: int = 3, *rest: T,
                   key=lambda a, b: a, **extra) -> dict[str, "int"]:
    ("Fetch a page. "
     "Retry on failure.")
    def inner():
        """Not read."""
    return {}

def short(a, *, b=(1, 2)): "One line."; return a

if True:
    def hidden(): pass

class Holder:
    def method(self): pass

def plain(x): return x
'''


def _signature(definition):
    return [
        (one.name, one.kind.value, one.default is not None)
        for one in definition.parameters
    ]


def test_a_file_s_top_level_defs_and_imports_are_read():
    module = read_module(SOURCE)
    assert [one.name for one in module.definitions] == [
        "wrapped",
        "fetch",
        "short",
        "plain",
    ]
    assert dict(module.imports) == {
        "t": "typing",
        "collections": "collections",
        "Maybe": "typing.Optional",
        "Literal": "typing.Literal",
        "sibling": "..sibling",
    }
    wrapped, fetch, short, plain = module.definitions
    assert (wrapped.decorated, fetch.decorated) == (True, False)
    assert (fetch.awaits, short.awaits) == (True, False)
    assert _signature(fetch) == [
        ("url", "positional-only", False),
        ("retries", "positional-or-keyword", True),
        ("rest", "var-positional", False),
        ("key", "keyword-only", True),
        ("extra", "var-keyword", False),
    ]
    assert _signature(short) == [
        ("a", "positional-or-keyword", False),
        ("b", "keyword-only", True),
    ]
    assert joined_string(fetch.docstring) == "Fetch a page. Retry on failure."
    assert joined_string(short.docstring) == "One line."
    assert (wrapped.docstring, plain.docstring) == (None, None)


def test_each_header_line_a_def_starts_on_is_kept():
    assert [one.line for one in read_module(SOURCE).definitions] == [
        6,
        8,
        16,
        24,
    ]


@pytest.mark.parametrize(
    "source,reason",
    [
        ("  x = 1\n", "line 1: unexpected indent"),
        ("def 1(): pass\n", "line 1: invalid syntax"),
        ("def f(x) pass\n", "line 1: expected ':'"),
        ("def f(x):\nreturn x\n", "line 2: expected an indented block"),
        ("def f(x,,y): pass\n", "line 1: invalid syntax"),
        ("def f(1): pass\n", "line 1: invalid syntax"),
        ("def f(**): pass\n", "line 1: invalid syntax"),
    ],
)
def test_a_header_python_does_not_take_is_refused(source, reason):
    with pytest.raises(FunctionsError) as refused:
        read_module(source)
    assert str(refused.value) == reason


def _annotation(text: str):
    found = [
        token
        for token in tokens(text)
        if token.kind not in (TokenKind.NEWLINE, TokenKind.END)
    ]
    return read_annotation(found)


@pytest.mark.parametrize(
    "text,expression",
    [
        ("str", Name(("str",))),
        ("typing.Optional", Name(("typing", "Optional"))),
        (
            "dict[str, list[int]]",
            Subscript(
                Name(("dict",)),
                (
                    Name(("str",)),
                    Subscript(Name(("list",)), (Name(("int",)),)),
                ),
            ),
        ),
        ("int | None", Union((Name(("int",)), Constant(None)))),
        ("(int | str)", Union((Name(("int",)), Name(("str",))))),
        ("'int' 'eger'", Constant("integer")),
        (
            "Literal[-1, True]",
            Subscript(Name(("Literal",)), (Constant(-1), Constant(True))),
        ),
        (
            "tuple[int, ...]",
            Subscript(Name(("tuple",)), (Name(("int",)), Other("..."))),
        ),
        ("tuple[()]", Subscript(Name(("tuple",)), (Other("()"),))),
        (
            "Callable[[int], str]",
            Subscript(Name(("Callable",)), (Other("[ int ]"), Name(("str",)))),
        ),
        ("make(1)", Other("make ( 1 )")),
        ("int + 1", Other("int + 1")),
        ("f'{x}'", Other("f'{x}'")),
        ("(int, str)", Other("( int , str )")),
        ("*Ts", Other("* Ts")),
    ],
)
def test_an_annotation_reads_as_the_expression_it_states(text, expression):
    assert _annotation(text) == expression


def _from_ast(tree: ast.Module):
    read = []
    for node in tree.body:
        if not isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
            continue
        args = node.args
        positional = [*args.posonlyargs, *args.args]
        first_default = len(positional) - len(args.defaults)
        parameters = [
            (
                arg.arg,
                "positional-only"
                if index < len(args.posonlyargs)
                else "positional-or-keyword",
                index >= first_default,
            )
            for index, arg in enumerate(positional)
        ]
        if args.vararg:
            parameters.append((args.vararg.arg, "var-positional", False))
        parameters += [
            (arg.arg, "keyword-only", default is not None)
            for arg, default in zip(args.kwonlyargs, args.kw_defaults)
        ]
        if args.kwarg:
            parameters.append((args.kwarg.arg, "var-keyword", False))
        read.append(
            (
                node.name,
                isinstance(node, ast.AsyncFunctionDef),
                bool(node.decorator_list),
                parameters,
                ast.get_docstring(node, clean=False),
            )
        )
    return read


def _from_reader(source: str):
    return [
        (
            one.name,
            one.awaits,
            one.decorated,
            _signature(one),
            None if one.docstring is None else joined_string(one.docstring),
        )
        for one in read_module(source).definitions
    ]


def test_the_reader_agrees_with_python_s_own_parser_on_mirage_s_source():
    package = Path(mirage.__file__).parent
    files = sorted(package.rglob("*.py"))[::10]
    assert len(files) > 200
    for path in files:
        source = path.read_text(encoding="utf-8")
        assert _from_reader(source) == _from_ast(ast.parse(source)), path
