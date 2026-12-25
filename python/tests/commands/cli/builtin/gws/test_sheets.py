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
from unittest.mock import AsyncMock

import pytest

from mirage.commands.cli.builtin.gws import google_api_accessor
from mirage.commands.cli.builtin.gws.docs.write import write as docs_write
from mirage.commands.cli.builtin.gws.sheets.append import append
from mirage.commands.cli.builtin.gws.sheets.read import read
from mirage.commands.config import Context
from mirage.core.google.config import GoogleConfig
from mirage.core.gsheets.api import SheetsClient
from mirage.io.types import materialize

CONFIG = GoogleConfig(client_id="cid", refresh_token="rt")


@pytest.mark.asyncio
async def test_helper_previews_describe_ranges_and_insertions(monkeypatch):
    request = AsyncMock()
    monkeypatch.setattr(SheetsClient, "read_values", request)
    monkeypatch.setitem(append.__globals__, "append_values", request)
    monkeypatch.setitem(docs_write.__globals__, "append_text", request)
    accessor = google_api_accessor(CONFIG)

    async def preview(leaf, **flags):
        ctx = Context(flags={"dry_run": True, **flags})
        out, io = await leaf(accessor, [], [], ctx)
        assert io.exit_code == 0
        result = json.loads(await materialize(out))
        assert result["dry_run"] is True
        return result

    cells = await preview(read, spreadsheet="s", range="A1:B2")
    assert cells["method"] == "GET"
    assert (
        cells["url"]
        == "https://sheets.googleapis.com/v4/spreadsheets/s/values/A1%3AB2"
    )
    assert cells["body"] is None
    row = await preview(append, spreadsheet="s", values="x,y")
    assert (
        row["url"]
        == "https://sheets.googleapis.com/v4/spreadsheets/s/values/A1:append"
    )
    assert row["query_params"] == [["valueInputOption", "USER_ENTERED"]]
    assert row["body"] == {"values": [["x", "y"]]}
    doc = await preview(docs_write, document="d", text="note")
    assert (
        doc["url"] == "https://docs.googleapis.com/v1/documents/d:batchUpdate"
    )
    assert doc["body"]["requests"][0]["insertText"] == {
        "endOfSegmentLocation": {"segmentId": ""},
        "text": "note",
    }
    request.assert_not_called()


@pytest.mark.asyncio
async def test_read_hands_back_the_values_as_the_api_answered(monkeypatch):
    accessor = google_api_accessor(CONFIG)

    async def fake_read(self, spreadsheet, cell_range):
        return f'{{"range":"{spreadsheet}!{cell_range}"}}'.encode()

    monkeypatch.setattr(SheetsClient, "read_values", fake_read)
    out, _ = await read(
        accessor,
        [],
        [],
        Context(flags={"spreadsheet": "s1", "range": "A1:B2"}),
    )
    assert await materialize(out) == b'{"range":"s1!A1:B2"}'


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "flags,values",
    [
        ({"values": "a,b,c"}, [["a", "b", "c"]]),
        ({"json_values": '[["x"],["y"]]'}, [["x"], ["y"]]),
        (
            {"values": "ignored", "json_values": "[[1,true,null]]"},
            [[1, True, None]],
        ),
    ],
    ids=["csv", "json", "json-first"],
)
async def test_append_takes_csv_or_json_values(monkeypatch, flags, values):
    calls = []

    async def fake(tm, spreadsheet, cell_range, rows):
        calls.append((spreadsheet, cell_range, rows))
        return {"updated": 1}

    monkeypatch.setitem(append.__globals__, "append_values", fake)
    accessor = google_api_accessor(CONFIG)
    out, _ = await append(
        accessor, [], [], Context(flags={"spreadsheet": "s1", **flags})
    )
    assert json.loads(await materialize(out)) == {"updated": 1}
    assert calls == [("s1", "A1", values)]


@pytest.mark.asyncio
@pytest.mark.parametrize("bad_json", ["not json", "{oops"])
async def test_invalid_json_fails_before_the_request(monkeypatch, bad_json):
    send = AsyncMock()
    monkeypatch.setitem(append.__globals__, "append_values", send)
    flags = {"spreadsheet": "s1", "values": "ignored", "json_values": bad_json}
    with pytest.raises(ValueError, match="^Invalid JSON: "):
        await append(google_api_accessor(CONFIG), [], [], Context(flags=flags))
    send.assert_not_called()


@pytest.mark.asyncio
async def test_append_needs_its_values():
    with pytest.raises(ValueError, match="--values or --json-values"):
        await append(
            google_api_accessor(CONFIG),
            [],
            [],
            Context(flags={"spreadsheet": "s1"}),
        )


@pytest.mark.asyncio
async def test_docs_write_appends_to_the_first_tab(monkeypatch):
    calls = []

    async def fake(tm, document, text, tab=None):
        calls.append((document, text, tab))
        return {"documentId": document}

    monkeypatch.setitem(docs_write.__globals__, "append_text", fake)
    out, _ = await docs_write(
        google_api_accessor(CONFIG),
        [],
        [],
        Context(flags={"document": "d1", "text": "more"}),
    )
    assert json.loads(await materialize(out)) == {"documentId": "d1"}
    assert calls == [("d1", "more", None)]
