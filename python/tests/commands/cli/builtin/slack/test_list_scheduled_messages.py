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
import time

import pytest

from mirage.commands.cli.builtin.slack import SLACK
from mirage.commands.cli.builtin.slack.list_scheduled_messages import (
    list_scheduled_messages,
)
from mirage.commands.config import Context
from mirage.core.slack.scheduled import schedule_message as schedule
from mirage.io.types import materialize


async def run(accessor, leaf, command, **flags):
    spec = next(s for s in SLACK.spec.subcommands if s.name == leaf)
    out, _ = await command(accessor, [], [], Context(flags=flags, spec=spec))
    return json.loads(await materialize(out))


@pytest.mark.asyncio
async def test_lists_what_waits_in_a_channel(slack_workspace):
    accessor = slack_workspace.accessor()
    await schedule(accessor, "C1", "call Ana", int(time.time()) + 3600)
    for channel, texts in (("C1", ["call Ana"]), ("C2", [])):
        waiting = await run(
            accessor,
            "list-scheduled-messages",
            list_scheduled_messages,
            channel=channel,
        )
        assert [m["text"] for m in waiting] == texts
