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

from contextlib import closing
from unittest.mock import call, patch

import pytest

from mirage.execution import buffered
from mirage.execution.sql import SqlExecutionStore
from mirage.vfs.sql.driver import SqliteDriver
from tests.fixtures.execution_store import line_of


@pytest.mark.asyncio
async def test_only_the_latest_update_per_id_is_serialized() -> None:
    with closing(SqliteDriver()) as driver:
        writer = SqlExecutionStore(driver)
        latest = line_of(1, 3)
        other = line_of(2)
        with patch.object(
            buffered, "line_to_fields", wraps=buffered.line_to_fields
        ) as serialize:
            writer.note(line_of(1))
            writer.note(other)
            writer.note(latest)
            await writer.close()
            assert serialize.call_count == 2
            serialize.assert_has_calls(
                [call(latest), call(other)], any_order=True
            )

        reader = SqlExecutionStore(driver)
        try:
            assert await reader.find_lines() == [latest, other]
        finally:
            await reader.close()
