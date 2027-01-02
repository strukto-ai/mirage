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
from base64 import b64encode
from contextlib import asynccontextmanager

import pytest
from aiohttp import web
from aiohttp.test_utils import TestServer
from graphql import build_schema, graphql_sync
from opentelemetry import trace
from opentelemetry.sdk.trace import TracerProvider
from opentelemetry.sdk.trace.export import SimpleSpanProcessor
from opentelemetry.sdk.trace.export.in_memory_span_exporter import (
    InMemorySpanExporter,
)

from mirage.core.api.constants import ERROR_CHARS
from mirage.core.graphql.client import GraphQLClient
from mirage.core.graphql.config import GraphQLConfig
from mirage.core.graphql.errors import GraphQLRequestError
from mirage.core.graphql.schema import schema_from_sdl
from mirage.core.graphql.spec import build_source, generate_source
from mirage.core.graphql.types import GraphQLAnswer
from mirage.io.memory import run_with_memory

(FIND,) = build_source(
    "query Find($id: ID!) { user(id: $id) { name } }"
).operations
RESULT = '{"data":{"user":{"name":"Ada"}},"extensions":{"cost":1}}'


HEADERS = {307: {"Location": "/other"}, 429: {"Retry-After": "30"}}


def nested(levels: int) -> str:
    return '{"data":{"n":' + "[" * levels + "]" * levels + "}}"


@asynccontextmanager
async def served(*responses):
    seen = []

    async def handle(request):
        payload = await request.read()
        seen.append((request.path_qs, request.headers, payload))
        status, body = responses[len(seen) - 1]
        if callable(body):
            body = body(payload)
        return web.Response(
            status=status,
            body=body.encode() if isinstance(body, str) else body,
            content_type="application/json",
            headers=HEADERS.get(status, {}),
        )

    app = web.Application()
    app.router.add_post("/{tail:.*}", handle)
    async with TestServer(app) as server:
        yield str(server.make_url("/api/graphql")), seen


@pytest.mark.asyncio
async def test_traces_http_and_graphql_failures_without_query_data(
    monkeypatch,
):
    provider = TracerProvider()
    exported = InMemorySpanExporter()
    provider.add_span_processor(SimpleSpanProcessor(exported))
    monkeypatch.setattr(trace, "get_tracer", provider.get_tracer)
    async with served(
        (200, RESULT),
        (200, '{"errors":[{"message":"private-error"}]}'),
        (403, "private-denial"),
        (200, '{"data":{"user":null},"errors":[{"message":"private-error"}]}'),
    ) as (endpoint, seen):
        async with GraphQLClient(GraphQLConfig(base_url=endpoint)) as client:
            with provider.get_tracer("test").start_as_current_span(
                "tool"
            ) as parent:
                await client.execute(FIND, {"id": "private-id"})
                for _ in range(2):
                    with pytest.raises(GraphQLRequestError):
                        await client.execute(FIND, {"id": "private-id"})
                partial = await client.execute(FIND, {"id": "private-id"})
                assert partial.data == {"user": None}
                assert trace.get_current_span() is parent
        for _, headers, _ in seen:
            assert "traceparent" not in headers and "tracestate" not in headers
    ok, refused, denied, half, tool = exported.get_finished_spans()
    for span, status in (
        (ok, 200),
        (refused, 200),
        (denied, 403),
        (half, 200),
    ):
        assert span.name == "api.request"
        assert span.parent == tool.context
        assert not span.events
        assert span.status.description is None
        assert dict(span.attributes or {}) == {
            "mirage.api.kind": "graphql",
            "http.request.method": "POST",
            "http.response.status_code": status,
            **({"mirage.operation.failed": True} if span is not ok else {}),
        }
        assert (span.status.status_code == trace.StatusCode.ERROR) == (
            span is not ok
        )


@pytest.mark.asyncio
async def test_posts_the_named_query_and_variables_and_returns_its_data():
    async with served((200, RESULT)) as (endpoint, seen):
        config = GraphQLConfig(
            base_url=endpoint,
            auth={"type": "bearer", "token": "token"},
            headers={"authorization": "stale", "X-Org": "example"},
        )
        variables = {"id": 'u"1'}
        async with GraphQLClient(config) as client:
            result = await client.execute(FIND, variables)
    assert result == GraphQLAnswer({"user": {"name": "Ada"}}, None)
    [(path, headers, body)] = seen
    assert path == "/api/graphql"
    assert headers["Authorization"] == "Bearer token"
    assert headers["X-Org"] == "example"
    assert headers["Content-Type"] == "application/json"
    assert headers["Accept"] == (
        "application/graphql-response+json, application/json"
    )
    assert json.loads(body) == {
        "query": FIND.document,
        "operationName": "Find",
        "variables": variables,
    }


