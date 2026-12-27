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
from mirage.core.linear.client import LinearClient
from mirage.core.linear.transport import (
    get_issue,
    issue_update,
    list_team_labels,
)
from mirage.io.types import ByteSource, IOResult
from mirage.types import PathSpec
from mirage.utils.records import as_object, require_id, string_of


async def update(
    client: LinearClient,
    paths: list[PathSpec],
    texts: list[str],
    ctx: Context,
) -> tuple[ByteSource | None, IOResult]:
    fl = FlagView(ctx.flags, ctx.spec)
    issue_id = await resolve_issue(client, first_text(texts, "issue key"))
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
    current = {}
    if fl.as_str("state") or fl.as_str("project") or labels or add or remove:
        current = await get_issue(client, issue_id)
    team_id = string_of(as_object(current.get("team")), "id")
    fields = await issue_fields(client, fl, team_id)
    if add or remove:
        nodes = as_object(current.get("labels")).get("nodes")
        if not isinstance(nodes, list):
            raise ValueError("issue returned no labels")
        existing = dict.fromkeys(require_id(as_object(row)) for row in nodes)
        available = await list_team_labels(client, team_id)
        for name in add:
            existing[resolve_label_id(available, name)] = None
        for name in remove:
            existing.pop(resolve_label_id(available, name), None)
        fields["labelIds"] = list(existing)
    if fl.as_bool("unassign"):
        fields["assigneeId"] = None
    if fl.as_bool("clear_project"):
        fields["projectId"] = None
    if fl.as_bool("clear_due_date"):
        fields["dueDate"] = None
    if fl.as_bool("clear_parent"):
        fields["parentId"] = None
    issue = await issue_update(
        client,
        issue_id=issue_id,
        title=fl.as_str("title"),
        description=description,
        fields=fields,
    )
    message = f"Updated issue {issue['identifier']}: {issue['title']}"
    return confirmation(message, issue), IOResult()
