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
    confirmation,
    markdown_input,
)
from mirage.commands.cli.operand import first_text
from mirage.commands.config import Context
from mirage.commands.spec.flag_view import FlagView
from mirage.core.linear.client import check_issue_scope, comment_update
from mirage.io.types import ByteSource, IOResult
from mirage.types import PathSpec


async def update(
    accessor: LinearAccessor,
    paths: list[PathSpec],
    texts: list[str],
    ctx: Context,
) -> tuple[ByteSource | None, IOResult]:
    fl = FlagView(ctx.flags, ctx.spec)
    body = await markdown_input(fl, ctx, "body")
    if not body:
        raise ValueError("comment body is required")
    comment_id = first_text(texts, "comment ID")
    await check_issue_scope(accessor, comment_id, comment=True)
    comment = await comment_update(accessor, comment_id=comment_id, body=body)
    return confirmation(
        f"Updated comment {comment['id']}", comment
    ), IOResult()
