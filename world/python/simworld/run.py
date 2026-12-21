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

import asyncio
import inspect
import json
import uuid
from collections.abc import Awaitable, Callable, Mapping
from contextlib import AbstractAsyncContextManager
from dataclasses import dataclass, field
from typing import Any
from urllib.parse import parse_qsl

import aiohttp

from simworld.constants import (
    SETUP_HEADER,
    TENANT_HEADER,
    TENANT_QUERY,
    TENANT_RE,
)
from simworld.world import ServiceData, document_of


def run_token(run: str, tenant: str) -> str:
    """The bearer token that reaches ``tenant`` in ``run`` on a sim
    started with ``RUN_TOKENS`` as its token pattern, for a client whose
    config takes a bare origin and so cannot carry a run's path.

    Args:
        run (str): the run's name.
        tenant (str): the tenant in it.
    """
    return f"run:{run}:{tenant}"


def _query(where: Mapping[str, Any] | None) -> list[tuple[str, str]] | None:
    """The query that keeps a rows call to the rows ``where`` matches,
    or None when a column may equal none of an empty list, which no row
    does.

    Args:
        where (Mapping[str, Any] | None): each column and the value it
            equals, or a list of values it may equal.
    """
    asked: list[tuple[str, str]] = []
    for column, value in (where or {}).items():
        values = value if isinstance(value, (list, tuple)) else [value]
        if not values:
            return None
        for one in values:
            text = str(one).lower() if isinstance(one, bool) else str(one)
            asked.append((column, text))
    return asked


def seeded_tenants(snapshot: dict[str, Any]) -> list[str]:
    """Return the tenants whose worlds a snapshot restores.

    Args:
        snapshot (dict[str, Any]): a run snapshot.
    """
    return sorted(
        name
        for name, tenant in snapshot["tenants"].items()
        if tenant["seeded"]
    )


@dataclass
class _RunState:
    http: aiohttp.ClientSession
    changes: list[asyncio.Task[None]] = field(default_factory=list)
    failed: list[BaseException] = field(default_factory=list)


