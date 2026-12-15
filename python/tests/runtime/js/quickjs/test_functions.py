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
import os
from collections.abc import Mapping
from pathlib import Path

import pytest

from mirage import MountMode, Workspace
from mirage.accessor.base import NOOPAccessor
from mirage.commands.cli.types import CLI, CLIHandler
from mirage.commands.config import Context
from mirage.commands.spec.flag_view import FlagView
from mirage.commands.spec.types import Argument, CommandSpec
from mirage.io import IOResult
from mirage.runtime.errors import FunctionError
from mirage.runtime.js import QuickJsRuntime
from mirage.runtime.js.quickjs import QUICKJS_HOME_ENV
from mirage.runtime.js.quickjs.functions import (
    CALL_LIMIT,
    FunctionCalls,
    functions_preamble,
)
from mirage.runtime.python.monty import MontyRuntime
from mirage.runtime.stored import StoredValues
from mirage.runtime.types import CodeMode, FunctionCall
from mirage.runtime.wasm.constants import HOST_FD
from mirage.types import JsonValue, PathSpec
from mirage.vfs.ram import RAMVFS


def live(test):
    """Select a test needing the real QuickJS WASI build.

    Args:
        test (Callable): the test function.
    """
    root = os.environ.get(QUICKJS_HOME_ENV)
    found = bool(root) and (Path(str(root)) / "qjs-wasi.wasm").is_file()
    test = pytest.mark.runtime_assets(test)
    return pytest.mark.skipif(
        not found,
        reason=f"{QUICKJS_HOME_ENV} does not point at a qjs-wasi.wasm build",
    )(test)


def test_the_preamble_hands_the_guest_its_descriptor_names_and_mode():
    said = functions_preamble(["a__b", "c"], "codex")
    assert said.startswith("std.evalScript(")
    assert said.endswith(f'({HOST_FD}, ["a__b", "c"], "codex", {CALL_LIMIT});')


async def _echo(given: Mapping[str, JsonValue]) -> JsonValue:
    return {"got": dict(given)}


async def _fail(given: Mapping[str, JsonValue]) -> JsonValue:
    raise FunctionError("mcp__notes__fail", "fail: no")


async def _mcp_fail(given: Mapping[str, JsonValue]) -> JsonValue:
    raise FunctionError("mcp__items__fail", "boom")


async def _broken(given: Mapping[str, JsonValue]) -> JsonValue:
    raise KeyError("a bug")


FUNCTIONS: dict[str, FunctionCall] = {
    "echo": _echo,
    "mcp__notes__fail": _fail,
    "mcp__items__fail": _mcp_fail,
    "broken": _broken,
}


async def _asked(line: str, stored: StoredValues | None = None) -> JsonValue:
    kept = StoredValues() if stored is None else stored
    calls = FunctionCalls(FUNCTIONS, kept)
    first = json.loads(await calls.answer(line.encode()))
    if line.startswith('["call"') and "value" in first:
        serial, result = json.loads(await calls.answer(b'["next"]'))
        assert serial == first["value"]
        return result
    return first


@pytest.mark.asyncio
async def test_a_call_is_answered_with_its_value_on_one_line():
    calls = FunctionCalls(FUNCTIONS, StoredValues())
    started = await calls.answer(
        '["call", "echo", {"text": "a\\nb é"}]'.encode()
    )
    assert json.loads(started) == {"value": 1}
    said = await calls.answer(b'["next"]')
    assert said.decode() == '[1,{"value":{"got":{"text":"a\\nb é"}}}]'


