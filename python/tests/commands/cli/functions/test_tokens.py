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

import pytest

from mirage.commands.cli.functions.errors import FunctionsError
from mirage.commands.cli.functions.tokens import (
    joined_string,
    number_value,
    string_value,
    tokens,
)
from mirage.commands.cli.functions.types import TokenKind


def _shape(source: str) -> list[tuple[str, str, int]]:
    return [
        (token.kind.value, token.text, token.line) for token in tokens(source)
    ]


def test_a_program_reads_as_python_tokenizes_it():
    source = (
        "def f(a,  # a comment\n"
        "      b):\n"
        "\n"
        "    # only a comment\n"
        "    x = 1 + \\\n"
        "        2\n"
        "    return x\n"
        "y = 3"
    )
    assert _shape(source) == [
        ("name", "def", 1),
        ("name", "f", 1),
        ("op", "(", 1),
        ("name", "a", 1),
        ("op", ",", 1),
        ("name", "b", 2),
        ("op", ")", 2),
        ("op", ":", 2),
        ("newline", "", 2),
        ("indent", "", 5),
        ("name", "x", 5),
        ("op", "=", 5),
        ("number", "1", 5),
        ("op", "+", 5),
        ("number", "2", 6),
        ("newline", "", 6),
        ("name", "return", 7),
        ("name", "x", 7),
        ("newline", "", 7),
        ("dedent", "", 8),
        ("name", "y", 8),
        ("op", "=", 8),
        ("number", "3", 8),
        ("newline", "", 8),
        ("end", "", 8),
    ]


def test_a_tab_reaches_the_next_multiple_of_eight_columns():
    source = "if x:\n\tif y:\n\t\tpass\n        z\n"
    kinds = [token.kind for token in tokens(source)]
    assert kinds.count(TokenKind.INDENT) == 2
    assert kinds.count(TokenKind.DEDENT) == 2


def test_a_form_feed_in_indentation_starts_the_column_over():
    kinds = [token.kind for token in tokens("if x:\n\f    y\n")]
    assert kinds.count(TokenKind.INDENT) == 1


def test_a_name_is_normalized_as_python_normalizes_it():
    names = [
        token.text
        for token in tokens("ﬁle = café\n")
        if token.kind is TokenKind.NAME
    ]
    assert names == ["file", "café"]
    assert ast.parse("ﬁle = café\n").body[0].targets[0].id == "file"


@pytest.mark.parametrize(
    "literal",
    [
        "'a'",
        '"a\\"b"',
        "'''a\n'b'\n'''",
        'rb"\\d"',
        "Rb'x'",
        'f"{x!r:>{width}}"',
        'f"{value  # user\'s label\n}"',
        'f"{value:#{width  # } ignored\n}x}"',
        'f"{row["#"]:#x}"',
        'f"{d["k"]}"',
        "f'{f\"{y}\"}'",
        'rf"\\bmod\\s+({name})\\s*\\{{"',
        'f"\\N{BULLET} {x}"',
        'f"{{literal}} {x}"',
        "f\"{'a\\nb'}\"",
        "u'x'",
    ],
)
def test_a_string_literal_is_one_token_whole(literal):
    source = f"value = {literal}\n"
    ast.parse(source)
    found = tokens(source)
    assert [token.text for token in found[2:3]] == [literal]
    assert found[3].kind is TokenKind.NEWLINE


@pytest.mark.parametrize(
    "source,reason",
    [
        ("x = 'open\n", "line 1: unterminated string literal"),
        (
            'x = """open\n\n',
            "line 1: unterminated triple-quoted string literal",
        ),
        ("x = (1,\n2\n", "line 1: '(' was never closed"),
        ("x = 1)\n", "line 1: unmatched ')'"),
        (
            "x = (1]\n",
            "line 1: closing parenthesis ']' does not match opening parenthesis '('",
        ),
        (
            "x = (1,\n2]\n",
            "line 2: closing parenthesis ']' does not match opening "
            "parenthesis '(' on line 1",
        ),
        (
            "if x:\n        y\n    z\n",
            "line 3: unindent does not match any outer indentation level",
        ),
        (
            "x = 1 \\ 2\n",
            "line 1: unexpected character after line continuation character",
        ),
        ("x = 1 $ 2\n", "line 1: invalid character '$' (U+0024)"),
        ("x = 1\u00a0+ 2\n", "line 1: invalid non-printable character U+00A0"),
        ('x = f"{a', "line 1: unterminated f-string literal"),
        ('x = f"{a:', "line 1: unterminated f-string literal"),
        ('x = f"{value # }"', "line 1: unterminated f-string literal"),
    ],
)
def test_a_file_python_cannot_tokenize_is_refused(source, reason):
    with pytest.raises(FunctionsError) as refused:
        tokens(source)
    assert str(refused.value) == reason


@pytest.mark.parametrize(
    "literal,value",
    [
        ("'plain'", "plain"),
        (
            "'tab\\there, quote \\' and \\\" too'",
            "tab\there, quote ' and \" too",
        ),
        ("'\\101\\x41\\u00e9\\U0001F600'", "AAé😀"),
        ("'keeps \\q and \\8'", "keeps \\q and \\8"),
        ("'joined \\\nline'", "joined line"),
        ("r'\\d+\\n'", "\\d+\\n"),
        ("u'x'", "x"),
        ('"""multi\nline"""', "multi\nline"),
    ],
)
def test_a_string_value_is_what_python_reads(literal, value):
    assert string_value(literal) == value


def test_a_bytes_literal_or_an_f_string_holds_no_str():
    assert string_value("b'x'") is None
    assert string_value("f'{x}'") is None
    assert string_value("Rb'x'") is None


def test_a_named_escape_is_not_decoded():
    with pytest.raises(ValueError) as refused:
        string_value("'\\N{BULLET}'")
    assert str(refused.value) == "a \\N{...} escape"
    assert string_value("r'\\N{BULLET}'") == "\\N{BULLET}"


def test_adjacent_strings_join_and_a_bytes_one_holds_no_str():
    found = tokens("'a' \"b\" '''c'''\n")[:3]
    assert joined_string(found) == "abc"
    assert joined_string(tokens("'a' b'b'\n")[:2]) is None


@pytest.mark.parametrize(
    "literal,value",
    [
        ("0", 0),
        ("1_000", 1000),
        ("0x1F", 31),
        ("0o17", 15),
        ("0b101", 5),
        ("1.5", 1.5),
        (".5", 0.5),
        ("1e16", 1e16),
        ("1_0.5e-3", 0.0105),
        (str(2**53 - 1), 2**53 - 1),
        (str(2**53), None),
        ("1e999", None),
        ("2j", None),
    ],
)
def test_a_number_value_is_one_both_hosts_hold_exactly(literal, value):
    assert number_value(literal) == value
