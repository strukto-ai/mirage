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
from mirage.commands.cli.builtin.gws.sheets.write import write
from mirage.commands.config import Context
from mirage.core.google.config import GoogleConfig
from mirage.core.gsheets.api import SheetsClient
from mirage.io.stream import materialize

CONFIG = GoogleConfig(client_id="cid", refresh_token="rt")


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
async def test_write_and_append_take_csv_or_json_values(
    monkeypatch, flags, values
):
    calls = []

    async def fake(tm, spreadsheet, cell_range, rows):
        calls.append((spreadsheet, cell_range, rows))
        return {"updated": 1}

    monkeypatch.setitem(write.__globals__, "update_values", fake)
    monkeypatch.setitem(append.__globals__, "append_values", fake)
    accessor = google_api_accessor(CONFIG)
    out, _ = await write(
        accessor,
        [],
        [],
        Context(flags={"spreadsheet": "s1", "range": "B2", **flags}),
    )
    await append(
        accessor, [], [], Context(flags={"spreadsheet": "s1", **flags})
    )
    assert json.loads(await materialize(out)) == {"updated": 1}
    assert calls == [("s1", "B2", values), ("s1", "A1", values)]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("command", "operation", "bad_json"),
    [(append, "append_values", "not json"), (write, "update_values", "{oops")],
)
async def test_invalid_json_fails_before_the_request(
    monkeypatch, command, operation, bad_json
):
    send = AsyncMock()
    monkeypatch.setitem(command.__globals__, operation, send)
    flags = {"spreadsheet": "s1", "values": "ignored", "json_values": bad_json}
    with pytest.raises(ValueError, match="^Invalid JSON: "):
        await command(
            google_api_accessor(CONFIG), [], [], Context(flags=flags)
        )
    send.assert_not_called()


@pytest.mark.asyncio
async def test_write_needs_its_values():
    with pytest.raises(ValueError, match="--values or --json-values"):
        await write(
            google_api_accessor(CONFIG),
            [],
            [],
            Context(flags={"spreadsheet": "s1", "range": "A1"}),
        )


@pytest.mark.asyncio
async def test_docs_write_appends_to_the_named_tab(monkeypatch):
    calls = []

    async def fake(tm, document, text, tab):
        calls.append((document, text, tab))
        return {"documentId": document}

    monkeypatch.setitem(docs_write.__globals__, "append_text", fake)
    out, _ = await docs_write(
        google_api_accessor(CONFIG),
        [],
        [],
        Context(flags={"document": "d1", "text": "more", "tab": "t.2"}),
    )
    assert json.loads(await materialize(out)) == {"documentId": "d1"}
    assert calls == [("d1", "more", "t.2")]
