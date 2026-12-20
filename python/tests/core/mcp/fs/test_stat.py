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

import pytest

from mirage.accessor.mcp import MCPAccessor
from mirage.core.mcp.config import MCPConfig
from mirage.core.mcp.fs.stat import stat
from mirage.types import FileType, PathSpec
from tests.fixtures.mcp_server import served_mcp


@pytest.mark.asyncio
async def test_the_root_of_a_view_is_a_directory_and_a_missing_path_is_not():
    async with served_mcp(skills=True) as fake:
        accessor = MCPAccessor(MCPConfig.model_validate(fake.bearer_config()))
        try:
            root = await stat(
                accessor, PathSpec.from_str_path("/"), None, ("skills",)
            )
            skill = await stat(
                accessor, PathSpec.from_str_path("/triage"), None, ("skills",)
            )
            with pytest.raises(FileNotFoundError):
                await stat(
                    accessor,
                    PathSpec.from_str_path("/nope"),
                    None,
                    ("skills",),
                )
        finally:
            await accessor.close()
    assert (root.type, skill.type) == (FileType.DIRECTORY, FileType.DIRECTORY)
