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
from mirage.core.slack.types import SlackUser
from mirage.core.slack.users import list_channel_members, list_users
from mirage.io.types import ByteSource, IOResult
from mirage.types import PathSpec


def _matching_users(users: list[SlackUser], query: str) -> list[SlackUser]:
    """The users whose name, real name or email holds the text.

    Args:
        users (list[SlackUser]): the users to filter.
        query (str): the text, in any case.
    """
    q = query.lower()
    return [
        u
        for u in users
        if q in u.get("name", "").lower()
        or q in u.get("real_name", "").lower()
        or q in u.get("profile", {}).get("email", "").lower()
    ]


async def list_members(
    accessor: SlackAccessor,
    paths: list[PathSpec],
    texts: list[str],
    ctx: Context,
) -> tuple[ByteSource | None, IOResult]:
    fl = FlagView(ctx.flags, ctx.spec)
    channel = fl.as_str("channel")
    if channel:
        users = await list_channel_members(accessor, channel)
    else:
        users = await list_users(accessor)
    users = _matching_users(users, fl.as_str("query", ""))
    return compact_json_bytes(users), IOResult()
