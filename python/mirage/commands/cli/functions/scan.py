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

import re

from mirage.commands.cli.functions.errors import FunctionsError
from mirage.commands.cli.functions.types import ScriptFunction
from mirage.types import JsonValue

HEADER = re.compile(
    r"^(async[ \t]+)?def[ \t]+([A-Za-z_][A-Za-z0-9_]*)[ \t]*\(", re.M
)
SECTION = re.compile(r"^[A-Z][A-Za-z ]*:$")
ARGUMENT = re.compile(
    r"^([A-Za-z_][A-Za-z0-9_]*)[ \t]*(?:\([^)]*\))?[ \t]*:[ \t]*(.*)$"
)
OPEN, CLOSE = "([{", ")]}"
SCALARS = {
    "str": "string",
    "int": "integer",
    "float": "number",
    "bool": "boolean",
}
LISTS = ("list", "List")
OBJECTS = ("dict", "Dict")


def closing(text: str, start: int) -> int:
    """Where the bracket open at ``start`` closes, in source whose string
    literals and comments are blanked (``masked``); -1 when it never does.

    Args:
        text (str): the blanked source.
        start (int): the index of an opening bracket.
    """
    depth = 0
    for at in range(start, len(text)):
        if text[at] in OPEN:
            depth += 1
        elif text[at] in CLOSE:
            depth -= 1
            if depth == 0:
                return at
    return -1


def header_colon(text: str, start: int) -> int:
    """Where a function's header ends: the first ``:`` from ``start``
    outside brackets, past a return annotation such as
    ``Annotated[str, {"x": 1}]``, in source blanked as ``closing``
    reads it; -1 when there is none.

    Args:
        text (str): the blanked source.
        start (int): the index past the parameters' closing bracket.
    """
    depth = 0
    for at in range(start, len(text)):
        if text[at] in OPEN:
            depth += 1
        elif text[at] in CLOSE:
            depth -= 1
        elif text[at] == ":" and depth == 0:
            return at
    return -1


def quoted(text: str, start: int) -> int:
    """The index past the string literal that opens at ``start``, a
    triple-quoted one included; -1 when it never closes.

    Args:
        text (str): the source.
        start (int): the index of its opening quote.
    """
    quote = (
        text[start] * 3
        if text.startswith(text[start] * 3, start)
        else text[start]
    )
    at = start + len(quote)
    while at < len(text):
        if text[at] == "\\":
            at += 2
            continue
        if text.startswith(quote, at):
            return at + len(quote)
        at += 1
    return -1


def masked(source: str, strings: bool) -> str:
    """The source with each comment blanked to spaces, and with
    ``strings`` each string literal too, its newlines kept: what is left
    reads as code alone, at the same offsets.

    Args:
        source (str): the file's text.
        strings (bool): blank string literals as well as comments.
    """
    out = list(source)
    at = 0
    while at < len(source):
        char = source[at]
        if char == "#":
            stop = source.find("\n", at)
            stop = len(source) if stop < 0 else stop
            out[at:stop] = " " * (stop - at)
            at = stop
            continue
        if char in "\"'":
            stop = quoted(source, at)
            stop = len(source) if stop < 0 else stop
            if strings:
                out[at:stop] = [
                    "\n" if one == "\n" else " " for one in source[at:stop]
                ]
            at = stop
            continue
        at += 1
    return "".join(out)


def split(text: str, mark: str) -> list[str]:
    """``text`` cut at each ``mark`` that sits outside brackets and quoted
    text.

    Args:
        text (str): one bracket's inside, or one parameter.
        mark (str): the one character to cut at.
    """
    parts: list[str] = []
    depth = 0
    last = 0
    at = 0
    while at < len(text):
        char = text[at]
        if char in "\"'":
            end = quoted(text, at)
            at = len(text) if end < 0 else end
            continue
        if char in OPEN:
            depth += 1
        elif char in CLOSE:
            depth -= 1
        elif char == mark and depth == 0:
            parts.append(text[last:at])
            last = at + 1
        at += 1
    parts.append(text[last:])
    return parts


def schema_of(annotation: str) -> dict[str, JsonValue]:
    """The JSON schema a parameter's annotation states: ``str``, ``int``,
    ``float`` and ``bool`` as their JSON types, a ``list`` as an array of
    what it holds, a ``dict`` as an object, and anything else as any
    value. ``None`` beside one type, or ``Optional`` around it, is set
    aside.

    Args:
        annotation (str): the annotation as written.
    """
    plain = annotation.strip()
    if plain.startswith("Optional[") and plain.endswith("]"):
        plain = plain[len("Optional[") : -1].strip()
    kinds = [kind.strip() for kind in split(plain, "|")]
    kept = [kind for kind in kinds if kind != "None"]
    if len(kept) != 1:
        return {}
    kind = kept[0]
    if kind in SCALARS:
        return {"type": SCALARS[kind]}
    head, bracket, inner = kind.partition("[")
    if head in LISTS:
        if not bracket:
            return {"type": "array"}
        return {"type": "array", "items": schema_of(inner[:-1])}
    if head in OBJECTS:
        return {"type": "object"}
    return {}


