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

from mirage.context.serving import SERVING, callers_own, serving


def test_the_mark_ends_with_its_block():
    assert SERVING.get() is None
    with serving():
        assert SERVING.get() is True
        with serving(False):
            assert SERVING.get() is False
        assert SERVING.get() is True
    assert SERVING.get() is None


@pytest.mark.asyncio
async def test_an_iterator_the_caller_hands_over_runs_as_its_own():
    seen = []

    async def source():
        try:
            for item in (1, 2, 3):
                seen.append(SERVING.get())
                yield item
        finally:
            seen.append(SERVING.get())

    pulled = callers_own(source())
    with serving():
        assert [await anext(pulled), await anext(pulled)] == [1, 2]
        assert SERVING.get() is True
        await pulled.aclose()
    assert seen == [False, False, False]


@pytest.mark.asyncio
async def test_bytes_and_the_workspaces_own_iterator_pass_as_they_are():
    async def source():
        yield 1

    data = b"abc"
    assert callers_own(data) is data
    own = source()
    with serving():
        assert callers_own(own) is own
    await own.aclose()
