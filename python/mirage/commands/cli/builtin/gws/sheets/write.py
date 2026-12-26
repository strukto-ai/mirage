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

from mirage.commands.cli.builtin.gws.api import json_flag_error
from mirage.commands.spec.flag_view import FlagView
from mirage.io.types import IOResult
from mirage.types import JsonValue


def values_from_flags(fl: FlagView, io: IOResult) -> JsonValue:
    """Read the 2D values payload: --json-values wins over --values.

    Args:
        fl (FlagView): the leaf's flag view.
        io (IOResult): receives the warning for invalid rows.
    """
    json_values = fl.as_str("json_values")
    if json_values is None:
        csv = fl.as_str("values")
        return [] if csv is None else cast(JsonValue, [csv.split(",")])
    if not json_flag_error(json_values):
        rows: JsonValue = json.loads(json_values)
        if isinstance(rows, list):
            if all(
                isinstance(row, list)
                and all(isinstance(cell, str) for cell in row)
                for row in rows
            ):
                return rows
            if all(isinstance(cell, str) for cell in rows):
                return [rows]
    io.add_stderr(
        b"Warning: --json-values is not valid JSON; "
        b"expected an array or array-of-arrays\n"
    )
    return []
