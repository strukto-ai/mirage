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

import pytest_asyncio

from tests.fixtures.onenote_notebooks import OneNoteNotebooks


@pytest_asyncio.fixture
async def notebooks(onenote_origin: str) -> AsyncIterator[OneNoteNotebooks]:
    """An account on the fake, seeded with integ/fixtures/onenote/v1.json."""
    account = OneNoteNotebooks(onenote_origin)
    await account.reset()
    try:
        yield account
    finally:
        await account.run.close()