@pytest.mark.asyncio
async def test_pending_replies_share_one_utf8_budget_until_read() -> None:
    calls = FunctionCalls(FUNCTIONS, StoredValues(), room=200)
    given = {"text": "é" * 64}
    request = json.dumps(["call", "echo", given], ensure_ascii=False).encode()
    take = b'["next"]'
    refused = {
        "error": {
            "name": "RangeError",
            "message": "pending tool replies exceed max_memory",
        }
    }
    try:
        await calls.answer(request)
        await calls.answer(request)
        await calls.answer(b'["call","mcp__notes__fail",{}]')
        assert json.loads(await calls.answer(take)) == [
            1,
            {"value": {"got": given}},
        ]
        await calls.answer(request)
        assert json.loads(await calls.answer(take)) == [2, refused]
        assert json.loads(await calls.answer(take)) == [3, refused]
        assert json.loads(await calls.answer(take)) == [
            4,
            {"value": {"got": given}},
        ]
    finally:
        await calls.close()


@pytest.mark.asyncio
async def test_catalog_is_lazy_and_separate_from_pending_calls():
    reads = 0

    def catalog() -> JsonValue:
        nonlocal reads
        reads += 1
        return [{"name": "echo", "description": "Echo\n東京"}]

    calls = FunctionCalls(FUNCTIONS, StoredValues(), catalog)
    assert json.loads(await calls.answer(b'["call","echo",{}]')) == {
        "value": 1
    }
    assert reads == 0
    assert json.loads(await calls.answer(b'["catalog"]')) == {
        "value": [{"name": "echo", "description": "Echo\n東京"}]
    }
    assert reads == 1
    assert json.loads(await calls.answer(b'["next"]')) == [
        1,
        {"value": {"got": {}}},
    ]
    assert await _asked('["catalog"]') == {"value": []}


@pytest.mark.asyncio
async def test_a_failed_call_is_answered_with_the_error_its_program_throws():
    assert await _asked('["call", "mcp__notes__fail", {}]') == {
        "error": {"name": "McpToolError", "message": "fail: no"}
    }
    assert await _asked('["call", "mcp__items__fail", {}]') == {
        "error": {"name": "McpToolError", "message": "boom"}
    }


@pytest.mark.asyncio
async def test_a_line_that_is_no_call_an_unknown_name_and_bad_arguments_are_refused():
    for line in ("nope", "[]", '{"echo": {}}'):
        assert await _asked(line) == {
            "error": {
                "name": "TypeError",
                "message": "a request is a JSON list",
            }
        }
    assert await _asked('["call", "echo"]') == {
        "error": {
            "name": "TypeError",
            "message": "a call is a name and one object",
        }
    }
    assert await _asked('["call", "toString", {}]') == {
        "error": {
            "name": "ReferenceError",
            "message": "toString is not defined",
        }
    }
    assert await _asked('["call", "echo", [1]]') == {
        "error": {
            "name": "TypeError",
            "message": "echo takes one object of arguments",
        }
    }


@pytest.mark.asyncio
async def test_a_stored_value_is_loaded_back_and_a_missing_one_is_none():
    stored = StoredValues(room=20)
    assert await _asked('["store", "k", {"a": [1, null]}]', stored) == {}
    assert await _asked('["load", "k"]', stored) == {"value": {"a": [1, None]}}
    assert await _asked('["store", "k", null]', stored) == {}
    assert await _asked('["load", "k"]', stored) == {"value": None}
    assert await _asked('["load", "gone"]', stored) == {}
    assert await _asked('["store", "big", "' + "x" * 30 + '"]', stored) == {
        "error": {
            "name": "RangeError",
            "message": "store: the stored values would pass 20 bytes",
        }
    }
    assert await _asked('["store", 1, 2]', stored) == {
        "error": {"name": "TypeError", "message": "store key must be a string"}
    }


@pytest.mark.asyncio
async def test_a_lone_surrogate_is_stored_and_answered_escaped_as_javascript_does():
    stored = StoredValues(room=11)
    assert await _asked('["store", "s", "\\ud800"]', stored) == {}
    loaded = await FunctionCalls(FUNCTIONS, stored).answer(b'["load", "s"]')
    assert loaded == b'{"value":"\\ud800"}'
    assert await _asked('["store", "s", "\\ud800\\ud800"]', stored) == {
        "error": {
            "name": "RangeError",
            "message": "store: the stored values would pass 11 bytes",
        }
    }


