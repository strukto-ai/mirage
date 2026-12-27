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

import pytest

from mirage import Workspace
from mirage.commands.cli.builtin.linear import LINEAR
from mirage.commands.cli.builtin.linear.comment.add import add as comment_add
from mirage.commands.cli.builtin.linear.comment.update import (
    update as comment_update,
)
from mirage.commands.cli.builtin.linear.issue.create import create
from mirage.commands.cli.builtin.linear.issue.update import update
from mirage.commands.config import Context
from mirage.core.linear.transport import (
    get_issue,
    list_issue_comments,
    resolve_issue_id,
)
from mirage.io.types import materialize
from mirage.types import MountMode
from mirage.vfs.ram import RAMVFS
from tests.fixtures.linear_account import GRAPHQL


async def _written_issue(client, out):
    text = (await materialize(out)).decode()
    check, action, noun, ref, _rest = text.split(" ", 4)
    assert (check, noun) == ("✓", "issue") and action in ("Created", "Updated")
    issue_id = await resolve_issue_id(client, issue_key=ref.removesuffix(":"))
    data = await get_issue(client, issue_id)
    assert (
        text
        == f"✓ {action} issue {data['identifier']}: {data['title']}\n{data['url']}\n"
    )
    return data


@pytest.mark.asyncio
async def test_create_resolves_team_and_reads_stdin(client):
    out, _io = await create(
        client,
        [],
        [],
        Context(
            flags={"team": "ENG", "title": "Title"}, stdin=b"body from stdin"
        ),
    )
    data = await _written_issue(client, out)
    assert _io.stderr == b"Creating issue in ENG\n"
    assert data["team"]["id"] == "TEAM1"
    assert data["description"] == "body from stdin"


@pytest.mark.asyncio
async def test_missing_title_refuses_before_any_linear_request(linear_account):
    workspace = Workspace({})
    try:
        workspace.register_cli("linear", LINEAR, linear_account.config())
        result = await workspace.shell(
            "linear issue update ENG-1 --title --unassign"
        )
        assert result.exit_code == 2
        assert "a value is required for '--title <TITLE>'" in (
            await result.stderr_str()
        )
        assert await linear_account.asked() == []
    finally:
        await workspace.close()


@pytest.mark.asyncio
async def test_update_markdown_sources(linear_account):
    workspace = Workspace({"/work": RAMVFS()}, mode=MountMode.WRITE)
    try:
        workspace.register_cli("linear", LINEAR, linear_account.config())
        result = await workspace.shell(
            "printf 'file body\\n' > /work/description.md && "
            "linear issue update https://linear.app/example/issue/ENG-1/title "
            "--description-file /work/description.md --unassign --clear-project"
        )
        assert result.exit_code == 0, await result.stderr_str()
        result = await workspace.shell(
            "printf 'edited\\n' | linear issue comment update CMT1 --yes --body-file -"
        )
        assert result.exit_code == 0, await result.stderr_str()
        updates = [
            (name, variables)
            for name, variables in await linear_account.asked()
            if name in ("IssueUpdate", "CommentUpdate")
        ]
        assert updates == [
            (
                "IssueUpdate",
                {
                    "id": "ISSUE1",
                    "input": {
                        "description": "file body",
                        "assigneeId": None,
                        "projectId": None,
                    },
                },
            ),
            ("CommentUpdate", {"id": "CMT1", "input": {"body": "edited"}}),
        ]
    finally:
        await workspace.close()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("command", "field"),
    [("update ENG-1", "description"), ("comment update CMT1", "body")],
)
async def test_conflicting_markdown_sources_never_mutate(
    linear_account, command, field
):
    workspace = Workspace({})
    try:
        workspace.register_cli("linear", LINEAR, linear_account.config())
        result = await workspace.shell(
            f"linear issue {command} --{field} direct --{field}-file -"
        )
        assert result.exit_code != 0
        assert f"choose either --{field} or --{field}-file" in (
            await result.stderr_str()
        )
        assert await linear_account.count("IssueUpdate") == 0
        assert await linear_account.count("CommentUpdate") == 0
    finally:
        await workspace.close()


@pytest.mark.asyncio
async def test_update_forwards_priority_as_an_integer(client):
    out, _io = await update(
        client, [], ["ENG-1"], Context(flags={"priority": "3"})
    )
    assert (await _written_issue(client, out))["priority"] == 3


@pytest.mark.asyncio
async def test_add_label_resolves_label_name(client):
    out, _io = await update(
        client, [], ["ENG-1"], Context(flags={"add_label": "chore"})
    )
    issue = await _written_issue(client, out)
    assert [label["id"] for label in issue["labels"]["nodes"]] == ["L1", "L2"]


@pytest.mark.asyncio
async def test_update_resolves_project_name(client):
    out, _io = await update(
        client, [], ["ENG-2"], Context(flags={"project": "Mount"})
    )
    assert (await _written_issue(client, out))["project"]["id"] == "PROJ1"


