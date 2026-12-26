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

from mirage.commands.cli.builtin.gws import google_api_client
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
    client = google_api_client(CONFIG)

    async def preview(leaf, **flags):
        ctx = Context(flags={"dry_run": True, **flags})
        out, io = await leaf(client, [], [], ctx)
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
async def test_read_prints_json_even_with_a_table_format(monkeypatch):
    client = google_api_client(CONFIG)

    async def fake_read(self, spreadsheet, cell_range):
        return f'{{"range":"{spreadsheet}!{cell_range}"}}'.encode()

    monkeypatch.setattr(SheetsClient, "read_values", fake_read)
    out, _ = await read(
        client,
        [],
        [],
        Context(
            flags={"spreadsheet": "s1", "range": "A1:B2", "format": "table"}
        ),
    )
    assert await materialize(out) == b'{\n  "range": "s1!A1:B2"\n}\n'


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "flags,values",
    [
        ({"values": "a,b,c"}, [["a", "b", "c"]]),
        ({"values": ""}, [[""]]),
        ({}, []),
        ({"json_values": "[]"}, []),
        ({"json_values": '["a","b"]'}, [["a", "b"]]),
        ({"json_values": '[["x"],["y"]]'}, [["x"], ["y"]]),
        (
            {"values": "ignored", "json_values": '[["1","true",""]]'},
            [["1", "true", ""]],
        ),
    ],
    ids=[
        "csv",
        "empty-cell",
        "absent",
        "empty-list",
        "row",
        "rows",
        "json-first",
    ],
)
async def test_append_takes_csv_or_json_values(monkeypatch, flags, values):
    calls = []

    async def fake(tm, spreadsheet, cell_range, rows):
        calls.append((spreadsheet, cell_range, rows))
        return {"updated": 1}

    monkeypatch.setitem(append.__globals__, "append_values", fake)
    client = google_api_client(CONFIG)
    out, io = await append(
        client, [], [], Context(flags={"spreadsheet": "s1", **flags})
    )
    assert await materialize(out) == b'{\n  "updated": 1\n}\n'
    assert not await io.stderr_str()
    assert calls == [("s1", "A1", values)]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "bad_json", ["not json", "", "{}", "[[1,true,null]]", '["a",["b"]]']
)
async def test_invalid_rows_warn_and_send_an_empty_list(monkeypatch, bad_json):
    send = AsyncMock(return_value={})
    monkeypatch.setitem(append.__globals__, "append_values", send)
    flags = {"spreadsheet": "s1", "values": "ignored", "json_values": bad_json}
    client = google_api_client(CONFIG)
    _, io = await append(client, [], [], Context(flags=flags))
    assert io.exit_code == 0
    assert await io.stderr_str() == (
        "Warning: --json-values is not valid JSON; "
        "expected an array or array-of-arrays\n"
    )
    send.assert_awaited_once_with(client.token_manager, "s1", "A1", [])


@pytest.mark.asyncio
async def test_docs_write_appends_to_the_first_tab(monkeypatch):
    calls = []

    async def fake(tm, document, text, tab=None):
        calls.append((document, text, tab))
        return {"documentId": document}

    monkeypatch.setitem(docs_write.__globals__, "append_text", fake)
    out, _ = await docs_write(
        google_api_client(CONFIG),
        [],
        [],
        Context(flags={"document": "d1", "text": "more", "format": "csv"}),
    )
    assert await materialize(out) == b'{\n  "documentId": "d1"\n}\n'
    assert calls == [("d1", "more", None)]
