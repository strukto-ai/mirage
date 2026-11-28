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

from mirage.accessor.notion import NotionAccessor
from mirage.commands.cli.builtin.ntn import NTN
from mirage.commands.cli.builtin.ntn.files.get import files_get
from mirage.commands.config import Context
from mirage.commands.errors import UsageError
from mirage.core.notion.config import NotionConfig
from mirage.io.types import materialize

# The accessor of the lines refused before any call reaches Notion.
NOTION = NotionAccessor(NotionConfig(api_key="secret"))
UPLOAD = "/v1/file_uploads/:id"


def _ctx(**flags) -> Context:
    group = next(s for s in NTN.spec.subcommands if s.name == "files")
    spec = next(s for s in group.subcommands if s.name == "get")
    return Context(flags=flags, spec=spec)


@pytest.mark.asyncio
async def test_prints_the_object_under_json(notion_workspace, notion_accessor):
    upload = await notion_workspace.run.call(
        "POST", "/v1/file_uploads", json={}
    )
    out, _ = await files_get(
        notion_accessor, [], [upload["id"]], _ctx(json=True)
    )
    assert await notion_workspace.paths(UPLOAD) == [
        f"/v1/file_uploads/{upload['id']}"
    ]
    assert json.loads(await materialize(out)) == upload


@pytest.mark.asyncio
async def test_refuses_a_missing_id():
    with pytest.raises(UsageError, match="upload id is required"):
        await files_get(NOTION, [], [], _ctx())
