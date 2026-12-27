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

import pytest

from mirage import Workspace
from mirage.commands.cli.builtin.discord import (
    delete_verb,
    edit,
    members,
    poll,
    read,
    search,
    send,
    server_info,
    thread_create,
)
from mirage.types import MountMode, PathSpec
from mirage.vfs.ram import RAMVFS
from tests.fixtures.discord_guild import (
    GENERAL,
    GUILD,
    MESSAGES,
    SEARCH,
)

from .conftest import hello_id, json_output, leaf_context


@pytest.mark.asyncio
async def test_send_forwards_reply_to(discord_guild):
    hello = await hello_id(discord_guild)
    await send(
        discord_guild.client(),
        [],
        [],
        leaf_context("send", channel=GENERAL, text="hi", reply_to=hello),
    )
    assert await discord_guild.run.bodies("POST", MESSAGES) == [
        {"content": "hi", "message_reference": {"message_id": hello}}
    ]


@pytest.mark.asyncio
async def test_send_attaches_the_workspace_file(discord_guild):
    with Workspace({"/tmp": RAMVFS()}, mode=MountMode.WRITE) as ws:
        path = PathSpec.from_str_path("/tmp/reply.wav")
        await ws.vfs.write(path, b"RIFF")
        ctx = leaf_context("send", channel=GENERAL, text="", file=path)
        out, _io = await send(
            discord_guild.client(), [], [], replace(ctx, vfs=ws.vfs)
        )
        sent = await json_output(out)
    [attached] = (await discord_guild.message(GENERAL, sent["id"]))[
        "attachments"
    ]
    assert attached["filename"] == "reply.wav"
    key = attached["url"].split("/attachments/", 1)[1].split("?", 1)[0]
    assert await discord_guild.run.read(f"/attachments/{key}") == b"RIFF"


@pytest.mark.asyncio
async def test_read_defaults_limit(discord_guild):
    out, _io = await read(
        discord_guild.client(), [], [], leaf_context("read", channel=GENERAL)
    )
    assert [m["content"] for m in await json_output(out)] == [
        "hello",
        "files",
        "morning",
    ]
    [params] = await discord_guild.run.params("GET", MESSAGES)
    assert params["limit"] == "20"


@pytest.mark.asyncio
async def test_edit_and_delete(discord_guild):
    # A bot may edit and delete only what it posted.
    mine = await discord_guild.post(GENERAL, "draft")
    client = discord_guild.client()
    out, _io = await edit(
        client,
        [],
        [],
        leaf_context("edit", channel=GENERAL, message=mine["id"], text="new"),
    )
    assert (await json_output(out))["content"] == "new"
    out, _io = await delete_verb(
        client,
        [],
        [],
        leaf_context("delete", channel=GENERAL, message=mine["id"]),
    )
    assert (await json_output(out))["ok"] is True
    gone = f"/api/v10/channels/{GENERAL}/messages/{mine['id']}"
    async with discord_guild.run.http.get(discord_guild.run.url + gone) as r:
        assert r.status == 404


@pytest.mark.asyncio
async def test_search_forwards_channel_filter(discord_guild):
    out, _io = await search(
        discord_guild.client(),
        [],
        [],
        leaf_context("search", guild=GUILD, query="o", channel=GENERAL),
    )
    [params] = await discord_guild.run.params("GET", SEARCH)
    assert (params["content"], params["channel_id"]) == ("o", GENERAL)
    # random's chatter matches too, outside the channel asked for.
    assert [m["content"] for m in await json_output(out)] == [
        "hello",
        "morning",
    ]


@pytest.mark.asyncio
async def test_thread_create_and_poll(discord_guild):
    hello = await hello_id(discord_guild)
    client = discord_guild.client()
    out, _io = await thread_create(
        client,
        [],
        [],
        leaf_context(
            "thread-create", channel=GENERAL, name="topic", message=hello
        ),
    )
    thread = await json_output(out)
    assert (thread["name"], thread["parent_id"]) == ("topic", GENERAL)
    out, _io = await poll(
        client,
        [],
        [],
        leaf_context(
            "poll",
            channel=GENERAL,
            question="Lunch?",
            answer=["Pizza", "Sushi"],
        ),
    )
    sent = (await json_output(out))["poll"]
    assert [a["poll_media"]["text"] for a in sent["answers"]] == [
        "Pizza",
        "Sushi",
    ]
    [body] = await discord_guild.run.bodies("POST", MESSAGES)
    assert body["poll"]["duration"] == 24


@pytest.mark.asyncio
async def test_members_and_server_info(discord_guild):
    client = discord_guild.client()
    out, _io = await members(
        client, [], [], leaf_context("members", guild=GUILD)
    )
    assert [m["user"]["username"] for m in await json_output(out)] == [
        "alice",
        "bob",
        "mirage-bot",
    ]
    out, _io = await members(
        client, [], [], leaf_context("members", guild=GUILD, query="al")
    )
    assert [m["user"]["username"] for m in await json_output(out)] == ["alice"]
    out, _io = await server_info(
        client, [], [], leaf_context("server-info", guild=GUILD)
    )
    assert (await json_output(out))["id"] == GUILD
