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

from mirage import MountMode, Workspace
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
async def installed() -> AsyncIterator[tuple[Workspace, FakeAPI]]:
    async with served_openapi() as fake:
        config = {"spec": fake.spec_url, "base_url": fake.url}
        ws = Workspace({"/data": (RAMVFS(), MountMode.WRITE)})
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
    code, out, err = await _run("items list-items --limit 2 --x-trace t1")
    assert (code, err) == (0, "")
    seen = json.loads(out)
    assert seen["method"] == "GET"
    assert seen["query"] == "limit=2"
    assert seen["headers"] == {"x-trace": "t1"}
    assert out.endswith("\n")


@pytest.mark.asyncio
async def test_a_json_body_is_sent_from_the_flat_object():
    code, out, _ = await _run(
        "items create-item --name pear --tags a --tags b,c"
    )
    seen = json.loads(out)
    assert code == 0
    assert seen["headers"]["content-type"].startswith("application/json")
    assert seen["body"] == '{"name":"pear","tags":["a","b,c"]}'


@pytest.mark.asyncio
async def test_openapi_30_tool_sends_null_and_checks_numeric_bounds():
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
        config = {"spec": api.spec_url, "base_url": api.url}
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
        "items replace-item --id-path a/b --id x "
        """--metadata '{"plan": "pro"}'"""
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
    code, out, got = await _run(f"items replace-item --id-path {name}")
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
    code, out, err = await _run("items replace-item --id-path huge")
    assert (code, out) == (1, "")
    assert err.startswith("replace-item: request failed: ")


@pytest.mark.asyncio
async def test_a_binary_answer_that_reads_as_utf8_gains_no_newline():
    async with installed() as (ws, _):
        result = await ws.shell("items replace-item --id-path octets")
    assert (result.exit_code, result.stdout) == (0, b"\x00\x01")


@pytest.mark.asyncio
async def test_a_write_whose_connection_drops_is_not_sent_again():
    async with installed() as (ws, fake):
        result = await ws.shell("items replace-item --id-path drop --id x")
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
        result = await ws.shell(f"items replace-item --id-path {path}")
    assert (result.exit_code, result.stdout) == (0, body)


@pytest.mark.asyncio
async def test_a_binary_answer_is_printed_byte_for_byte():
    async with installed() as (ws, _):
        result = await ws.shell("items replace-item --id-path binary")
    assert (result.exit_code, result.stdout) == (0, BINARY)


@pytest.mark.asyncio
async def test_a_redirect_is_not_followed():
    code, out, err = await _run("items replace-item --id-path moved")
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
        (
            "items list-items --x-trace 'a\nb'",
            "list-items: 'X-Trace' cannot hold a line break or NUL\n",
        ),
    ],
)
@pytest.mark.asyncio
async def test_a_bad_option_exits_2_without_a_request(line, err):
    async with installed() as (ws, fake):
        result = await ws.shell(line)
        assert fake.requests == []
    assert (result.exit_code, result.stderr.decode()) == (2, err)


@pytest.mark.asyncio
async def test_a_multipart_file_field_sends_a_workspace_file():
    async with installed() as (ws, fake):
        await ws.shell("printf 'hello' > /data/note.txt")
        result = await ws.shell(
            "items upload --file /data/note.txt --title 'My note'"
        )
        sent = fake.requests[-1]
    assert (result.exit_code, result.stderr) == (0, None)
    boundary = sent["headers"]["content-type"].split("boundary=")[1]
    assert sent["headers"]["content-type"].startswith("multipart/form-data;")
    assert sent["body"] == (
        f"--{boundary}\r\n"
        'Content-Disposition: form-data; name="file"; filename="note.txt"\r\n'
        "Content-Type: application/octet-stream\r\n\r\nhello\r\n"
        f"--{boundary}\r\n"
        'Content-Disposition: form-data; name="title"\r\n\r\nMy note\r\n'
        f"--{boundary}--\r\n"
    )


@pytest.mark.asyncio
async def test_a_file_part_takes_the_type_its_encoding_names():
    async with installed() as (ws, fake):
        await ws.shell("printf 'png' > /data/me.png")
        result = await ws.shell(
            "items set-avatar --constructor /data/me.png --notes 'a,b' "
            "--label abc"
        )
        sent = fake.requests[-1]
    assert (result.exit_code, result.stderr) == (0, None)
    boundary = sent["headers"]["content-type"].split("boundary=")[1]
    assert sent["body"] == (
        f"--{boundary}\r\n"
        'Content-Disposition: form-data; name="constructor"; '
        'filename="me.png"\r\n'
        "Content-Type: image/png\r\n\r\npng\r\n"
        f"--{boundary}\r\n"
        'Content-Disposition: form-data; name="notes"\r\n'
        "Content-Type: text/csv\r\n\r\na,b\r\n"
        f"--{boundary}\r\n"
        'Content-Disposition: form-data; name="label"\r\n'
        'Content-Type: application/json\r\n\r\n"abc"\r\n'
        f"--{boundary}--\r\n"
    )


@pytest.mark.asyncio
async def test_a_missing_file_exits_2_without_a_request():
    async with installed() as (ws, fake):
        result = await ws.shell("items upload --file /data/none.txt")
        assert fake.requests == []
    assert (result.exit_code, result.stderr.decode()) == (
        2,
        "upload: read /data/none.txt: No such file or directory\n",
    )


@pytest.mark.asyncio
async def test_a_raw_body_comes_from_stdin():
    async with installed() as (ws, fake):
        result = await ws.shell("printf 'a\\0b' | items put-blob")
        sent = fake.requests[-1]
        empty = await ws.shell("items put-blob")
    assert result.exit_code == 0
    assert (sent["headers"]["content-type"], sent["body"]) == (
        "application/octet-stream",
        "a\x00b",
    )
    assert empty.exit_code == 0
    assert json.loads(empty.stdout)["body"] == ""


