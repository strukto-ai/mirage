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

from collections.abc import Iterable
from typing import Any

import orjson

from mirage.core.render.json import ecma_numbers


def row_line(row: dict[str, Any]) -> bytes:
    """One newline-terminated UTF-8 row, each number as ECMAScript's
    ``Number::toString`` does (``number_text``), as TypeScript's
    ``JSON.stringify`` writes it.

    Args:
        row (dict[str, Any]): a canonicalized row.
    """
    return orjson.dumps(
        ecma_numbers(row), default=str, option=orjson.OPT_APPEND_NEWLINE
    )


def bounded_jsonl(
    rows: Iterable[dict[str, Any]], max_bytes: int
) -> bytes | None:
    """Render complete JSON lines or decline as soon as they exceed the budget.

    Args:
        rows (Iterable[dict[str, Any]]): canonicalized rows in file order.
        max_bytes (int): maximum rendered UTF-8 bytes including newlines.
    """
    body = bytearray()
    for row in rows:
        line = row_line(row)
        if len(body) + len(line) > max_bytes:
            return None
        body.extend(line)
    return bytes(body)
