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

from dataclasses import replace

from mirage.accessor.slack import SlackAccessor
from mirage.core.hierarchy.fs.stat import StatHook, make_stat
from mirage.core.hierarchy.scope import ScopeMatch
from mirage.core.slack.client import refusals_denied
from mirage.core.slack.history import get_thread_jsonl
from mirage.core.slack.scope import detect_scope
from mirage.core.time_range import day_stat, guard_day
from mirage.errors.fs import enoent
from mirage.types import FileStat, PathSpec

# A chat.jsonl, a files directory or a blob is what its day's listing
# names, which no day outside the mount's scope has; only a day itself
# exists beyond what is listed.
_day: StatHook[SlackAccessor] = day_stat(guard_day)


async def _thread(
    accessor: SlackAccessor,
    match: ScopeMatch,
    path: PathSpec,
    entry: FileStat | None,
    parent: FileStat | None,
) -> FileStat:
    # A listing names a thread without reading it and Slack reports no
    # size, so the stat of one reads it for its own.
    await guard_day(accessor, match, path.virtual)
    if entry is None:
        raise enoent(path.virtual)
    if entry.size is not None:
        return entry
    with refusals_denied(path):
        body = await get_thread_jsonl(
            accessor,
            str(entry.extra["channel_id"]),
            str(entry.extra["thread_ts"]),
            accessor.time_range,
        )
    return replace(entry, size=len(body))


stat = make_stat(detect_scope, overrides={"day": _day, "thread": _thread})
