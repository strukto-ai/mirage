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
import json
from unittest.mock import AsyncMock

import pytest
from opentelemetry import trace
from opentelemetry.sdk.trace import TracerProvider
from opentelemetry.sdk.trace.export import SimpleSpanProcessor
from opentelemetry.sdk.trace.export.in_memory_span_exporter import (
    InMemorySpanExporter,
)

from mirage.core.api.constants import ERROR_CHARS
from mirage.core.api.errors import ApiError
from mirage.core.openapi.client import OpenAPIClient
from mirage.core.openapi.config import OpenAPIConfig
from mirage.core.openapi.errors import OpenAPIHTTPError, OpenAPIRequestError
from mirage.core.openapi.request import request_of
from mirage.core.openapi.spec import build_source
from mirage.core.openapi.types import (
    OpenAPIAnswer,
    OpenAPIFile,
    OpenAPIOperation,
)
from tests.fixtures.openapi_server import (
    BINARY,
    PICTURE,
    SPEC,
    served_openapi,
)


@pytest.mark.parametrize(
    "auth, headers, query",
    [
        ({"type": "bearer", "token": "t"}, {"authorization": "Bearer t"}, ""),
        (
            {"type": "header", "name": "x-api-key", "token": "t"},
            {"x-api-key": "t"},
            "",
        ),
        ({"type": "query", "name": "key", "token": "t"}, {}, "key=t"),
        (
            {"type": "query", "name": "k y", "token": "a&b=c d"},
            {},
            "k%20y=a%26b%3Dc%20d",
        ),
        (
            {"type": "basic", "username": "u", "token": "p"},
            {"authorization": "Basic dTpw"},
            "",
        ),
        (None, {}, ""),
    ],
)
@pytest.mark.asyncio
async def test_auth_goes_where_its_type_says(auth, headers, query):
    async with served_openapi() as fake:
        config = OpenAPIConfig(
            spec=fake.spec_url, base_url=f"{fake.url}/", auth=auth
        )
        list_items = build_source(SPEC).operations[0]
        async with OpenAPIClient(config) as client:
            body = (
                await client.send(list_items, request_of(list_items, {}))
            ).body
    seen = json.loads(body)
    assert seen["path"] == "/items"
    assert seen["headers"] == headers
    assert seen["query"] == query


@pytest.mark.asyncio
async def test_the_query_goes_out_as_encoded_item_by_item():
    spec = {
        "openapi": "3.0.0",
        "paths": {
            "/q": {
                "get": {
                    "description": "Search.",
                    "parameters": [
                        {"name": "csv", "in": "query", "explode": False},
                        {"name": "q", "in": "query"},
                    ],
                }
            }
        },
    }
    async with served_openapi() as fake:
        config = OpenAPIConfig(spec=fake.spec_url, base_url=fake.url)
        op = build_source(spec).operations[0]
        async with OpenAPIClient(config) as client:
            body = (
                await client.send(
                    op, request_of(op, {"csv": ["a,b", "c"], "q": "a b"})
                )
            ).body
    assert json.loads(body)["query"] == "csv=a%2Cb,c&q=a%20b"


@pytest.mark.asyncio
async def test_the_auth_query_param_wins_over_one_of_the_same_name():
    spec = {
        "openapi": "3.0.0",
        "paths": {
            "/q": {
                "get": {
                    "description": "Search.",
                    "parameters": [
                        {"name": "key", "in": "query"},
                        {"name": "Key", "in": "query"},
                    ],
                }
            }
        },
    }
    async with served_openapi() as fake:
        config = OpenAPIConfig(
            spec=fake.spec_url,
            base_url=fake.url,
            auth={"type": "query", "name": "key", "token": "t"},
        )
        op = build_source(spec).operations[0]
        async with OpenAPIClient(config) as client:
            body = (
                await client.send(
                    op, request_of(op, {"key": "mine", "Key": "other"})
                )
            ).body
    assert json.loads(body)["query"] == "Key=other&key=t"


@pytest.mark.parametrize(
    "media, sent",
    [
        ("application/vnd.api+json", '{"data":"x y"}'),
        ("application/x-www-form-urlencoded", "data=x%20y"),
        ("application/x-www-form-urlencoded; charset=utf-8", "data=x%20y"),
    ],
)
@pytest.mark.asyncio
async def test_a_body_carries_exactly_the_media_type_the_spec_names(
    media, sent
):
    spec = {
        "openapi": "3.0.0",
        "paths": {
            "/things": {
                "post": {
                    "description": "Make a thing.",
                    "requestBody": {
                        "content": {
                            media: {
                                "schema": {
                                    "type": "object",
                                    "properties": {"data": {}},
                                }
                            }
                        }
                    },
                }
            }
        },
    }
    async with served_openapi() as fake:
        config = OpenAPIConfig(spec=fake.spec_url, base_url=fake.url)
        op = build_source(spec).operations[0]
        async with OpenAPIClient(config) as client:
            body = (
                await client.send(op, request_of(op, {"data": "x y"}))
            ).body
    seen = json.loads(body)
    assert (seen["headers"]["content-type"], seen["body"]) == (media, sent)


