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

import math
import re
import unicodedata
from collections.abc import Sequence

from mirage.commands.cli.functions.errors import FunctionsError
from mirage.commands.cli.functions.types import Token, TokenKind

STRING_START = re.compile(r"(?:[rRuUbBfF]|[rR][bBfF]|[bBfF][rR])?['\"]")
NUMBER = re.compile(
    r"0[xX](?:_?[0-9a-fA-F])+"
    r"|0[oO](?:_?[0-7])+"
    r"|0[bB](?:_?[01])+"
    r"|(?:[0-9](?:_?[0-9])*\.(?:[0-9](?:_?[0-9])*)?"
    r"|\.[0-9](?:_?[0-9])*"
    r"|[0-9](?:_?[0-9])*)"
    r"(?:[eE][+-]?[0-9](?:_?[0-9])*)?[jJ]?"
)
OPERATOR = re.compile(
    r"\*\*=|//=|>>=|<<=|\.\.\.|->|:=|\*\*|//|<<|>>|<=|>=|==|!=|\+=|-=|\*=|/="
    r"|%=|&=|\|=|\^=|@=|[()\[\]{},:;.@=+\-*/%&|^~<>!]"
)
ESCAPE = re.compile(
    r"\\(\n|[\\'\"abfnrtv]|[0-7]{1,3}|x[0-9a-fA-F]{2}|u[0-9a-fA-F]{4}"
    r"|U[0-9a-fA-F]{8}|N\{|.)",
    re.S,
)
SIMPLE_ESCAPES = {
    "\n": "",
    "\\": "\\",
    "'": "'",
    '"': '"',
    "a": "\a",
    "b": "\b",
    "f": "\f",
    "n": "\n",
    "r": "\r",
    "t": "\t",
    "v": "\v",
}
CLOSES = {")": "(", "]": "[", "}": "{"}
SAFE_INTEGER = 2**53 - 1


def tokens(source: str) -> list[Token]:
    """A Python file's tokens, as Python's tokenizer reads them: comments
    and blank lines dropped, lines joined by a backslash or inside
    brackets, ``NEWLINE`` at the end of each logical line, and
    ``INDENT`` and ``DEDENT`` where its indentation changes, a tab
    reaching the next multiple of 8 columns.

    Args:
        source (str): the file's text.

    Raises:
        FunctionsError: a string that never closes, a bracket that never
            closes or closes none, an unindent to no outer level, a
            character after a line-continuation backslash, or a
            character Python does not take.
    """
    text = (
        source.replace("\r\n", "\n").replace("\r", "\n").removeprefix("\ufeff")
    )
    found: list[Token] = []
    indents = [0]
    opened: list[tuple[str, int]] = []
    line = 1
    at = 0
    line_start = True
    content = False
    while at < len(text):
        if line_start and not opened:
            column, at = _indentation(text, at)
            if at >= len(text):
                break
            if text[at] in "#\n":
                stop = text.find("\n", at)
                at = len(text) if stop < 0 else stop + 1
                line += 1
                continue
            line_start = False
            if column > indents[-1]:
                indents.append(column)
                found.append(Token(TokenKind.INDENT, "", line))
            while column < indents[-1]:
                indents.pop()
                found.append(Token(TokenKind.DEDENT, "", line))
            if column != indents[-1]:
                raise FunctionsError(
                    f"line {line}: unindent does not match any outer indentation level"
                )
            continue
        char = text[at]
        if char in " \t\f":
            at += 1
        elif char == "#":
            stop = text.find("\n", at)
            at = len(text) if stop < 0 else stop
        elif char == "\\":
            if not text.startswith("\\\n", at):
                raise FunctionsError(
                    f"line {line}: unexpected character after line "
                    "continuation character"
                )
            at += 2
            line += 1
        elif char == "\n":
            at += 1
            line += 1
            if not opened:
                if content:
                    found.append(Token(TokenKind.NEWLINE, "", line - 1))
                    content = False
                line_start = True
        else:
            content = True
            token, at = _token(text, at, line, opened)
            found.append(token)
            line += token.text.count("\n")
    if opened:
        bracket, where = opened[-1]
        raise FunctionsError(f"line {where}: '{bracket}' was never closed")
    if content:
        found.append(Token(TokenKind.NEWLINE, "", line))
    found.extend(Token(TokenKind.DEDENT, "", line) for _ in indents[1:])
    found.append(Token(TokenKind.END, "", line))
    return found


def string_value(text: str) -> str | None:
    """The value of a string literal's text, as Python reads it: its
    escapes decoded unless it is raw. None for a bytes literal or an
    f-string, which hold no ``str`` constant.

    Args:
        text (str): the literal, its prefix and quotes included.

    Raises:
        ValueError: it holds a ``\\N{...}`` escape, which names a
            character by the Unicode database this reader does not hold.
    """
    prefix = text[: len(text) - len(text.lstrip("rRuUbBfF"))].lower()
    if "b" in prefix or "f" in prefix:
        return None
    body = text[len(prefix) :]
    size = 3 if body[:3] in ('"""', "'''") else 1
    inner = body[size:-size]
    return inner if "r" in prefix else ESCAPE.sub(_escaped, inner)


def joined_string(found: Sequence[Token]) -> str | None:
    """The value of adjacent string literals, joined as Python joins
    them; None when one is a bytes literal or an f-string.

    Args:
        found (Sequence[Token]): the literals' tokens.

    Raises:
        ValueError: one holds an escape ``string_value`` does not decode.
    """
    values = [string_value(token.text) for token in found]
    if any(value is None for value in values):
        return None
    return "".join(value for value in values if value is not None)


