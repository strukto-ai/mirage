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
from mirage.runtime.js.quickjs.functions import answer, functions_preamble
from mirage.runtime.types import FunctionCall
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
    assert said.endswith(f'({HOST_FD}, ["a__b", "c"], "codex");')


async def _echo(given: Mapping[str, JsonValue]) -> JsonValue:
    return {"got": dict(given)}


async def _fail(given: Mapping[str, JsonValue]) -> JsonValue:
    raise FunctionError("notes__fail", "fail: no")


async def _mcp_fail(given: Mapping[str, JsonValue]) -> JsonValue:
    raise FunctionError("mcp__items__fail", "boom")


async def _broken(given: Mapping[str, JsonValue]) -> JsonValue:
    raise KeyError("a bug")


FUNCTIONS: dict[str, FunctionCall] = {
    "echo": _echo,
    "notes__fail": _fail,
    "mcp__items__fail": _mcp_fail,
    "broken": _broken,
}


async def _asked(line: str) -> JsonValue:
    return json.loads(await answer(FUNCTIONS, line.encode()))


@pytest.mark.asyncio
async def test_a_call_is_answered_with_its_value_on_one_line():
    said = await answer(FUNCTIONS, '["echo", {"text": "a\\nb é"}]'.encode())
    assert said.decode() == '{"value": {"got": {"text": "a\\nb é"}}}'


@pytest.mark.asyncio
async def test_a_failed_call_is_answered_with_the_error_its_program_throws():
    assert await _asked('["notes__fail", {}]') == {
        "error": {"name": "Error", "message": "fail: no"}
    }
    assert await _asked('["mcp__items__fail", {}]') == {
        "error": {"name": "McpToolError", "message": "boom"}
    }


@pytest.mark.asyncio
async def test_a_line_that_is_no_call_an_unknown_name_and_bad_arguments_are_refused():
    for line in ("nope", '["echo"]', '{"echo": {}}'):
        assert await _asked(line) == {
            "error": {
                "name": "TypeError",
                "message": "a call is a name and one object",
            }
        }
    assert await _asked('["toString", {}]') == {
        "error": {
            "name": "ReferenceError",
            "message": "toString is not defined",
        }
    }
    assert await _asked('["echo", [1]]') == {
        "error": {
            "name": "TypeError",
            "message": "echo takes one object of arguments",
        }
    }


@pytest.mark.asyncio
async def test_any_other_failure_is_let_through():
    with pytest.raises(KeyError):
        await answer(FUNCTIONS, b'["broken", {}]')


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
const rows = await tools.notes__list()
log(Array.isArray(rows), rows.length)
log(await notes__add({ text: 'x y' }))
try {
  await tools.notes__add({ text: 'bad' })
} catch (failed) {
  log('failed:', failed.name, failed.message, failed.toolName)
}
const all = await Promise.all(['1', '2', '3'].map((text) => tools.notes__add({ text })))
log(all.join('|'))
log(Object.keys(tools).join(','), typeof text, Object.isFrozen(tools))
"""

CODEX = """
const listed = await tools.notes__list()
text(listed.isError)
text(listed.content[0].text.slice(0, 13))
text(await tools.notes__add({ text: 'bad' }))
text(typeof notes__add + ' ' + typeof log)
"""


@live
@pytest.mark.asyncio
async def test_a_quickjs_program_calls_a_subcommand_on_tools_and_as_a_global():
    assert await _ran_on("claude_code", "prog.mjs", CLAUDE) == (
        0,
        "true 2\nadded x y\nfailed: Error add: refused notes__add\n"
        "added 1|added 2|added 3\nnotes__add,notes__list undefined true\n",
        "",
    )


@live
@pytest.mark.asyncio
async def test_a_quickjs_program_gets_mcp_results_and_text_in_codex_mode():
    assert await _ran_on("codex", "prog.mjs", CODEX) == (
        0,
        'false\n[{"text": "a"\n'
        '{"content":[{"type":"text","text":"add: refused"}],"isError":true}\n'
        "undefined undefined\n",
        "",
    )


@live
@pytest.mark.asyncio
async def test_a_script_gets_the_same_functions_as_a_module():
    script = "tools.notes__add({ text: 'late' }).then((said) => console.log(said))\n"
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
    )
    ws.register_cli("notes", NOTES)
    try:
        said = await ws.tools.call(
            "code_execute", {"language": "js", "code": code}
        )
        return said.text, said.is_error
    finally:
        await ws.close()


@live
@pytest.mark.asyncio
async def test_code_execute_returns_a_js_programs_last_expression_as_claude_code():
    code = (
        "const rows = await tools.notes__list()\n"
        "log('n', rows.length)\n"
        "rows.map((row) => row.text)\n"
    )
    assert await _executed("claude_code", code) == (
        "n 2\n[ 'a', 'b' ]\n",
        False,
    )
    said, failed = await _executed(
        "claude_code", "await notes__add({text: 'bad'})"
    )
    assert failed
    assert said.startswith("Error: add: refused\n")


@live
@pytest.mark.asyncio
async def test_code_execute_runs_a_js_module_that_prints_with_text_as_codex():
    code = (
        "const listed = await tools.notes__list()\n"
        "text(JSON.parse(listed.content[0].text).length)\n"
        "listed.isError\n"
    )
    assert await _executed("codex", code) == ("2\n", False)
