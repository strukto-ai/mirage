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

import json

import pytest

from mirage.types import FileType
from tests.fixtures.google_account import FILES
from tests.fixtures.google_editor import EDITOR_CASES

pytestmark = [pytest.mark.asyncio, EDITOR_CASES]


async def test_root_lists_and_stats_the_corpora(editor, google_account):
    driver = editor.driver(google_account)
    root = editor.spec(editor.prefix)
    assert [row.name for row in await driver.readdir(root)] == [
        "owned",
        "shared",
    ]
    result = await driver.stat(root)
    assert result.name == "/"
    assert result.type == FileType.DIRECTORY


async def test_a_listed_corpus_is_listed_once(editor, google_account):
    made = await google_account.create("Report", editor.mime)
    mounted = editor.mounted(google_account)
    await google_account.run.record_requests()
    first = await mounted.readdir("/owned")
    (target,) = first
    assert await mounted.readdir("/owned") == first
    assert made in target
    assert len(await google_account.asked("GET", FILES)) == 1
    row = await mounted.stat(editor.spec(target))
    assert row.name == target.rsplit("/", 1)[-1]
    assert row.extra["doc_id"] == made
    with pytest.raises(FileNotFoundError):
        await mounted.stat("/owned/Nonexistent__x9.json")


async def test_direct_read_by_id(editor, google_account):
    made = await editor.make(
        google_account, "Report", "2026-04-01T00:00:00.000Z"
    )
    read = getattr(editor.driver(google_account), editor.read_op)
    path = editor.spec(
        f"{editor.prefix}/owned/2026-04-01_Report__{made}{editor.suffix}"
    )
    assert json.loads(await read(path))[editor.json_id] == made
    with pytest.raises(FileNotFoundError):
        await read(
            editor.spec(
                f"{editor.prefix}/owned/Nonexistent__doc9{editor.suffix}"
            )
        )
