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

from mirage.commands.cli.builtin.slack import SLACK
from mirage.commands.cli.builtin.slack.open_conversation import (
    open_conversation,
)
from mirage.commands.config import Context
from mirage.io.types import materialize


async def run(accessor, leaf, command, **flags):
    spec = next(s for s in SLACK.spec.subcommands if s.name == leaf)
    out, _ = await command(accessor, [], [], Context(flags=flags, spec=spec))
    return json.loads(await materialize(out))


@pytest.mark.asyncio
async def test_opens_the_direct_message_of_a_person(slack_workspace):
    opened = await run(
        slack_workspace.accessor(),
        "open-conversation",
        open_conversation,
        users="U1",
    )
    assert opened["channel"]["id"] == "D1"
