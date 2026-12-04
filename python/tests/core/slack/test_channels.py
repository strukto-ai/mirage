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

from mirage.core.slack.channels import (
    conversation_id,
    list_channels,
    list_dms,
    open_conversation,
)
from tests.fixtures.slack_workspace import LISTING


@pytest.mark.asyncio
async def test_list_channels(slack_workspace):
    result = await list_channels(slack_workspace.accessor())
    assert [(c["id"], c["name"]) for c in result] == [
        ("C1", "general"),
        ("C2", "random"),
    ]
    [params] = await slack_workspace.run.params("GET", LISTING)
    assert params["types"] == "public_channel,private_channel"


@pytest.mark.asyncio
async def test_list_channels_pagination(slack_workspace):
    await slack_workspace.first_page(
        LISTING, 1, types="public_channel,private_channel"
    )
    result = await list_channels(slack_workspace.accessor())
    assert [c["id"] for c in result] == ["C1", "C2"]
    first, second = await slack_workspace.run.params("GET", LISTING)
    assert "cursor" not in first
    assert second["cursor"] != ""


@pytest.mark.asyncio
async def test_list_dms(slack_workspace):
    result = await list_dms(slack_workspace.accessor())
    assert [(c["id"], c["user"]) for c in result] == [("D1", "U1")]
    [params] = await slack_workspace.run.params("GET", LISTING)
    assert params["types"] == "im,mpim"


@pytest.mark.asyncio
async def test_a_person_names_their_dm(slack_workspace):
    accessor = slack_workspace.accessor()
    assert await conversation_id(accessor, "C1") == "C1"
    assert await conversation_id(accessor, "U1") == "D1"
    with pytest.raises(ValueError, match="no direct message with U404"):
        await conversation_id(accessor, "U404")


@pytest.mark.asyncio
async def test_opening_a_conversation_reuses_the_one_held(slack_workspace):
    accessor = slack_workspace.accessor()
    opened = await open_conversation(accessor, "U1")
    assert opened["channel"]["id"] == "D1"
    group = await open_conversation(accessor, "U1,U2")
    again = await open_conversation(accessor, "U2,U1")
    assert group["channel"]["id"] == again["channel"]["id"] != "D1"
