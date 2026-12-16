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

from mirage import Workspace
from mirage.commands.cli.mcp import mcp_cli
from mirage.vfs.ram import RAMVFS
from tests.fixtures.mcp_server import served_mcp


async def _run(line: str) -> tuple[int, bytes, str]:
    async with served_mcp(catalog=True) as fake:
        config = fake.bearer_config()
        ws = Workspace({"/data": RAMVFS()})
        ws.register_cli("fx", await mcp_cli(config), config)
        try:
            result = await ws.shell(line)
        finally:
            await ws.close()
    return (
        result.exit_code,
        result.stdout or b"",
        (result.stderr or b"").decode(),
    )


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
