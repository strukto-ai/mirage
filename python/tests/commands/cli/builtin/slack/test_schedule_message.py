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
from mirage.commands.cli.builtin.slack.schedule_message import schedule_message
from mirage.commands.config import Context
from mirage.io.types import materialize


async def run(accessor, leaf, command, **flags):
    spec = next(s for s in SLACK.spec.subcommands if s.name == leaf)
    out, _ = await command(accessor, [], [], Context(flags=flags, spec=spec))
    return json.loads(await materialize(out))


@pytest.mark.asyncio
async def test_schedules_a_message_for_later(slack_workspace):
    post_at = int(time.time()) + 3600
    held = await run(
        slack_workspace.accessor(),
        "schedule-message",
        schedule_message,
        channel="C1",
        text="call Ana",
        post_at=post_at,
    )
    assert held["post_at"] == post_at
    assert "call Ana" not in [
        m["text"] for m in await slack_workspace.history("C1")
    ]
