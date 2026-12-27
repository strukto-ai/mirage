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

from mirage.commands.cli.builtin.discord.unpin_message import unpin_message
from tests.fixtures.discord_guild import GENERAL

from .conftest import hello_id, json_output, leaf_context


@pytest.mark.asyncio
async def test_passes_the_flags_to_the_service(discord_guild):
    hello = await hello_id(discord_guild)
    pin = f"/api/v10/channels/{GENERAL}/messages/pins/{hello}"
    await discord_guild.run.call("PUT", pin)
    out, _io = await unpin_message(
        discord_guild.client(),
        [],
        [],
        leaf_context("unpin-message", channel=GENERAL, message=hello),
    )
    assert await json_output(out) == {"ok": True}
    assert (await discord_guild.message(GENERAL, hello))["pinned"] is False
