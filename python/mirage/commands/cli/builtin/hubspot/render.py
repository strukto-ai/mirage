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

from mirage.commands.spec.flag_view import FlagView
from mirage.core.hubspot.transport import Row
from mirage.core.render.json import compact_json_text, json_text
from mirage.shell.bytes import encode_text

LINE_BREAK = re.compile(r"\r\n|\r|\n")


def _cells_of(row: Row) -> dict[str, str]:
    # A line break would end the table's row, so a cell spells it out.
    flat = {k: v for k, v in row.items() if k != "properties"}
    if "properties" in row:
        flat = {"id": row.get("id"), **row["properties"]}
    return {
        key: LINE_BREAK.sub(r"\\n", value)
        if isinstance(value, str)
        else compact_json_text(value)
        for key, value in flat.items()
        if value is not None
    }


def table_text(rows: list[Row]) -> str:
    """Rows as padded columns, one per field any of them has.

    Args:
        rows (list[Row]): records, or other rows HubSpot answers.
    """
    cells = [_cells_of(row) for row in rows]
    names = list(dict.fromkeys(name for row in cells for name in row))
    lines = [names, *([row.get(name, "") for name in names] for row in cells)]
    widths = [max(len(line[i]) for line in lines) for i in range(len(names))]
    lines.insert(1, ["-" * width for width in widths])
    return "\n".join(
        "  ".join(c.ljust(w) for c, w in zip(line, widths)).rstrip()
        for line in lines
    )


def shown(
    fl: FlagView | None, rows: list[Row], after: str | None = None
) -> bytes:
    """Rows as ``--format`` asks: JSONL, one JSON document, or a table.

    Args:
        fl (FlagView | None): flags, or None for JSONL-only commands.
        rows (list[Row]): what was found.
        after (str | None): where the next page starts.
    """
    form = fl.as_str("format", "jsonl") if fl else "jsonl"
    if form == "json":
        text = json_text({"data": rows, "meta": {"next": after}})
    elif form == "table":
        text = table_text(rows) if rows else ""
    else:
        text = "\n".join(compact_json_text(row) for row in rows)
    return encode_text(f"{text}\n") if text else b""
