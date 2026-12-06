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
    text_or_stdin,
)
from mirage.commands.cli.operand import first_text
from mirage.commands.config import Context
from mirage.commands.spec.flag_view import FlagView
from mirage.core.linear.client import comment_create
from mirage.core.linear.normalize import normalize_comment
from mirage.core.render.json import json_bytes
from mirage.io.types import ByteSource, IOResult
from mirage.types import PathSpec


async def add(
    accessor: LinearAccessor,
    paths: list[PathSpec],
    texts: list[str],
    ctx: Context,
) -> tuple[ByteSource | None, IOResult]:
    fl = FlagView(ctx.flags, ctx.spec)
    issue_id = await resolve_issue(accessor, first_text(texts, "issue key"))
    body = await text_or_stdin(
        fl.as_str("body"), ctx.stdin, "comment body is required"
    )
    comment = await comment_create(accessor, issue_id=issue_id, body=body)
    issue = comment.get("issue") or {}
    payload = normalize_comment(
        comment, issue_id=issue_id, issue_key=issue.get("identifier")
    )
    return json_bytes(payload), IOResult()
