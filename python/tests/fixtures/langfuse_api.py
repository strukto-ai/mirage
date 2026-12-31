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

from collections.abc import Callable, Mapping
from typing import Any

from mirage.core.langfuse.client import LangfuseClient
from mirage.vfs.langfuse.config import LangfuseConfig

OBSERVATIONS = "/api/public/v2/observations"
SCORES = "/api/public/v3/scores"
PROMPTS = "/api/public/v2/prompts"
DATASETS = "/api/public/v2/datasets"
DATASET_ITEMS = "/api/public/dataset-items"
EXPERIMENTS = "/api/public/experiments"


class LangfuseApi:
    """Answers a client's requests by path: with one body every time, a list
    of them in turn, or what a function makes of the query. An exception is
    raised.
    """

    def __init__(self) -> None:
        self.replies: dict[str, Any] = {}
        self.calls: list[tuple[str, dict[str, Any]]] = []

    async def request(
        self, path: str, query: Mapping[str, Any] | None = None
    ) -> Any:
        asked = {k: v for k, v in (query or {}).items() if v is not None}
        self.calls.append((path, asked))
        reply = self.replies[path]
        if isinstance(reply, list):
            reply = reply.pop(0)
        if isinstance(reply, Callable):
            reply = reply(asked)
        if isinstance(reply, Exception):
            raise reply
        return reply

    def queries(self, path: str) -> list[dict[str, Any]]:
        """What each request to ``path`` asked, in order."""
        return [query for at, query in self.calls if at == path]


def rows(*data: Any, cursor: str | None = None) -> dict[str, Any]:
    """One page of a cursor-paged endpoint."""
    return {
        "data": list(data),
        "meta": {} if cursor is None else {"cursor": cursor},
    }


def page(number: int, total: int, *data: Any) -> dict[str, Any]:
    """One page of a numbered endpoint."""
    return {"data": list(data), "meta": {"page": number, "totalPages": total}}


def langfuse(**config: Any) -> tuple[LangfuseClient, LangfuseApi]:
    """A mount's client over a fake API."""
    client = LangfuseClient(
        LangfuseConfig(public_key="pk-test", secret_key="sk-test", **config)
    )
    api = LangfuseApi()
    client.transport = api  # type: ignore[assignment]
    return client, api
