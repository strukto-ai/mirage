import json
from collections.abc import AsyncGenerator, Mapping
from typing import Any, cast
from urllib.parse import urljoin, urlsplit

import aiohttp

from mirage.auth.http import basic_authorization
from mirage.core.api.base import SessionClient
from mirage.core.api.client import api_request
from mirage.core.wandb.config import WandbConfig
from mirage.core.wandb.errors import WandbAPIError
from mirage.core.wandb.queries import (
    FILE,
    FILES,
    HISTORY,
    HISTORY_KEYS,
    HISTORY_START,
    PROJECTS,
    RUN,
    RUNS,
)
from mirage.core.wandb.types import FileMetadata, Run, RunFile, RunVariables
from mirage.vfs.secrets import reveal_secret


def response_error(response: aiohttp.ClientResponse, text: str) -> Exception:
    if response.status in (401, 403):
        return PermissionError("W&B authentication or authorization failed")
    return WandbAPIError(f"W&B HTTP {response.status}", response.status)


def _last_step(run: Run) -> int:
    last = (run.get("historyKeys") or {}).get("lastStep", -1)
    if type(last) is not int or last < -1 or last > (1 << 53) - 1:
        raise WandbAPIError("W&B invalid last history step")
    return last


class WandbClient(SessionClient):
    def __init__(self, config: WandbConfig) -> None:
        super().__init__(config.timeout)
        self.config = config

    def headers(self) -> dict[str, str]:
        key = reveal_secret(self.config.api_key)
        if not key:
            return {}
        return {"Authorization": basic_authorization("api", key)}

    async def request(
        self, query: str, variables: Mapping[str, Any]
    ) -> dict[str, Any]:
        result = await api_request(
            "POST",
            self.config.base_url.rstrip("/") + "/graphql",
            error_of=response_error,
            headers=self.headers(),
            json_body={"query": query, "variables": dict(variables)},
            session=self.pool,
        )
        if result.get("errors"):
            raise WandbAPIError("W&B GraphQL request failed")
        if not isinstance(result.get("data"), dict):
            raise WandbAPIError("W&B response has no data")
        data: dict[str, Any] = result["data"]
        return data

    async def pages(
        self,
        query: str,
        variables: Mapping[str, Any],
        keys: tuple[str, ...],
        limit: int | None = None,
    ) -> list[dict[str, Any]]:
        cursor = None
        seen: set[str] = set()
        rows: list[dict[str, Any]] = []
        if limit is not None and limit <= 0:
            return rows
        for _ in range(self.config.max_pages):
            size = self.config.page_size
            if limit is not None:
                size = min(size, limit - len(rows))
            data = await self.request(
                query,
                {
                    **variables,
                    "cursor": cursor,
                    "perPage": size,
                },
            )
            for key in keys:
                data = data[key]
                if data is None:
                    raise FileNotFoundError("W&B object not found")
            for edge in data["edges"]:
                rows.append(edge["node"])
                if limit is not None and len(rows) >= limit:
                    return rows
            if not data["pageInfo"]["hasNextPage"]:
                return rows
            cursor = data["pageInfo"]["endCursor"]
            if not cursor or cursor in seen:
                raise WandbAPIError("W&B pagination did not advance")
            seen.add(cursor)
        raise WandbAPIError("W&B pagination limit exceeded")

    async def projects(
        self, entity: str, limit: int | None = None
    ) -> list[dict[str, Any]]:
        return await self.pages(
            PROJECTS, {"entity": entity}, ("models",), limit
        )

    async def runs(
        self, entity: str, project: str, limit: int | None = None
    ) -> list[dict[str, Any]]:
        return await self.pages(
            RUNS,
            {"entity": entity, "project": project},
            ("project", "runs"),
            limit,
        )

    async def run(
        self,
        variables: RunVariables,
        query: str = RUN,
        *,
        config: bool = False,
        summary: bool = False,
    ) -> Run:
        fields = {"config": config, "summary": summary} if query == RUN else {}
        data = await self.request(query, {**variables, **fields})
        if data["project"] is None or data["project"]["run"] is None:
            raise FileNotFoundError("W&B run not found")
        run: Run = data["project"]["run"]
        return run

    async def files(self, variables: RunVariables) -> list[FileMetadata]:
        return cast(
            list[FileMetadata],
            await self.pages(FILES, variables, ("project", "run", "files")),
        )

    async def file(self, variables: RunVariables, name: str) -> RunFile | None:
        data = await self.request(FILE, {**variables, "names": [name]})
        if data["project"] is None or data["project"]["run"] is None:
            raise FileNotFoundError("W&B run not found")
        edges = data["project"]["run"]["files"]["edges"]
        return cast(RunFile, edges[0]["node"]) if edges else None

    async def history(
        self, variables: RunVariables, limit: int | None = None
    ) -> AsyncGenerator[dict[str, Any], None]:
        """Read unsampled rows and fetch short prefixes with the step bound.

        The preview replaces the keys request. Gaps may need more pages,
        but only within the same step budget as a whole read. Whole reads
        still reject an oversize history before returning any bytes.

        Args:
            variables (RunVariables): the run identity.
            limit (int | None): how many logged rows to return.
        """
        if limit is not None and limit <= 0:
            return
        size = self.config.page_size
        end = size * self.config.max_pages
        last = -1
        if limit is None:
            last = _last_step(await self.run(variables, HISTORY_KEYS))
            if last >= end:
                raise WandbAPIError("W&B history pagination limit exceeded")
            end = last + 1
        start = 0
        while start < end:
            preview = limit if start == 0 else None
            width = size if preview is None else min(size, preview)
            stop = min(start + max(2, width), end)
            query_start = max(0, start - 1) if stop - start == 1 else start
            query_stop = max(stop, query_start + 2)
            data = await self.request(
                HISTORY_START if preview is not None else HISTORY,
                {
                    **variables,
                    "minStep": query_start,
                    "maxStep": query_stop,
                    "pageSize": query_stop - query_start,
                },
            )
            if data["project"] is None or data["project"]["run"] is None:
                raise FileNotFoundError("W&B run not found")
            run = data["project"]["run"]
            if preview is not None:
                last = _last_step(run)
                end = min(end, last + 1)
                stop = min(stop, end)
            for raw in run["history"]:
                row = json.loads(raw)
                if (
                    query_start == start
                    and query_stop == stop
                    or start <= row["_step"] < stop
                ):
                    yield row
                    if limit is not None:
                        limit -= 1
                        if limit == 0:
                            return
            start = stop
        if last >= end:
            raise WandbAPIError("W&B history pagination limit exceeded")

    async def download(self, url: str) -> AsyncGenerator[bytes, None]:
        url = urljoin(self.config.base_url + "/", url)
        target = urlsplit(url)
        if (
            target.scheme not in ("http", "https")
            or target.username
            or target.password
        ):
            raise WandbAPIError("W&B invalid download URL")
        origins = [
            (
                part.scheme,
                part.hostname,
                {"http": 80, "https": 443}.get(part.scheme)
                if part.port is None
                else part.port,
            )
            for part in (urlsplit(self.config.base_url), target)
        ]
        headers = self.headers() if origins[0] == origins[1] else {}
        async with self.pool.get().get(url, headers=headers) as response:
            if response.status >= 400:
                raise response_error(response, "")
            async for chunk in response.content.iter_chunked(65536):
                yield chunk
