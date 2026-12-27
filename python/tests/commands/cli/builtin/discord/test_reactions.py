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

from mirage.commands.cli.builtin.discord.reactions import reactions
from tests.fixtures.discord_guild import GENERAL

from .conftest import hello_id, json_output, leaf_context


@pytest.mark.asyncio
async def test_passes_the_flags_to_the_service(discord_guild):
    hello = await hello_id(discord_guild)
    reaction = (
        f"/api/v10/channels/{GENERAL}/messages/{hello}"
        "/reactions/%F0%9F%91%8D/@me"
    )
    await discord_guild.run.call("PUT", reaction)
    out, _io = await reactions(
        discord_guild.client(),
        [],
        [],
        leaf_context("reactions", channel=GENERAL, message=hello),
    )
    [found] = await json_output(out)
    assert found["emoji"]["name"] == "\U0001f44d"
