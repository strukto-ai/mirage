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


import asyncio
import json
from pathlib import Path

import pytest

from mirage.commands.builtin.general.expr import _expr_eval
from mirage.commands.errors import UsageError
from mirage.shell.bytes import byte_view, from_byte_view
from tests.commands.builtin.conftest import output_bytes as _bytes
from tests.commands.builtin.conftest import ram_workspace as _ws
from tests.commands.builtin.conftest import run_raw as _run_raw
from tests.commands.builtin.conftest import stderr_text as _stderr_text


def _evaluate(args: list[str], utf8: bool = False) -> tuple[str, int]:
    return asyncio.run(_expr_eval(args, utf8))


def _out(cmd):
    ws, _ = _ws()
    stdout, io = _run_raw(ws, cmd)
    return (b"" if stdout is None else _bytes(stdout)), io


# GNU coreutils 9.4 in the C locale, except where a shell line sets LC_ALL.
CASES = json.loads(
    (
        Path(__file__).resolve().parents[4]
        / "integ/fixtures/commands/expr.json"
    ).read_text()
)
BEYOND_FLOAT = "1" + "0" * 320


def _argv(words: list[str | dict[str, str]]) -> list[str]:
    raw = (
        word.encode("ascii")
        if isinstance(word, str)
        else bytes.fromhex(word["hex"])
        for word in words
    )
    return [byte_view(arg.decode("utf-8", "surrogateescape")) for arg in raw]


@pytest.mark.parametrize("words,out,code", CASES["values"])
def test_expr_result(words, out, code):
    assert _evaluate([byte_view(word) for word in words]) == (out, code)


@pytest.mark.parametrize("words,message", CASES["errors"])
def test_expr_refusal(words, message):
    with pytest.raises(UsageError) as caught:
        _evaluate(_argv(words))
    assert str(caught.value) == message


@pytest.mark.parametrize("words,hex_output,code", CASES["bytes"])
def test_expr_byte_output(words, hex_output, code):
    value, status = _evaluate(_argv(words))
    assert (from_byte_view(value), status) == (bytes.fromhex(hex_output), code)


@pytest.mark.parametrize("line,out,err,code", CASES["shell"])
def test_expr_through_the_shell(line, out, err, code):
    stdout, io = _out(line)
    assert (stdout.decode(), _stderr_text(io), io.exit_code) == (
        out,
        err,
        code,
    )


def test_expr_add():
    ws, _ = _ws()
    stdout, io = _run_raw(ws, "expr 3 + 4")
    assert _bytes(stdout).strip() == b"7"
    assert io.exit_code == 0


def test_expr_compare():
    ws, _ = _ws()
    stdout, io = _run_raw(ws, "expr 5 '>' 3")
    assert _bytes(stdout).strip() == b"1"
    assert io.exit_code == 0


def test_expr_compares_an_operand_past_every_float_as_a_number():
    # The decisive rows: a float64 read answered these upside down,
    # because `Infinity` is not an integer operand and the comparison
    # quietly became a byte-order string compare.
    assert _evaluate(["2", "<", BEYOND_FLOAT]) == ("1", 0)
    assert _evaluate(["2", ">", BEYOND_FLOAT]) == ("0", 1)
    assert _evaluate([BEYOND_FLOAT, ">", "2"]) == ("1", 0)
    assert _evaluate(["-" + BEYOND_FLOAT, "<", "2"]) == ("1", 0)


def test_expr_arithmetic_on_an_operand_past_every_float():
    assert _evaluate([BEYOND_FLOAT, "+", "0"]) == (BEYOND_FLOAT, 0)
    assert _evaluate([BEYOND_FLOAT, "%", "7"]) == ("2", 0)


def test_expr_substr_clamps_a_length_past_every_float():
    assert _evaluate(["substr", "abcde", "1", BEYOND_FLOAT]) == ("abcde", 0)
    assert _evaluate(["substr", "abcde", BEYOND_FLOAT, "1"]) == ("", 1)


def test_expr_division_by_zero_exits_two_with_empty_stdout():
    # GNU: nothing on stdout, one lower-case line on stderr with no
    # trailing period, exit 2.
    stdout, io = _out("expr 1 '/' 0")
    assert stdout == b""
    assert _stderr_text(io) == "expr: division by zero\n"
    assert io.exit_code == 2


def test_expr_modulo_by_zero_uses_the_same_message():
    stdout, io = _out("expr 1 '%' 0")
    assert stdout == b""
    assert _stderr_text(io) == "expr: division by zero\n"
    assert io.exit_code == 2


