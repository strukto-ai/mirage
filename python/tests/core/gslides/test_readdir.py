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

from urllib.parse import parse_qs

import pytest

from tests.fixtures.google_account import FILES
from tests.fixtures.google_editor import GSLIDES


@pytest.mark.asyncio
async def test_listed_entries_use_the_gslides_mime_and_rendered_size(
    google_account,
):
    app = GSLIDES
    made = await app.make(google_account, "Report", "2026-04-01T00:00:00.000Z")
    await app.answer_listing(google_account, **{made: {"size": "1234"}})
    await google_account.run.record_requests()
    mounted = app.mounted(google_account)
    (target,) = await mounted.readdir("/owned")
    (request,) = await google_account.asked("GET", FILES)
    assert (
        "mimeType='application/vnd.google-apps.presentation'"
        in parse_qs(request["query"])["q"][0]
    )
    row = await mounted.stat(app.spec(target))
    assert row.size is None
    assert row.extra["source_size"] == 1234