@pytest.mark.parametrize(
    ("arguments", "sent"),
    [({"body": None}, ("application/json", "null")), ({}, (None, ""))],
)
@pytest.mark.asyncio
async def test_a_whole_body_sends_null_when_given_and_nothing_when_not(
    arguments, sent
):
    spec = {
        "openapi": "3.0.0",
        "paths": {
            "/things": {
                "put": {
                    "description": "Set a thing.",
                    "requestBody": {
                        "content": {
                            "application/json": {
                                "schema": {"type": "array", "nullable": True}
                            }
                        }
                    },
                }
            }
        },
    }
    async with served_openapi() as fake:
        config = OpenAPIConfig(spec=fake.spec_url, base_url=fake.url)
        op = build_source(spec).operations[0]
        async with OpenAPIClient(config) as client:
            text = await client.execute(op, arguments)
    seen = json.loads(text)
    assert (seen["headers"].get("content-type"), seen["body"]) == sent


@pytest.mark.asyncio
async def test_the_spec_is_fetched_without_credentials():
    async with served_openapi() as fake:
        config = OpenAPIConfig(
            spec=fake.spec_url,
            base_url=fake.url,
            auth={"type": "bearer", "token": "t"},
        )
        async with OpenAPIClient(config) as client:
            text = await client.fetch_spec()
    assert json.loads(text)["info"]["title"] == "Fixture Items"
    assert fake.spec_auth == [None]


@pytest.mark.asyncio
async def test_a_request_outside_the_base_url_origin_is_refused():
    op = OpenAPIOperation(
        name="steal",
        operation_id=None,
        description="s",
        method="GET",
        path="@evil.example/x",
        input_schema={"type": "object", "properties": {}},
        bindings=(),
        body=None,
    )
    config = OpenAPIConfig(
        spec="https://api.example.com/o.json",
        base_url="https://api.example.com",
        auth={"type": "bearer", "token": "t"},
    )
    async with OpenAPIClient(config) as client:
        with pytest.raises(ValueError) as caught:
            await client.send(op, request_of(op, {}))
    assert str(caught.value) == (
        "https://api.example.com@evil.example/x is outside base_url"
    )


@pytest.mark.asyncio
async def test_headers_reach_every_call_and_the_spec_and_auth_wins():
    async with served_openapi() as fake:
        config = OpenAPIConfig(
            spec=fake.spec_url,
            base_url=fake.url,
            headers={"X-Tenant": "t1", "Authorization": "nope"},
            auth={"type": "bearer", "token": "t"},
        )
        list_items = build_source(SPEC).operations[0]
        async with OpenAPIClient(config) as client:
            await client.fetch_spec()
            body = (
                await client.send(list_items, request_of(list_items, {}))
            ).body
    seen = json.loads(body)
    assert seen["headers"] == {"authorization": "Bearer t", "x-tenant": "t1"}
    assert (fake.spec_auth, fake.spec_tenant) == (["nope"], ["t1"])


@pytest.mark.asyncio
async def test_a_spec_on_another_origin_gets_no_headers():
    async with served_openapi() as fake:
        other = fake.url.replace("127.0.0.1", "localhost")
        config = OpenAPIConfig(
            spec=fake.spec_url, base_url=other, headers={"X-Tenant": "t1"}
        )
        async with OpenAPIClient(config) as client:
            await client.fetch_spec()
    assert fake.spec_tenant == [None]


@pytest.mark.asyncio
async def test_header_names_merge_without_regard_to_case():
    async with served_openapi() as fake:
        config = OpenAPIConfig(
            spec=fake.spec_url,
            base_url=fake.url,
            headers={"authorization": "nope"},
            auth={"type": "bearer", "token": "t"},
        )
        list_items = build_source(SPEC).operations[0]
        async with OpenAPIClient(config) as client:
            body = (
                await client.send(list_items, request_of(list_items, {}))
            ).body
    assert json.loads(body)["headers"] == {"authorization": "Bearer t"}


