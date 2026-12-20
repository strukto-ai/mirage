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

from mirage.core.gdocs.fs.read import read
from tests.fixtures.google_editor import GDOCS


@pytest.mark.asyncio
async def test_unlisted_document_reads_metadata_then_content(google_account):
    made = await GDOCS.make(
        google_account, "Notes", "2026-04-01T00:00:00.000Z"
    )
    path = GDOCS.spec(f"/gdocs/owned/2026-04-01_Notes__{made}.gdoc.json")
    await google_account.run.record_requests()
    result = await read(GDOCS.accessor(google_account), path)
    assert made.encode() in result
    assert [name for name, _ in await google_account.log()] == [
        "get",
        "GET /v1/documents/:id",
    ]
