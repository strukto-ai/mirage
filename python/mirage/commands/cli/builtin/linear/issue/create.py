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

from mirage.accessor.linear import LinearAccessor
from mirage.commands.cli.builtin.linear.util import (
    issue_fields,
    text_or_stdin,
)
from mirage.commands.config import Context
from mirage.commands.spec.flag_view import FlagView
from mirage.core.linear.client import issue_create, resolve_team
from mirage.core.linear.normalize import normalize_issue
from mirage.core.render.json import json_bytes
from mirage.io.types import ByteSource, IOResult
from mirage.types import PathSpec


async def create(
    accessor: LinearAccessor,
    paths: list[PathSpec],
    texts: list[str],
    ctx: Context,
) -> tuple[ByteSource | None, IOResult]:
    fl = FlagView(ctx.flags, ctx.spec)
    team = await resolve_team(accessor, fl.as_str("team", ""))
    description = None
    if fl.as_str("description") is not None or ctx.stdin is not None:
        description = await text_or_stdin(
            fl.as_str("description"), ctx.stdin, "description is required"
        )
    issue = await issue_create(
        accessor,
        team_id=team["id"],
        title=fl.as_str("title", ""),
        description=description,
        fields=await issue_fields(accessor, fl, team["id"]),
    )
    return json_bytes(normalize_issue(issue)), IOResult()
