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

from mirage.commands.builtin.aggregators import (
    concat_aggregate,
    header_aggregate,
    prefix_aggregate,
)


@pytest.mark.asyncio
async def test_concat_joins_bytes_in_order():
    out = await concat_aggregate([("/a", b"hello "), ("/b", b"world")])
    assert out == b"hello world"


@pytest.mark.asyncio
async def test_header_returns_bare_data_for_a_single_result():
    assert await header_aggregate([("/a", b"only\n")]) == b"only\n"


@pytest.mark.asyncio
async def test_header_separates_several_results_as_head_does():
    out = await header_aggregate([("/a", b"A\n"), ("/b", b"B\n")])
    assert out == b"==> /a <==\nA\n\n==> /b <==\nB\n"


@pytest.mark.asyncio
async def test_prefix_drops_the_name_for_a_single_file():
    out = await prefix_aggregate([("/a", b"alpha\nbeta\n")])
    assert out == b"alpha\nbeta\n"


@pytest.mark.asyncio
async def test_prefix_names_each_line_of_several_files_as_grep_does():
    out = await prefix_aggregate([("/a", b"alpha\n"), ("/b", b"beta\n")])
    assert out == b"/a:alpha\n/b:beta\n"


@pytest.mark.asyncio
async def test_prefix_skips_empty_data_and_answers_nothing_for_none():
    assert await prefix_aggregate([("/a", b""), ("/b", b"x\n")]) == b"/b:x\n"
    assert await prefix_aggregate([("/a", b""), ("/b", b"")]) == b""
