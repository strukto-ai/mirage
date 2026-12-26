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
from typing import Any

from mirage.commands.cli.types import FormattedCommandRoot
from mirage.core.render.json import json_text
from mirage.io.types import CommandOutput, IOResult
from mirage.shell.bytes import encode_text


def _compact(value: Any) -> str:
    return json.dumps(
        value, ensure_ascii=False, sort_keys=True, separators=(",", ":")
    )


def _cell(value: Any) -> str:
    if value is None:
        return ""
    if isinstance(value, list):
        return ", ".join(map(_cell, value))
    return value if isinstance(value, str) else _compact(value)


def _yaml(value: Any, depth: int = 0) -> str:
    if isinstance(value, dict):
        entries = [(f"{key}:", value[key]) for key in sorted(value)]
    elif isinstance(value, list):
        entries = [("- ", item) for item in value]
    else:
        return _compact(value)
    if not entries:
        return _compact(value)
    lines = []
    for label, item in entries:
        content = _yaml(item, depth + 1)
        separator = (
            "" if label == "- " or isinstance(item, (list, dict)) else " "
        )
        lines.append("\n" + "  " * depth + label + separator + content)
    return "".join(lines)


def _flatten(row: dict[str, Any], prefix: str = "") -> dict[str, str]:
    fields = {}
    for key in sorted(row):
        item = row[key]
        if isinstance(item, dict):
            fields.update(_flatten(item, f"{prefix}{key}."))
        else:
            fields[prefix + key] = _cell(item)
    return fields


def _csv_cell(value: str) -> str:
    if any(c in value for c in ',\r\n"'):
        return '"' + value.replace('"', '""') + '"'
    return value


def _rows(value: Any, table: bool, header: bool) -> str:
    rows = value
    if isinstance(value, dict):
        rows = next(
            (
                value[k]
                for k in sorted(value)
                if isinstance(value[k], list) and value[k]
            ),
            None,
        )
        if rows is None and table:
            fields = _flatten(value)
            pad = max(map(len, fields), default=0) + 2
            return "".join(k.ljust(pad) + v + "\n" for k, v in fields.items())
    if not isinstance(rows, list) or not rows:
        return _compact(value)
    if not table and not isinstance(rows[0], dict):
        return "".join(
            ",".join(
                _csv_cell(_cell(c))
                for c in (row if isinstance(row, list) else [row])
            )
            + "\n"
            for row in rows
        )
    data = []
    for row in rows:
        record = row if isinstance(row, dict) else {"": row}
        data.append(_flatten(record) if table else record)
    keys = list(dict.fromkeys(k for row in data for k in sorted(row)))
    cells = [[_cell(row.get(k)) for k in keys] for row in data]
    if not table:
        return "".join(
            ",".join(map(_csv_cell, row)) + "\n"
            for row in ([keys] if header else []) + cells
        )
    widths = [max(map(len, col)) for col in zip(keys, *cells, strict=True)]
    if header:
        cells[:0] = [keys, ["─" * n for n in widths]]
    return "".join(
        "  ".join(s.ljust(n) for s, n in zip(row, widths, strict=True)) + "\n"
        for row in cells
    )


def output_format(name: str) -> tuple[str, IOResult]:
    fmt = name.lower()
    if fmt == "yml":
        fmt = "yaml"
    if fmt in ("json", "table", "yaml", "csv"):
        return fmt, IOResult()
    warning = (
        f"warning: unknown output format '{fmt}'; falling back to json "
        "(valid options: json, table, yaml, csv)\n"
    )
    return "json", IOResult(stderr=encode_text(warning))


def render(
    value: Any, fmt: str = "json", *, paged: bool = False, first: bool = True
) -> bytes:
    """Format a raw API reply or a download receipt."""
    if fmt in ("csv", "table"):
        text = _rows(value, fmt == "table", first)
    elif fmt == "yaml":
        text = ("---\n" if paged else "") + _yaml(value)
    elif paged:
        text = _compact(value)
    else:
        text = json_text(value, sort_keys=True)
    return encode_text(text + "\n")


def validation_error(message: str) -> CommandOutput:
    return render(
        {
            "error": {
                "code": 400,
                "message": message,
                "reason": "validationError",
            }
        }
    ), IOResult(
        exit_code=3, stderr=encode_text(f"error[validation]: {message}\n")
    )


class GwsCommandRoot(FormattedCommandRoot):
    def format_error(
        self, name: str, argv: list[str], message: str
    ) -> CommandOutput:
        """The native CLI selects its service before parsing the remaining words."""
        services = {child.name: child for child in self.subcommands}
        if argv and argv[0].startswith("-"):
            message = (
                f"No service specified. Usage: {name} <service> <resource> "
                "[sub-resource] <method> [flags]"
            )
        elif argv and argv[0] not in services:
            message = (
                f"Unknown service '{argv[0]}'. "
                f"Known services: {', '.join(services)}."
            )
        elif argv:
            message = message.replace(
                f"\nUsage: {name} {argv[0]} ", f"\nUsage: {name} ", 1
            )
            if len(argv) >= 2 and any(
                child.name == f"+{argv[1]}"
                for child in services[argv[0]].subcommands
            ):
                message = message.replace(
                    "\n\nUsage:",
                    f"\n\n  tip: a similar subcommand exists: '+{argv[1]}'\n\nUsage:",
                    1,
                )
        return validation_error(message)
