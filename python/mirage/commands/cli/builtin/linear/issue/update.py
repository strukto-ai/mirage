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
    issue_fields,
    markdown_input,
    resolve_issue,
    resolve_label_id,
)
from mirage.commands.cli.operand import first_text
from mirage.commands.config import Context
from mirage.commands.spec.flag_view import FlagView
from mirage.core.linear.client import get_issue, issue_update
from mirage.io.types import ByteSource, IOResult
from mirage.types import PathSpec


async def update(
    accessor: LinearAccessor,
    paths: list[PathSpec],
    texts: list[str],
    ctx: Context,
) -> tuple[ByteSource | None, IOResult]:
    fl = FlagView(ctx.flags, ctx.spec)
    issue_id = await resolve_issue(accessor, first_text(texts, "issue key"))
    description = await markdown_input(fl, ctx, "description")
    add = fl.as_list("add_label")
    remove = fl.as_list("remove_label")
    labels = fl.as_list("label")
    if labels and (add or remove):
        raise ValueError(
            "--label cannot be combined with --add-label or --remove-label"
        )
    for option, clear in (
        ("assignee", "unassign"),
        ("project", "clear_project"),
        ("parent", "clear_parent"),
        ("due_date", "clear_due_date"),
    ):
        if fl.as_str(option) and fl.as_bool(clear):
            raise ValueError(
                f"--{option.replace('_', '-')} cannot be combined with "
                f"--{clear.replace('_', '-')}"
            )
    team_id = ""
    existing = []
    if fl.as_str("state") or fl.as_str("project") or labels or add or remove:
        current = await get_issue(accessor, issue_id)
        team_id = (current.get("team") or {}).get("id") or ""
        existing = [row["id"] for row in current["labels"]["nodes"]]
    fields = await issue_fields(accessor, fl, team_id)
    if add or remove:
        for name in add:
            existing.append(await resolve_label_id(accessor, team_id, name))
        drop = {
            await resolve_label_id(accessor, team_id, name) for name in remove
        }
        fields["labelIds"] = [
            label for label in dict.fromkeys(existing) if label not in drop
        ]
    if fl.as_bool("unassign"):
        fields["assigneeId"] = None
    if fl.as_bool("clear_project"):
        fields["projectId"] = None
    if fl.as_bool("clear_due_date"):
        fields["dueDate"] = None
    if fl.as_bool("clear_parent"):
        fields["parentId"] = None
    issue = await issue_update(
        accessor,
        issue_id=issue_id,
        title=fl.as_str("title"),
        description=description,
        fields=fields,
    )
    message = f"Updated issue {issue['identifier']}: {issue['title']}"
    return confirmation(message, issue), IOResult()
