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

from mirage.commands.cli.builtin.discord import react
from tests.fixtures.discord_guild import GENERAL

from .conftest import hello_id, json_output, leaf_context


@pytest.mark.asyncio
async def test_react_returns_ok(discord_guild):
    hello = await hello_id(discord_guild)
    out, _io = await react(
        discord_guild.client(),
        [],
        [],
        leaf_context(
            "react", channel=GENERAL, message=hello, emoji="\U0001f44d"
        ),
    )
    assert await json_output(out) == {"ok": True}
    assert await discord_guild.run.requests() == [
        f"PUT /api/v10/channels/{GENERAL}/messages/{hello}/reactions/%F0%9F%91%8D/@me"
    ]
    reacted = await discord_guild.message(GENERAL, hello)
    assert [r["emoji"]["name"] for r in reacted["reactions"]] == ["\U0001f44d"]
