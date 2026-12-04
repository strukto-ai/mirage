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
from http import HTTPStatus
from urllib.parse import parse_qs

import pytest

from mirage.core.google.client import GoogleApiError
from mirage.observe.context import RecordingScope
from mirage.types import ContentType, FileType
from mirage.utils.clock import ManualClock
from tests.fixtures.google_account import FILE, FILES, UNTIL_CLEARED
from tests.fixtures.google_editor import EDITOR_CASES
from tests.fixtures.mounted import Mounted

pytestmark = [pytest.mark.asyncio, EDITOR_CASES]


async def _listed_queries(google_account) -> list[str]:
    """The query of each listing asked since recording started."""
    return [
        parse_qs(r["query"])["q"][0]
        for r in await google_account.asked("GET", FILES)
    ]


async def test_readdir_root(editor, google_account):
    await google_account.run.record_requests()
    result = await editor.mounted(google_account).readdir("/")
    assert result == [f"{editor.prefix}/owned", f"{editor.prefix}/shared"]
    assert await google_account.log() == []


async def test_readdir_owned(editor, google_account):
    made = await editor.make(
        google_account, "My Doc", "2026-04-01T00:00:00.000Z"
    )
    result = await editor.mounted(google_account).readdir("/owned")
    assert len(result) == 1
    assert made in result[0]


async def test_readdir_shared(editor, google_account):
    made = await editor.make(
        google_account, "Shared Doc", "2026-03-15T00:00:00.000Z"
    )
    await editor.answer_listing(
        google_account, **{made: {"owners": [{"me": False}]}}
    )
    result = await editor.mounted(google_account).readdir("/shared")
    assert len(result) == 1
    assert made in result[0]


async def test_readdir_file_path_raises(editor, google_account):
    with pytest.raises(FileNotFoundError):
        await editor.mounted(google_account).readdir(
            editor.spec(f"{editor.prefix}/owned/file{editor.suffix}")
        )


async def test_readdir_invalid_path_raises(editor, google_account):
    with pytest.raises(FileNotFoundError):
        await editor.mounted(google_account).readdir("/bogus")


async def test_readdir_owned_pushes_modified_range(editor, google_account):
    await google_account.run.record_requests()
    await editor.mounted(google_account).readdir(
        editor.spec(f"{editor.prefix}/owned/2026-05-*", "2026-05-*"),
    )
    (q,) = await _listed_queries(google_account)
    assert "modifiedTime >= '2026-05-01T00:00:00Z'" in q
    assert "modifiedTime < '2026-06-01T00:00:00Z'" in q


async def test_readdir_owned_filtered_does_not_cache(editor, google_account):
    await editor.make(google_account, "MayDoc", "2026-05-15T00:00:00.000Z")
    await editor.make(google_account, "JanDoc", "2026-01-15T00:00:00.000Z")
    mounted = editor.mounted(google_account)
    await google_account.run.record_requests()
    await mounted.readdir(
        editor.spec(f"{editor.prefix}/owned/2026-05-*", "2026-05-*")
    )
    result = await mounted.readdir("/owned")
    assert len(await _listed_queries(google_account)) == 2
    assert len(result) == 2


async def test_readdir_owned_glob_matches_a_whole_listing(
    editor, google_account
):
    may = await editor.make(
        google_account, "MayDoc", "2026-05-15T00:00:00.000Z"
    )
    await editor.make(google_account, "JanDoc", "2026-01-15T00:00:00.000Z")
    mounted = editor.mounted(google_account)
    await google_account.run.record_requests()
    await mounted.readdir("/owned")
    matched = await mounted.readdir(
        editor.spec(f"{editor.prefix}/owned/2026-05-*", "2026-05-*")
    )
    # The whole corpus is already listed, so the glob is matched against
    # it rather than asked of Drive again.
    assert len(await _listed_queries(google_account)) == 1
    assert len(matched) == 1 and may in matched[0]


async def test_readdir_owned_no_pattern_omits_range(editor, google_account):
    await google_account.run.record_requests()
    await editor.mounted(google_account).readdir("/owned")
    (q,) = await _listed_queries(google_account)
    assert "modifiedTime" not in q


async def test_readdir_owned_non_date_pattern_omits_range(
    editor, google_account
):
    await google_account.run.record_requests()
    await editor.mounted(google_account).readdir(
        editor.spec(f"{editor.prefix}/owned/*foo*", "*foo*")
    )
    (q,) = await _listed_queries(google_account)
    assert "modifiedTime" not in q


async def test_readdir_filtered_then_stat_succeeds(editor, google_account):
    made = await editor.make(
        google_account, "MayDoc", "2026-05-15T00:00:00.000Z"
    )
    await editor.answer_listing(
        google_account, **{made: {"owners": [{"me": False}]}}
    )
    mounted = editor.mounted(google_account)
    await google_account.run.record_requests()
    listed = await mounted.readdir(
        editor.spec(f"{editor.prefix}/shared/2026-05-*", "2026-05-*")
    )
    assert len(listed) == 1
    result = await mounted.stat(editor.spec(listed[0]))
    assert result.extra["doc_id"] == made
    # The filtered result is not the directory, but the rows it lists
    # are real, so the stat is answered from them.
    assert [name for name, _ in await google_account.log()] == ["list"]


async def test_readdir_owned_newest_first_across_cache(editor, google_account):
    """Drive answers newest first, as the listing asks it to."""
    old = await editor.make(
        google_account, "Oldest", "2026-01-01T00:00:00.000Z"
    )
    new = await editor.make(
        google_account, "Latest", "2026-05-03T00:00:00.000Z"
    )
    mid = await editor.make(
        google_account, "Middle", "2026-04-01T00:00:00.000Z"
    )
    mounted = editor.mounted(google_account)
    await google_account.run.record_requests()
    first = await mounted.readdir("/owned")
    second = await mounted.readdir("/owned")
    assert len(await _listed_queries(google_account)) == 1
    assert first == second
    assert new in first[0]
    assert mid in first[1]
    assert old in first[-1]


