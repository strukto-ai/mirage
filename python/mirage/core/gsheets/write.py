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

from typing import Any

from mirage.core.google.client import (
    TokenManager,
    google_request,
    sheets_base,
)
from mirage.types import JsonValue


async def append_values(
    token_manager: TokenManager,
    spreadsheet_id: str,
    range_: str,
    values: JsonValue,
) -> dict[str, Any]:
    """Append cell values via Values API (POST :append).

    Args:
        token_manager (TokenManager): manages OAuth2 tokens.
        spreadsheet_id (str): Google Sheets spreadsheet ID.
        range_ (str): A1 notation range.
        values (JsonValue): cell rows for the Sheets Values API.

    Returns:
        dict: API response.
    """
    base = f"{sheets_base(token_manager)}/spreadsheets/{spreadsheet_id}"
    url = f"{base}/values/{range_}:append?valueInputOption=USER_ENTERED"
    data: dict[str, Any] = await google_request(
        token_manager,
        "POST",
        url,
        json_body={"values": values},
    )
    return data


async def update_values(
    token_manager: TokenManager,
    spreadsheet_id: str,
    range_: str,
    values: JsonValue,
) -> dict[str, Any]:
    """Overwrite cell values via Values API (PUT).

    Args:
        token_manager (TokenManager): manages OAuth2 tokens.
        spreadsheet_id (str): Google Sheets spreadsheet ID.
        range_ (str): A1 notation range.
        values (JsonValue): cell rows for the Sheets Values API.

    Returns:
        dict: API response.
    """
    base = f"{sheets_base(token_manager)}/spreadsheets/{spreadsheet_id}"
    url = f"{base}/values/{range_}?valueInputOption=USER_ENTERED"
    data: dict[str, Any] = await google_request(
        token_manager,
        "PUT",
        url,
        json_body={"values": values},
    )
    return data
