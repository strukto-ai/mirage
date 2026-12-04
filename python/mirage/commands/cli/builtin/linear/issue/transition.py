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
    resolve_issue,
    resolve_state_id,
    team_id_of,
)
from mirage.commands.cli.operand import first_text
from mirage.commands.config import Context
from mirage.commands.spec.flag_view import FlagView
from mirage.core.linear.client import issue_update
from mirage.core.linear.normalize import normalize_issue
from mirage.core.render.json import json_bytes
from mirage.io.types import ByteSource, IOResult
from mirage.types import PathSpec


async def transition(
    accessor: LinearAccessor,
    paths: list[PathSpec],
    texts: list[str],
    ctx: Context,
) -> tuple[ByteSource | None, IOResult]:
    fl = FlagView(ctx.flags, ctx.spec)
    issue_id = await resolve_issue(accessor, first_text(texts, "issue key"))
    state_id = fl.as_str("state_id")
    state_name = fl.as_str("state_name")
    if not state_id:
        if not state_name:
            raise ValueError("--state-id or --state-name is required")
        team_id = await team_id_of(accessor, issue_id)
        state_id = await resolve_state_id(accessor, team_id, state_name)
    issue = await issue_update(
        accessor,
        issue_id=issue_id,
        title=None,
        description=None,
        state_id=state_id,
    )
    return json_bytes(normalize_issue(issue)), IOResult()