def test_expr_non_integer_operand_exits_two_with_empty_stdout():
    stdout, io = _out("expr '+5' + 1")
    assert stdout == b""
    assert _stderr_text(io) == "expr: non-integer argument\n"
    assert io.exit_code == 2


def test_expr_truthiness_counts_any_run_of_zeros_as_false():
    # GNU's `null()` is not "empty or the character zero": `00` and
    # `-000` are false too, while a bare `-` is true.
    assert [
        _evaluate(["+", v])[1] == 1 for v in ("", "0", "00", "-0", "-000")
    ] == [True] * 5
    assert [_evaluate(["+", v])[1] == 1 for v in ("-", "1", "0a", "00 ")] == [
        False
    ] * 4


def test_expr_reads_a_chain_of_two_thousand_keywords():
    # GNU 9.7: each `length` reads the next as its operand, at any length
    # of chain; the call stack once ran out near 1,000.
    chain = ["length"] * 2000
    assert _evaluate([*chain, "abc"]) == ("1", 0)
    assert _evaluate(["substr", *chain, "abcdef", "1", "1"]) == ("1", 0)
    assert _evaluate([*chain[1:], "+", "length"]) == ("1", 0)
    with pytest.raises(UsageError) as caught:
        _evaluate([*chain, "length"])
    assert str(caught.value) == (
        "expr: syntax error: missing argument after 'length'"
    )


def test_expr_refuses_nesting_past_our_own_limit():
    # GNU declares no limit and segfaults with nothing on stderr, so the
    # limit and its wording are ours, not a GNU string.
    assert _evaluate(["("] * 64 + ["1"] + [")"] * 64) == ("1", 0)
    with pytest.raises(UsageError) as caught:
        _evaluate(["("] * 65 + ["1"] + [")"] * 65)
    assert str(caught.value) == (
        "expr: expression nesting too deep (limit 64)"
    )


def test_expr_zero_expression_words_is_the_only_two_line_diagnostic():
    # `expr` and `expr --` both leave zero expression words, and this is
    # the one refusal that carries the `--help` hint.
    for line in ("expr", "expr --"):
        stdout, io = _out(line)
        assert stdout == b""
        assert _stderr_text(io) == (
            "expr: missing operand\nTry 'expr --help' for more information.\n"
        )
        assert io.exit_code == 2


def test_expr_preserves_decimal_digits_past_the_host_conversion_cap():
    for body in (
        "0",
        "7",
        "1" + "0" * 3999,
        "1" + "0" * 4000,
        "1" + "0" * 4000 + "1",
        "9" * 4301,
        "1" + "0" * 8000,
        "9" * 8001,
        "1" + "0" * 4000 + "1" + "0" * 4000,
    ):
        assert _evaluate([body, "+", "0"])[0] == body
        assert _evaluate(["-" + body, "+", "0"])[0] == (
            "-" + body if body != "0" else "0"
        )


def test_expr_is_arbitrary_precision_past_the_cpython_cap():
    # GNU answers these; a bare `int(text)` raised `ValueError` and the
    # executor rendered it as `expr: <python message>` with exit 1.
    over = "1" + "0" * 4300
    assert _evaluate([over, "+", "0"]) == (over, 0)
    assert _evaluate(["2", "<", "1" + "0" * 8000]) == ("1", 0)
    assert _evaluate(["-" + "9" * 4301, "<", "2"]) == ("1", 0)
    assert _evaluate([over, "%", "7"]) == ("4", 0)
    assert _evaluate(["1" + "0" * 8000, "%", "7"]) == ("2", 0)
    # The result side too: the product is 4400 digits, over the cap even
    # though neither operand is.
    value, code = _evaluate(["9" * 2200, "*", "9" * 2200])
    assert (len(value), code) == (4400, 0)
    assert value == "9" * 2199 + "8" + "0" * 2199 + "1"


def test_expr_syntax_error_is_empty_stdout_and_exit_two():
    stdout, io = _out("expr 1 2 3")
    assert stdout == b""
    assert _stderr_text(io) == "expr: syntax error: unexpected argument '2'\n"
    assert io.exit_code == 2


def test_expr_writes_the_bytes_a_split_character_leaves():
    # The whole way through the shell: `substr` cut the first character
    # in half, so stdout is one invalid byte and not a replacement
    # character. GNU writes `\xa9\xc3` here.
    stdout, io = _out("expr substr \u00e9\u00e9 2 2")
    assert stdout == b"\xa9\xc3\n"
    assert io.exit_code == 0