@pytest.mark.asyncio
async def test_ending_a_program_cancels_and_drains_its_outstanding_calls():
    started = asyncio.Event()
    stopped = asyncio.Event()

    async def block(given: Mapping[str, JsonValue]) -> JsonValue:
        started.set()
        try:
            await asyncio.Future()
        finally:
            stopped.set()
        return None

    calls = FunctionCalls({"block": block}, StoredValues())
    assert await calls.answer(b'["next"]') == b"null"
    async with asyncio.timeout(5):
        for serial in range(1, CALL_LIMIT + 1):
            reply = await calls.answer(b'["call", "block", {}]')
            assert json.loads(reply)["value"] == serial
        await started.wait()
        extra = await calls.answer(b'["call", "block", {}]')
        assert json.loads(extra)["error"]["name"] == "RangeError"
        assert await calls.answer(b'["next"]') == b"null"
        await calls.close()
        assert stopped.is_set()


@pytest.mark.asyncio
async def test_any_other_failure_is_let_through():
    with pytest.raises(KeyError):
        await _asked('["call", "broken", {}]')


async def added(
    accessor: NOOPAccessor,
    paths: list[PathSpec],
    texts: list[str],
    ctx: Context,
) -> tuple[bytes | None, IOResult]:
    text = FlagView(ctx.flags, ctx.spec).as_str("text") or ""
    if text == "bad":
        return None, IOResult(exit_code=1, stderr=b"add: refused\n")
    return f"added {text}\n".encode(), IOResult()


async def listed(
    accessor: NOOPAccessor,
    paths: list[PathSpec],
    texts: list[str],
    ctx: Context,
) -> tuple[bytes, IOResult]:
    return b'[{"text": "a"}, {"text": "b"}]\n', IOResult()


NOTES = CLI(
    spec=CommandSpec(
        name="notes",
        subcommands=(
            CommandSpec(
                name="add", arguments=(Argument("--text", required=True),)
            ),
            CommandSpec(name="list"),
        ),
    ),
    handlers={
        "add": CLIHandler(fn=added, write=True),
        "list": CLIHandler(fn=listed),
    },
)


async def _ran_on(mode: str, name: str, program: str) -> tuple[int, str, str]:
    ws = Workspace(
        {"/": RAMVFS()},
        mode=MountMode.EXEC,
        machines=[QuickJsRuntime()],
        code_mode=mode,
    )
    ws.register_cli("notes", NOTES)
    try:
        await ws.shell(f"cat > /{name}", stdin=program.encode())
        ran = await ws.shell(f"node /{name}")
        return ran.exit_code, await ran.stdout_str(), await ran.stderr_str()
    finally:
        await ws.close()


CLAUDE = """
const rows = await tools.mcp__notes__list()
log(Array.isArray(rows), rows.length)
log(await mcp__notes__add({ text: 'x y' }))
try {
  await tools.mcp__notes__add({ text: 'bad' })
} catch (failed) {
  log('failed:', failed.name, failed.message, failed.toolName)
}
const all = await Promise.all(
  ['1', '2', '3'].map((text) => tools.mcp__notes__add({ text })),
)
log(all.join('|'))
log(Object.keys(tools).join(','), typeof text, typeof ALL_TOOLS, Object.isFrozen(tools))
"""

CODEX = """
const found = await tools.tool_search({query: 'notes list', limit: 1})
const [match] = found.tools
text(match.name)
const listed = await tools[match.name]()
text(listed.isError)
text(listed.content[0].text.slice(0, 13))
text(await tools.mcp__notes__add({ text: 'bad' }))
text(typeof mcp__notes__add + ' ' + typeof log)
"""


