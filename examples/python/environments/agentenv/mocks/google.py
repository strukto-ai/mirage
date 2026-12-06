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

from contextlib import AbstractContextManager, nullcontext
from typing import Any
from urllib.parse import quote

import httpx
from mocks.mock import Mock
from mocks.service import Service
from services import MOCK_PORT, key

DOC = "application/vnd.google-apps.document"
SHEET = "application/vnd.google-apps.spreadsheet"
# What the tools answer of a file.
FILE = (
    "id,name,mimeType,description,size,webViewLink,createdTime,modifiedTime,"
    "ownedByMe,shared,owners(emailAddress,displayName),"
    "permissions(id,type,emailAddress,domain,role)"
)


def quoted(text: str) -> str:
    """A text as a Drive query spells it.

    Args:
        text (str): the text.
    """
    escaped = text.replace("\\", "\\\\").replace("'", "\\'")
    return f"'{escaped}'"


def cells(spreadsheet: str, span: str, verb: str = "") -> str:
    """The path of a range's values.

    Args:
        spreadsheet (str): the spreadsheet's ID.
        span (str): the range, in A1 notation.
        verb (str): what to do to it, such as ``:clear``.
    """
    at = f"/v4/spreadsheets/{spreadsheet}/values"
    return f"{at}/{quote(span, safe='')}{verb}"


class Google(Service):
    """A part of the company's Google Workspace. Drive, Docs and Sheets
    are one mock, which the ``gdrive`` env runs, and each loads its own
    tables of it."""

    def __init__(self, mock: Mock) -> None:
        super().__init__(mock)
        self.signed_in: set[str] = set()

    @classmethod
    def running(cls) -> AbstractContextManager[Mock]:
        """The mock the ``gdrive`` env runs."""
        return nullcontext(Mock(f"http://gdrive:{MOCK_PORT}"))

    async def load(self, data: dict) -> None:
        """Replace the company's data of this service.

        Args:
            data (dict): the data as the benchmark publishes it.
        """
        await self.mock.replace(self.fixture(data))

    async def request(
        self,
        method: str,
        path: str,
        headers: dict[str, str] | None = None,
        **sent: Any,
    ) -> httpx.Response:
        """One request of the mock, as the caller, who signs in first.

        Args:
            method (str): the HTTP method.
            path (str): the path.
            headers (dict[str, str] | None): headers besides the key's.
            **sent (Any): what the request carries, as httpx takes it.
        """
        user = self.user()
        if user not in self.signed_in:
            form = {"refresh_token": key(self.name, user)}
            answer = await self.mock.http.post("/token", data=form)
            answer.raise_for_status()
            self.signed_in.add(user)
        return await super().request(method, path, headers, **sent)

    async def file(self, file_id: str) -> dict:
        """A Drive file.

        Args:
            file_id (str): its ID.
        """
        path = f"/drive/v3/files/{file_id}"
        return await self.call("GET", path, params={"fields": FILE})

    async def files(
        self,
        clauses: list[str],
        size: int,
        token: str | None,
        order: str | None = None,
    ) -> dict:
        """A page of the Drive files that meet every clause.

        Args:
            clauses (list[str]): the clauses, as a Drive query spells them.
            size (int): the most files on the page.
            token (str | None): the page, as the one before it names it.
            order (str | None): their order; the last changed first when
                None.
        """
        params = {
            "fields": f"nextPageToken,files({FILE})",
            "orderBy": order or "modifiedTime desc",
            "pageSize": size,
            **({"q": " and ".join(clauses)} if clauses else {}),
            **({"pageToken": token} if token else {}),
        }
        page = await self.call("GET", "/drive/v3/files", params=params)
        following = page.get("nextPageToken")
        return {"files": page["files"], "nextPageToken": following}

    def entry(self, file: dict, id_name: str) -> dict:
        """A Drive file as the Docs and Sheets tools answer it.

        Args:
            file (dict): the file.
            id_name (str): what they call its ID.
        """
        return {
            id_name: file["id"],
            "title": file["name"],
            "owners": [owner["emailAddress"] for owner in file["owners"]],
            "createdTime": file["createdTime"],
            "modifiedTime": file["modifiedTime"],
            "driveFileId": file["id"],
        }
