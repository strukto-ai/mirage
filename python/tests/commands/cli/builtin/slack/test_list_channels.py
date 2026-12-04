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
from mirage.commands.cli.builtin.slack.list_channels import list_channels
from mirage.commands.config import Context
from mirage.io.types import materialize


async def run(accessor, leaf, command, **flags):
    spec = next(s for s in SLACK.spec.subcommands if s.name == leaf)
    out, _ = await command(accessor, [], [], Context(flags=flags, spec=spec))
    return json.loads(await materialize(out))


@pytest.mark.asyncio
async def test_lists_the_channels_a_query_names(slack_workspace):
    accessor = slack_workspace.accessor()
    channels = await run(accessor, "list-channels", list_channels)
    assert "general" in [c["name"] for c in channels]
    found = await run(accessor, "list-channels", list_channels, query="GENER")
    assert [c["name"] for c in found] == ["general"]