class Account:
    """One account's controls. The run owns the connection and holds."""

    def __init__(
        self, url: str, state: _RunState, tenant: str | None = None
    ) -> None:
        self.url = url
        self._state = state
        self.changes = state.changes
        self.failed = state.failed
        self.selected = tenant
        self._seeded: list[str] = []

    def _request(
        self, method: str, path: str, **request: Any
    ) -> AbstractAsyncContextManager[aiohttp.ClientResponse]:
        infer = (
            self._seeded
            and path.startswith("/_world/")
            and not path.startswith(("/_world/runs/", "/_world/health"))
        )
        if self.selected is not None or infer:
            headers = self._state.http.headers.copy()
            if request.get("headers"):
                headers.update(request["headers"])
            params = request.get("params") or ()
            if isinstance(params, str):
                params = parse_qsl(params)
            if self.selected is not None:
                headers[TENANT_HEADER] = self.selected
            elif (
                TENANT_HEADER not in headers
                and "Authorization" not in headers
                and TENANT_QUERY not in dict(parse_qsl(path.partition("?")[2]))
                and TENANT_QUERY not in dict(params)
            ):
                if len(self._seeded) > 1:
                    raise ValueError(
                        "multiple accounts, pass account= to world.service()"
                    )
                headers[TENANT_HEADER] = self._seeded[0]
            request["headers"] = headers
        return self._state.http.request(method, self.url + path, **request)

    async def call(self, method: str, path: str, **request: Any) -> Any:
        """One request to the sim, answered as JSON; None for no body.

        Args:
            method (str): the HTTP method.
            path (str): the path under the run.
            **request (Any): what ``aiohttp`` takes for the request.
        """
        async with self._request(method, path, **request) as resp:
            text = await resp.text()
            assert resp.status < 300, text
            return json.loads(text) if text else None

    async def read(
        self, path: str, method: str = "GET", **request: Any
    ) -> bytes:
        """One request to the sim, answered as bytes, redirects followed.

        Args:
            path (str): the path under the run.
            method (str): the HTTP method.
            **request (Any): what ``aiohttp`` takes for the request.
        """
        async with self._request(method, path, **request) as resp:
            body = await resp.read()
            assert resp.status < 300, body
            return body

    async def record_requests(self, *headers: str) -> None:
        """Start listing the tenant's requests, emptying an earlier list.

        Args:
            *headers (str): the headers to keep from each request.
        """
        await self.call(
            "POST", "/_world/requests", json={"headers": list(headers)}
        )

    async def request_report(self) -> dict[str, Any]:
        """Full accounting report for requests made since recording started."""
        report: dict[str, Any] = await self.call("GET", "/_world/requests")
        return report

    async def stop_requests(self) -> dict[str, Any]:
        """Stop recording, clear the buffer, and return the current report."""
        report: dict[str, Any] = await self.call("DELETE", "/_world/requests")
        return report

    async def set_profile(self, profile: Mapping[str, Any]) -> dict[str, Any]:
        """Replace the tenant's pass-through delivery profile.

        Args:
            profile (Mapping[str, Any]): default and/or per-route delivery
                rules.
        """
        done = await self.call("POST", "/_world/profile", json=dict(profile))
        saved: dict[str, Any] = done["profile"]
        return saved

    async def profile(self) -> dict[str, Any] | None:
        """The tenant's active pass-through delivery profile, or None."""
        done = await self.call("GET", "/_world/profile")
        active: dict[str, Any] | None = done["profile"]
        return active

    async def clear_profile(self) -> dict[str, Any] | None:
        """Clear the tenant's delivery profile and return the previous one."""
        done = await self.call("DELETE", "/_world/profile")
        previous: dict[str, Any] | None = done["profile"]
        return previous

    async def requests(self) -> list[str]:
        """The requests made since recording started, as ``METHOD path``
        and then ``name=value`` for each kept header a request carried."""
        listed = await self.call("GET", "/_world/requests")
        return [
            " ".join(
                [
                    r["method"],
                    r["path"],
                    *(f"{k}={v}" for k, v in r["headers"].items()),
                ]
            )
            for r in listed["requests"]
        ]

    async def params(self, method: str, route: str) -> list[dict[str, str]]:
        """The query of each listed request to ``route``, in order.

        Args:
            method (str): the HTTP method.
            route (str): the route as the sim declares it.
        """
        listed = await self.call("GET", "/_world/requests")
        return [
            dict(parse_qsl(r["query"], keep_blank_values=True))
            for r in listed["requests"]
            if r["method"] == method and r["route"] == route
        ]

    async def headers(self, method: str, route: str) -> list[dict[str, str]]:
        """The kept headers of each listed request to ``route``, in order.

        Args:
            method (str): the HTTP method.
            route (str): the route as the sim declares it.
        """
        listed = await self.call("GET", "/_world/requests")
        return [
            r["headers"]
            for r in listed["requests"]
            if r["method"] == method and r["route"] == route
        ]

    async def bodies(self, method: str, route: str) -> list[Any]:
        """The JSON body of each listed request to ``route``, in order.

        Args:
            method (str): the HTTP method.
            route (str): the route as the sim declares it.
        """
        listed = await self.call("GET", "/_world/requests")
        return [
            r["body"]
            for r in listed["requests"]
            if r["method"] == method and r["route"] == route
        ]

    async def answer_next(
        self,
        method: str,
        route: str,
        status: int | None,
        body: Any = None,
        times: int = 1,
        path: str | None = None,
        query: str | None = None,
        delay_ms: int = 0,
        headers: dict[str, str] | None = None,
        *,
        response_id: str | None = None,
    ) -> None:
        """Answer the next ``times`` requests to ``route`` with ``status``.

        Args:
            method (str): the HTTP method.
            route (str): the route as the sim declares it.
            status (int | None): the status to answer; None closes the
                connection instead, after ``delay_ms``.
            body (Any): the JSON body to answer, bytes to send as written;
                the engine's own if None.
            times (int): how many requests it answers.
            path (str | None): the one request path it answers; any the
                route serves if None.
            query (str | None): the one query string it answers, ``""``
                for none; any if None.
            delay_ms (int): how long each request waits before it is
                answered.
            headers (dict[str, str] | None): headers the answer carries.
            response_id (str | None): optional id for selective removal.
        """
        plan: dict[str, Any] = {
            "method": method,
            "route": route,
            "times": times,
            "delay_ms": delay_ms,
        }
        if response_id is not None:
            plan["id"] = response_id
        if status is not None:
            plan["status"] = status
        if headers is not None:
            plan["headers"] = headers
        if path is not None:
            plan["path"] = path
        if query is not None:
            plan["query"] = query
        if isinstance(body, bytes):
            plan["text"] = body.decode()
        elif body is not None:
            plan["body"] = body
        await self.call("POST", "/_world/faults", json={"plans": [plan]})

    async def clear_answers(self) -> None:
        """Disarm every answer :meth:`answer_next` armed."""
        await self.call("DELETE", "/_world/faults")

    async def before_next(
        self,
        routes: list[tuple[str, str]],
        change: Callable[[], Awaitable[None] | None],
        status: int | None = None,
        query: str | None = None,
    ) -> None:
        """Hold the next request to one of ``routes`` and run ``change``
        while it waits, then serve it, or answer it with ``status``.

        It is another client's write landing between the lookup the code
        under test made and the request it acts on, made on purpose.

        Args:
            routes (list[tuple[str, str]]): ``(method, route)`` pairs, each
                route as the sim declares it.
            change (Callable[[], Awaitable[None] | None]): what happens
                while the request waits.
            status (int | None): the status to answer it with instead of
                serving it.
            query (str | None): the one query string a held request is
                asked with, ``""`` for none; any if None.
        """
        body: dict[str, Any] = {"routes": [list(r) for r in routes]}
        if query is not None:
            body["query"] = query
        owner = self.account() if isinstance(self, Run) else self
        armed = await owner.call("POST", "/_world/holds", json=body)
        hold = f"/_world/holds/{armed['hold']}"
        self.changes.append(
            asyncio.create_task(owner._change_when_held(hold, change, status))
        )

    async def _change_when_held(
        self,
        hold: str,
        change: Callable[[], Awaitable[None] | None],
        status: int | None,
    ) -> None:
        async with self._request(
            "GET", hold, timeout=aiohttp.ClientTimeout(total=None)
        ) as resp:
            if resp.status == 404:
                return
            assert resp.status == 200, await resp.text()
        release: dict[str, Any] = {} if status is None else {"status": status}
        try:
            done = change()
            if inspect.isawaitable(done):
                await done
        except asyncio.CancelledError:
            raise
        except BaseException as exc:
            # Kept before the release is awaited: the held request may end
            # the test first, and close() cancels that await.
            self.failed.append(exc)
            release = {"status": 500}
            raise
        finally:
            if release:
                await self.call("DELETE", hold, json=release)
            else:
                await self.call("DELETE", hold)

    async def replace_rows(self, rows: dict[str, Any]) -> None:
        """Make ``rows`` the tenant's rows of the tables it names, leaving
        its other tables as they are.

        Args:
            rows (dict[str, Any]): each table's rows, spelled as a fixture
                spells them.
        """
        await self.call("PUT", "/_world/rows", json=rows)

    async def add_rows(self, rows: dict[str, Any]) -> None:
        """Add ``rows`` to the tenant's tables, which keep the rows they
        hold. A row that states no ``seq`` goes after its table's last.

        Args:
            rows (dict[str, Any]): each table's rows, spelled as a world
                file spells them.
        """
        await self.call("POST", "/_world/rows", json=rows)

    async def rows(
        self, table: str, where: Mapping[str, Any] | None = None
    ) -> list[dict[str, Any]]:
        """The tenant's rows of ``table``, in the table's order, each as
        a world file states it.

        Args:
            table (str): the table, as the service's README names its file.
            where (Mapping[str, Any] | None): the rows to answer, each
                column equal to its value or to one of a list; every row if
                None.
        """
        query = _query(where)
        if query is None:
            return []
        found = await self.call("GET", f"/_world/rows/{table}", params=query)
        rows: list[dict[str, Any]] = found["rows"]
        return rows

    async def change_rows(
        self, table: str, where: Mapping[str, Any], values: dict[str, Any]
    ) -> int:
        """Set columns on the tenant's rows of ``table`` that ``where``
        matches, for a stored state no vendor request makes. Answers how
        many rows changed.

        Args:
            table (str): the table, as the service's README names its file.
            where (Mapping[str, Any]): the rows to change.
            values (dict[str, Any]): the columns to set and what each takes.
        """
        query = _query(where)
        if query is None:
            return 0
        done = await self.call(
            "PATCH", f"/_world/rows/{table}", params=query, json=values
        )
        changed: int = done["changed"]
        return changed

    async def remove_rows(
        self, table: str, where: Mapping[str, Any] | None = None
    ) -> int:
        """Delete the tenant's rows of ``table`` that ``where`` matches,
        answering how many went.

        Args:
            table (str): the table, as the service's README names its file.
            where (Mapping[str, Any] | None): the rows to delete; every row
                if None.
        """
        query = _query(where)
        if query is None:
            return 0
        done = await self.call("DELETE", f"/_world/rows/{table}", params=query)
        removed: int = done["removed"]
        return removed

    async def run_clock(self, now: str) -> None:
        """Set the tenant's clock running from ``now`` at real speed.

        Args:
            now (str): the ISO time.
        """
        await self.call("POST", "/_world/clock", json={"now": now})


