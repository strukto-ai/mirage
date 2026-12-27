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

import pytest

from mirage import RAMVFS, MountMode, Workspace
from mirage.agents.agno import MirageToolkit
from mirage.runtime.python.monty import MontyRuntime


@pytest.fixture
def workspace():
    ws = Workspace({"/": RAMVFS()}, mode=MountMode.WRITE)
    yield ws
    asyncio.run(ws.close())


@pytest.fixture
def toolkit(workspace):
    return MirageToolkit(workspace)


def test_registers_sync_and_async_tools(toolkit):
    expected = {"shell", "read", "write", "edit", "ls", "grep", "glob"}
    assert set(toolkit.functions) == expected
    assert set(toolkit.async_functions) == expected
    with pytest.raises(KeyError, match="code_execute"):
        toolkit.code_execute("print(1)")
    with pytest.raises(KeyError, match="code_wait"):
        toolkit.code_wait("missing")


@pytest.mark.asyncio
async def test_sync_and_async_code_tools_share_the_sessions_schema_and_state():
    ws = Workspace(
        {"/": RAMVFS()}, mode=MountMode.EXEC, machines=[MontyRuntime()]
    )
    try:
        toolkit = MirageToolkit(
            ws, include_tools=["code_execute", "code_wait"]
        )
        sync = toolkit.functions["code_execute"]
        asynchronous = toolkit.async_functions["code_execute"]
        for registered in (sync, asynchronous):
            function = registered.model_copy()
            assert function.skip_entrypoint_processing
            function.process_entrypoint()
            assert "Python" in function.description
            assert set(function.parameters["properties"]) == {
                "code",
                "yield_time_ms",
                "max_output_tokens",
            }
            assert function.parameters["required"] == ["code"]
        await asyncio.to_thread(sync.entrypoint, code="store('n', 41)")
        assert (
            await asynchronous.entrypoint(code="print(load('n')+1)") == "42\n"
        )
        rejected = await toolkit.acode_execute("print(2)", "quickjs")
        assert "unexpected argument" in rejected
        started = await asyncio.to_thread(
            sync.entrypoint, code="print(42)", yield_time_ms=0
        )
        cell = started.splitlines()[0].split()[-1]
        wait = toolkit.async_functions["code_wait"]
        assert wait.parameters["required"] == ["cell_id"]
        await toolkit.ashell("python3() { :; }")
        rebuilt = MirageToolkit(ws)
        assert "code_execute" not in rebuilt.functions
        assert rebuilt.functions["code_wait"].parameters == wait.parameters
        assert (
            await rebuilt.async_functions["code_wait"].entrypoint(cell_id=cell)
            == "Script completed\n42\n"
        )
        assert "code_wait" not in MirageToolkit(ws).functions
        await toolkit.ashell("unset -f python3")
        assert "not found" in await asyncio.to_thread(toolkit.code_wait, cell)
    finally:
        await ws.close()


def test_sync_tools(toolkit):
    assert toolkit.write("/notes/hello.txt", "hello world\n") == (
        "Written: /notes/hello.txt"
    )
    assert toolkit.read("/notes/hello.txt") == "     1\thello world\n"
    assert toolkit.edit("/notes/hello.txt", "world", "there").startswith(
        "Edited:"
    )
    assert toolkit.ls("/notes") == "hello.txt\n"
    assert toolkit.grep("THERE", "/notes", ignore_case=True) == (
        "/notes/hello.txt:1:hello there\n"
    )
    assert toolkit.glob("**/*.txt") == "/notes/hello.txt\n"
    assert toolkit.shell("find /notes -type f | wc -l") == "1\n"


@pytest.mark.asyncio
async def test_async_tools(toolkit):
    await toolkit.awrite("/notes/hello.txt", "hello async\n")
    assert await toolkit.aread("/notes/hello.txt") == "     1\thello async\n"
    assert await toolkit.als("/notes") == "hello.txt\n"
    assert await toolkit.agrep("hello", "/notes") == (
        "/notes/hello.txt:1:hello async\n"
    )
    assert await toolkit.aglob("*.txt", "/notes") == "/notes/hello.txt\n"
    assert await toolkit.ashell("find /notes -type f | wc -l") == "1\n"


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("name", "args"),
    [
        ("shell", ("echo nested",)),
        ("read", ("/file",)),
        ("write", ("/file", "text")),
        ("edit", ("/file", "old", "new")),
        ("ls", ("/",)),
        ("grep", ("pattern", "/")),
        ("glob", ("*",)),
    ],
)
async def test_sync_tool_recommends_its_async_method(toolkit, name, args):
    with pytest.raises(RuntimeError, match=f"await a{name}"):
        getattr(toolkit, name)(*args)
    assert await toolkit.ashell("echo next") == "next\n"


@pytest.mark.asyncio
async def test_tools_act_as_the_session():
    ws = Workspace(
        {"/": RAMVFS(), "/vault": RAMVFS()},
        mode=MountMode.WRITE,
        profiles={"guarded": {"paths": {"hide": ["/vault"]}}},
    )
    await ws.shell("echo key > /vault/key.txt")
    ws.create_session("agent", profile="guarded")
    try:
        text = await MirageToolkit(ws, session_id="agent").aread(
            "/vault/key.txt"
        )
    finally:
        await ws.close()
    assert text == "Error: file '/vault/key.txt' not found"
