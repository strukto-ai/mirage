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

import pytest

from mirage.shell.bytes import decode_text, encode_text
from mirage.shell.helpers import parse_function
from mirage.shell.parse import parse
from mirage.shell.parse.scope import ParseScope
from mirage.shell.printer import (
    _Aliases,
    command_text,
    function_text,
    job_texts,
    loop_head,
    stored_function_text,
)
from mirage.shell.types import TSNodeLike


def test_stored_function_text_reads_the_definitions_redirects():
    source = "f() { echo a; } >o 2>&1"
    assert (
        stored_function_text("f", source)
        == "f () \n{ \n    echo a\n} > o 2>&1"
    )


def test_stored_function_text_prints_a_brace_loop_body_as_do_done():
    source = "f() { for ((;;)); { a; }; for x in y; { b; }; }"
    assert stored_function_text("f", source) == (
        "f () \n{ \n    for ((1; 1; 1))\n    do\n        a;\n    done;\n"
        "    for x in y;\n    do\n        b;\n    done\n}"
    )


def test_stored_function_text_prints_the_definitions_own_heredocs():
    # bash prints a definition's heredoc bodies after its closing line.
    source = "f() { cat; } <<A >/dev/null <<B\na\nA\nb\nB"
    assert stored_function_text("f", source) == (
        "f () \n{ \n    cat\n} <<A > /dev/null <<B\na\nA\nb\nB\n"
    )


def test_stored_function_text_preserves_raw_bytes():
    source = decode_text(b"f(){ echo '\xff' $'x\\c\xc3\xa9z' $'\\x27'; }")
    printed = stored_function_text("f", source)
    assert (
        encode_text(printed)
        == b"f () \n{ \n    echo '\xff' 'x\x03\xa9z' \\'\n}"
    )


def test_printer_rejects_invalid_definitions_and_released_nodes():
    with pytest.raises(
        ValueError, match="stored function must contain one definition"
    ):
        stored_function_text("f", "echo no")
    scope = ParseScope()
    node = scope.parse("echo ok >out").named_children[0]
    with pytest.raises(ValueError, match="mode does not match"):
        loop_head(node)
    assert command_text(node) == "echo ok > out"
    scope.release()
    with pytest.raises(RuntimeError, match="released"):
        command_text(node)


def test_stored_function_rejects_an_invalid_alias_name_encoding():
    byte = decode_text(b"\xff")
    with pytest.raises(UnicodeEncodeError):
        stored_function_text("f", f"f() {{ {byte}; }}", {byte: "echo ok"})


def test_stored_function_keeps_python_arithmetic_slot_whitespace():
    source = "f(){ for ((\x1ci=0; \x85x; \ufeffi++)); do :; done; }"
    assert "for ((i=0; x; \ufeffi++))" in stored_function_text("f", source)


def test_function_text_preserves_raw_bytes_aliases_and_definition_redirects():
    scope = ParseScope()
    values = {"p": "printf"}

    def parse(line: str) -> TSNodeLike:
        return scope.parse(line, frozenset(values))

    source = decode_text(b"f() { p '\xff'; } <<END >out 2>&1\ntext\nEND")
    body = parse_function(source, parse)
    assert encode_text(
        function_text("renamed", body, _Aliases(values, parse))
    ) == (
        b"renamed () \n{ \n    printf '\xff'\n} <<END > out 2>&1\ntext\nEND\n"
    )
    scope.release()
    with pytest.raises(RuntimeError, match="released"):
        function_text("renamed", body)


def test_function_text_uses_the_enclosing_definition_and_accepts_bare_nodes():
    scope = ParseScope()
    try:
        body = parse_function(
            "f() { g() { echo inner; }; echo outer; }", scope.parse
        )
        assert function_text("renamed", body) == (
            "renamed () \n{ \n    function g () \n    { \n        echo inner\n    };\n"
            "    echo outer\n}"
        )
        assert function_text(
            "renamed", list(scope.parse("echo bare >a").named_children)
        ) == ("renamed () \n{ \n    echo bare\n} > a")
        with pytest.raises(IndexError):
            function_text("renamed", [])
    finally:
        scope.release()


@pytest.mark.parametrize(
    ("line", "texts"),
    [
        ("sleep 1 >/dev/null &", ["sleep 1 > /dev/null"]),
        ("(sleep 1)&", ["( sleep 1 )"]),
        ("! a &", ["a"]),
        ("! { a;b; } &", ["! { a; b; }"]),
        ("a|&b >f | c &", ["a 2>&1", "b > f", "c"]),
        ("a && b|c &", ["a && b | c"]),
        ("cat <<E | b &\nx\nE\n", ["cat <<E\nx\nE\n", "b"]),
    ],
)
def test_a_job_is_named_by_the_text_of_each_of_its_stages(line, texts):
    assert job_texts(parse(line).named_children[0]) == texts


def test_a_job_is_named_from_a_parsed_node_alone():
    with pytest.raises(ValueError, match="requires a parsed node"):
        job_texts(cast(TSNodeLike, object()))
