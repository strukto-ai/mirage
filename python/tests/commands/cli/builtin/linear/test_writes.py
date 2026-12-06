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

import pytest

from mirage.commands.cli.builtin.linear.comment.add import add as comment_add
from mirage.commands.cli.builtin.linear.comment.update import (
    update as comment_update,
)
from mirage.commands.cli.builtin.linear.issue.add_label import add_label
from mirage.commands.cli.builtin.linear.issue.assign import assign
from mirage.commands.cli.builtin.linear.issue.create import create
from mirage.commands.cli.builtin.linear.issue.set_priority import set_priority
from mirage.commands.cli.builtin.linear.issue.set_project import set_project
from mirage.commands.cli.builtin.linear.issue.transition import transition
from mirage.commands.cli.builtin.linear.issue.update import update
from mirage.commands.config import Context
from mirage.io.types import materialize


async def _json(out):
    return json.loads(await materialize(out))


@pytest.mark.asyncio
async def test_create_resolves_team_and_reads_stdin(accessor):
    out, _io = await create(
        accessor,
        [],
        [],
        Context(
            flags={"team": "ENG", "title": "Title"}, stdin=b"body from stdin"
        ),
    )
    data = await _json(out)
    assert data["team_id"] == "TEAM1"
    assert data["description"] == "body from stdin"


@pytest.mark.asyncio
async def test_transition_resolves_state_name(accessor):
    out, _io = await transition(
        accessor, [], ["ENG-1"], Context(flags={"state_name": "In Review"})
    )
    assert (await _json(out))["state_id"] == "ST2"


@pytest.mark.asyncio
async def test_set_priority_forwards_int(accessor):
    out, _io = await set_priority(
        accessor, [], ["ENG-1"], Context(flags={"priority": "3"})
    )
    assert (await _json(out))["priority"] == 3


@pytest.mark.asyncio
async def test_add_label_resolves_label_name(accessor):
    out, _io = await add_label(
        accessor, [], ["ENG-1"], Context(flags={"label_name": "chore"})
    )
    assert (await _json(out))["label_ids"] == ["L1", "L2"]


@pytest.mark.asyncio
async def test_set_project_resolves_project_name(accessor):
    out, _io = await set_project(
        accessor, [], ["ENG-2"], Context(flags={"project_name": "Mount"})
    )
    assert (await _json(out))["project_id"] == "PROJ1"


@pytest.mark.asyncio
async def test_comment_add_requires_body(linear_account, accessor):
    with pytest.raises(ValueError, match="comment body is required"):
        await comment_add(accessor, [], ["ENG-1"], Context())
    assert await linear_account.count("CommentCreate") == 0


@pytest.mark.asyncio
async def test_comment_add_refuses_empty_stdin(linear_account, accessor):
    with pytest.raises(ValueError, match="comment body is required"):
        await comment_add(accessor, [], ["ENG-1"], Context(stdin=b""))
    assert await linear_account.count("CommentCreate") == 0


@pytest.mark.asyncio
async def test_comment_add_drops_the_pipes_newline(accessor):
    out, _io = await comment_add(
        accessor, [], ["ENG-2"], Context(stdin=b"looks good\n")
    )
    comment = await _json(out)
    assert (comment["issue_id"], comment["issue_key"], comment["body"]) == (
        "ISSUE2",
        "ENG-2",
        "looks good",
    )


@pytest.mark.asyncio
async def test_comment_update_names_the_issue(accessor):
    out, _io = await comment_update(
        accessor, [], [], Context(flags={"comment": "CMT1", "body": "edited"})
    )
    comment = await _json(out)
    assert (comment["comment_id"], comment["issue_key"], comment["body"]) == (
        "CMT1",
        "ENG-1",
        "edited",
    )


@pytest.mark.asyncio
async def test_update_reads_the_description_from_stdin(
    linear_account, accessor
):
    out, _io = await update(
        accessor,
        [],
        ["ENG-2"],
        Context(flags={"title": "Renamed"}, stdin=b"new body\n"),
    )
    issue = await _json(out)
    assert (issue["title"], issue["description"]) == ("Renamed", "new body")
    out, _io = await update(
        accessor, [], ["ISSUE2"], Context(flags={"title": "Again"})
    )
    assert (await _json(out))["description"] == "new body"
    out, _io = await update(
        accessor,
        [],
        ["ISSUE2"],
        Context(flags={"title": "Once more"}, stdin=b""),
    )
    assert (await _json(out))["description"] == "new body"
    out, _io = await update(
        accessor, [], ["ISSUE2"], Context(flags={"description": ""}, stdin=b"")
    )
    assert (await _json(out))["description"] == ""
    updates = [
        v for name, v in await linear_account.asked() if name == "IssueUpdate"
    ]
    assert updates[-3:] == [
        {"id": "ISSUE2", "input": {"title": "Again"}},
        {"id": "ISSUE2", "input": {"title": "Once more"}},
        {"id": "ISSUE2", "input": {"description": ""}},
    ]


@pytest.mark.asyncio
async def test_assign_looks_an_email_up(linear_account, accessor):
    out, _io = await assign(
        accessor,
        [],
        ["ENG-2"],
        Context(flags={"assignee_email": "alice@example.com"}),
    )
    assert (await _json(out))["assignee_id"] == "USER1"
    with pytest.raises(FileNotFoundError):
        await assign(
            accessor,
            [],
            ["ENG-2"],
            Context(flags={"assignee_email": "nobody@example.com"}),
        )


