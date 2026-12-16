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

import copy
import json
import logging
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager

import pytest

from mirage import Workspace
from mirage.commands.cli.openapi import openapi_cli
from mirage.vfs.ram import RAMVFS
from tests.fixtures.openapi_server import (
    BINARY,
    CJK,
    SECRET,
    SPEC,
    UTF16,
    FakeAPI,
    served_openapi,
)

STDERR = {
    "slash": "replace-item: HTTP 301: redirect not followed\n",
    "malformed": (
        "replace-item: request failed: ClientError: the reply is not valid "
        "HTTP\n"
    ),
}


@asynccontextmanager
async def installed(
    flags: bool = False,
) -> AsyncIterator[tuple[Workspace, FakeAPI]]:
    async with served_openapi() as fake:
        config = {"spec": fake.spec_url, "base_url": fake.url, "flags": flags}
        ws = Workspace({"/data": RAMVFS()})
        ws.register_cli("items", await openapi_cli(config), config)
        try:
            yield ws, fake
        finally:
            await ws.close()


async def _run(line: str) -> tuple[int, str, str]:
    async with installed() as (ws, _):
        result = await ws.shell(line)
    return (
        result.exit_code,
        (result.stdout or b"").decode(),
        (result.stderr or b"").decode(),
    )


@pytest.mark.asyncio
async def test_query_and_header_params_reach_the_service():
    code, out, err = await _run(
        """items list-items '{"limit": 2, "X-Trace": "t1"}'"""
    )
    assert (code, err) == (0, "")
    seen = json.loads(out)
    assert seen["method"] == "GET"
    assert seen["query"] == "limit=2"
    assert seen["headers"] == {"x-trace": "t1"}
    assert out.endswith("\n")


@pytest.mark.asyncio
async def test_a_json_body_is_sent_from_the_flat_object():
    code, out, _ = await _run(
        """items create-item '{"name": "pear", "tags": ["a"]}'"""
    )
    seen = json.loads(out)
    assert code == 0
    assert seen["headers"]["content-type"].startswith("application/json")
    assert seen["body"] == '{"name":"pear","tags":["a"]}'


@pytest.mark.asyncio
@pytest.mark.parametrize("flags", [True, False])
async def test_openapi_30_tool_sends_null_and_checks_numeric_bounds(flags):
    document = copy.deepcopy(SPEC)
    body = document["paths"]["/items"]["post"]["requestBody"]
    body["content"]["application/json"]["schema"] = {
        "type": "array",
        "nullable": True,
        "items": {
            "type": "integer",
            "minimum": 0,
            "exclusiveMinimum": True,
            "maximum": 4,
            "exclusiveMaximum": True,
        },
    }
    async with served_openapi() as api:
        config = {"spec": api.spec_url, "base_url": api.url, "flags": flags}
        ws = Workspace({})
        try:
            cli = await openapi_cli(config, document)
            ws.register_cli("items", cli, config, mcp=True)
            create = ws.tools.mcp["mcp__items__create_item"]
            for value in (None, [1, 3]):
                result = await create.execute({"body": value})
                assert not result.is_error, result.text
            for invalid in ("string", [0], [4], [2.5]):
                assert (await create.execute({"body": invalid})).is_error
            assert [r["body"] for r in api.requests] == ["null", "[1,3]"]
        finally:
            await ws.close()


@pytest.mark.asyncio
async def test_a_form_body_and_an_encoded_path_value():
    code, out, _ = await _run(
        "items replace-item "
        """'{"id__path": "a/b", "id": "x", "metadata": {"plan": "pro"}}'"""
    )
    seen = json.loads(out)
    assert code == 0
    assert seen["path"] == "/items/a%2Fb"
    assert seen["body"] == "id=x&metadata%5Bplan%5D=pro"


@pytest.mark.parametrize(
    "name, err",
    [
        ("missing", 'replace-item: HTTP 404: {"error":"no such item"}\n'),
        ("gone", "replace-item: HTTP 404\n"),
    ],
)
@pytest.mark.asyncio
async def test_an_error_status_exits_1_with_the_body(name, err):
    code, out, got = await _run(
        f"""items replace-item '{{"id__path": "{name}"}}'"""
    )
    assert (code, out, got) == (1, "", err)


@pytest.mark.asyncio
async def test_an_unreachable_api_exits_1():
    async with served_openapi() as fake:
        config = {"spec": fake.spec_url, "base_url": "http://127.0.0.1:9"}
        ws = Workspace({"/data": RAMVFS()})
        ws.register_cli("items", await openapi_cli(config), config)
        try:
            result = await ws.shell("items list-items")
        finally:
            await ws.close()
    assert (result.exit_code, result.stdout or b"") == (1, b"")
    assert result.stderr.decode().startswith("list-items: request failed: ")


@pytest.mark.asyncio
async def test_a_reply_past_the_cap_exits_1():
    code, out, err = await _run(
        """items replace-item '{"id__path": "huge"}'"""
    )
    assert (code, out) == (1, "")
    assert err.startswith("replace-item: request failed: ")


@pytest.mark.asyncio
async def test_a_binary_answer_that_reads_as_utf8_gains_no_newline():
    async with installed() as (ws, _):
        result = await ws.shell(
            """items replace-item '{"id__path": "octets"}'"""
        )
    assert (result.exit_code, result.stdout) == (0, b"\x00\x01")


