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
from mirage.core.render.json import compact_json_bytes
from mirage.core.slack.client import slack_get


async def list_files(
    accessor: SlackAccessor,
    channel: str | None,
    user: str | None,
    count: int,
    page: int,
) -> bytes:
    """One page of the files shared in the workspace, newest first.

    Args:
        accessor (SlackAccessor): Slack accessor.
        channel (str | None): only the files shared in this channel.
        user (str | None): only the files this user shared.
        count (int): files per page.
        page (int): 1-based page number.

    Returns:
        bytes: JSON response.
    """
    params: dict[str, str | int] = {"count": count, "page": page}
    if channel:
        params["channel"] = channel
    if user:
        params["user"] = user
    return compact_json_bytes(
        await slack_get(accessor, "files.list", params=params)
    )
