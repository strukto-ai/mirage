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

from unittest.mock import AsyncMock

import pytest

from mirage.core.posix.fs.read import line_count


@pytest.mark.asyncio
@pytest.mark.parametrize("out", [b"42\n", b"     42\n"])
async def test_line_count_is_what_wc_counts(out):
    run = AsyncMock(return_value=(0, out, b""))
    assert await line_count(run, "data/a b.txt") == 42
    run.assert_awaited_once_with("env LC_ALL=C wc -l < 'data/a b.txt'")


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "answer",
    [
        (1, b"", b"wc: 'standard input': Is a directory\n"),
        (1, b"", b"sh: data/x: No such file or directory\n"),
        (0, b"3\n", b"warning\n"),
        (0, b"3", b""),
        (0, b"3 x\n", b""),
        (143, b"3\n", b""),
    ],
)
async def test_anything_but_one_count_leaves_the_read(answer):
    assert await line_count(AsyncMock(return_value=answer), "x") is None
