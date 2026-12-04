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

from mirage.core.slack.users import (
    get_user_profile,
    list_channel_members,
    list_users,
    matching_users,
)
from tests.fixtures.slack_workspace import USERS


@pytest.mark.asyncio
async def test_list_users(slack_workspace):
    # The workspace also holds a bot, a deactivated user and Slackbot,
    # none of whom is a person to list.
    result = await list_users(slack_workspace.accessor())
    assert [u["name"] for u in result] == ["ana", "ben"]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("query", "names"),
    [("ANA", ["ana"]), ("ben@example", ["ben"]), ("", ["ana", "ben"])],
)
async def test_matching_users(slack_workspace, query, names):
    users = await list_users(slack_workspace.accessor())
    assert [u["name"] for u in matching_users(users, query)] == names


@pytest.mark.asyncio
async def test_list_channel_members(slack_workspace):
    # random is private to ana, and the bot in it is not a person to list.
    accessor = slack_workspace.accessor()
    for channel, names in (("C1", ["ana", "ben"]), ("C2", ["ana"])):
        users = await list_channel_members(accessor, channel)
        assert [u["name"] for u in users] == names


@pytest.mark.asyncio
async def test_a_member_from_another_workspace_is_listed(slack_workspace):
    # users.list leaves out a shared channel's member who belongs to
    # another workspace; here it leaves out ben, whom users.info names.
    own = await slack_workspace.run.call("GET", USERS, params={"limit": "1"})
    own["response_metadata"] = {"next_cursor": ""}
    await slack_workspace.run.answer_next("GET", USERS, 200, own)
    users = await list_channel_members(slack_workspace.accessor(), "C1")
    assert [u["name"] for u in users] == ["ana", "ben"]


@pytest.mark.asyncio
async def test_get_user_profile(slack_workspace):
    result = await get_user_profile(slack_workspace.accessor(), "U1")
    assert (result["id"], result["name"]) == ("U1", "ana")


# A walk's limit stops the paging at the page that brings that many.
@pytest.mark.asyncio
async def test_list_users_pages_no_further_than_stop_at(slack_workspace):
    await slack_workspace.first_page(USERS, 1)
    result = await list_users(slack_workspace.accessor(), stop_at=1)
    assert [u["name"] for u in result] == ["ana"]
    assert await slack_workspace.count(USERS) == 1
