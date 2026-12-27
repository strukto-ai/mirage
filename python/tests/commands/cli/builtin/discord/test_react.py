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

from mirage.commands.cli.builtin.discord import DISCORD, react
from mirage.commands.config import Context
from mirage.io.types import materialize
from tests.fixtures.discord_guild import DAY, GENERAL


@pytest.mark.asyncio
async def test_react_returns_ok(discord_guild):
    [hello, _] = await discord_guild.day(GENERAL, DAY)
    spec = next(s for s in DISCORD.spec.subcommands if s.name == "react")
    flags = {"channel": GENERAL, "message": hello["id"], "emoji": "x"}
    out, _io = await react(
        discord_guild.client(), [], [], Context(flags=flags, spec=spec)
    )
    assert json.loads(await materialize(out))["ok"] is True
    reacted = await discord_guild.message(GENERAL, hello["id"])
    assert [r["emoji"]["name"] for r in reacted["reactions"]] == ["x"]