def docstring(body: str) -> str:
    """The text of the string literal a function's body opens with, its
    lines cleaned as ``inspect.cleandoc`` cleans them; empty when the
    body opens with anything else.

    Args:
        body (str): the source after the function's header.
    """
    opened = re.match(r"\s*[rRuU]?(?=[\"'])", body)
    if opened is None:
        return ""
    start = opened.end()
    end = quoted(body, start)
    if end < 0:
        return ""
    quote = 3 if body.startswith(body[start] * 3, start) else 1
    lines = body[start + quote : end - quote].expandtabs().split("\n")
    indents = [
        len(line) - len(line.lstrip()) for line in lines[1:] if line.strip()
    ]
    margin = min(indents, default=0)
    cleaned = [
        lines[0].strip(),
        *(line[margin:].rstrip() for line in lines[1:]),
    ]
    return "\n".join(cleaned).strip()


def described(doc: str) -> tuple[str, dict[str, str]]:
    """A docstring's own description, the text above its first section,
    and what its ``Args:`` section says of each argument, a line that
    continues one joined to it.

    Args:
        doc (str): the cleaned docstring.
    """
    lines = doc.split("\n")
    first = next(
        (i for i, line in enumerate(lines) if SECTION.match(line)), len(lines)
    )
    notes: dict[str, str] = {}
    current = ""
    inside = False
    for line in lines[first:]:
        if SECTION.match(line):
            inside = line == "Args:"
            current = ""
            continue
        if not inside or not line.strip():
            continue
        entry = ARGUMENT.match(line.strip())
        indent = len(line) - len(line.lstrip())
        if entry is not None and indent <= 4:
            current = entry.group(1)
            notes[current] = entry.group(2).strip()
        elif current:
            notes[current] = f"{notes[current]} {line.strip()}".strip()
    return "\n".join(lines[:first]).strip(), notes


def scan(source: str) -> tuple[ScriptFunction, ...]:
    """Every public function a Python file defines at its top level, as
    the command it becomes, held to what an MCP server asks of a tool.

    A function is a ``def`` or ``async def`` that opens a line outside a
    string; one whose name opens with ``_`` is the file's own. Its
    docstring is the tool's description, and it must have one. Each
    parameter is a keyword argument: its annotation gives the type, a
    default makes it optional, and the docstring's ``Args:`` section
    describes it. A parameter named with a leading ``_``, as the MCP SDK
    refuses one, and a positional-only one, which a call by keyword cannot
    reach, are refused.

    Args:
        source (str): the file's text.

    Raises:
        FunctionsError: no function, one defined twice, one with no
            docstring, a header that never closes, a ``*args``,
            ``**kwargs``, positional-only or ``_`` parameter, or an
            ``Args:`` entry for no parameter.
    """
    code = masked(source, True)
    bare = masked(source, False)
    found: dict[str, ScriptFunction] = {}
    for header in HEADER.finditer(code):
        name = header.group(2)
        if name.startswith("_"):
            continue
        if name in found:
            raise FunctionsError(f"function {name!r} is defined twice")
        end = closing(code, header.end() - 1)
        colon = -1 if end < 0 else header_colon(code, end + 1)
        if colon < 0:
            raise FunctionsError(f"function {name!r}: its header never closes")
        doc, notes = described(docstring(bare[colon + 1 :]))
        if not doc:
            raise FunctionsError(
                f"function {name!r} has no docstring: its first line is "
                "the description an agent reads"
            )
        properties: dict[str, JsonValue] = {}
        required: list[JsonValue] = []
        for parameter in split(bare[header.end() : end], ","):
            text = parameter.strip()
            if text in ("", "*"):
                continue
            if text == "/":
                raise FunctionsError(
                    f"function {name!r}: takes named arguments only, not "
                    "positional-only ones"
                )
            if text.startswith("*"):
                raise FunctionsError(
                    f"function {name!r}: takes named arguments only, not {text}"
                )
            named, _, default = (part.strip() for part in _halves(text, "="))
            key, _, annotation = (part.strip() for part in _halves(named, ":"))
            if key.startswith("_"):
                raise FunctionsError(
                    f"function {name!r}: parameter {key!r} starts with '_'"
                )
            schema = schema_of(annotation)
            if key in notes:
                schema["description"] = notes[key]
            properties[key] = schema
            if not default:
                required.append(key)
        stray = [key for key in notes if key not in properties]
        if stray:
            raise FunctionsError(
                f"function {name!r}: its docstring describes {stray[0]!r}, "
                "which it does not take"
            )
        found[name] = ScriptFunction(
            name,
            doc,
            {
                "type": "object",
                "properties": properties,
                **({"required": required} if required else {}),
            },
            header.group(1) is not None,
        )
    if not found:
        raise FunctionsError("the file defines no functions")
    return tuple(found.values())


def _halves(text: str, mark: str) -> tuple[str, str, str]:
    first, *rest = split(text, mark)
    return first, mark if rest else "", mark.join(rest)
