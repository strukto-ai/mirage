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

import pytest

from mirage.accessor.notion import NotionAccessor
from mirage.commands.cli.builtin.ntn.api import (
    InlineRefusal,
    api,
    classify,
)
from mirage.commands.config import Context
from mirage.core.notion.config import NotionConfig
from mirage.io.stream import yield_bytes
from mirage.io.types import materialize
from mirage.types import JsonValue
from tests.fixtures.notion_workspace import SEARCH

# The accessor of the lines refused before any call reaches Notion.
NOTION = NotionAccessor(NotionConfig(api_key="secret"))
USERS_ME = "/v1/users/me"
BLOCK = "/v1/blocks/:id"
# Top1's paragraph in the unit world.
PARAGRAPH = "b-top1"

# The three accumulators classify() sorts one input token into.
Sorted = tuple[dict[str, JsonValue], dict[str, str], dict[str, str]]


def sorted_inputs(*tokens: str) -> Sorted:
    """Run tokens through classify and return the three accumulators.

    Args:
        *tokens (str): raw `ntn api` inputs.
    """
    body: dict[str, JsonValue] = {}
    params: dict[str, str] = {}
    headers: dict[str, str] = {}
    for token in tokens:
        classify(token, body, params, headers)
    return body, params, headers


def test_precedence_is_order_sensitive():
    # `path:=json` beats `name==value` beats `Header:Value` beats
    # `path=value`, so a value carrying one separator cannot be
    # reclassified by another appearing later in it.
    body, params, headers = sorted_inputs("a:=1", "b==2", "C:3", "d=4")
    assert body == {"a": 1, "d": "4"}
    assert params == {"b": "2"}
    assert headers == {"C": "3"}


def test_a_header_value_may_contain_a_colon():
    _body, _params, headers = sorted_inputs("X-Trace:a:b:c")
    assert headers == {"X-Trace": "a:b:c"}


def test_malformed_typed_input_carries_serdes_own_words():
    # Upstream is a Rust binary and reports serde_json's message, which
    # python's json could not produce ("Expecting property name enclosed
    # in double quotes"). The whole token is echoed, Rust-debug quoted.
    with pytest.raises(InlineRefusal) as caught:
        sorted_inputs("a:={")
    assert caught.value.detail == (
        'invalid JSON value in "a:={": '
        "EOF while parsing an object at line 1 "
        "column 1"
    )


def test_an_input_with_no_separator_is_named_unexpected():
    with pytest.raises(InlineRefusal) as caught:
        sorted_inputs("foo")
    assert caught.value.detail == 'unexpected input: "foo"'


@pytest.mark.asyncio
async def test_inline_headers_reach_the_request(
    notion_workspace, notion_accessor
):
    # Probed on the wire against the real ntn 0.21.9, which sends
    # `X-Foo:bar` as a request header. Recognizing the syntax and then
    # dropping the value is the failure this pins.
    await notion_workspace.run.record_requests("X-Foo", "X-Two")
    await api(
        notion_accessor,
        [],
        ["v1/users/me", "X-Foo:bar", "X-Two:baz"],
        Context(),
    )
    assert await notion_workspace.run.headers("GET", USERS_ME) == [
        {"x-foo": "bar", "x-two": "baz"}
    ]


@pytest.mark.asyncio
async def test_no_inline_header_sends_none(notion_workspace, notion_accessor):
    await notion_workspace.run.record_requests("X-Foo")
    await api(notion_accessor, [], ["v1/users/me"], Context())
    assert await notion_workspace.run.headers("GET", USERS_ME) == [{}]


@pytest.mark.asyncio
@pytest.mark.parametrize("data", ["{", '"\\udc00"', '"\\ud800\\u0041"'])
async def test_malformed_data_matches_upstream_exactly(data):
    # Probed against ntn 0.21.9: exit 1 with this wording, which is
    # neither python's raw JSONDecodeError nor a generic usage error.
    out, io = await api(
        NOTION, [], ["v1/search"], Context(flags={"data": data})
    )
    assert out is None
    assert io.exit_code == 1
    assert io.stderr == b"error: Invalid JSON from --data\n"


@pytest.mark.asyncio
async def test_a_non_object_data_is_sent_rather_than_refused(
    notion_workspace, notion_accessor
):
    # There is no client-side object check upstream: probed on the wire,
    # `-d '[]'` POSTs the array. mirage used to refuse it as a usage
    # error, which meant a line the real CLI accepts exited 2 here.
    _out, io = await api(
        notion_accessor, [], ["v1/search"], Context(flags={"data": "[]"})
    )
    assert io.exit_code == 0
    assert await notion_workspace.run.bodies("POST", SEARCH) == [[]]


@pytest.mark.asyncio
async def test_an_empty_data_object_still_posts(
    notion_workspace, notion_accessor
):
    # `{}` is falsy, and inferring the method from truthiness sent this
    # as a GET. Upstream posts it: the presence of a body source decides
    # the method, not whether the body has anything in it.
    await api(
        notion_accessor, [], ["v1/search"], Context(flags={"data": "{}"})
    )
    assert await notion_workspace.run.bodies("POST", SEARCH) == [{}]


