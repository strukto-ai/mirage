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

from dataclasses import dataclass
from typing import Any, Protocol
from urllib.parse import quote

from mirage.core.google.client import TokenManager, google_get, sheets_base
from mirage.core.render.json import compact_json_bytes

GRID_DATA_PARAM = "true"
# The fields vfs/gsheets/prompt.py documents. Without a mask every cell
# also carries userEnteredFormat and effectiveFormat and every grid its
# row and column metadata, which outweigh the values many times over.
SPREADSHEET_FIELDS = (
    "spreadsheetId,spreadsheetUrl,properties,namedRanges,"
    "sheets(properties,data(startRow,startColumn,"
    "rowData(values(formattedValue,userEnteredValue,effectiveValue))))"
)


class SheetsApi(Protocol):
    """Every Sheets read a Google backend makes, as one object.

    A core op reaches Sheets only through its accessor's ``sheets``, so
    the backend runs against an in-memory Sheets wherever another
    implementation is served there.
    """

    async def read_spreadsheet(self, spreadsheet_id: str) -> bytes: ...

    async def list_tabs(
        self, spreadsheet_id: str
    ) -> list[tuple[int, str]]: ...

    async def read_tab(self, spreadsheet_id: str, title: str) -> bytes: ...

    async def read_values(self, spreadsheet_id: str, range_: str) -> bytes: ...


@dataclass(frozen=True, slots=True)
class SheetsClient:
    """The live ``SheetsApi``: one token manager, one wire call per
    method."""

    token_manager: TokenManager

    async def read_spreadsheet(self, spreadsheet_id: str) -> bytes:
        """Fetch spreadsheet JSON, cell values included and formats left out.

        The `fields` mask selects cell data and takes precedence over
        `includeGridData`. The native JSON keeps the structure the VFS
        prompt documents. Use `gws sheets spreadsheets get` for formatting.

        Args:
            spreadsheet_id (str): Google Sheets spreadsheet ID.

        Returns:
            bytes: JSON response as bytes.
        """
        base = sheets_base(self.token_manager)
        data = await google_get(
            self.token_manager,
            f"{base}/spreadsheets/{spreadsheet_id}",
            {"includeGridData": GRID_DATA_PARAM, "fields": SPREADSHEET_FIELDS},
        )
        return compact_json_bytes(data)

    async def read_values(self, spreadsheet_id: str, range_: str) -> bytes:
        """Read a ValueRange as JSON using the Sheets values API.

        Args:
            spreadsheet_id (str): Google Sheets spreadsheet ID.
            range_ (str): A1 notation range.

        Returns:
            bytes: JSON response as bytes.
        """
        return compact_json_bytes(await self._values(spreadsheet_id, range_))

    async def list_tabs(self, spreadsheet_id: str) -> list[tuple[int, str]]:
        base = sheets_base(self.token_manager)
        data = await google_get(
            self.token_manager,
            f"{base}/spreadsheets/{spreadsheet_id}",
            {"fields": "sheets(properties(sheetId,title,sheetType))"},
        )
        return [
            (props["sheetId"], props["title"])
            for sheet in data.get("sheets", [])
            if (props := sheet["properties"]).get("sheetType") != "OBJECT"
        ]

    async def read_tab(self, spreadsheet_id: str, title: str) -> bytes:
        quoted = "'" + title.replace("'", "''") + "'"
        data = await self._values(spreadsheet_id, quoted)
        return b"".join(
            compact_json_bytes(row) + b"\n" for row in data.get("values", [])
        )

    async def _values(
        self, spreadsheet_id: str, range_: str
    ) -> dict[str, Any]:
        base = sheets_base(self.token_manager)
        segment = quote(range_, safe="!:'")
        url = f"{base}/spreadsheets/{spreadsheet_id}/values/{segment}"
        return await google_get(self.token_manager, url)