class Run(Account):
    """One run of a sim: a world of its own, reached under ``url``.

    Every request it sends is marked as the test's own setup, so the sim
    lists, holds and faults only the requests of the code under test.

    Args:
        origin (str): the sim's origin, a started sim's ``url``.
        headers (dict[str, str]): what selects the tenant, as the client
            under test sends it.
        name (str | None): the run's name, for a token that must carry it
            (:func:`run_token`); a fresh one if None.
    """

    def __init__(
        self, origin: str, headers: dict[str, str], name: str | None = None
    ) -> None:
        self.name = name if name is not None else uuid.uuid4().hex
        self.origin = origin
        self.http = aiohttp.ClientSession(
            headers={**headers, SETUP_HEADER: "1"}
        )
        self._infer_tenant = not headers
        super().__init__(f"{origin}/_run/{self.name}", _RunState(self.http))

    def account(self, name: str | None = None) -> Account:
        """Select one account without changing the run or opening a session.

        Args:
            name (str | None): account name, optional with one account.
        """
        if name is None:
            if len(self._seeded) > 1:
                raise ValueError(
                    "multiple accounts, pass account= to world.service()"
                )
            if not self._seeded:
                return Account(self.url, self._state)
            name = self._seeded[0]
        if not TENANT_RE.fullmatch(name):
            raise ValueError(f"invalid account name: {name!r}")
        if self._seeded and name not in self._seeded:
            raise ValueError(f"unknown account: {name!r}")
        return Account(self.url, self._state, name)

    async def reset(
        self,
        world: ServiceData | None = None,
        fixture: str | None = None,
        tenants: list[str] | None = None,
        epoch: str | None = None,
        extras: dict[str, Any] | None = None,
    ) -> Any:
        """Seed tenants of the run from a world, dropping what they held.
        With neither ``world`` nor ``fixture``, the run's last world
        again.

        Args:
            world (ServiceData | None): a folder, tables, Data, Dataset, or
                separate seeds per account. The SDK resolves each source
                and sends the files and rows together.
            fixture (str | None): a world on the sim's own disk, by name,
                for a sim started on a fixture root.
            tenants (list[str] | None): the tenants; the service's default
                if None.
            epoch (str | None): the ISO time their clocks start from.
            extras (dict[str, Any] | None): the service's own settings.
        """
        given = {
            "fixture": fixture,
            "tenants": tenants,
            "epoch": epoch,
            "extras": extras,
        }
        body = {k: v for k, v in given.items() if v is not None}
        if world is not None:
            body["world"] = await document_of(world)
        result = await self.call("POST", "/reset", json=body)
        if self._infer_tenant:
            previous = self._seeded if result["scoped"] else []
            self._seeded = sorted(set(previous).union(result["tenants"]))
        return result

    async def snapshot(self) -> dict[str, Any]:
        """The run as one document, which :meth:`load` takes back: its
        rows, each tenant's clock, id counters and armed answers, and the
        world a bare :meth:`reset` seeds it from again."""
        taken: dict[str, Any] = await self.call(
            "GET", f"/_world/runs/{self.name}/snapshot"
        )
        return taken

    async def load(self, snapshot: dict[str, Any]) -> None:
        """Make the run the one ``snapshot`` was taken of, in place of
        what it holds; a sim that has no such run makes it. A snapshot of
        another service, or of another schema, is refused, and the run
        keeps what it held.

        Args:
            snapshot (dict[str, Any]): what :meth:`snapshot` answered, of
                this run or another of the same service.
        """
        await self.call(
            "POST", f"/_world/runs/{self.name}/load", json=snapshot
        )
        if self._infer_tenant:
            self._seeded = seeded_tenants(snapshot)

    async def close(self, drop: bool = True) -> None:
        """Drop the run and what it holds, and raise what a change raised.

        Args:
            drop (bool): drop the run; False keeps it, for a run other
                tests share.
        """
        for task in self.changes:
            if not task.done():
                task.cancel()
        done = await asyncio.gather(*self.changes, return_exceptions=True)
        try:
            if drop:
                async with self.http.delete(
                    f"{self.origin}/_world/runs/{self.name}"
                ) as resp:
                    assert resp.status == 204, await resp.text()
        finally:
            await self.http.close()
        if self.failed:
            raise self.failed[0]
        for result in done:
            if isinstance(result, BaseException) and not isinstance(
                result, asyncio.CancelledError
            ):
                raise result