@pytest.mark.asyncio
async def test_sends_one_operation_of_a_document_with_its_fragments():
    schema = build_schema("type Query { id: ID!, name: String! }")
    _, second = build_source("""
    "The first." query First { id }
    query Second($show: Boolean!) { ...Name @include(if: $show) }
    fragment Name on Query { name }
    """).operations

    def resolve(payload):
        call = json.loads(payload)
        result = graphql_sync(
            schema,
            call["query"],
            root_value={"id": "u1", "name": "Ada"},
            operation_name=call.get("operationName"),
            variable_values=call.get("variables"),
        )
        return json.dumps(result.formatted)

    async with served((200, resolve)) as (endpoint, seen):
        async with GraphQLClient(GraphQLConfig(base_url=endpoint)) as client:
            result = await client.execute(second, {"show": True})
    assert result == GraphQLAnswer({"name": "Ada"}, None)
    [(_, _, body)] = seen
    assert b"First" not in body


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "status, body, message",
    [
        (307, "moved", "HTTP 307: redirect not followed"),
        (403, "secret-token", "HTTP 403: ***"),
        (
            403,
            '{"errors":[{"message":"no \\u0073ecret-token"}]}',
            'HTTP 403: [{"message":"no ***"}]',
        ),
        (
            429,
            '{"errors":[{"message":"slow"}]}',
            'HTTP 429 (Retry-After: 30): [{"message":"slow"}]',
        ),
        (502, "<!DOCTYPE html><p>down</p>", "HTTP 502"),
        (
            400,
            '{"errors":[{"message":"no field",'
            '"locations":[{"line":1,"column":1}],"path":["a"]}]}',
            'HTTP 400: [{"message":"no field","path":["a"]}]',
        ),
        (
            200,
            '{"errors":[{"message":"no secret-token"}],"data":null}',
            'GraphQL errors: [{"message":"no ***"}]',
        ),
        (200, "secret-token", "invalid GraphQL response"),
        (200, "[]", "invalid GraphQL response"),
        (200, '{"data":null}', "invalid GraphQL response"),
        (200, '{"data":[1]}', "invalid GraphQL response"),
        (200, '{"errors":[]}', "invalid GraphQL response"),
        (200, '{"data":{"n":NaN}}', "invalid GraphQL response"),
        (200, b'{"data":{"n":"\xff"}}', "invalid GraphQL response"),
        (200, RESULT.encode("utf-16"), "invalid GraphQL response"),
        (200, "[" * 200_000, "invalid GraphQL response"),
        (200, '{"data":{"n":1e999}}', "invalid GraphQL response"),
        (200, '{"data":{"n":NaN,"n":1}}', "invalid GraphQL response"),
        (200, '{"data":{"n":"cut \\ud83d"}}', "invalid GraphQL response"),
        (200, nested(199), "invalid GraphQL response"),
    ],
)
async def test_says_why_a_call_failed_without_redirects_or_its_key(
    status, body, message
):
    async with served((status, body)) as (endpoint, seen):
        config = GraphQLConfig(
            base_url=endpoint,
            auth={"type": "query", "name": "key", "token": "secret-token"},
        )
        async with GraphQLClient(config) as client:
            with pytest.raises(GraphQLRequestError) as error:
                await client.execute(FIND, {"id": "u1"})
    assert str(error.value) == message
    assert [path for path, _, _ in seen] == ["/api/graphql?key=secret-token"]


@pytest.mark.asyncio
async def test_returns_what_an_answer_holds_beside_what_went_wrong():
    reply = {
        "data": {"user": None},
        "errors": [{"message": "no secret-token", "path": ["user"]}],
    }
    async with served(
        (200, json.dumps(reply)), (200, '{"data":{},"x":[]}')
    ) as (endpoint, _):
        config = GraphQLConfig(
            base_url=endpoint, auth={"type": "bearer", "token": "secret-token"}
        )
        async with GraphQLClient(config) as client:
            partial = await client.execute(FIND, {"id": "u1"})
            whole = await client.execute(FIND, {"id": "u1"})
    assert partial == GraphQLAnswer(
        {"user": None},
        'GraphQL errors: [{"message":"no ***","path":["user"]}]',
    )
    assert whole == GraphQLAnswer({}, None)