def number_value(text: str) -> int | float | None:
    """The value of a number literal's text, where both hosts hold it
    exactly: an int within 2**53 of zero or a finite float. None for any
    other, an imaginary one included.

    Args:
        text (str): the literal.
    """
    plain = text.replace("_", "")
    if plain[-1] in "jJ":
        return None
    if plain[:2].lower() in ("0x", "0o", "0b"):
        whole = int(plain, 0)
    elif any(char in plain for char in ".eE"):
        value = float(plain)
        return value if math.isfinite(value) else None
    else:
        whole = int(plain)
    return whole if abs(whole) <= SAFE_INTEGER else None


def _indentation(text: str, at: int) -> tuple[int, int]:
    column = 0
    while at < len(text) and text[at] in " \t\f":
        if text[at] == " ":
            column += 1
        elif text[at] == "\t":
            column = (column // 8 + 1) * 8
        else:
            column = 0
        at += 1
    return column, at


def _token(
    text: str, at: int, line: int, opened: list[tuple[str, int]]
) -> tuple[Token, int]:
    char = text[at]
    start = STRING_START.match(text, at)
    if start is not None:
        end = _string_end(text, start.end() - 1, start.group().lower(), line)
        return Token(TokenKind.STRING, text[at:end], line), end
    if _starts_name(char):
        end = _name_end(text, at)
        name = text[at:end]
        if not name.isascii():
            name = unicodedata.normalize("NFKC", name)
        return Token(TokenKind.NAME, name, line), end
    number = NUMBER.match(text, at) if char in "0123456789." else None
    if number is not None:
        return Token(TokenKind.NUMBER, number.group(), line), number.end()
    operator = OPERATOR.match(text, at)
    if operator is None:
        said = (
            f"invalid character '{char}' (U+{ord(char):04X})"
            if char.isprintable()
            else f"invalid non-printable character U+{ord(char):04X}"
        )
        raise FunctionsError(f"line {line}: {said}")
    found = operator.group()
    if found in "([{":
        opened.append((found, line))
    elif found in CLOSES:
        if not opened:
            raise FunctionsError(f"line {line}: unmatched '{found}'")
        bracket, where = opened.pop()
        if bracket != CLOSES[found]:
            place = "" if where == line else f" on line {where}"
            raise FunctionsError(
                f"line {line}: closing parenthesis '{found}' does not match "
                f"opening parenthesis '{bracket}'{place}"
            )
    return Token(TokenKind.OP, found, line), operator.end()


def _string_end(text: str, at: int, prefix: str, line: int) -> int:
    quote = text[at]
    closing = quote * 3 if text.startswith(quote * 3, at) else quote
    formatted = "f" in prefix
    raw = "r" in prefix
    look = at + len(closing)
    while look < len(text):
        char = text[look]
        if char == "\\":
            look = _escape_end(text, look, formatted, raw)
            continue
        if text.startswith(closing, look):
            return look + len(closing)
        if char == "\n" and len(closing) == 1:
            break
        if formatted and char in "{}" and text.startswith(char * 2, look):
            look += 2
            continue
        look = (
            _field_end(text, look + 1, line)
            if formatted and char == "{"
            else look + 1
        )
    kind = "triple-quoted string" if len(closing) == 3 else "string"
    raise FunctionsError(f"line {line}: unterminated {kind} literal")


def _escape_end(text: str, at: int, formatted: bool, raw: bool) -> int:
    following = text[at + 1 : at + 2]
    if formatted and following in ("{", "}"):
        return at + 1
    if formatted and not raw and text.startswith("N{", at + 1):
        stop = text.find("}", at)
        return len(text) if stop < 0 else stop + 1
    return at + 2


def _field_end(text: str, at: int, line: int) -> int:
    depth = 0
    look = at
    while look < len(text):
        char = text[look]
        if char == "#":
            stop = text.find("\n", look)
            look = len(text) if stop < 0 else stop + 1
            continue
        if char == "\\":
            look += 2
            continue
        if char in "'\"" or _starts_name(char):
            start = STRING_START.match(text, look)
            if start is not None:
                look = _string_end(
                    text, start.end() - 1, start.group().lower(), line
                )
            else:
                look = _name_end(text, look)
            continue
        if char in "([{":
            depth += 1
        elif char in ")]" or (char == "}" and depth > 0):
            depth -= 1
        elif char == "}":
            return look + 1
        elif char == ":" and depth == 0:
            return _spec_end(text, look + 1, line)
        look += 1
    raise FunctionsError(f"line {line}: unterminated f-string literal")


def _spec_end(text: str, at: int, line: int) -> int:
    look = at
    while look < len(text):
        char = text[look]
        if char == "\\":
            look = _escape_end(text, look, True, True)
        elif char == "{":
            look = _field_end(text, look + 1, line)
        elif char == "}":
            return look + 1
        else:
            look += 1
    raise FunctionsError(f"line {line}: unterminated f-string literal")


def _starts_name(char: str) -> bool:
    if char.isascii():
        return char.isalpha() or char == "_"
    return char.isidentifier()


def _name_end(text: str, at: int) -> int:
    end = at + 1
    while end < len(text):
        char = text[end]
        if char.isascii():
            if not (char.isalnum() or char == "_"):
                break
        elif not ("_" + char).isidentifier():
            break
        end += 1
    return end


def _escaped(match: re.Match[str]) -> str:
    code = match.group(1)
    if code in SIMPLE_ESCAPES:
        return SIMPLE_ESCAPES[code]
    if code == "N{":
        raise ValueError("a \\N{...} escape")
    if code[0] in "01234567":
        return chr(int(code, 8))
    if len(code) > 1:
        point = int(code[1:], 16)
        if point > 0x10FFFF:
            raise ValueError(f"\\{code} is past U+10FFFF")
        return chr(point)
    return "\\" + code
