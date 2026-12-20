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

from collections.abc import AsyncIterator
from contextlib import asynccontextmanager

import pytest

from mirage.accessor.mcp import MCPAccessor
from mirage.core.mcp.config import MCPConfig
from mirage.core.mcp.fs.read import read
from mirage.types import PathSpec
from tests.fixtures.mcp_server import served_mcp


@asynccontextmanager
async def opened() -> AsyncIterator[MCPAccessor]:
    async with served_mcp(catalog=True) as fake:
        accessor = MCPAccessor(MCPConfig.model_validate(fake.bearer_config()))
        try:
            yield accessor
        finally:
            await accessor.close()


@pytest.mark.asyncio
async def test_a_path_reads_the_resource_its_uri_names():
    async with opened() as accessor:
        got = await read(
            accessor,
            PathSpec.from_str_path("/resources/items/catalog/apple.txt"),
        )
    assert got == b"apple!\n"


@pytest.mark.parametrize(
    "path, error",
    [
        ("/resources", IsADirectoryError),
        ("/resources/items/catalog/%61pple.txt", FileNotFoundError),
        ("/resources/items/nope.txt", FileNotFoundError),
    ],
)
@pytest.mark.asyncio
async def test_a_path_no_resource_answers_refuses(path, error):
    async with opened() as accessor:
        with pytest.raises(error):
            await read(accessor, PathSpec.from_str_path(path))


@pytest.mark.asyncio
async def test_a_failure_the_server_never_answered_is_not_a_missing_file():
    async with served_mcp(catalog=True) as fake:
        config = MCPConfig.model_validate(fake.bearer_config())
    accessor = MCPAccessor(config)
    try:
        with pytest.raises(ExceptionGroup):
            await read(
                accessor,
                PathSpec.from_str_path("/resources/items/catalog/apple.txt"),
            )
    finally:
        await accessor.close()