@pytest.mark.asyncio
async def test_comment_add_requires_body(linear_account, client):
    with pytest.raises(ValueError, match="comment body is required"):
        await comment_add(client, [], ["ENG-1"], Context())
    assert await linear_account.count("CommentCreate") == 0


@pytest.mark.asyncio
async def test_comment_add_refuses_empty_stdin(linear_account, client):
    with pytest.raises(ValueError, match="comment body is required"):
        await comment_add(client, [], ["ENG-1"], Context(stdin=b""))
    assert await linear_account.count("CommentCreate") == 0


@pytest.mark.asyncio
async def test_comment_add_drops_the_pipes_newline(client):
    out, _io = await comment_add(
        client, [], ["ENG-2"], Context(stdin=b"looks good\n")
    )
    assert (await materialize(out)).startswith(
        "✓ Added comment to issue ENG-2\n".encode()
    )
    comments = await list_issue_comments(client, "ISSUE2")
    assert comments[-1]["body"] == "looks good"


@pytest.mark.asyncio
async def test_comment_update_names_the_issue(client):
    out, _io = await comment_update(
        client, [], ["CMT1"], Context(flags={"body": "edited"})
    )
    assert (await materialize(out)).startswith(
        "✓ Updated comment CMT1\n".encode()
    )
    comments = await list_issue_comments(client, "ISSUE1")
    assert comments[0]["body"] == "edited"


@pytest.mark.asyncio
async def test_update_reads_the_description_from_stdin(linear_account, client):
    out, _io = await update(
        client,
        [],
        ["ENG-2"],
        Context(flags={"title": "Renamed"}, stdin=b"new body\n"),
    )
    issue = await _written_issue(client, out)
    assert (issue["title"], issue["description"]) == ("Renamed", "new body")
    out, _io = await update(
        client, [], ["ISSUE2"], Context(flags={"title": "Again"})
    )
    assert (await _written_issue(client, out))["description"] == "new body"
    out, _io = await update(
        client,
        [],
        ["ISSUE2"],
        Context(flags={"title": "Once more"}, stdin=b""),
    )
    assert (await _written_issue(client, out))["description"] == "new body"
    out, _io = await update(
        client, [], ["ISSUE2"], Context(flags={"description": ""}, stdin=b"")
    )
    assert (await _written_issue(client, out))["description"] == ""
    updates = [
        v for name, v in await linear_account.asked() if name == "IssueUpdate"
    ]
    assert updates[-3:] == [
        {"id": "ISSUE2", "input": {"title": "Again"}},
        {"id": "ISSUE2", "input": {"title": "Once more"}},
        {"id": "ISSUE2", "input": {"description": ""}},
    ]


@pytest.mark.asyncio
async def test_assign_looks_an_email_up(linear_account, client):
    out, _io = await update(
        client,
        [],
        ["ENG-2"],
        Context(flags={"assignee": "alice@example.com"}),
    )
    assert (await _written_issue(client, out))["assignee"]["id"] == "USER1"
    with pytest.raises(FileNotFoundError):
        await update(
            client,
            [],
            ["ENG-2"],
            Context(flags={"assignee": "nobody@example.com"}),
        )


@pytest.mark.asyncio
async def test_update_keeps_every_other_label(client):
    out, _io = await update(
        client, [], ["ENG-2"], Context(flags={"remove_label": "bug"})
    )
    data = await _written_issue(client, out)
    assert data["id"] == "ISSUE2"
    assert [label["id"] for label in data["labels"]["nodes"]] == ["L2"]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "flags",
    [
        {},
        {"state": "Shipped"},
        {"add_label": "feature"},
        {"project": "Gone"},
        {"label": "bug", "add_label": "chore"},
        {"priority": "5"},
        {"assignee": "@me", "unassign": True},
    ],
)
async def test_invalid_update_never_mutates(linear_account, client, flags):
    with pytest.raises((ValueError, FileNotFoundError)):
        await update(client, [], ["ENG-1"], Context(flags=flags))
    assert await linear_account.count("IssueUpdate") == 0


@pytest.mark.asyncio
async def test_add_label_requires_the_current_labels(linear_account, client):
    issue = {"team": {"id": "TEAM1"}}
    await linear_account.run.answer_next(
        "POST", GRAPHQL, 200, {"data": {"issue": issue}}
    )
    with pytest.raises(ValueError, match="issue returned no labels"):
        await update(
            client, [], ["ISSUE1"], Context(flags={"add_label": "chore"})
        )
    assert await linear_account.count("IssueUpdate") == 0


