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
import math
import re
from collections.abc import Callable, Mapping, Sequence
from json.encoder import encode_basestring
from typing import Any

_SURROGATE = re.compile("[\ud800-\udfff]")


def _escaped(text: str) -> str:
    """JSON text with each lone surrogate escaped, as ``JSON.stringify``
    writes one.

    Args:
        text (str): the rendered text.
    """
    if text.isascii():
        return text
    return text.encode("utf-8", "backslashreplace").decode()


def json_text(value: Any, sort_keys: bool = False) -> str:
    """Render a value as indented JSON text.

    Args:
        value (Any): the JSON-serializable payload to render.
        sort_keys (bool): order each object's keys.
    """
    return _escaped(
        json.dumps(value, ensure_ascii=False, sort_keys=sort_keys, indent=2)
    )


def json_bytes(value: Any) -> bytes:
    """Render a value as an indented .json body.

    Every backend renders a .json leaf through here, so read() and the
    readdir-time sizing produce the same bytes for the same payload and
    the advertised size is exact by construction.

    Args:
        value (Any): the JSON-serializable payload to render.
    """
    return json_text(value).encode()


def compact_json_text(value: Any) -> str:
    """Render a value as a single line of JSON.

    Args:
        value (Any): the JSON-serializable payload to render.
    """
    return _escaped(
        json.dumps(value, ensure_ascii=False, separators=(",", ":"))
    )


def compact_json_bytes(value: Any) -> bytes:
    """Render a value as a single-line JSON body.

    Args:
        value (Any): the JSON-serializable payload to render.
    """
    return compact_json_text(value).encode()


def number_text(value: float) -> str:
    """Spell a float the way ECMAScript's ``Number::toString`` does.

    Python's ``repr`` and V8 agree on the shortest round-trip digits and
    differ only on layout: Python switches to an exponent below 1e-4 and
    from 1e16 and pads it to two digits (``1e-05``, ``1e+16``), where
    ECMAScript switches below 1e-6 and from 1e21 and pads nothing
    (``0.00001``, ``10000000000000000``, ``1e-7``, ``1e+21``), and an
    integral value drops its ``.0``. A non-finite value has no JSON
    spelling and renders ``null``, as ``JSON.stringify`` does. The
    typescript twin is ``String()`` itself.

    Args:
        value (float): the number to spell.
    """
    if not math.isfinite(value):
        return "null"
    if value == 0:
        return "0"
    sign = "-" if value < 0 else ""
    mantissa, _, exponent = repr(float(abs(value))).partition("e")
    whole, _, frac = mantissa.partition(".")
    digits = (whole + frac).lstrip("0")
    stripped = digits.rstrip("0")
    # value == int(stripped) * 10 ** (n - k), the spec's n and k
    k = len(stripped)
    n = len(digits) + int(exponent or 0) - len(frac)
    if k <= n <= 21:
        return sign + stripped + "0" * (n - k)
    if 0 < n <= 21:
        return f"{sign}{stripped[:n]}.{stripped[n:]}"
    if -6 < n <= 0:
        return f"{sign}0.{'0' * -n}{stripped}"
    head = stripped if k == 1 else f"{stripped[0]}.{stripped[1:]}"
    return f"{sign}{head}e{'+' if n > 1 else '-'}{abs(n - 1)}"


def ecma_json_text(value: Any) -> str:
    """Render a value as one line of JSON, byte for byte as ECMAScript's
    ``JSON.stringify`` writes it: no spaces, each float as
    ``number_text`` spells it, a tuple as a list and a lone surrogate
    escaped. The typescript twin is ``JSON.stringify`` itself.

    Args:
        value (Any): the value.

    Raises:
        TypeError: a key that is not a string, a value JSON has no type
            for, such as a set or bytes, or one inside itself.
        ValueError: a number that is not finite.
    """
    text = _ecma_text(value, ())
    return _SURROGATE.sub(lambda one: f"\\u{ord(one.group()):04x}", text)


def _ecma_text(value: Any, inside: tuple[int, ...]) -> str:
    if value is None:
        return "null"
    if isinstance(value, bool):
        return "true" if value else "false"
    if isinstance(value, int):
        return int.__repr__(value)
    if isinstance(value, float):
        if not math.isfinite(value):
            raise ValueError(f"{value!r} is not a JSON number")
        return number_text(value)
    if isinstance(value, str):
        return encode_basestring(value)
    if id(value) in inside:
        raise TypeError("a value inside itself is not JSON serializable")
    within = (*inside, id(value))
    if isinstance(value, (list, tuple)):
        return "[" + ",".join(_ecma_text(item, within) for item in value) + "]"
    if not isinstance(value, dict):
        raise TypeError(f"{type(value).__name__} is not JSON serializable")
    parts = []
    for key, item in value.items():
        if not isinstance(key, str):
            raise TypeError(
                f"a key must be a string, not {type(key).__name__}"
            )
        parts.append(f"{encode_basestring(key)}:{_ecma_text(item, within)}")
    return "{" + ",".join(parts) + "}"