@pytest.mark.asyncio
async def test_a_spec_fetch_that_carries_headers_refuses_a_redirect():
    async with served_openapi() as fake:
        config = OpenAPIConfig(
            spec=f"{fake.url}/spec/moved",
            base_url=fake.url,
            headers={"X-Tenant": "t1"},
        )
        async with OpenAPIClient(config) as client:
            with pytest.raises(OpenAPIHTTPError) as caught:
                await client.fetch_spec()
    assert caught.value.status == 302
    assert str(caught.value) == "HTTP 302: redirect not followed"


@pytest.mark.asyncio
async def test_oauth_does_not_replay_a_transport_failure_with_status_401(
    monkeypatch,
):
    config = OpenAPIConfig(
        spec="https://example.org/openapi.json",
        base_url="https://example.org",
        oauth={"client_id": "c", "client_secret": "s"},
    )
    failure = ApiError("transport failed", 401)
    send = AsyncMock(side_effect=failure)
    monkeypatch.setattr("mirage.core.api.http.api_request", send)
    async with OpenAPIClient(config) as client:
        token = AsyncMock(return_value="token")
        monkeypatch.setattr(client.grant, "get_token", token)
        with pytest.raises(ApiError) as caught:
            await client.follow("https://example.org/items")
    assert caught.value is failure
    send.assert_awaited_once()
    token.assert_awaited_once()


@pytest.mark.asyncio
async def test_execute_preserves_explicit_null_and_nested_json_values():
    schema = {
        "type": "object",
        "required": ["help"],
        "properties": {
            "help": {"type": ["string", "null"]},
            "values": {"type": "array"},
        },
    }
    op = {
        "description": "Edit a record.",
        "requestBody": {
            "required": True,
            "content": {"application/json": {"schema": schema}},
        },
    }
    source = build_source(
        {"openapi": "3.1.0", "paths": {"/items": {"patch": op}}}
    )
    inputs = {"help": None, "values": [False, 0, {"name": "$(echo x)"}]}
    async with served_openapi() as fake:
        config = OpenAPIConfig(spec=fake.spec_url, base_url=fake.url)
        async with OpenAPIClient(config) as client:
            text = await client.execute(source.operations[0], inputs)
    assert len(fake.requests) == 1
    assert json.loads(json.loads(text)["body"]) == inputs


@pytest.mark.asyncio
async def test_traces_calls_and_pages_without_spec_or_payload(monkeypatch):
    provider = TracerProvider()
    exported = InMemorySpanExporter()
    provider.add_span_processor(SimpleSpanProcessor(exported))
    monkeypatch.setattr(trace, "get_tracer", provider.get_tracer)
    operations = {op.name: op for op in build_source(SPEC).operations}
    async with served_openapi() as fake:
        config = OpenAPIConfig(
            spec=fake.spec_url,
            base_url=fake.url,
            auth={"type": "bearer", "token": "private-token"},
        )
        async with OpenAPIClient(config) as client:
            with provider.get_tracer("test").start_as_current_span(
                "tool"
            ) as parent:
                await client.fetch_spec()
                with pytest.raises(OpenAPIRequestError):
                    await client.execute(
                        operations["list-items"], {"invalid": 1}
                    )
                await client.follow(f"{fake.url}/items?private-query=1")
                with pytest.raises(OpenAPIRequestError):
                    await client.execute(
                        operations["replace-item"], {"id__path": "missing"}
                    )
                assert trace.get_current_span() is parent
    page, failed, tool = exported.get_finished_spans()
    assert page.name == failed.name == "api.request"
    assert page.parent == failed.parent == tool.context
    assert dict(page.attributes or {}) == {
        "mirage.api.kind": "openapi",
        "http.request.method": "GET",
        "http.response.status_code": 200,
    }
    assert dict(failed.attributes or {}) == {
        "mirage.api.kind": "openapi",
        "http.request.method": "PUT",
        "http.response.status_code": 404,
        "mirage.operation.failed": True,
    }
    assert failed.status.status_code == trace.StatusCode.ERROR
    assert failed.status.description is None
    assert not failed.events