@pytest.mark.asyncio
async def test_hides_a_basic_credential_an_answer_echoes():
    sent = b64encode(b"ada:secret-token").decode()
    said = {"data": {}, "errors": [{"message": f"Basic {sent}, or {sent}"}]}
    async with served((200, json.dumps(said))) as (endpoint, _):
        auth = {"type": "basic", "username": "ada", "token": "secret-token"}
        config = GraphQLConfig(base_url=endpoint, auth=auth)
        async with GraphQLClient(config) as client:
            answer = await client.execute(FIND, {"id": "u1"})
    assert answer.errors == 'GraphQL errors: [{"message":"***, or ***"}]'


@pytest.mark.asyncio
async def test_hides_the_tokens_of_a_grant_an_answer_echoes():
    said = {"data": {}, "errors": [{"message": "not granted-1 or granted-2"}]}
    async with served(
        (200, '{"access_token":"granted-1"}'),
        (401, "expired"),
        (200, '{"access_token":"granted-2"}'),
        (200, json.dumps(said)),
    ) as (endpoint, _):
        config = GraphQLConfig(
            base_url=endpoint,
            oauth={
                "client_id": "c",
                "client_secret": "s",
                "token_url": f"{endpoint}/token",
            },
        )
        async with GraphQLClient(config) as client:
            answer = await client.execute(FIND, {"id": "u1"})
    assert answer.errors == 'GraphQL errors: [{"message":"not *** or ***"}]'


@pytest.mark.asyncio
async def test_cuts_what_went_wrong_to_the_characters_an_answer_quotes():
    reply = json.dumps({"errors": [{"message": "x" * ERROR_CHARS * 2}]})
    async with served((200, reply)) as (endpoint, _):
        async with GraphQLClient(GraphQLConfig(base_url=endpoint)) as client:
            with pytest.raises(GraphQLRequestError) as error:
                await client.execute(FIND, {"id": "u1"})
    assert len(str(error.value)) < ERROR_CHARS + 50
    assert str(error.value).startswith('GraphQL errors: [{"message":"xxx')


@pytest.mark.asyncio
async def test_refuses_a_select_input_that_is_not_fields_before_sending():
    schema = schema_from_sdl(
        "type Query { user: User } type User { name: String }"
    )
    async with served() as (endpoint, seen):
        (user,) = generate_source(endpoint, schema).operations
        async with GraphQLClient(GraphQLConfig(base_url=endpoint)) as client:
            with pytest.raises(GraphQLRequestError) as error:
                await client.execute(user, {"select": "name }"})
    assert str(error.value) == "select: Syntax Error: Unexpected '}'."
    assert seen == []


@pytest.mark.asyncio
async def test_reads_a_reply_as_json_parse_does():
    body = b'\xef\xbb\xbf{"data":{"face":"\\ud83d\\ude00","n":1,"n":2}}'
    async with served((200, body), (200, nested(198))) as (endpoint, _):
        async with GraphQLClient(GraphQLConfig(base_url=endpoint)) as client:
            result = await client.execute(FIND, {"id": "u1"})
            deep = await client.execute(FIND, {"id": "u1"})
    assert result == GraphQLAnswer({"face": "\U0001f600", "n": 2}, None)
    assert list(deep.data) == ["n"]


@pytest.mark.asyncio
async def test_oauth_renews_once_on_401_and_replays_the_same_query():
    async with served(
        (200, '{"access_token":"first"}'),
        (401, "expired"),
        (200, '{"access_token":"second"}'),
        (200, RESULT),
    ) as (endpoint, seen):
        config = GraphQLConfig(
            base_url=endpoint,
            oauth={
                "client_id": "c",
                "client_secret": "s",
                "token_url": f"{endpoint}/token",
            },
        )
        async with GraphQLClient(config) as client:
            result = await client.execute(FIND, {"id": "u1"})
    assert result == GraphQLAnswer({"user": {"name": "Ada"}}, None)
    assert len(seen) == 4
    assert seen[1][1]["Authorization"] == "Bearer first"
    assert seen[3][1]["Authorization"] == "Bearer second"
    assert seen[1][2] == seen[3][2]


@pytest.mark.asyncio
async def test_a_smaller_workspace_limit_still_bounds_the_reply():
    async with served((200, RESULT)) as (endpoint, _):
        async with GraphQLClient(GraphQLConfig(base_url=endpoint)) as client:
            with pytest.raises(
                GraphQLRequestError, match="response too large"
            ):
                await run_with_memory(
                    None,
                    client.execute(FIND, {"id": "u1"}),
                    body=16,
                )
