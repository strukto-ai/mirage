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

import json
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from dataclasses import dataclass, field
from typing import Any

from aiohttp import web
from aiohttp.test_utils import TestServer
from graphql import build_schema, graphql_sync

# The bearer token a path starting with /private takes.
TOKEN = "sk-live-GRAPHQL-TOKEN"

# Mirrors typescript's SDL in tests/fixtures/graphql_server.ts.
SDL = """
type Query {
  "Find issues."
  issues("How many." first: Int = 2, filter: IssueFilter): IssueConnection!
  issue(id: ID!): Issue
  version: String!
}

type Mutation {
  "Create an issue."
  createIssue(input: CreateIssue!): IssuePayload!
}

type IssueConnection {
  nodes: [Issue!]!
  pageInfo: PageInfo!
}

type PageInfo {
  hasNextPage: Boolean!
}

type Issue {
  id: ID!
  title: String!
  state: State!
  parent: Issue
}

type IssuePayload {
  success: Boolean!
  issue: Issue
}

enum State {
  OPEN
  DONE
}

"Which issues to find."
input IssueFilter {
  state: State
  "Part of the title."
  title: String
}

input CreateIssue {
  title: String!
  state: State! = OPEN
}
"""

CRASH = {"id": "i1", "title": "Crash on start", "state": "OPEN"}
ISSUES: tuple[dict[str, Any], ...] = (
    CRASH,
    {"id": "i2", "title": "Slow search", "state": "DONE", "parent": CRASH},
    {"id": "i3", "title": "Crash on exit", "state": "OPEN"},
)


def _issues(
    _info: Any, first: int, filter: dict[str, Any] | None = None
) -> dict[str, Any]:
    wanted = filter or {}
    found = [
        issue
        for issue in ISSUES
        if wanted.get("state") in (None, issue["state"])
        and (wanted.get("title") or "") in issue["title"]
    ]
    return {
        "nodes": found[:first],
        "pageInfo": {"hasNextPage": len(found) > first},
    }


def _issue(_info: Any, id: str) -> dict[str, Any]:
    for issue in ISSUES:
        if issue["id"] == id:
            return issue
    raise ValueError(f"no issue {id}")


def _create_issue(_info: Any, input: dict[str, Any]) -> dict[str, Any]:
    return {"success": True, "issue": {"id": "i4", **input}}


ROOT = {
    "issues": _issues,
    "issue": _issue,
    "version": "7",
    "createIssue": _create_issue,
}


@dataclass
class FakeGraphQL:
    """A served GraphQL API over ``ISSUES``. A path starting with /closed
    refuses introspection, and one starting with /private any call without
    ``TOKEN``.

    Args:
        url (str): where the server listens; ``/graphql`` is its open
            endpoint.
        requests (list[dict[str, Any]]): each call's path, query and
            variables.
    """

    url: str = ""
    requests: list[dict[str, Any]] = field(default_factory=list)


@asynccontextmanager
async def served_graphql() -> AsyncIterator[FakeGraphQL]:
    schema = build_schema(SDL)
    fake = FakeGraphQL()

    def answer(status: int, body: dict[str, Any]) -> web.Response:
        return web.Response(
            status=status,
            text=json.dumps(body, separators=(",", ":")),
            content_type="application/json",
        )

    async def handle(request: web.Request) -> web.Response:
        call = await request.json()
        fake.requests.append(
            {
                "path": request.path,
                "query": call["query"],
                "variables": call["variables"],
            }
        )
        sent = request.headers.get("Authorization", "")
        if request.path.startswith("/private") and sent != f"Bearer {TOKEN}":
            said = f"not signed in as {sent}"
            return answer(401, {"errors": [{"message": said}]})
        if request.path.startswith("/closed") and "__schema" in call["query"]:
            said = "introspection is not allowed"
            return answer(400, {"errors": [{"message": said}]})
        result = graphql_sync(
            schema,
            call["query"],
            root_value=ROOT,
            operation_name=call["operationName"],
            variable_values=call["variables"],
        )
        return answer(200, dict(result.formatted))

    app = web.Application()
    app.router.add_post("/{tail:.*}", handle)
    async with TestServer(app) as server:
        fake.url = str(server.make_url("")).rstrip("/")
        yield fake