@pytest.mark.parametrize("extra", ["", " --linked 1"])
@pytest.mark.asyncio
async def test_page_all_reads_every_page_one_line_each(extra):
    code, out, err = await _run(f"items list-pages --page-all{extra}")
    assert (code, err) == (0, "")
    assert [json.loads(line)["data"] for line in out.splitlines()] == [
        ["r1", "r2"],
        ["r3", "r4"],
        ["r5"],
    ]


@pytest.mark.parametrize("extra", ["", " --linked 1"])
@pytest.mark.asyncio
async def test_page_all_sends_every_page_the_header_params(extra):
    async with installed() as (ws, fake):
        result = await ws.shell(
            f"items list-pages --page-all --x-tenant acme{extra}"
        )
        tenants = [
            sent["headers"].get("x-tenant")
            for sent in fake.requests
            if sent["path"] == "/pages"
        ]
    assert (result.exit_code, tenants) == (0, ["acme", "acme", "acme"])


@pytest.mark.asyncio
async def test_page_all_stops_once_its_pages_pass_the_reply_cap():
    code, out, err = await _run("items list-pages --page-all --pad 9000000")
    assert (code, err) == (
        1,
        "list-pages: the pages passed 16777216 bytes; lower --max-pages\n",
    )
    assert [json.loads(line)["data"] for line in out.splitlines()] == [
        ["r1", "r2"],
        ["r3", "r4"],
    ]


@pytest.mark.parametrize(
    "fault, code, out, err",
    [
        ("repeat", 0, '{"data":["r1","r2"],"next_cursor":"0"}\n', ""),
        (
            "broken",
            1,
            '{"data":["r1","r2"],"next_cursor":"2"}\n',
            'list-pages: HTTP 503: {"error":"broken"}\n',
        ),
        ("text", 0, "not json", ""),
    ],
)
@pytest.mark.asyncio
async def test_page_all_stops_at_a_repeat_a_failure_or_a_page_not_json(
    fault, code, out, err
):
    assert await _run(f"items list-pages --page-all --fault {fault}") == (
        code,
        out,
        err,
    )


@pytest.mark.asyncio
async def test_page_all_stops_at_a_next_url_it_followed_before():
    code, out, err = await _run(
        "items list-pages --page-all --linked 1 --fault repeat"
    )
    assert (code, err) == (0, "")
    assert [json.loads(line)["served"] for line in out.splitlines()] == [1, 2]


@pytest.mark.parametrize(
    "path, body", [("nul", b"a\x00b"), ("latin1", b"caf\xe9")]
)
@pytest.mark.asyncio
async def test_a_text_answer_that_is_not_utf8_gets_no_newline(path, body):
    async with installed() as (ws, _):
        result = await ws.shell(f"items replace-item --id-path {path}")
    assert (result.exit_code, result.stdout) == (0, body)


@pytest.mark.asyncio
async def test_max_pages_stops_early_and_one_page_is_the_default():
    code, out, _ = await _run("items list-pages --page-all --max-pages 2")
    assert (code, len(out.splitlines())) == (0, 2)
    code, out, _ = await _run("items list-pages")
    assert (code, json.loads(out)["next_cursor"]) == (0, "2")
    code, _, err = await _run("items list-pages --page-all --max-pages 0")
    assert (code, err) == (2, "list-pages: --max-pages must be at least 1\n")


@pytest.mark.asyncio
async def test_an_operations_own_page_all_input_is_sent_not_paged():
    document = {
        "openapi": "3.1.0",
        "info": {"title": "Search", "version": "1"},
        "paths": {
            "/search": {
                "get": {
                    "operationId": "search",
                    "summary": "Search.",
                    "parameters": [
                        {
                            "name": "page_all",
                            "in": "query",
                            "schema": {"type": "boolean"},
                        }
                    ],
                }
            }
        },
    }
    async with served_openapi() as fake:
        config = {"spec": fake.spec_url, "base_url": fake.url}
        ws = Workspace({"/data": RAMVFS()})
        ws.register_cli("api", await openapi_cli(config, document), config)
        try:
            result = await ws.shell("api search --page-all")
            sent = fake.requests[-1]
        finally:
            await ws.close()
    assert (result.exit_code, result.stderr) == (0, None)
    assert (sent["path"], sent["query"]) == ("/search", "page_all=true")


@pytest.mark.asyncio
async def test_only_a_get_takes_page_all():
    code, _, err = await _run("items put-blob --page-all")
    assert code == 2
    assert "--page-all" in err


@pytest.mark.parametrize("issued", [[], ["stale-token"]])
@pytest.mark.asyncio
async def test_oauth_sends_the_granted_token_renewing_a_refused_one(issued):
    async with served_openapi() as fake:
        fake.issue.extend(issued)
        config = {
            "spec": fake.spec_url,
            "base_url": fake.url,
            "oauth": {
                "client_id": "fixture-client",
                "client_secret": "fixture-secret",
                "token_url": f"{fake.url}/oauth/token",
                "scope": "items",
            },
        }
        ws = Workspace({"/data": RAMVFS()})
        ws.register_cli("items", await openapi_cli(config), config)
        try:
            result = await ws.shell("items list-items")
        finally:
            await ws.close()
    assert result.exit_code == 0
    assert json.loads(result.stdout)["headers"]["authorization"] == (
        "Bearer oauth-token"
    )
    assert fake.grants == ["grant_type=client_credentials&scope=items"] * (
        1 + len(issued)
    )