@live
@pytest.mark.asyncio
async def test_a_quickjs_program_calls_a_subcommand_on_tools_and_as_a_global():
    assert await _ran_on("claude_code", "prog.mjs", CLAUDE) == (
        0,
        "true 2\nadded x y\nfailed: McpToolError add: refused mcp__notes__add\n"
        "added 1|added 2|added 3\n"
        "mcp__notes__add,mcp__notes__list,tool_search undefined undefined true\n",
        "",
    )


@live
@pytest.mark.asyncio
async def test_a_quickjs_program_gets_mcp_results_and_text_in_codex_mode():
    assert await _ran_on("codex", "prog.mjs", CODEX) == (
        0,
        'mcp__notes__list\nfalse\n[{"text": "a"\n'
        '{"content":[{"type":"text","text":"add: refused"}],"isError":true}\n'
        "undefined undefined\n",
        "",
    )


@live
@pytest.mark.asyncio
async def test_all_tools_is_a_per_program_catalog_of_only_the_sessions_tools():
    ws = Workspace({}, mode=MountMode.EXEC, machines=[QuickJsRuntime()])
    try:
        ws.register_cli("notes", NOTES)
        session = await ws.session(
            "reader", profile={"commands": {"notes": {"add": "deny"}}}
        )
        program = """
const catalog = ALL_TOOLS
const notes = ALL_TOOLS.filter(t => t.name.startsWith("mcp__notes__"))
const match = notes.find(t => t.name.endsWith("__list"))
const [hit] = (await tools.tool_search({query: match.name, limit: 1})).tools
text(ALL_TOOLS === catalog)
text(notes.map(t => t.name).sort())
const declared = match.description.includes("declare const tools")
text(declared && match.description === hit.description)
text(JSON.parse((await tools[match.name]()).content[0].text).length)
"""
        for tools, expected in (
            (ws.tools, '["mcp__notes__add","mcp__notes__list"]'),
            (session.tools, '["mcp__notes__list"]'),
        ):
            result = await tools.code_execute("quickjs", program)
            assert not result.is_error, result.text
            assert result.text == f"true\n{expected}\ntrue\n2\n"
    finally:
        await ws.close()


@live
@pytest.mark.asyncio
async def test_a_script_gets_the_same_functions_as_a_module():
    script = (
        "tools.mcp__notes__add({ text: 'late' })"
        ".then((said) => console.log(said))\n"
    )
    assert await _ran_on("claude_code", "prog.js", script) == (
        0,
        "added late\n",
        "",
    )


async def _executed(mode: str, code: str) -> tuple[str, bool]:
    ws = Workspace(
        {"/": RAMVFS()},
        mode=MountMode.EXEC,
        machines=[QuickJsRuntime()],
        code_mode=mode,
        max_env=4096,
    )
    ws.register_cli("notes", NOTES)
    try:
        said = await ws.tools.call(
            "code_execute", {"runtime": "quickjs", "code": code}
        )
        return said.text, said.is_error
    finally:
        await ws.close()


@live
@pytest.mark.asyncio
@pytest.mark.parametrize("mode", ["codex", "claude_code"])
async def test_quickjs_race_observes_completion_before_all_returns_in_input_order(
    mode: CodeMode,
):
    entered = asyncio.Event()
    released = asyncio.Event()

    async def gate(
        accessor: NOOPAccessor,
        paths: list[PathSpec],
        texts: list[str],
        ctx: Context,
    ) -> tuple[bytes, IOResult]:
        step = FlagView(ctx.flags, ctx.spec).as_str("step")
        if step == "slow":
            entered.set()
            await released.wait()
        elif step == "fast":
            await entered.wait()
        elif step == "release":
            released.set()
        return f"{step}\n".encode(), IOResult()

    ws = Workspace(
        {"/": RAMVFS()},
        mode=MountMode.EXEC,
        machines=[QuickJsRuntime()],
        code_mode=mode,
    )
    try:
        ws.register_cli(
            "gate",
            CLI(
                spec=CommandSpec(
                    name="gate", arguments=(Argument("--step", required=True),)
                ),
                handlers={"": CLIHandler(fn=gate)},
            ),
        )
        program = """
const run = step => tools.mcp__gate__gate({step})
const value = result => typeof result === 'string' ? result : result.content[0].text
const calls = [run('slow'), run('fast')]
const winner = await Promise.race(calls)
await run('release')
console.log(value(winner), (await Promise.all(calls)).map(value).join('|'))
"""
        async with asyncio.timeout(15):
            result = await ws.tools.code_execute("quickjs", program)
        assert not result.is_error, result.text
        assert result.text == "fast slow|fast\n"
    finally:
        entered.set()
        released.set()
        await ws.close()