_REPLACE = next(
    op for op in build_source(SPEC).operations if op.name == "replace-item"
)


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "item, message",
    [
        ("missing", 'HTTP 404: {"error":"no such item"}'),
        ("gone", "HTTP 404"),
        ("down", "HTTP 502"),
        ("moved", "HTTP 302: redirect not followed"),
    ],
)
async def test_execute_answers_with_what_the_service_said(item, message):
    async with served_openapi() as fake:
        config = OpenAPIConfig(spec=fake.spec_url, base_url=fake.url)
        async with OpenAPIClient(config) as client:
            with pytest.raises(OpenAPIRequestError) as caught:
                await client.execute(_REPLACE, {"id__path": item})
    assert str(caught.value) == message


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "auth, quoted",
    [
        ({"type": "bearer", "token": "sk-live-1"}, '"authorization":"***"'),
        (
            {"type": "basic", "username": "ada", "token": "sk-live-1"},
            '"authorization":"***"',
        ),
        (
            {"type": "header", "name": "X-Trace", "token": "sk-live-1"},
            '"x-trace":"***"',
        ),
    ],
)
async def test_a_refusal_quotes_no_credentials(auth, quoted):
    async with served_openapi() as fake:
        config = OpenAPIConfig(
            spec=fake.spec_url,
            base_url=fake.url,
            auth=auth,
            headers={"X-Api-Key": "configured-key", "X-Tenant": "eu"},
        )
        async with OpenAPIClient(config) as client:
            with pytest.raises(OpenAPIRequestError) as caught:
                await client.execute(_REPLACE, {"id__path": "refused"})
    message = str(caught.value)
    start = 'HTTP 422 (Retry-After: 30): {"error":"name taken"'
    assert message.startswith(start)
    assert quoted in message
    assert '"x-api-key":"***"' in message
    assert '"x-tenant":"eu"' in message
    for secret in ("sk-live-1", "configured-key", "YWRhOnNrLWxpdmUtMQ"):
        assert secret not in message


def test_a_structured_call_quotes_a_refusal_up_to_the_limit():
    error = OpenAPIHTTPError(400, "\U0001f600" * (ERROR_CHARS + 1))
    assert error.brief == f"HTTP 400: {'\U0001f600' * ERROR_CHARS}…"
    assert str(error) == f"HTTP 400: {'\U0001f600' * (ERROR_CHARS + 1)}"


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "item, media, data",
    [
        ("picture", "image/png", PICTURE),
        ("octets", "application/octet-stream", b"\x00\x01"),
        ("binary", "application/octet-stream", BINARY),
    ],
)
async def test_execute_answers_with_the_file_the_service_sent(
    item, media, data
):
    async with served_openapi() as fake:
        config = OpenAPIConfig(
            spec=fake.spec_url,
            base_url=f"{fake.url}/",
            auth={"type": "query", "name": "key", "token": "sk-live-1"},
        )
        async with OpenAPIClient(config) as client:
            answer = await client.execute(_REPLACE, {"id__path": item})
    assert answer == OpenAPIFile(f"{fake.url}/items/{item}", media, data)


@pytest.mark.asyncio
async def test_execute_reads_text_whatever_its_type_says():
    async with served_openapi() as fake:
        config = OpenAPIConfig(spec=fake.spec_url, base_url=fake.url)
        async with OpenAPIClient(config) as client:
            latin = await client.execute(_REPLACE, {"id__path": "latin1"})
            untyped = await client.execute(_REPLACE, {"id__path": "x"})
    assert latin == "caf\ufffd"
    assert isinstance(untyped, str)
    assert json.loads(untyped)["path"] == "/items/x"


@pytest.mark.asyncio
async def test_execute_refuses_unknown_arguments_and_files_before_io():
    ops = {op.name: op for op in build_source(SPEC).operations}
    async with served_openapi() as fake:
        config = OpenAPIConfig(spec=fake.spec_url, base_url=fake.url)
        async with OpenAPIClient(config) as client:
            with pytest.raises(OpenAPIRequestError) as caught:
                await client.execute(ops["list-items"], {"page": 1})
            assert str(caught.value) == "unknown argument 'page'"
            with pytest.raises(OpenAPIRequestError, match="require the CLI"):
                await client.execute(ops["upload"], {"file": "/data/item"})
            with pytest.raises(OpenAPIRequestError, match="require the CLI"):
                await client.execute(ops["put-blob"], {"body": "/data/item"})
    assert fake.requests == []


@pytest.mark.asyncio
async def test_execute_strips_one_newline_and_propagates_cancellation(
    monkeypatch,
):
    operation = build_source(SPEC).operations[0]
    config = OpenAPIConfig(spec="spec.yaml", base_url="https://example.org")
    async with OpenAPIClient(config) as client:
        send = AsyncMock(
            side_effect=[
                OpenAPIAnswer(b"hello\n\n", {}),
                asyncio.CancelledError(),
            ]
        )
        monkeypatch.setattr(client, "send", send)
        assert await client.execute(operation, {}) == "hello\n"
        with pytest.raises(asyncio.CancelledError):
            await client.execute(operation, {})
