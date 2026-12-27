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

import os
from pathlib import Path

import pytest

from mirage import CodeModeLimits, MountMode, Workspace, code_mode
from mirage.commands.cli.types import CLI
from mirage.commands.spec.types import CommandSpec
from mirage.runtime.errors import FunctionError
from mirage.runtime.js.quickjs import QUICKJS_HOME_ENV, QuickJsRuntime
from mirage.runtime.python.monty import MontyRuntime
from mirage.runtime.types import ScriptSource
from mirage.workspace.code_mode.limits import ProgramBudget

RUNTIMES = pytest.mark.parametrize(
    "runtime",
    [
        "monty",
        pytest.param(
            "quickjs",
            marks=[
                pytest.mark.runtime_assets,
                pytest.mark.skipif(
                    not (
                        Path(os.environ.get(QUICKJS_HOME_ENV, ""))
                        / "qjs-wasi.wasm"
                    ).is_file(),
                    reason=f"{QUICKJS_HOME_ENV} does not contain qjs-wasi.wasm",
                ),
            ],
        ),
    ],
)


def test_program_budget_charges_only_accepted_calls_and_delivered_values():
    notes = []
    budget = ProgramBudget(
        CodeModeLimits(
            max_concurrent_calls=1,
            max_calls=2,
            max_request_bytes=3,
            max_response_bytes=4,
            max_total_request_bytes=5,
            max_total_response_bytes=6,
        ),
        lambda kind, text: notes.append((kind, text)),
    )
    for _ in range(2):
        with pytest.raises(FunctionError, match="REQUEST_BYTES_EXCEEDED"):
            budget.admit("a", 4, 0)
    assert len(notes) == 1 and notes[0][0] == "limit"
    budget.admit("a", 3, 0)
    with pytest.raises(FunctionError, match="CONCURRENT_CALLS_EXCEEDED"):
        budget.admit("b", 2, 1)
    with pytest.raises(FunctionError, match="TOTAL_REQUEST_BYTES_EXCEEDED"):
        budget.admit("b", 3, 0)
    budget.admit("b", 2, 0)
    with pytest.raises(FunctionError, match="TOTAL_CALLS_EXCEEDED"):
        budget.admit("c", 1, 0)
    with pytest.raises(FunctionError, match="RESPONSE_BYTES_EXCEEDED"):
        budget.reply("a", 5)
    budget.reply("b", 4)
    with pytest.raises(FunctionError, match="TOTAL_RESPONSE_BYTES_EXCEEDED"):
        budget.reply("c", 3)
    budget.reply("c", 2)
    assert len(notes) == 6


@pytest.mark.asyncio
@RUNTIMES
async def test_workspace_budget_and_caught_errors_reach_agent(runtime):
    js = runtime == "quickjs"
    program = (
        """try {
  for (let i=0; i<2; i++) await tools.tool_search({ query: 'π' })
} catch (error) { text('caught') }"""
        if js
        else """try:
    for i in range(2):
        await tools['tool_search'](query='π')
except RuntimeError:
    print('caught')"""
    )
    for limits, message in [
        ({"max_calls": 1}, "TOTAL_CALLS_EXCEEDED (2 > 1). Call never started"),
        (
            {"max_calls": 2, "max_request_bytes": 13},
            "REQUEST_BYTES_EXCEEDED (14 > 13)",
        ),
        (
            {
                "max_calls": 2,
                "max_request_bytes": 14,
                "max_response_bytes": 11,
            },
            "RESPONSE_BYTES_EXCEEDED (12 > 11). Call ran but its "
            "response was withheld",
        ),
        (
            {
                "max_calls": 2,
                "max_request_bytes": 14,
                "max_response_bytes": 12,
            },
            "",
        ),
    ]:
        ws = Workspace(
            {},
            mode=MountMode.EXEC,
            machines=[QuickJsRuntime() if js else MontyRuntime()],
            code_mode_limits=limits,
        )
        try:
            tool = code_mode(ws)
            if limits.get("max_calls") == 1:
                assert "limited to 1," in tool.description
            result = await tool.execute({"code": program})
            assert not result.is_error
            if message:
                assert result.text.startswith(
                    "caught\ntool_search: " + message
                )
                assert result.text.count("EXCEEDED") == 1
            else:
                assert result.text == ""
        finally:
            await ws.close()


@pytest.mark.asyncio
@RUNTIMES
async def test_failed_cli_replies_share_program_budget(runtime):
    js = runtime == "quickjs"
    ws = Workspace(
        {},
        mode=MountMode.EXEC,
        machines=[MontyRuntime(), QuickJsRuntime()]
        if js
        else [MontyRuntime()],
        code_mode="claude_code",
        code_mode_limits={
            "max_calls": 3,
            "max_response_bytes": 4,
            "max_total_response_bytes": 4,
        },
    )
    try:
        ws.register_cli(
            "fail",
            CLI(
                spec=CommandSpec(name="fail"),
                script=ScriptSource("raise SystemExit(argv[1])"),
            ),
        )
        code = (
            """for (const message of ['x'.repeat(128), 'π', 'π', 'π']) {
  try { await tools.mcp__fail__fail({args: [message]}) }
  catch (error) { log(error.message) }
}"""
            if js
            else """for message in ['x' * 128, 'π', 'π', 'π']:
    try:
        await tools['mcp__fail__fail'](args=[message])
    except RuntimeError as error:
        print(error)"""
        )
        result = await code_mode(ws, runtime).execute({"code": code})
        assert not result.is_error
        assert "x" * 128 not in result.text
        assert result.text.splitlines() == [
            "mcp__fail__fail: RESPONSE_BYTES_EXCEEDED (130 > 4). Call ran "
            "but its response was withheld. Verify writes before retrying.",
            "π",
            "mcp__fail__fail: TOTAL_RESPONSE_BYTES_EXCEEDED (8 > 4). Call ran "
            "but its response was withheld. Verify writes before retrying.",
            "mcp__fail__fail: TOTAL_CALLS_EXCEEDED (4 > 3). Call never started. "
            "Continue remaining work in a new execution.",
        ]
    finally:
        await ws.close()