@pytest.mark.asyncio
async def test_transition_takes_a_state_id_as_is(linear_account, accessor):
    out, _io = await transition(
        accessor, [], ["ENG-1"], Context(flags={"state_id": "ST2"})
    )
    assert (await _json(out))["state_id"] == "ST2"
    assert await linear_account.count("Teams") == 0


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "leaf,flags,error",
    [
        (transition, {}, ValueError),
        (transition, {"state_name": "Shipped"}, FileNotFoundError),
        (add_label, {}, ValueError),
        (add_label, {"label_name": "feature"}, FileNotFoundError),
        (set_project, {}, ValueError),
        (set_project, {"project_name": "Gone"}, FileNotFoundError),
    ],
    ids=[
        "no-state",
        "unknown-state",
        "no-label",
        "unknown-label",
        "no-project",
        "unknown-project",
    ],
)
async def test_a_name_it_cannot_resolve_never_updates(
    linear_account, accessor, leaf, flags, error
):
    with pytest.raises(error):
        await leaf(accessor, [], ["ENG-1"], Context(flags=flags))
    assert await linear_account.count("IssueUpdate") == 0


@pytest.mark.asyncio
async def test_create_takes_a_description_flag_or_sends_none(
    linear_account, accessor
):
    await create(
        accessor,
        [],
        [],
        Context(flags={"team": "ENG", "title": "A", "description": "given"}),
    )
    await create(
        accessor, [], [], Context(flags={"team": "ENG", "title": "B"})
    )
    await create(
        accessor,
        [],
        [],
        Context(flags={"team": "ENG", "title": "C"}, stdin=b""),
    )
    creates = [
        v for name, v in await linear_account.asked() if name == "IssueCreate"
    ]
    assert creates == [
        {"input": {"title": "A", "teamId": "TEAM1", "description": "given"}},
        {"input": {"title": "B", "teamId": "TEAM1"}},
        {"input": {"title": "C", "teamId": "TEAM1"}},
    ]


@pytest.mark.asyncio
async def test_add_label_starts_the_list_on_an_unlabelled_issue(
    linear_account, accessor
):
    await add_label(accessor, [], ["FIN-9"], Context(flags={"label": "L9"}))
    updates = [
        v for name, v in await linear_account.asked() if name == "IssueUpdate"
    ]
    assert updates == [{"id": "ISSUE9", "input": {"labelIds": ["L9"]}}]


@pytest.mark.asyncio
async def test_ids_are_taken_as_typed(linear_account, accessor):
    await add_label(accessor, [], ["ENG-2"], Context(flags={"label": "L1"}))
    await set_project(
        accessor, [], ["ENG-2"], Context(flags={"project": "PROJ1"})
    )
    assert await linear_account.count("TeamLabels") == 0
    assert await linear_account.count("TeamProjects") == 0


@pytest.mark.asyncio
async def test_create_sets_the_fields_named(accessor):
    flags = {
        "team": "ENG",
        "title": "Notice",
        "assignee": "alice@example.com",
        "priority": "2",
        "state": "In Review",
        "label": ["chore"],
        "due_date": "2026-07-08",
        "parent": "ENG-1",
    }
    issue = await _json(
        (await create(accessor, [], [], Context(flags=flags)))[0]
    )
    assert (issue["assignee_email"], issue["priority"]) == (
        "alice@example.com",
        2,
    )
    assert (issue["state_id"], issue["label_names"]) == ("ST2", ["chore"])
    assert (issue["due_date"], issue["parent_key"]) == ("2026-07-08", "ENG-1")


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("who", "assigned"),
    [("alice", "USER1"), ("eve@example.com", "U9"), ("U9", "U9")],
)
async def test_an_assignee_is_a_name_an_email_or_an_id(
    accessor, who, assigned
):
    named = Context(flags={"assignee": who})
    issue = await _json((await update(accessor, [], ["ENG-2"], named))[0])
    assert issue["assignee_id"] == assigned


@pytest.mark.asyncio
async def test_me_is_whoever_holds_the_key(accessor):
    mine = Context(flags={"assignee": "me"})
    issue = await _json((await update(accessor, [], ["ENG-2"], mine))[0])
    assert issue["assignee_id"] == "USER1"


@pytest.mark.asyncio
async def test_an_unknown_assignee_never_updates(linear_account, accessor):
    with pytest.raises(FileNotFoundError, match="nobody"):
        await update(
            accessor, [], ["ENG-2"], Context(flags={"assignee": "nobody"})
        )
    assert await linear_account.count("IssueUpdate") == 0


@pytest.mark.asyncio
@pytest.mark.parametrize("state", ["in review", "ST2", "started"])
async def test_a_state_is_a_name_an_id_or_a_type(accessor, state):
    moved = Context(flags={"state": state})
    issue = await _json((await update(accessor, [], ["ENG-1"], moved))[0])
    assert issue["state_id"] == "ST2"


@pytest.mark.asyncio
async def test_update_sets_and_clears_a_due_date(accessor):
    dated = Context(flags={"due_date": "2026-07-08", "parent": "ENG-2"})
    issue = await _json((await update(accessor, [], ["ENG-1"], dated))[0])
    assert (issue["due_date"], issue["parent_key"]) == ("2026-07-08", "ENG-2")
    cleared = Context(flags={"clear_due_date": True, "clear_parent": True})
    issue = await _json((await update(accessor, [], ["ENG-1"], cleared))[0])
    assert (issue["due_date"], issue["parent_key"]) == (None, None)


@pytest.mark.asyncio
async def test_transition_looks_only_at_the_issues_team(accessor):
    with pytest.raises(FileNotFoundError):
        await transition(
            accessor, [], ["FIN-9"], Context(flags={"state_name": "Todo"})
        )
