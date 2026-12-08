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
from collections.abc import Iterator
from contextlib import AbstractContextManager, nullcontext
from typing import Any, ClassVar
from urllib.parse import quote

import httpx
from mocks import roster
from mocks.errors import Refused
from mocks.mock import Mock
from mocks.service import Service, wire_time
from services import MOCK_PORT, key

logger = logging.getLogger(__name__)

DOC = "application/vnd.google-apps.document"
SHEET = "application/vnd.google-apps.spreadsheet"
# What the tools answer of a file.
FILE = (
    "id,name,mimeType,description,size,webViewLink,iconLink,createdTime,"
    "modifiedTime,ownedByMe,shared,trashed,explicitlyTrashed,starred,parents,"
    "owners(emailAddress,displayName),"
    "permissions(id,type,emailAddress,domain,role)"
)
# The most files one page of Drive's API answers.
ALL_PAGE = 1000
# A page token as the benchmark's server writes it, before the count of
# files the pages before it held.
OFFSET = "offset:"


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

    # The table of the published data that lists the service's files.
    table: ClassVar[str]

    def __init__(self, mock: Mock) -> None:
        super().__init__(mock)
        self.signed_in: set[str] = set()

    @classmethod
    def running(cls) -> AbstractContextManager[Mock]:
        """The mock the ``gdrive`` env runs."""
        return nullcontext(Mock(f"http://gdrive:{MOCK_PORT}"))

    async def load(self, data: dict) -> None:
        """Replace the company's data of this service, and its accounts
        on the roster the benchmark's Google servers share.

        Args:
            data (dict): the data as the benchmark publishes it.
        """
        await self.mock.replace(self.fixture(data))
        await roster.record(self.name, self.accounts(data))

    @classmethod
    def accounts(cls, data: dict) -> Iterator[str]:
        """The addresses the benchmark's server of this service puts on
        the roster when it loads ``data``: who owns each of its files and
        who each is shared with.

        Args:
            data (dict): the data as the benchmark publishes it.
        """
        for file in data.get(cls.table, []):
            yield file["owner_email"]
            yield from file["shared_with_emails"] or []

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
            await self.sign_in(user)
        try:
            return await super().request(method, path, headers, **sent)
        except Refused as exc:
            if exc.status != 401:
                raise
            logger.debug("the mock refused %s's sign-in (%r)", user, exc)
        self.signed_in.discard(user)
        await self.sign_in(user)
        return await super().request(method, path, headers, **sent)

    async def sign_in(self, user: str) -> None:
        """Trade the user's refresh token for a sign-in, which a mock that
        restarted no longer honours.

        Args:
            user (str): who signs in.
        """
        form = {"refresh_token": key(self.name, user)}
        answer = await self.mock.http.post("/token", data=form)
        answer.raise_for_status()
        self.signed_in.add(user)

    async def ready(self) -> None:
        """Learn what answering a file needs, before the first answer."""

    def shown(self, file: dict) -> dict:
        """A file as this service's tools answer it: as Drive's API does,
        unless the service shapes it as the benchmark's server does.

        Args:
            file (dict): the file as Drive's API answers it.
        """
        return file

    def local(self, value: str | None) -> str | None:
        """A moment as the benchmark's Google servers write it.

        Args:
            value (str | None): the moment, in ISO 8601.
        """
        return wire_time(value, self.clock.timezone)

    async def file(self, file_id: str) -> dict:
        """A Drive file.

        Args:
            file_id (str): its ID.
        """
        path = f"/drive/v3/files/{file_id}"
        await self.ready()
        return self.shown(
            await self.call("GET", path, params={"fields": FILE})
        )

    async def files(
        self,
        clauses: list[str],
        size: int,
        token: str | None,
        order: str | None = None,
    ) -> dict:
        """A page of the Drive files that meet every clause, with how many
        meet them all, paged as the benchmark's server pages: the token
        names how many files came before.

        Args:
            clauses (list[str]): the clauses, as a Drive query spells them.
            size (int): the most files on the page.
            token (str | None): the page, as the one before it names it.
            order (str | None): their order; the last changed first when
                None.
        """
        return self.paged(await self.matching(clauses, order), size, token)

    async def matching(
        self, clauses: list[str], order: str | None = None
    ) -> list[dict]:
        """Every Drive file that meets every clause, as Drive's API answers
        them.

        Args:
            clauses (list[str]): the clauses, as a Drive query spells them.
            order (str | None): their order; the last changed first when
                None.
        """
        params = {
            "fields": f"nextPageToken,files({FILE})",
            "orderBy": order or "modifiedTime desc",
            "pageSize": ALL_PAGE,
            **({"q": " and ".join(clauses)} if clauses else {}),
        }
        await self.ready()
        found: list[dict] = []
        while True:
            page = await self.call("GET", "/drive/v3/files", params=params)
            found += page["files"]
            if not page.get("nextPageToken"):
                return found
            params["pageToken"] = page["nextPageToken"]

    def paged(self, found: list[dict], size: int, token: str | None) -> dict:
        """One page of files, with how many there are in all, paged as the
        benchmark's server pages: the token names how many came before.

        Args:
            found (list[dict]): every file, in order.
            size (int): the most files on the page.
            token (str | None): the page, as the one before it names it.
        """
        start = int(token.removeprefix(OFFSET)) if token else 0
        shown = found[start : start + size]
        end = start + len(shown)
        return {
            "files": [self.shown(f) for f in shown],
            "nextPageToken": f"{OFFSET}{end}" if end < len(found) else None,
            "totalCount": len(found),
        }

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
            "createdTime": self.local(file["createdTime"]),
            "modifiedTime": self.local(file["modifiedTime"]),
            "driveFileId": file["id"],
        }
