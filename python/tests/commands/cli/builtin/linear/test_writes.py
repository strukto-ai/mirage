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
from mirage.commands.cli.builtin.linear.issue.add_label import add_label
from mirage.commands.cli.builtin.linear.issue.create import create
from mirage.commands.cli.builtin.linear.issue.set_priority import set_priority
from mirage.commands.cli.builtin.linear.issue.set_project import set_project
from mirage.commands.cli.builtin.linear.issue.transition import transition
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
