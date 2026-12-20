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
from typing import cast

from mirage.accessor.google_api import GoogleApiAccessor
from mirage.commands.config import Context
from mirage.commands.spec.flag_view import FlagView
from mirage.core.gsheets.write import update_values
from mirage.core.render.json import compact_json_bytes
from mirage.io.types import ByteSource, IOResult
from mirage.types import JsonValue, PathSpec


def values_from_flags(fl: FlagView) -> JsonValue:
    """Read the 2D values payload: --json-values wins over --values.

    Args:
        fl (FlagView): the leaf's flag view.
    """
    json_values = fl.as_str("json_values")
    if json_values:
        try:
            return cast(JsonValue, json.loads(json_values))
        except json.JSONDecodeError as exc:
            raise ValueError(f"Invalid JSON: {exc}") from exc
    values_csv = fl.as_str("values")
    if values_csv:
        return cast(JsonValue, [values_csv.split(",")])
    raise ValueError("--values or --json-values is required")


async def write(
    accessor: GoogleApiAccessor,
    paths: list[PathSpec],
    texts: list[str],
    ctx: Context,
) -> tuple[ByteSource | None, IOResult]:
    fl = FlagView(ctx.flags, ctx.spec)
    result = await update_values(
        accessor.token_manager,
        fl.as_str("spreadsheet", ""),
        fl.as_str("range", ""),
        values_from_flags(fl),
    )
    return compact_json_bytes(result), IOResult()