def stringify(
    value: Any,
    indent: int = 0,
    default: Callable[[Any], str] | None = None,
) -> str:
    """Render a value as ECMAScript's ``JSON.stringify(value, null, indent)``
    does: each float as ``number_text`` spells it, one that is not finite
    as ``null``, and a lone surrogate escaped. ``ecma_json_text`` is the
    strict form, which refuses what this writes as ``null``.

    Args:
        value (Any): a decoded JSON value, a row among them.
        indent (int): spaces a level, 0 for one line with no spaces.
        default (Callable[[Any], str] | None): the text of a value JSON
            has no type for, which is a TypeError without one.
    """
    text = _stringify(value, default, "\n" if indent else "", " " * indent)
    # Only a lone surrogate fails to encode, and encoding finds one far
    # sooner than the pattern does over a long text.
    try:
        text.encode()
    except UnicodeEncodeError:
        # UTF-16 joins the two halves of a pair, so what is left is lone.
        text = text.encode("utf-16-le", "surrogatepass").decode(
            "utf-16-le", "surrogatepass"
        )
        return _SURROGATE.sub(lambda one: f"\\u{ord(one.group()):04x}", text)
    return text


def _stringify(
    value: Any,
    default: Callable[[Any], str] | None = None,
    line: str = "",
    step: str = "",
) -> str:
    if isinstance(value, str):
        return encode_basestring(value)
    if value is None:
        return "null"
    if isinstance(value, bool):
        return "true" if value else "false"
    if isinstance(value, int):
        return int.__repr__(value)
    if isinstance(value, float):
        return number_text(value)
    inner = line + step
    if isinstance(value, dict):
        if not value:
            return "{}"
        colon = ": " if line else ":"
        items = [
            f"{encode_basestring(str(key))}{colon}"
            f"{_stringify(item, default, inner, step)}"
            for key, item in value.items()
        ]
        return "{" + inner + ("," + inner).join(items) + line + "}"
    if isinstance(value, list) or type(value) is tuple:
        if not value:
            return "[]"
        items = [_stringify(item, default, inner, step) for item in value]
        return "[" + inner + ("," + inner).join(items) + line + "]"
    if default is not None:
        return encode_basestring(default(value))
    return compact_json_text(value)


def value_text(value: Any) -> str:
    """Spell a payload value as text, as compact JSON in both languages.

    A string is itself; anything else renders as compact JSON, so a
    boolean spells ``true`` rather than Python's ``True``, a number lays
    out as ``number_text`` says (an integral float as the integer
    TypeScript never told it apart from), and an object or array spells
    as one JSON literal rather than a ``repr``, its numbers included.
    Path labels and group values are built from this, so one collection
    grows one tree.

    Args:
        value (Any): a decoded JSON value.
    """
    if isinstance(value, str):
        return value
    return stringify(value)


def jsonl_bytes(rows: Sequence[Mapping[str, Any]]) -> bytes:
    """Render rows as line-delimited JSON, one compact object per line.

    Numbers use the shared ECMAScript spelling, including nested cells.
    An empty row list renders as empty bytes rather than a lone newline,
    so an empty .jsonl leaf sizes and reads as a zero-byte file.

    Args:
        rows (list[dict]): the rows to render, in output order.
    """
    if not rows:
        return b""
    lines = [stringify(row) for row in rows]
    return ("\n".join(lines) + "\n").encode()


def jsonl_bytes_by_created_at(rows: list[dict[str, Any]]) -> bytes:
    """Render rows as JSONL in ``created_at`` order.

    A comment feed arrives in whatever order the API paginated it, and a
    file that reads the same twice needs a stable order. ``created_at`` is
    the one field every comment normalizer emits, and a row missing it
    sorts first rather than raising.

    Args:
        rows (list[dict[str, Any]]): normalized comment rows.

    Returns:
        bytes: newline-delimited JSON, oldest first.
    """
    ordered = sorted(rows, key=lambda row: row.get("created_at") or "")
    return jsonl_bytes(ordered)
