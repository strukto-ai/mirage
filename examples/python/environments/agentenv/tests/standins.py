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

import inspect
import json
from typing import Any

import httpx
from mocks.errors import ToolRefusal
from mocks.proxy import Proxy


class Gateway:
    """A stand-in gateway that keeps each call it is made and answers with
    what it is told to.

    Args:
        served (type): the env whose tools it has.
        **answers (Any): each tool's answer; an exception is raised.
    """

    def __init__(self, served: type, **answers: Any) -> None:
        self.served = served
        self.answers = answers
        self.calls: list[tuple[str, str, dict]] = []

    async def __call__(self, user: str, tool: str, args: dict) -> dict:
        inspect.signature(getattr(self.served, tool)).bind(None, **args)
        json.dumps(args)
        self.calls.append((user, tool, args))
        answer = self.answers[tool]
        if isinstance(answer, Exception):
            raise answer
        return answer


class Upstream:
    """A stand-in mock that keeps what reaches it past the proxy.

    Args:
        **answers (Any): what it answers, by the end of the path.
    """

    def __init__(self, **answers: Any) -> None:
        self.answers = answers
        self.seen: list[httpx.Request] = []

    def __call__(self, request: httpx.Request) -> httpx.Response:
        self.seen.append(request)
        last = request.url.path.rpartition("/")[2]
        return httpx.Response(200, json=self.answers.get(last, {"ok": True}))


def client(at: str, proxy: Proxy) -> httpx.AsyncClient:
    """An agent's CLI, whose requests go through ``proxy``.

    Args:
        at (str): the proxy's address.
        proxy (Proxy): the proxy.
    """
    return httpx.AsyncClient(
        base_url=at, transport=httpx.ASGITransport(app=proxy)
    )


def mock_at(upstream: Upstream) -> httpx.AsyncClient:
    """A client of ``upstream``.

    Args:
        upstream (Upstream): the stand-in mock.
    """
    return httpx.AsyncClient(
        base_url="http://127.0.0.1:8091",
        transport=httpx.MockTransport(upstream),
    )


def refusal(body: dict | str) -> ToolRefusal:
    """A tool's refusal as the gateway hands it on.

    Args:
        body (dict | str): what it says.
    """
    return ToolRefusal(body if isinstance(body, str) else json.dumps(body))
