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

from mirage.commands.cli.builtin.linear import reads
from mirage.commands.config import Context
from mirage.io.types import materialize


async def _json(out):
    return json.loads(await materialize(out))


@pytest.mark.asyncio
async def test_team_list_filters_config_team_ids(linear_account):
    accessor = linear_account.accessor(team_ids=["TEAM2"])
    try:
        out, _io = await reads.team_list(accessor, [], [], Context())
    finally:
        await accessor.close()
    assert [team["team_id"] for team in await _json(out)] == ["TEAM2"]


@pytest.mark.asyncio
async def test_issue_get_resolves_issue_keys(linear_account, accessor):
    out, _io = await reads.issue_get(accessor, [], ["ENG-1"], Context())
    assert (await _json(out))["issue_id"] == "ISSUE1"
    lookups = [
        v for name, v in await linear_account.asked() if name == "IssueLookup"
    ]
    assert lookups == [{"teamKey": "ENG", "number": 1}]


@pytest.mark.asyncio
async def test_issue_list_requires_team(accessor):
    with pytest.raises(ValueError, match="--team is required"):
        await reads.issue_list(accessor, [], [], Context())


@pytest.mark.asyncio
async def test_search_takes_flag_or_operand(linear_account, accessor):
    await reads.search(accessor, [], ["login bug"], Context())
    await reads.search(accessor, [], [], Context(flags={"query": "crash"}))
    searched = [
        v for name, v in await linear_account.asked() if name == "IssueSearch"
    ]
    assert [v["term"] for v in searched] == ["login bug", "crash"]
    with pytest.raises(ValueError, match="query is required"):
        await reads.search(accessor, [], [], Context())
