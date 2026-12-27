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

from collections.abc import AsyncGenerator, AsyncIterator
from contextlib import aclosing
from functools import partial

from mirage.core.discord.client import DiscordClient
from mirage.core.discord.files import download_file, download_file_stream
from mirage.core.discord.history import (
    get_history_jsonl,
    list_messages_for_day,
    snowflake_at,
    stream_messages_for_day,
)
from mirage.core.discord.members import list_members
from mirage.core.discord.scope import detect_scope
from mirage.core.discord.transport import refusals_denied
from mirage.core.discord.types import DiscordMessage
from mirage.core.hierarchy.fs.read import make_read, make_read_range, per_kind
from mirage.core.hierarchy.scope import ScopeMatch
from mirage.core.render.json import compact_json_bytes
from mirage.core.time_range import (
    day_channel_id,
    followed_day,
    guard_day,
    read_days,
)
from mirage.errors.fs import enoent
from mirage.io.cooperative import chunks
from mirage.types import FileStat, PathSpec
from mirage.utils.records import as_object, first_text, string_of


async def _read_chat(
    client: DiscordClient,
    match: ScopeMatch,
    path: PathSpec,
    entry: FileStat | None,
    parent: FileStat | None,
) -> bytes:
    await guard_day(client, match, path.virtual)
    channel_id = day_channel_id(path, entry, parent)
    with refusals_denied(path):
        return await get_history_jsonl(client, channel_id, match.slots["day"])


async def _read_member(
    client: DiscordClient,
    match: ScopeMatch,
    path: PathSpec,
    entry: FileStat | None,
    parent: FileStat | None,
) -> bytes:
    user_id = string_of(entry.extra, "user_id") if entry is not None else ""
    if not user_id:
        raise enoent(path.virtual)
    members = await list_members(client, match.slots["guild_id"])
    for member in members:
        if as_object(member.get("user")).get("id") == user_id:
            return compact_json_bytes(member)
    raise enoent(path.virtual)


async def _blob_url(
    client: DiscordClient, path: PathSpec, entry: FileStat | None
) -> str:
    await guard_day(client, detect_scope(path), path.virtual)
    url = (
        first_text(entry.extra, "url", "proxy_url")
        if entry is not None
        else ""
    )
    if not url:
        raise enoent(path.virtual)
    return url


async def _read_blob(
    client: DiscordClient,
    match: ScopeMatch,
    path: PathSpec,
    entry: FileStat | None,
    parent: FileStat | None,
) -> bytes:
    return await download_file(
        client, await _blob_url(client, path, entry), 0, None
    )


async def _read_blob_range(
    client: DiscordClient,
    match: ScopeMatch,
    path: PathSpec,
    entry: FileStat | None,
    parent: FileStat | None,
    offset: int,
    size: int | None,
) -> bytes:
    return await download_file(
        client, await _blob_url(client, path, entry), offset, size
    )


read = make_read(
    detect_scope,
    readers={
        "messages": _read_chat,
        "member": _read_member,
        "file_blob": _read_blob,
    },
)

# Only an attachment has a remote range to ask for. A channel's history
# and a member profile are rendered here into JSON, so their bytes do
# not exist until we make them and the window can only be taken
# afterwards.
read_range = make_read_range(
    detect_scope,
    read,
    ranged={"file_blob": _read_blob_range},
)


async def read_stream(
    client: DiscordClient,
    path: PathSpec,
    entry: FileStat | None = None,
    parent: FileStat | None = None,
) -> AsyncGenerator[bytes, None]:
    """Stream attachments; preserve the rendered order of JSON records.

    Args:
        client (DiscordClient): backend client.
        path (PathSpec): file to read.
        entry (FileStat | None): the file's row, as its listing names it.
        parent (FileStat | None): its folder's row.
    """
    if detect_scope(path).kind == "file_blob":
        url = await _blob_url(client, path, entry)
        source = download_file_stream(client, url)
    else:
        source = chunks(await read(client, path, entry, parent))
    async with aclosing(source):
        async for chunk in source:
            yield chunk


async def _follow_chat(
    client: DiscordClient,
    match: ScopeMatch,
    path: PathSpec,
    n: int,
    interval: float,
    entry: FileStat | None = None,
    parent: FileStat | None = None,
) -> AsyncIterator[bytes]:
    """A channel day's last ``n`` messages, then each one posted to it,
    asked for every ``interval`` seconds while the day lasts
    (``followed_day``).

    Args:
        client (DiscordClient): backend client.
        match (ScopeMatch): the chat.jsonl's match.
        path (PathSpec): the chat.jsonl.
        n (int): how many of its last lines come first, 0 for none.
        interval (float): seconds between two asks.
        entry (FileStat | None): the file's row, as its day lists it.
        parent (FileStat | None): the day's row.
    """
    await guard_day(client, match, path.virtual)
    channel_id = day_channel_id(path, entry, parent)
    day = match.slots["day"]
    fetch = partial(
        list_messages_for_day, client, channel_id, day, client.time_range
    )

    async def after(last: DiscordMessage | None) -> list[DiscordMessage]:
        with refusals_denied(path):
            return await fetch(after=None if last is None else last["id"])

    _, end = client.time_range.day_bounds(day)
    with refusals_denied(path):
        first = await fetch()
    return followed_day(first, n, end, interval, after)


follow = per_kind(detect_scope, {"messages": _follow_chat})


def _run_pages(
    client: DiscordClient, channel_id: str, first: str, last: str
) -> AsyncGenerator[list[DiscordMessage], None]:
    return stream_messages_for_day(
        client, channel_id, first, client.time_range, last_day=last
    )


def _sort_key(message: DiscordMessage) -> float:
    return int(message["id"])


def _posted_within(message: DiscordMessage, start: float, end: float) -> bool:
    return snowflake_at(start) <= int(message["id"]) < snowflake_at(end)


async def batch_read(
    client: DiscordClient,
    paths: list[PathSpec],
    limit: int,
    entries: list[FileStat | None],
    parents: list[FileStat | None],
) -> dict[str, bytes]:
    """Several chat.jsonl files, one history walk per run of a channel's
    consecutive days (``read_days``).

    Args:
        client (DiscordClient): backend client.
        paths (list[PathSpec]): the files.
        limit (int): the most bytes worth reading for one day.
        entries (list[FileStat | None]): what is at each path, as its
            day's listing names it.
        parents (list[FileStat | None]): each path's day.
    """
    return await read_days(
        client.time_range,
        paths,
        entries,
        parents,
        detect_scope,
        partial(_run_pages, client),
        _sort_key,
        _posted_within,
        limit,
    )