async def test_readdir_incomplete_search_is_not_cached_as_the_directory(
    editor, google_account
):
    """Drive reporting a corpus it skipped means the listing is short.

    Keeping it would pin the short listing until it expires, so a Shared
    Drive document stays invisible long after the cause clears: the next
    listing asks Drive again until one finishes.
    """
    await editor.make(google_account, "Doc", "2026-05-15T00:00:00.000Z")
    listing = await google_account.run.call(
        "GET",
        FILES,
        params={"q": f"mimeType = '{editor.mime}'", "fields": "*"},
    )
    await google_account.run.answer_next(
        "GET", FILES, 200, {**listing, "incompleteSearch": True}, times=2
    )
    mounted = editor.mounted(google_account)
    owned = editor.spec(f"{editor.prefix}/owned")
    await google_account.run.record_requests()
    listed = await mounted.readdir(owned)
    assert len(listed) == 1
    await mounted.readdir(owned)
    assert len(await _listed_queries(google_account)) == 2
    await mounted.readdir(owned)
    await mounted.readdir(owned)
    assert len(await _listed_queries(google_account)) == 3


@pytest.mark.parametrize("folder", ["", "owned", "shared"])
async def test_stat_corpus_directories(editor, google_account, folder):
    result = await editor.stat(
        editor.accessor(google_account),
        editor.spec(f"{editor.prefix}/{folder}"),
    )
    assert result.type == FileType.DIRECTORY
    assert result.name == (folder or "/")


async def test_stat_not_found(editor, google_account):
    await editor.make(google_account, "My Doc", "2026-04-01T00:00:00.000Z")
    with pytest.raises(FileNotFoundError):
        await editor.stat(
            editor.accessor(google_account),
            editor.spec(f"{editor.prefix}/owned/nonexistent{editor.suffix}"),
        )


async def test_stat_cache_miss_fetches_metadata_by_id(editor, google_account):
    made = await editor.make(
        google_account, "My Doc", "2026-04-01T00:00:00.000Z"
    )
    # A native file's source size, which the fake keeps none of.
    item = await google_account.item(made)
    await google_account.run.answer_next(
        "GET", FILE, 200, {**item, "size": "1234"}
    )
    target = f"{editor.prefix}/owned/2026-04-01_My_Doc__{made}{editor.suffix}"
    await google_account.run.record_requests()
    result = await editor.stat(
        editor.accessor(google_account), editor.spec(target)
    )
    assert result.content == ContentType.JSON
    assert result.extra["doc_id"] == made
    assert result.size is None
    assert result.extra["source_size"] == 1234
    assert await google_account.log() == [("get", made)]


async def test_read_of_a_listed_file(editor, google_account):
    made = await editor.make(
        google_account, "My Doc", "2026-04-01T00:00:00.000Z"
    )
    mounted = editor.mounted(google_account)
    (target,) = await mounted.readdir("/owned")
    parsed = json.loads(await mounted.read(editor.spec(target)))
    assert parsed[editor.json_id] == made


async def test_read_missing_file_raises_by_id(editor, google_account):
    await google_account.run.record_requests()
    path = editor.spec(f"{editor.prefix}/owned/Missing__xyz{editor.suffix}")
    with pytest.raises(FileNotFoundError):
        await editor.read(editor.accessor(google_account), path)
    assert [name for name, _ in await google_account.log()] == ["get"]


async def test_read_propagates_metadata_failure(editor, google_account):
    await google_account.refuse(
        "GET",
        FILE,
        HTTPStatus.SERVICE_UNAVAILABLE,
        "google unavailable",
        reason="backendError",
        times=UNTIL_CLEARED,
    )
    await google_account.run.record_requests()
    path = editor.spec(f"{editor.prefix}/owned/Missing__xyz{editor.suffix}")
    with pytest.raises(GoogleApiError, match="google unavailable"):
        await editor.read(editor.accessor(google_account, ManualClock()), path)
    assert {name for name, _ in await google_account.log()} == {"get"}


@pytest.mark.parametrize(
    ("stamp", "token"),
    [("2026-04-01T00:00:00.000Z", "2026-04-01T00:00:00.000Z"), ("", None)],
)
async def test_read_records_the_token_stat_reports(
    editor, google_account, stamp, token
):
    # read: fresh compares this record with stat's fingerprint, so both take
    # the file's modified stamp, and a file without one stamps nothing.
    made = await editor.make(
        google_account, "My Doc", "2026-04-01T00:00:00.000Z"
    )
    if not stamp:
        # A file Drive gives no modified time: its own item without one,
        # on the listing and on the lookup.
        await editor.answer_listing(
            google_account, **{made: {"modifiedTime": ""}}
        )
        item = await google_account.item(made)
        await google_account.run.answer_next(
            "GET", FILE, 200, {**item, "modifiedTime": ""}, times=2
        )
    accessor = editor.accessor(google_account)
    mounted = Mounted(editor.vfs, accessor, editor.prefix)
    scope = RecordingScope()
    try:
        (target,) = await mounted.readdir("/owned")
        data = await editor.read(accessor, editor.spec(target))
        info = await mounted.stat(editor.spec(target))
    finally:
        scope.close()

    assert [
        (r.op, r.path, r.source, r.bytes, r.fingerprint) for r in scope.records
    ] == [("read", target, editor.prefix[1:], len(data), token)]
    assert info.fingerprint == token