@pytest.mark.asyncio
async def test_a_write_whose_connection_drops_is_not_sent_again():
    async with installed() as (ws, fake):
        result = await ws.shell(
            """items replace-item '{"id__path": "drop", "id": "x"}'"""
        )
    assert result.exit_code == 1
    assert [seen["path"] for seen in fake.requests] == ["/items/drop"]


@pytest.mark.parametrize(
    ("path", "body"),
    [
        ("utf16", UTF16),
        ("utf16le", UTF16[2:]),
        ("decoy", UTF16[2:]),
        ("quoted", UTF16[2:]),
        ("cjk", CJK),
    ],
)
@pytest.mark.asyncio
async def test_a_text_answer_that_is_not_utf8_gains_no_newline(path, body):
    async with installed() as (ws, _):
        result = await ws.shell(
            f"""items replace-item '{{"id__path": "{path}"}}'"""
        )
    assert (result.exit_code, result.stdout) == (0, body)


@pytest.mark.asyncio
async def test_a_binary_answer_is_printed_byte_for_byte():
    async with installed() as (ws, _):
        result = await ws.shell(
            """items replace-item '{"id__path": "binary"}'"""
        )
    assert (result.exit_code, result.stdout) == (0, BINARY)


@pytest.mark.asyncio
async def test_a_redirect_is_not_followed():
    code, out, err = await _run(
        """items replace-item '{"id__path": "moved"}'"""
    )
    assert (code, out) == (1, "")
    assert err == "replace-item: HTTP 302: redirect not followed\n"


@pytest.mark.parametrize("path", ["slash", "malformed"])
@pytest.mark.asyncio
async def test_a_query_auth_key_never_reaches_stderr_or_the_log(path, caplog):
    caplog.set_level(logging.DEBUG, logger="mirage")
    async with served_openapi() as fake:
        config = {
            "spec": fake.spec_url,
            "base_url": fake.url,
            "auth": {"type": "query", "name": "api_key", "token": SECRET},
        }
        ws = Workspace({"/data": RAMVFS()})
        ws.register_cli("items", await openapi_cli(config), config)
        try:
            result = await ws.shell(f"items replace-item --id-path {path}")
        finally:
            await ws.close()
    assert [seen["query"] for seen in fake.requests] == [f"api_key={SECRET}"]
    assert (result.exit_code, result.stdout or b"") == (1, b"")
    assert result.stderr.decode().startswith(STDERR[path])
    assert SECRET not in result.stderr.decode()
    assert SECRET not in caplog.text


@pytest.mark.parametrize(
    "line, err",
    [
        ("items list-items '{nope'", "list-items: invalid JSON\n"),
        ("items list-items '[1]'", "list-items: JSON must be an object\n"),
        ("items list-items '{}' '{}'", "list-items: takes one JSON object\n"),
        (
            """items list-items '{"nope": 1}'""",
            "list-items: unknown argument 'nope'\n",
        ),
        ("items replace-item", "replace-item: missing 'id__path'\n"),
        (
            """items list-items '{"X-Trace": "a\\nb"}'""",
            "list-items: 'X-Trace' cannot hold a line break or NUL\n",
        ),
        (
            """items create-item '{"tags": []}'""",
            "create-item: missing 'name'\n",
        ),
    ],
)
@pytest.mark.asyncio
async def test_a_bad_operand_exits_2_without_a_request(line, err):
    async with installed() as (ws, fake):
        result = await ws.shell(line)
        assert fake.requests == []
    assert result.exit_code == 2
    assert result.stderr.decode() == err


@pytest.mark.parametrize(
    "json_line, flag_line",
    [
        (
            """items list-items '{"limit": 2, "X-Trace": "t1"}'""",
            "items list-items --limit 2 --x-trace t1",
        ),
        (
            """items create-item '{"name": "pear", "tags": ["a", "b,c"]}'""",
            "items create-item --name pear --tags a --tags b,c",
        ),
        (
            "items replace-item "
            """'{"id__path": "a b", "id": "x", "metadata": {"k": "v"}}'""",
            """items replace-item --id-path 'a b' --id x --metadata '{"k": "v"}'""",
        ),
    ],
)
@pytest.mark.asyncio
async def test_options_send_the_request_the_json_object_sends(
    json_line, flag_line
):
    async with installed() as (ws, _):
        by_json = await ws.shell(json_line)
    async with installed(flags=True) as (ws, _):
        by_flags = await ws.shell(flag_line)
    assert (by_flags.exit_code, by_flags.stderr) == (0, None)
    assert by_flags.stdout == by_json.stdout


@pytest.mark.parametrize(
    "line, err",
    [
        (
            "items create-item",
            "items create-item: option '--name' is required\n"
            "Try 'items create-item --help' for more information.\n",
        ),
        (
            "items create-item --nam pear",
            "items create-item: unrecognized option '--nam'\n"
            "Try 'items create-item --help' for more information.\n",
        ),
        (
            "items create-item --name pear extra",
            "create-item: unrecognized arguments: extra\n",
        ),
        (
            "items list-items --limit 9007199254740993",
            "list-items: --limit: 9007199254740993 is past the largest safe "
            "integer\n",
        ),
        (
            "items replace-item --id-path x --metadata '{'",
            "replace-item: --metadata: invalid JSON\n",
        ),
        (
            "items replace-item --id-path ''",
            "replace-item: 'id__path' cannot be ''\n",
        ),
    ],
)
@pytest.mark.asyncio
async def test_a_bad_option_exits_2_without_a_request(line, err):
    async with installed(flags=True) as (ws, fake):
        result = await ws.shell(line)
        assert fake.requests == []
    assert (result.exit_code, result.stderr.decode()) == (2, err)
