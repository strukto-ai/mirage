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

from functools import partial
from typing import Any

import pytest

import mirage.core.slack.fs.read as read_mod
from mirage.core.slack.client import SlackClient
from mirage.core.slack.transport import HttpSlackTransport
from mirage.policy.builtin.output_cap import ALL_COMMANDS
from mirage.types import FileStat, Limit, MountMode, PathSpec
from mirage.vfs.slack.slack import SlackVFS
from mirage.workspace.workspace import Workspace
from tests.fixtures.slack_workspace import SlackWorkspace, slack_workspace

__all__ = ["slack_workspace"]


async def _impatient_search(
    seconds: float,
    client: SlackClient,
    method: str,
    params: dict[str, Any] | None = None,
) -> dict[str, Any]:
    if not method.startswith("search."):
        return await HttpSlackTransport.call(client.transport, method, params)
    config = client.config.model_copy(update={"timeout": seconds})
    async with SlackClient(config) as sdk:
        return await sdk.transport.call(method, params)


@pytest.fixture
def slack(slack_workspace: SlackWorkspace, monkeypatch):
    """Run a line over a Slack mount on the test's workspace.

    The days read are counted where a day's chat.jsonl is read: listing
    a day fetches its history too, the same request, so the requests
    alone cannot tell a read day from a listed one.

    Returns:
        an async ``run(line, walk_limit=None, search_timeout=None,
        **config)`` giving the output, the exit code, the channel days
        read and the queries searched. ``walk_limit`` is the mount's
        ``"*"`` command limit. ``search_timeout`` is how many seconds a
        search may take; every other call keeps the default limit, since
        a read on a slow machine may take as long.
    """

    reads: list[str] = []
    history = read_mod.get_history_jsonl

    async def counted(client, channel_id, day, *args, **kwargs):
        reads.append(f"{channel_id}/{day}")
        return await history(client, channel_id, day, *args, **kwargs)

    monkeypatch.setattr(read_mod, "get_history_jsonl", counted)

    class CountedSlackVFS(SlackVFS):
        # Days a read-ahead fetches together, which take no
        # get_history_jsonl.
        async def batch_read(
            self,
            paths: list[PathSpec],
            limit: int,
            entries: list[FileStat | None] | None = None,
            parents: list[FileStat | None] | None = None,
        ) -> dict[str, bytes]:
            for path in paths:
                parts = path.vfs_path.strip("/").split("/")
                if parts[-1] == "chat.jsonl" and len(parts) >= 3:
                    channel = parts[-3].rsplit("__", 1)[-1]
                    reads.append(f"{channel}/{parts[-2]}")
            return await super().batch_read(paths, limit, entries, parents)

    async def run(
        line: str,
        walk_limit: int | None = None,
        search_timeout: float | None = None,
        **config: Any,
    ):
        reads.clear()
        await slack_workspace.record()
        limits = (
            {}
            if walk_limit is None
            else {ALL_COMMANDS: Limit(walk_limit=walk_limit)}
        )
        vfs = CountedSlackVFS(slack_workspace.config(**config))
        ws = Workspace(
            {"/slack": (vfs, MountMode.READ, limits)}, mode=MountMode.READ
        )
        try:
            with monkeypatch.context() as patched:
                if search_timeout is not None:
                    impatient = partial(
                        _impatient_search, search_timeout, vfs.client
                    )
                    patched.setattr(vfs.client.transport, "call", impatient)
                result = await ws.shell(line)
                out = await result.stdout_str()
        finally:
            await ws.close()
        return (
            out,
            result.exit_code,
            sorted(reads),
            await slack_workspace.searches(),
        )

    return run
