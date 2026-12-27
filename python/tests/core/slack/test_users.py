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

from mirage.core.slack.users import get_user_profile, list_users
from tests.fixtures.slack_workspace import USER, USERS


@pytest.mark.asyncio
async def test_list_users(slack_workspace):
    # The workspace also holds a bot, a deactivated user and Slackbot,
    # none of whom is a person to list.
    result = await list_users(slack_workspace.client())
    assert [u["name"] for u in result] == ["ana", "ben"]


@pytest.mark.asyncio
async def test_get_user_profile(slack_workspace):
    result = await get_user_profile(slack_workspace.client(), "U1")
    assert (result["id"], result["name"]) == ("U1", "ana")


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "response", [{"ok": True}, {"ok": True, "user": None}]
)
async def test_missing_user_profile_is_an_empty_object(
    slack_workspace, response
):
    await slack_workspace.run.answer_next("GET", USER, 200, response)
    assert await get_user_profile(slack_workspace.client(), "U1") == {}


# A walk's limit stops the paging at the page that brings that many.
@pytest.mark.asyncio
async def test_list_users_pages_no_further_than_stop_at(slack_workspace):
    await slack_workspace.first_page(USERS, 1)
    result = await list_users(slack_workspace.client(), stop_at=1)
    assert [u["name"] for u in result] == ["ana"]
    assert await slack_workspace.count(USERS) == 1
