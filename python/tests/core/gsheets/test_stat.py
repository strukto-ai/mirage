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

from mirage.types import ContentType
from tests.fixtures.google_editor import GSHEETS


@pytest.mark.asyncio
async def test_listed_file_stat(google_account):
    stamp = "2026-04-01T00:00:00.000Z"
    made = await GSHEETS.make(google_account, "My Sheet", stamp)
    await GSHEETS.answer_listing(google_account, **{made: {"size": "1000"}})
    mounted = GSHEETS.mounted(google_account)
    (target,) = await mounted.readdir("/owned")
    result = await mounted.stat(GSHEETS.spec(target))
    assert result.name == f"2026-04-01_My_Sheet__{made}.gsheet.json"
    assert result.content == ContentType.JSON
    assert result.modified == result.fingerprint == stamp
    assert result.extra["doc_id"] == made
    assert result.extra["doc_name"] == "My Sheet"
    assert result.size is None
    assert result.extra["source_size"] == 1000
