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

from mirage.accessor.slack import SlackAccessor
from mirage.commands.config import Context
from mirage.commands.spec.flag_view import FlagView
from mirage.core.render.json import compact_json_bytes
from mirage.core.slack.channels import conversation_id
from mirage.core.slack.history import (
    fetch_recent_messages,
    fetch_thread_messages,
)
from mirage.io.types import ByteSource, IOResult
from mirage.types import PathSpec


async def read_messages(
    accessor: SlackAccessor,
    paths: list[PathSpec],
    texts: list[str],
    ctx: Context,
) -> tuple[ByteSource | None, IOResult]:
    fl = FlagView(ctx.flags, ctx.spec)
    channel = await conversation_id(accessor, fl.as_str("channel", ""))
    limit = fl.as_int("limit", 20)
    after = fl.as_str("after")
    before = fl.as_str("before")
    thread_ts = fl.as_str("thread_ts")
    if thread_ts:
        result = await fetch_thread_messages(
            accessor, channel, thread_ts, limit, after, before
        )
    else:
        result = await fetch_recent_messages(
            accessor, channel, limit, after, before
        )
    return compact_json_bytes(result), IOResult()
