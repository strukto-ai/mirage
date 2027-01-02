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
from collections.abc import AsyncIterator
from typing import Any

import pytest
import pytest_asyncio

from mirage.commands.cli.graphql import discover_source
from mirage.core.graphql.client import GraphQLClient
from mirage.core.graphql.errors import GraphQLSpecError
from mirage.core.graphql.types import GraphQLAnswer
from mirage.utils.records import as_object
from tests.fixtures.graphql_server import (
    SDL,
    TOKEN,
    FakeGraphQL,
    served_graphql,
)

AUTH = {"type": "bearer", "token": TOKEN}
FIND = """
  query Find($filter: IssueFilter) { issues(filter: $filter) { nodes { id state } } }
"""


@pytest_asyncio.fixture
async def api() -> AsyncIterator[FakeGraphQL]:
    async with served_graphql() as fake:
        yield fake


@pytest.mark.asyncio
async def test_makes_the_operations_of_an_endpoint(api: FakeGraphQL) -> None:
    url = f"{api.url}/private/graphql"
    source = await discover_source({"base_url": url, "auth": AUTH}, f" {url} ")
    assert source.document == url
    assert [
        (op.name, op.description, op.write) for op in source.operations
    ] == [
        ("issues", "Find issues.", False),
        ("issue", "GraphQL query issue", False),
        ("version", "GraphQL query version", False),
        ("create-issue", "Create an issue.", True),
    ]
    properties = as_object(source.operations[3].input_schema["properties"])
    assert properties["input"]["required"] == ["title"]
    assert properties["input"]["properties"]["state"] == {
        "type": "string",
        "enum": ["OPEN", "DONE"],
        "default": "OPEN",
    }
    assert len(api.requests) == 1


@pytest.mark.asyncio
async def test_types_a_document_by_its_endpoints_schema(
    api: FakeGraphQL,
) -> None:
    source = await discover_source({"base_url": f"{api.url}/graphql"}, FIND)
    assert source.document == FIND
    (find,) = source.operations
    assert find.input_schema["properties"] == {
        "filter": {
            "type": ["object", "null"],
            "properties": {
                "state": {
                    "anyOf": [
                        {"type": "string", "enum": ["OPEN", "DONE"]},
                        {"type": "null"},
                    ]
                },
                "title": {
                    "type": ["string", "null"],
                    "description": "Part of the title.",
                },
            },
            "description": "Which issues to find.",
        }
    }
    assert find.output_schema is not None
    issues = as_object(find.output_schema["properties"])["issues"]
    assert issues["properties"]["nodes"]["type"] == "array"


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "path, document, said",
    [
        (
            "/closed/graphql",
            FIND,
            "the endpoint does not describe its schema: HTTP 400",
        ),
        (
            "/private/graphql",
            FIND,
            "the endpoint does not describe its schema: HTTP 401",
        ),
        (
            "/graphql",
            "query Find($filter: Gone) { gone(filter: $filter) { id } }",
            "Unknown type 'Gone'",
        ),
    ],
)
async def test_keeps_a_document_untyped_where_no_schema_describes_it(
    api: FakeGraphQL,
    caplog: pytest.LogCaptureFixture,
    path: str,
    document: str,
    said: str,
) -> None:
    auth = {"type": "bearer", "token": "sk-live-WRONG-TOKEN"}
    name = "mirage.commands.cli.graphql.discover"
    with caplog.at_level(logging.DEBUG, logger=name):
        source = await discover_source(
            {"base_url": api.url + path, "auth": auth}, document
        )
    (find,) = source.operations
    assert find.name == "find"
    assert find.input_schema["properties"] == {"filter": {}}
    (record,) = (one for one in caplog.records if one.name == name)
    assert record.levelno == logging.DEBUG
    assert said in record.getMessage()
    assert "WRONG" not in record.getMessage()


@pytest.mark.asyncio
async def test_says_why_the_schema_of_an_endpoint_cannot_be_read(
    api: FakeGraphQL,
) -> None:
    closed = f"{api.url}/closed/graphql"
    with pytest.raises(GraphQLSpecError) as error:
        await discover_source({"base_url": closed}, closed)
    assert str(error.value) == (
        "cannot read the schema: HTTP 400: "
        '[{"message":"introspection is not allowed"}]'
    )
    private = f"{api.url}/private/graphql"
    auth = {"type": "bearer", "token": f"{TOKEN}-old"}
    with pytest.raises(GraphQLSpecError) as error:
        await discover_source({"base_url": private, "auth": auth}, private)
    assert str(error.value) == (
        'cannot read the schema: HTTP 401: [{"message":"not signed in as ***"}]'
    )
    unanswered = "http://127.0.0.1:9/graphql"
    with pytest.raises(GraphQLSpecError) as error:
        await discover_source({"base_url": unanswered}, unanswered)
    assert str(error.value) == "cannot read the schema: GraphQL request failed"


@pytest.mark.asyncio
async def test_reads_the_schema_it_is_given_and_asks_no_endpoint(
    api: FakeGraphQL,
) -> None:
    url = f"{api.url}/closed/graphql"
    config = {"base_url": url, "schema_sdl": SDL}
    made = await discover_source({**config, "operations": ["version"]}, url)
    assert [op.name for op in made.operations] == ["version"]
    typed = await discover_source({**config, "operations": ["Find"]}, FIND)
    properties = as_object(typed.operations[0].input_schema["properties"])
    assert "title" in properties["filter"]["properties"]
    with pytest.raises(GraphQLSpecError) as error:
        await discover_source(config, "query Find { gone }")
    assert str(error.value) == (
        "GraphQL document does not match schema: "
        "Cannot query field 'gone' on type 'Query'."
    )
    assert api.requests == []


@pytest.mark.asyncio
async def test_reads_no_schema_from_an_answer_with_errors(
    api: FakeGraphQL, monkeypatch: pytest.MonkeyPatch
) -> None:
    async def answered(*_: Any) -> GraphQLAnswer:
        return GraphQLAnswer({"__schema": {}}, "GraphQL errors: too deep")

    monkeypatch.setattr(GraphQLClient, "query", answered)
    url = f"{api.url}/graphql"
    with pytest.raises(GraphQLSpecError) as error:
        await discover_source({"base_url": url}, url)
    assert str(error.value) == (
        "cannot read the schema: GraphQL errors: too deep"
    )
