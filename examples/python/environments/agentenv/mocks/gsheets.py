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

import logging

import httpx
from agentenv_protocol import environment_card, tool
from mocks.google import SHEET, Google, cells, quoted

logger = logging.getLogger(__name__)


@environment_card(name="gsheets")
class GSheets(Google):
    """The company's Google Sheets."""

    name = "gsheets"
    table = "sheets_spreadsheets"

    @staticmethod
    def fixture(data: dict) -> dict:
        """The spreadsheets' tabs and cells, each under its Drive file's
        ID.

        Args:
            data (dict): the data as the benchmark publishes it.
        """
        books = data.get("sheets_spreadsheets", [])
        tabs = [
            (book["drive_file_id"], tab)
            for book in books
            for tab in sorted(book["sheets"], key=lambda tab: tab["index"])
        ]
        return {
            "spreadsheets": [
                {
                    "id": book["drive_file_id"],
                    "title": book["title"],
                    "nextSheetId": 1
                    + max(tab["sheet_id"] for tab in book["sheets"]),
                }
                for book in books
            ],
            "sheetTabs": [
                {
                    "spreadsheetId": book_id,
                    "sheetId": tab["sheet_id"],
                    "title": tab["title"],
                    "rows": tab["row_count"],
                    "cols": tab["column_count"],
                }
                for book_id, tab in tabs
            ],
            "sheetCells": [
                {
                    "spreadsheetId": book_id,
                    "sheetId": tab["sheet_id"],
                    "row": row,
                    "col": col,
                    "text": str(value),
                }
                for book_id, tab in tabs
                for row, line in enumerate(tab["grid"])
                for col, value in enumerate(line)
                if value not in (None, "")
            ],
        }

    @tool()
    async def gsheets_search_spreadsheets(
        self,
        query: str = "",
        pageSize: int = 25,
        pageToken: str | None = None,
    ) -> dict:
        """Find spreadsheets by the words of their title, the last changed
        first."""
        clauses = [f"mimeType = {quoted(SHEET)}", "trashed = false"]
        if query:
            clauses.append(f"name contains {quoted(query)}")
        page = await self.files(clauses, pageSize, pageToken)
        found = [self.entry(file, "spreadsheetId") for file in page["files"]]
        return {
            "spreadsheets": found,
            "totalResults": page["totalCount"],
            "nextPageToken": page["nextPageToken"],
        }

    @tool()
    async def gsheets_get_spreadsheet(
        self,
        spreadsheetId: str,
        includeGridData: bool = False,
        ranges: list[str] | None = None,
    ) -> dict:
        """Read a spreadsheet's tabs, and their cells if includeGridData."""
        params = {
            "includeGridData": str(includeGridData).lower(),
            "ranges": ranges or [],
        }
        path = f"/v4/spreadsheets/{spreadsheetId}"
        book = await self.call("GET", path, params=params)
        entry = self.entry(await self.file(spreadsheetId), "spreadsheetId")
        tabs = []
        for sheet in book.get("sheets", []):
            held = sheet.get("properties", {})
            grid = held.get("gridProperties", {})
            shown = {
                "sheetId": held.get("sheetId"),
                "title": held.get("title"),
                "index": held.get("index"),
                "sheetType": held.get("sheetType", "GRID"),
                "gridProperties": {
                    "rowCount": grid.get("rowCount"),
                    "columnCount": grid.get("columnCount"),
                },
            }
            tab = {"properties": shown}
            if "data" in sheet:
                tab["data"] = sheet["data"]
            tabs.append(tab)
        return {
            "spreadsheetId": spreadsheetId,
            "title": entry["title"],
            "properties": {"title": book.get("properties", {}).get("title")},
            "owners": entry["owners"],
            "sheets": tabs,
            "spreadsheetUrl": book.get("spreadsheetUrl"),
            "driveFileId": spreadsheetId,
            "createdTime": entry["createdTime"],
            "modifiedTime": entry["modifiedTime"],
        }

    @tool()
    async def gsheets_values_get(
        self,
        spreadsheetId: str,
        range: str,
        majorDimension: str = "ROWS",
        valueRenderOption: str = "FORMATTED_VALUE",
    ) -> dict:
        """Read a range, in A1 notation."""
        params = {
            "majorDimension": majorDimension,
            "valueRenderOption": valueRenderOption,
        }
        path = cells(spreadsheetId, range)
        return await self.call("GET", path, params=params)

    @tool()
    async def gsheets_values_batch_get(
        self,
        spreadsheetId: str,
        ranges: list[str],
        majorDimension: str = "ROWS",
        valueRenderOption: str = "FORMATTED_VALUE",
    ) -> dict:
        """Read several ranges."""
        params = {
            "ranges": ranges,
            "majorDimension": majorDimension,
            "valueRenderOption": valueRenderOption,
        }
        path = f"/v4/spreadsheets/{spreadsheetId}/values:batchGet"
        return await self.call("GET", path, params=params)

    @tool()
    async def gsheets_values_update(
        self,
        spreadsheetId: str,
        range: str,
        values: list[list],
        valueInputOption: str = "USER_ENTERED",
    ) -> dict:
        """Write rows of values from a range's first cell on."""
        written = await self.call(
            "PUT",
            cells(spreadsheetId, range),
            {"values": values},
            {"valueInputOption": valueInputOption},
        )
        file = await self.file(spreadsheetId)
        return {
            "spreadsheetId": spreadsheetId,
            "driveFileId": spreadsheetId,
            "updatedRange": written.get("updatedRange"),
            "updatedRows": written.get("updatedRows"),
            "updatedColumns": written.get("updatedColumns"),
            "updatedCells": written.get("updatedCells"),
            "modifiedTime": self.local(file.get("modifiedTime")),
        }

    @tool()
    async def gsheets_values_append(
        self,
        spreadsheetId: str,
        range: str,
        values: list[list],
        valueInputOption: str = "USER_ENTERED",
        insertDataOption: str = "OVERWRITE",
    ) -> dict:
        """Add rows after the table a range is in."""
        book = await self.call("GET", f"/v4/spreadsheets/{spreadsheetId}")
        added = await self.call(
            "POST",
            cells(spreadsheetId, range, ":append"),
            {"values": values},
            {
                "valueInputOption": valueInputOption,
                "insertDataOption": insertDataOption,
            },
        )
        title = (
            str(added.get("tableRange") or range).split("!", 1)[0].strip("'")
        )
        tabs = [s.get("properties", {}) for s in book.get("sheets", [])]
        tab = next(
            (t for t in tabs if t.get("title") == title),
            tabs[0] if tabs else {},
        )
        try:
            modified = (await self.file(spreadsheetId)).get("modifiedTime")
        except (ValueError, httpx.HTTPError) as exc:
            logger.debug("the append landed; its time did not read (%s)", exc)
            modified = None
        return {
            "spreadsheetId": spreadsheetId,
            "driveFileId": spreadsheetId,
            "sheetId": tab.get("sheetId"),
            "sheetTitle": tab.get("title"),
            "updates": added.get("updates"),
            "modifiedTime": self.local(modified),
            "tableRange": added.get("tableRange"),
        }

    @tool()
    async def gsheets_values_clear(
        self, spreadsheetId: str, range: str
    ) -> dict:
        """Empty a range's cells."""
        path = cells(spreadsheetId, range, ":clear")
        return await self.call("POST", path, {})

    @tool()
    async def gsheets_values_batch_clear(
        self, spreadsheetId: str, ranges: list[str]
    ) -> dict:
        """Empty the cells of several ranges."""
        path = f"/v4/spreadsheets/{spreadsheetId}/values:batchClear"
        return await self.call("POST", path, {"ranges": ranges})

    @tool()
    async def gsheets_create_spreadsheet(
        self, title: str, initialSheetTitle: str = "Sheet1"
    ) -> dict:
        """Create a spreadsheet with one tab."""
        tab = {"properties": {"title": initialSheetTitle}}
        body = {"properties": {"title": title}, "sheets": [tab]}
        return await self.call("POST", "/v4/spreadsheets", body)

    @tool()
    async def gsheets_batch_update(
        self, spreadsheetId: str, requests: list[dict]
    ) -> dict:
        """Change a spreadsheet by the Sheets API's own requests, in
        order: all of them, or none when one is invalid."""
        path = f"/v4/spreadsheets/{spreadsheetId}:batchUpdate"
        return await self.call("POST", path, {"requests": requests})
