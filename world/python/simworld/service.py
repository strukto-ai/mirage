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

import uuid
from collections.abc import Mapping
from dataclasses import dataclass
from typing import Any

from simworld.run import Account, Run


@dataclass(frozen=True)
class State:
    """Tables for one service account. Reads always return a list."""

    _raw: Account

    async def get(
        self, table: str, where: Mapping[str, Any] | None = None
    ) -> list[dict[str, Any]]:
        """Return rows whose columns match the filter, in table order."""
        return await self._raw.rows(table, where)

    async def insert(
        self, table: str, rows: Mapping[str, Any] | list[dict[str, Any]]
    ) -> None:
        """Append one row or a list of rows."""
        await self._raw.add_rows(
            {table: rows if isinstance(rows, list) else [dict(rows)]}
        )

    async def update(
        self, table: str, *, where: Mapping[str, Any], values: dict[str, Any]
    ) -> int:
        """Set fields on matching rows and return the count changed."""
        return await self._raw.change_rows(table, where, values)

    async def delete(
        self, table: str, *, where: Mapping[str, Any] | None = None
    ) -> int:
        """Delete matching rows, or all rows when unfiltered, and return the count."""
        return await self._raw.remove_rows(table, where)


@dataclass(frozen=True)
class ResponseHandle:
    """One response rule in the account where it was registered."""

    _raw: Account
    id: str

    async def remove(self) -> bool:
        """Cancel remaining uses. Return False if none are pending."""
        result = await self._raw.call("DELETE", f"/_world/faults/{self.id}")
        return bool(result["removed"])


class Service:
    """One account's state and responses in a running world."""

    def __init__(self, run: Run, account: str | None) -> None:
        self.raw = run.account(account)
        self.url = run.url
        self.origin = run.origin
        self.account = self.raw.selected
        self.state = State(self.raw)

    async def response(
        self,
        method: str,
        route: str,
        *,
        status: int | None,
        body: Any = None,
        times: int = 1,
        path: str | None = None,
        query: str | None = None,
        delay_ms: int = 0,
        headers: dict[str, str] | None = None,
    ) -> ResponseHandle:
        """Override the next matching agent requests before they change state.

        Args:
            method (str): the HTTP method.
            route (str): the declared route, including any parameter names.
            status (int | None): HTTP status, or None to disconnect.
            body (Any): JSON data or raw bytes.
            times (int): number of matches, one by default.
            path (str | None): restrict matches to an exact path.
            query (str | None): exact query string without a question mark.
            delay_ms (int): time before the response or disconnect.
            headers (dict[str, str] | None): response headers.
        """
        handle = ResponseHandle(self.raw, uuid.uuid4().hex)
        await self.raw.answer_next(
            method,
            route,
            status,
            body=body,
            times=times,
            path=path,
            query=query,
            delay_ms=delay_ms,
            headers=headers,
            response_id=handle.id,
        )
        return handle

    async def clear_responses(self) -> None:
        """Remove all response rules for this account, keeping its data."""
        await self.raw.clear_answers()