@pytest.mark.asyncio
async def test_data_and_inline_body_conflict():
    _out, io = await api(
        NOTION, [], ["v1/search", "a=1"], Context(flags={"data": "{}"})
    )
    assert io.exit_code == 5
    assert io.stderr.decode() == (
        "error: Request body can come from only one source, but got: "
        "--data, inline body inputs.\n"
        "  hint: Use only one of: stdin JSON, `--data`, or "
        "`path=value` / `path:=json` inputs.\n"
    )


@pytest.mark.asyncio
async def test_the_pipe_is_a_body_source_and_outranks_data():
    # Upstream names the sources in a fixed order and validates the pipe
    # first, so a malformed pipe wins over a conflict it is part of.
    _out, io = await api(
        NOTION,
        [],
        ["v1/search"],
        Context(flags={"data": "{}"}, stdin=yield_bytes(b'{"q":1}')),
    )
    assert io.exit_code == 5
    assert io.stderr.decode().splitlines()[0] == (
        "error: Request body can come from only one source, but got: "
        "stdin JSON, --data."
    )


@pytest.mark.asyncio
async def test_malformed_stdin_is_its_own_exit_one():
    _out, io = await api(
        NOTION, [], ["v1/search"], Context(stdin=yield_bytes(b"{"))
    )
    assert io.exit_code == 1
    assert io.stderr == b"error: Invalid JSON from stdin\n"


@pytest.mark.asyncio
async def test_blank_stdin_is_not_a_body_source(
    notion_workspace, notion_accessor
):
    # The conformance harness closes stdin and every other line would
    # otherwise report a conflict it never asked for.
    _out, io = await api(
        notion_accessor,
        [],
        ["v1/search"],
        Context(flags={"data": "{}"}, stdin=yield_bytes(b"  \n")),
    )
    assert io.exit_code == 0
    assert await notion_workspace.run.bodies("POST", SEARCH) == [{}]


@pytest.mark.asyncio
async def test_an_empty_data_names_its_own_refusal():
    _out, io = await api(
        NOTION, [], ["v1/search"], Context(flags={"data": "  "})
    )
    assert io.exit_code == 5
    assert io.stderr.decode() == (
        "error: --data requires a valid JSON value.\n"
        '  hint: Pass a JSON string such as `--data \'{"foo":"bar"}\'`, '
        "a file such as `--data @body.json`, or stdin with `--data @-`.\n"
    )


@pytest.mark.asyncio
async def test_an_inline_refusal_carries_the_hint_and_exits_five():
    _out, io = await api(NOTION, [], ["v1/search", "a:={"], Context())
    assert io.exit_code == 5
    assert io.stderr.decode() == (
        "error: Failed to parse inline request input: invalid JSON value "
        'in "a:={": EOF while parsing an object at line 1 column 1\n'
        "  hint: Use `Header:Value`, `name==value`, `path=value`, or "
        "`path:=json`.\n"
    )


@pytest.mark.asyncio
async def test_a_query_parameter_survives_a_non_get(
    notion_workspace, notion_accessor
):
    # `name==value` is a query parameter whatever the method is. The
    # non-GET path used to drop params entirely.
    await api(notion_accessor, [], ["v1/search", "a=1", "q==2"], Context())
    assert await notion_workspace.run.params("POST", SEARCH) == [{"q": "2"}]
    assert await notion_workspace.run.bodies("POST", SEARCH) == [{"a": "1"}]


@pytest.mark.asyncio
async def test_body_infers_post_and_output_is_compact(
    notion_workspace, notion_accessor
):
    await notion_workspace.run.answer_next(
        "POST", SEARCH, 200, {"b": 1, "a": 2}
    )
    out, _io = await api(
        notion_accessor, [], ["v1/search", "query=x"], Context()
    )
    assert await notion_workspace.run.requests() == ["POST /v1/search"]
    assert await notion_workspace.run.bodies("POST", SEARCH) == [
        {"query": "x"}
    ]
    # Compact and key-sorted, the upstream serializer for `ntn api`,
    # with the trailing newline the real binary emits.
    assert (await materialize(out)) == b'{"a":2,"b":1}\n'


@pytest.mark.asyncio
async def test_delete_is_a_reachable_method(notion_workspace, notion_accessor):
    # `DELETE /v1/blocks/{id}` is the only delete verb the public API has,
    # and it is the one the MCP tool surface exposes as
    # API-delete-a-block, so a table without it leaves an agent no way to
    # remove anything. It reached the user as `unsupported method: DELETE`
    # (exit 2) where the real binary trashes the block.
    out, io = await api(
        notion_accessor,
        [],
        [f"v1/blocks/{PARAGRAPH}"],
        Context(flags={"method": "delete"}),
    )
    assert io.exit_code == 0
    assert await notion_workspace.run.requests() == [
        f"DELETE /v1/blocks/{PARAGRAPH}"
    ]
    # No body source on the line, so nothing is invented for one.
    assert await notion_workspace.run.bodies("DELETE", BLOCK) == [None]
    printed = await materialize(out)
    block = json.loads(printed)
    assert block["in_trash"] is True
    assert printed == (
        json.dumps(block, sort_keys=True, separators=(",", ":")).encode()
        + b"\n"
    )
