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
import pytest_asyncio

from mirage.vfs.registry import build_vfs
from tests.fixtures.google_account import TOKEN
from tests.fixtures.google_editor import EDITOR_CASES

pytestmark = [pytest.mark.asyncio, EDITOR_CASES]


@pytest_asyncio.fixture
async def editor_vfs(editor, google_account):
    vfs = build_vfs(
        editor.prefix.removeprefix("/"),
        {"access_token": TOKEN, "api_base": google_account.run.url},
    )
    try:
        yield vfs
    finally:
        await vfs.close()


async def test_registered_mount_redacts_snapshot_credentials(
    editor, editor_vfs, google_account
):
    state = editor_vfs.get_state()
    assert state["type"] == editor.prefix.removeprefix("/")
    assert state["config"]["api_base"] == google_account.run.url
    assert state["config"]["access_token"] == "<REDACTED>"


async def test_registered_mount_searches_whole_words_under_a_walk_limit(
    editor, editor_vfs, google_account
):
    owned = editor.spec(f"{editor.prefix}/owned")
    file_id = await editor.make(
        google_account, "wombat", "2026-04-01T00:00:00.000Z"
    )
    await google_account.run.record_requests()
    search = editor_vfs.files_containing
    assert (
        await search(owned, "wombat", whole_word=False, ignore_case=False)
        is None
    )
    editor_vfs.walk_limit = -1
    assert (
        await search(owned, "wombat", whole_word=True, ignore_case=False)
        is None
    )
    assert await google_account.log() == []
    editor_vfs.walk_limit = 1
    found = await search(owned, "wombat", whole_word=True, ignore_case=False)
    assert [p.virtual for p in found] == [
        f"{editor.prefix}/owned/2026-04-01_wombat__{file_id}{editor.suffix}"
    ]


async def test_registered_mount_renames_and_removes_the_listed_file(
    editor, editor_vfs, google_account
):
    file_id = await editor.make(
        google_account, "Draft", "2026-04-01T00:00:00.000Z"
    )
    src = editor.spec(
        f"{editor.prefix}/owned/2026-04-01_Draft__{file_id}{editor.suffix}"
    )
    dst = editor.spec(
        f"{editor.prefix}/owned/2026-04-01_Final__{file_id}{editor.suffix}"
    )
    with pytest.raises(FileNotFoundError):
        await editor_vfs.rename(src, dst)
    with pytest.raises(FileNotFoundError):
        await editor_vfs.unlink(src)
    listed = await editor_vfs.readdir(editor.spec(f"{editor.prefix}/owned"))
    (entry,) = listed.entries
    await editor_vfs.rename(src, dst, entry=entry)
    assert (await google_account.item(file_id))["name"] == "Final"
    await editor_vfs.unlink(dst, entry=await editor_vfs.stat(dst))
    with pytest.raises(FileNotFoundError):
        await editor_vfs.stat(dst)
