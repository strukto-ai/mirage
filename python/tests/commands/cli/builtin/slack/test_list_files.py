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

import pytest

from mirage.commands.cli.builtin.slack import SLACK
from mirage.commands.cli.builtin.slack.list_files import list_files
from mirage.commands.config import Context
from mirage.io.types import materialize


async def run(accessor, **flags):
    spec = next(s for s in SLACK.spec.subcommands if s.name == "list-files")
    out, _ = await list_files(
        accessor, [], [], Context(flags=flags, spec=spec)
    )
    return json.loads(await materialize(out))


@pytest.mark.asyncio
async def test_lists_the_workspaces_files_newest_first(slack_workspace):
    page = await run(slack_workspace.accessor())
    assert page["paging"]["total"] == 4
    assert page["files"][-1]["name"] == "plan.txt"


@pytest.mark.asyncio
async def test_lists_a_page_of_one_channel_or_one_user(slack_workspace):
    # plan.txt is uploaded in general and shared again in random, by ana.
    accessor = slack_workspace.accessor()
    page = await run(accessor, channel="C2", count=1, page=1)
    assert [f["name"] for f in page["files"]] == ["plan.txt"]
    assert (await run(accessor, channel="C2", page=2))["files"] == []
    assert (await run(accessor, user="U2"))["files"] == []
