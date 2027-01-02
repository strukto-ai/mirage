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

from mirage.io.constants import (
    ITEM_BYTES,
    KEY_BYTES,
    LIST_BYTES,
    MAX_BODY_BYTES,
    OBJECT_BYTES,
)
from mirage.io.errors import MemoryExhausted
from mirage.io.memory import (
    JsonMemory,
    MemoryBudget,
    body_limit,
    check_memory,
    memory_room,
    run_with_memory,
)
from mirage.types import JsonValue


def test_outside_a_workspace_nothing_is_capped():
    assert memory_room() is None
    check_memory(1 << 40)


@pytest.mark.asyncio
async def test_an_object_past_what_is_left_is_refused():
    stored = [4]
    budget = MemoryBudget(10, lambda: stored[0])

    async def hold() -> int | None:
        check_memory(6)
        with pytest.raises(MemoryExhausted, match="memory exhausted"):
            check_memory(7)
        stored[0] = 12
        return memory_room()

    assert await run_with_memory(budget, hold()) == 0
    assert memory_room() is None


@pytest.mark.asyncio
async def test_no_budget_caps_nothing():
    async def hold() -> None:
        check_memory(1 << 40)

    await run_with_memory(None, hold())


_MADE: dict[str, JsonValue] = {"a": [1, None], "b": "text"}
_SIZE = OBJECT_BYTES + 2 * KEY_BYTES + LIST_BYTES + 2 * ITEM_BYTES + 4


@pytest.mark.asyncio
async def test_json_fits_until_all_of_it_takes_more_than_is_left():
    async def make() -> list[bool]:
        memory = JsonMemory()
        return [memory.fits(_MADE, None), memory.fits("y"), memory.fits("z")]

    budget = MemoryBudget(_SIZE + 1, lambda: 0)
    assert await run_with_memory(budget, make()) == [True, True, False]


def test_json_is_not_counted_outside_a_workspace():
    memory = JsonMemory()
    assert memory.fits(_MADE)
    assert vars(memory) == vars(JsonMemory())


@pytest.mark.asyncio
async def test_body_limit_is_bound_even_without_a_memory_cap_and_restored():
    expected = 17

    async def inside():
        assert body_limit() == expected
        larger = 99

        async def nested():
            assert body_limit() == larger

        await run_with_memory(None, nested(), body=larger)
        assert body_limit() == expected

    assert body_limit() == MAX_BODY_BYTES
    await run_with_memory(None, inside(), body=17)
    assert body_limit() == MAX_BODY_BYTES
