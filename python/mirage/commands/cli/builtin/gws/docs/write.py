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

from mirage.accessor.google_api import GoogleApiAccessor
from mirage.commands.cli.builtin.gws.api import fill_path, preview
from mirage.commands.config import Context
from mirage.commands.spec.flag_view import FlagView
from mirage.core.gdocs.write import append_text
from mirage.core.google.client import docs_base
from mirage.core.render.json import compact_json_bytes
from mirage.io.types import ByteSource, IOResult
from mirage.types import PathSpec


async def write(
    accessor: GoogleApiAccessor,
    paths: list[PathSpec],
    texts: list[str],
    ctx: Context,
) -> tuple[ByteSource | None, IOResult]:
    fl = FlagView(ctx.flags, ctx.spec)
    if fl.as_bool("dry_run"):
        path, _ = fill_path(
            "/documents/{document}:batchUpdate",
            {"document": fl.as_str("document", "")},
            preview=True,
        )
        return preview(
            "POST",
            docs_base(accessor.token_manager) + path,
            {
                "requests": [
                    {
                        "insertText": {
                            "endOfSegmentLocation": {"segmentId": ""},
                            "text": fl.as_str("text", ""),
                        }
                    }
                ]
            },
        )
    result = await append_text(
        accessor.token_manager,
        fl.as_str("document", ""),
        fl.as_str("text", ""),
    )
    return compact_json_bytes(result), IOResult()