@pytest.mark.asyncio
async def test_missing_user_fields_do_not_match_none(linear_account, client):
    page = {"hasNextPage": False}
    teams = {"nodes": [{"id": "TEAM1"}], "pageInfo": page}
    members = {"nodes": [{"id": "USER1", "name": "Alice"}], "pageInfo": page}
    await linear_account.run.answer_next(
        "POST", GRAPHQL, 200, {"data": {"teams": teams}}
    )
    await linear_account.run.answer_next(
        "POST", GRAPHQL, 200, {"data": {"team": {"members": members}}}
    )
    with pytest.raises(FileNotFoundError, match="None"):
        await update(
            client, [], ["ISSUE1"], Context(flags={"assignee": "None"})
        )
    assert await linear_account.count("IssueUpdate") == 0


@pytest.mark.asyncio
async def test_create_takes_a_description_flag_or_sends_none(
    linear_account, client
):
    await create(
        client,
        [],
        [],
        Context(flags={"team": "ENG", "title": "A", "description": "given"}),
    )
    await create(client, [], [], Context(flags={"team": "ENG", "title": "B"}))
    await create(
        client,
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
async def test_update_priority_name_and_assignee_and_labels(
    linear_account, client
):
    out, _io = await update(
        client,
        [],
        ["ENG-2"],
        Context(
            flags={
                "priority": "urgent",
                "assignee": "@me",
                "remove_label": ["bug"],
                "add_label": ["L1", "chore", "L2"],
            }
        ),
    )
    data = await _written_issue(client, out)
    assert await linear_account.count("TeamLabels") == 1
    assert data["priority"] == 1
    assert data["assignee"]["id"] == "USER1"
    assert [label["id"] for label in data["labels"]["nodes"]] == ["L2"]


@pytest.mark.asyncio
async def test_create_sets_the_fields_named(linear_account, client):
    flags = {
        "team": "ENG",
        "title": "Notice",
        "assignee": "alice@example.com",
        "priority": "2",
        "state": "In Review",
        "label": ["chore", "L1", "chore"],
        "due_date": "2026-07-08",
        "parent": "ENG-1",
    }
    issue = await _written_issue(
        client, (await create(client, [], [], Context(flags=flags)))[0]
    )
    assert (issue["assignee"]["email"], issue["priority"]) == (
        "alice@example.com",
        2,
    )
    assert issue["state"]["id"] == "ST2"
    assert await linear_account.count("TeamLabels") == 1
    assert [label["name"] for label in issue["labels"]["nodes"]] == [
        "chore",
        "bug",
        "chore",
    ]
    assert (issue["dueDate"], issue["parent"]["identifier"]) == (
        "2026-07-08",
        "ENG-1",
    )


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("who", "assigned"),
    [("alice", "USER1"), ("eve@example.com", "U9"), ("U9", "U9")],
)
async def test_an_assignee_is_a_name_an_email_or_an_id(client, who, assigned):
    named = Context(flags={"assignee": who})
    issue = await _written_issue(
        client, (await update(client, [], ["ENG-2"], named))[0]
    )
    assert issue["assignee"]["id"] == assigned


@pytest.mark.asyncio
async def test_me_is_whoever_holds_the_key(client):
    mine = Context(flags={"assignee": "me"})
    issue = await _written_issue(
        client, (await update(client, [], ["ENG-2"], mine))[0]
    )
    assert issue["assignee"]["id"] == "USER1"


@pytest.mark.asyncio
async def test_an_unknown_assignee_never_updates(linear_account, client):
    with pytest.raises(FileNotFoundError, match="nobody"):
        await update(
            client, [], ["ENG-2"], Context(flags={"assignee": "nobody"})
        )
    assert await linear_account.count("IssueUpdate") == 0


@pytest.mark.asyncio
@pytest.mark.parametrize("state", ["in review", "ST2", "started"])
async def test_a_state_is_a_name_an_id_or_a_type(
    linear_account, client, state
):
    moved = Context(flags={"state": state})
    issue = await _written_issue(
        client, (await update(client, [], ["ENG-1"], moved))[0]
    )
    assert issue["state"]["id"] == "ST2"
    assert await linear_account.count("Teams") == 1


@pytest.mark.asyncio
async def test_update_sets_and_clears_a_due_date(client):
    dated = Context(flags={"due_date": "2026-07-08", "parent": "ENG-2"})
    issue = await _written_issue(
        client, (await update(client, [], ["ENG-1"], dated))[0]
    )
    assert (issue["dueDate"], issue["parent"]["identifier"]) == (
        "2026-07-08",
        "ENG-2",
    )
    cleared = Context(flags={"clear_due_date": True, "clear_parent": True})
    issue = await _written_issue(
        client, (await update(client, [], ["ENG-1"], cleared))[0]
    )
    assert (issue["dueDate"], issue["parent"]) == (None, None)


@pytest.mark.asyncio
async def test_update_state_looks_only_at_the_issues_team(client):
    with pytest.raises(FileNotFoundError):
        await update(client, [], ["FIN-9"], Context(flags={"state": "Todo"}))
