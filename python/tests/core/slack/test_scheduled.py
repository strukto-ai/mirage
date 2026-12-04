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

import time

import pytest

from mirage.core.slack.client import SlackApiError
from mirage.core.slack.scheduled import (
    delete_scheduled_message,
    list_scheduled_messages,
    schedule_message,
)


@pytest.mark.asyncio
async def test_a_scheduled_message_waits_until_cancelled(slack_workspace):
    accessor = slack_workspace.accessor()
    post_at = int(time.time()) + 3600
    held = await schedule_message(accessor, "C1", "call Ana", post_at)
    [waiting] = await list_scheduled_messages(accessor, "C1")
    assert (waiting["text"], waiting["post_at"]) == ("call Ana", post_at)
    assert await list_scheduled_messages(accessor, "C2") == []
    await delete_scheduled_message(
        accessor, "C1", held["scheduled_message_id"]
    )
    assert await list_scheduled_messages(accessor) == []


@pytest.mark.asyncio
async def test_a_past_time_is_refused(slack_workspace):
    with pytest.raises(SlackApiError, match="time_in_past"):
        await schedule_message(slack_workspace.accessor(), "C1", "late", 1)