@live
@pytest.mark.asyncio
async def test_sdk_can_pin_one_language_or_let_the_agent_choose():
    ws = Workspace(
        {"/": RAMVFS()},
        mode=MountMode.EXEC,
        machines=[MontyRuntime(), QuickJsRuntime()],
    )
    try:
        both = ws.tools.code_tool()
        assert both is not None
        assert both.input_schema["required"] == ["code", "runtime"]
        assert (await both.execute({"code": "print(1)"})).is_error
        assert (
            await both.execute({"code": "print(1)", "runtime": "host"})
        ).is_error
        py = ws.tools.code_tool("monty")
        assert py is not None
        assert "JavaScript" not in py.description
        assert not (await py.execute({"code": "store('count', 41)"})).is_error
        js = {"code": "text(load('count')+1)", "runtime": "quickjs"}
        assert (await py.execute(js)).is_error
        assert (await both.execute(js)).text == "42\n"
        session = await ws.session(
            "js", profile={"commands": {"python3": "deny"}}
        )
        tool = session.tools.code_tool()
        assert tool is not None
        assert "Python" not in tool.description
        assert tool.input_schema["required"] == ["code"]
        assert (await tool.execute({"code": "text(1)"})).text == "1\n"
    finally:
        await ws.close()


@live
@pytest.mark.asyncio
async def test_code_execute_returns_a_js_programs_last_expression_as_claude_code():
    code = (
        "const rows = await tools.mcp__notes__list()\n"
        "log('n', rows.length)\n"
        "rows.map((row) => row.text)\n"
    )
    assert await _executed("claude_code", code) == (
        "n 2\n[ 'a', 'b' ]\n",
        False,
    )
    said, failed = await _executed(
        "claude_code", "await mcp__notes__add({text: 'bad'})"
    )
    assert failed
    assert said.startswith("McpToolError: add: refused\n")


STORING = """
const refused = []
const values = [NaN, Infinity, () => 1, new Map(), { a: [1, -Infinity] }]
for (const value of [...values, [undefined], 10n]) {
  try {
    store('k', value)
  } catch (error) {
    refused.push(error instanceof TypeError)
  }
}
const loop = {}
loop.self = loop
try {
  store('k', loop)
} catch (error) {
  refused.push(error.message)
}
store('k', { a: undefined, b: 1 })
text(refused.join(' '))
text(load('k'))
try {
  store('big', 'x'.repeat(5000))
} catch (error) {
  text([error instanceof RangeError, error.name, error.message].join(' | '))
}
"""


@live
@pytest.mark.asyncio
async def test_store_refuses_what_json_would_change_and_throws_a_real_range_error():
    assert await _executed("codex", STORING) == (
        "true true true true true true true "
        'Unable to store "k". Only plain serializable objects can be stored.\n'
        '{"b":1}\n'
        "true | RangeError | store: the stored values would pass 4096 bytes\n",
        False,
    )


@live
@pytest.mark.asyncio
async def test_code_execute_runs_a_js_module_that_prints_with_text_as_codex():
    code = (
        "const listed = await tools.mcp__notes__list()\n"
        "text(JSON.parse(listed.content[0].text).length)\n"
        "listed.isError\n"
    )
    assert await _executed("codex", code) == ("2\n", False)
