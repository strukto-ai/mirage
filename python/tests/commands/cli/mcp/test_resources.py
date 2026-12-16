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

import base64
import json
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager

import pytest

from mirage import Workspace
from mirage.commands.cli.mcp import mcp_cli
from mirage.commands.cli.mcp.build import build_cli, mcp_source
from mirage.commands.cli.mcp.types import MCPSource, MCPTool
from mirage.vfs.ram import RAMVFS
from tests.fixtures.mcp_server import LOGO, served_mcp


@asynccontextmanager
async def installed(catalog: bool = True) -> AsyncIterator[Workspace]:
    async with served_mcp(catalog=catalog) as fake:
        config = fake.bearer_config()
        ws = Workspace({"/data": RAMVFS()})
        ws.register_cli("fx", await mcp_cli(config), config)
        try:
            yield ws
        finally:
            await ws.close()


async def _run(line: str) -> tuple[int, bytes, str]:
    async with installed() as ws:
        result = await ws.shell(line)
    return (
        result.exit_code,
        result.stdout or b"",
        (result.stderr or b"").decode(),
    )


@pytest.mark.asyncio
async def test_a_server_with_resources_and_prompts_gains_four_subcommands():
    async with served_mcp(catalog=True) as fake:
        source = await mcp_source(fake.bearer_config())
    assert (source.resources, source.prompts) == (True, True)
    names = [spec.name for spec in build_cli(source).spec.subcommands]
    assert names[-4:] == [
        "list-resources",
        "read-resource",
        "list-prompts",
        "get-prompt",
    ]


@pytest.mark.asyncio
async def test_a_server_without_them_gains_none():
    async with served_mcp() as fake:
        source = await mcp_source(fake.bearer_config())
    assert (source.resources, source.prompts) == (False, False)
    names = [spec.name for spec in build_cli(source).spec.subcommands]
    assert "list-resources" not in names


def test_a_tool_keeps_a_name_a_subcommand_would_take():
    tool = MCPTool("read_resource", "Read.", {"type": "object"}, {})
    cli = build_cli(MCPSource("S", (tool,), resources=True))
    names = [spec.name for spec in cli.spec.subcommands]
    assert names == ["read-resource", "list-resources"]
    assert cli.handlers["read-resource"].fn.func.__name__ == "call_tool"


def test_resources_alone_make_a_cli():
    cli = build_cli(MCPSource("S", (), resources=True))
    assert [spec.name for spec in cli.spec.subcommands] == [
        "list-resources",
        "read-resource",
    ]


@pytest.mark.asyncio
async def test_list_resources_prints_resources_then_templates_one_a_line():
    code, out, err = await _run("fx list-resources")
    assert (code, err) == (0, "")
    assert [json.loads(line) for line in out.decode().splitlines()] == [
        {
            "uri": "items://catalog/apple.txt",
            "name": "apple",
            "mimeType": "text/plain",
            "size": 6,
        },
        {"uri": "items://logo.png", "name": "logo", "mimeType": "image/png"},
        {"uriTemplate": "items://catalog/{name}.txt", "name": "item"},
    ]


@pytest.mark.asyncio
async def test_read_resource_prints_text_and_a_lone_blob_as_bytes():
    assert await _run("fx read-resource items://catalog/pear.txt") == (
        0,
        b"pear!\n",
        "",
    )
    assert await _run("fx read-resource items://logo.png") == (
        0,
        base64.b64decode(LOGO),
        "",
    )


@pytest.mark.asyncio
async def test_read_resource_of_nothing_exits_1_naming_the_server_error():
    code, out, err = await _run("fx read-resource items://nope")
    assert (code, out) == (1, b"")
    assert err.startswith("read-resource: MCP server failed: ")
    assert err.endswith("no resource items://nope\n")
    assert "Error:" not in err


@pytest.mark.asyncio
async def test_get_prompt_fills_its_arguments_and_prints_each_message():
    code, out, err = await _run(
        "fx get-prompt summarize --arg item=pear --arg tone=brief"
    )
    assert (code, err) == (0, "")
    assert out == (
        b"user: Summarize pear, brief.\n"
        b"assistant: [image: image/png, 4 bytes]\n"
    )


@pytest.mark.asyncio
async def test_list_prompts_prints_each_prompt_and_its_arguments():
    code, out, _ = await _run("fx list-prompts")
    assert code == 0
    assert json.loads(out) == {
        "name": "summarize",
        "description": "Summarize an item.",
        "arguments": [{"name": "item", "required": True}, {"name": "tone"}],
    }


@pytest.mark.parametrize(
    "line, code, err",
    [
        (
            "fx get-prompt summarize --arg item",
            2,
            "get-prompt: --arg: expected KEY=VALUE, got 'item'\n",
        ),
        ("fx get-prompt summarize", 1, "get-prompt: MCP server failed: "),
    ],
)
@pytest.mark.asyncio
async def test_get_prompt_refuses_a_bad_pair_and_reports_a_refusal(
    line, code, err
):
    got_code, out, got_err = await _run(line)
    assert (got_code, out) == (code, b"")
    assert got_err.startswith(err)
