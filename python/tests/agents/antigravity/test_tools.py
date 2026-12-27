import pytest

antigravity = pytest.importorskip("google.antigravity")

from google.antigravity.tools.tool_runner import ToolRunner  # noqa: E402

from mirage import RAMVFS, MountMode, Workspace  # noqa: E402
from mirage.agents.antigravity.tools import mirage_tools  # noqa: E402
from mirage.runtime.python.monty import MontyRuntime  # noqa: E402


@pytest.fixture
def workspace():
    return Workspace({"/": RAMVFS()}, mode=MountMode.WRITE)


@pytest.fixture
def tools(workspace):
    return {tool.__name__: tool for tool in mirage_tools(workspace)}


def test_each_tool_carries_its_description_and_schema(tools):
    shell = tools["shell"]
    assert shell.__doc__
    assert shell.input_schema["type"] == "object"
    assert "command" in shell.input_schema["properties"]


@pytest.mark.asyncio
async def test_shell_runs_in_the_workspace(tools, workspace):
    await workspace.vfs.write("/pipe.txt", b"aaa\nbbb\naaa\n")
    out = await tools["shell"](command="sort -u /pipe.txt | wc -l")
    assert out.strip() == "2"


@pytest.mark.asyncio
async def test_code_execute_runs_in_the_same_session_as_the_file_tools():
    ws = Workspace(
        {"/": RAMVFS()}, mode=MountMode.EXEC, machines=[MontyRuntime()]
    )
    try:
        tools = {tool.__name__: tool for tool in mirage_tools(ws)}
        execute = tools["code_execute"]
        assert "Python" in execute.__doc__
        assert set(execute.input_schema["properties"]) == {
            "code",
            "yield_time_ms",
            "max_output_tokens",
        }
        await tools["write"](path="/total", content="42")
        assert await execute(code="print(open('/total').read())") == "42\n"
        with pytest.raises(antigravity.ToolExecutionError) as failed:
            await execute(code="1 / 0")
        assert failed.value.tool_name == "code_execute"
        assert "ZeroDivisionError" in str(failed.value)
        started = await execute(code="print(42)", yield_time_ms=0)
        cell_id = started.splitlines()[0].split()[-1]
        await ws.shell("python3() { :; }")
        rebuilt = {tool.__name__: tool for tool in mirage_tools(ws)}
        assert "code_execute" not in rebuilt
        assert (
            await rebuilt["code_wait"](cell_id=cell_id)
            == "Script completed\n42\n"
        )
        assert "code_wait" not in {tool.__name__ for tool in mirage_tools(ws)}
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_write_then_read(tools):
    await tools["write"](path="/notes.txt", content="hello\n")
    assert "hello" in await tools["read"](path="/notes.txt")


@pytest.mark.asyncio
async def test_a_failed_call_raises_the_sdk_error(tools):
    with pytest.raises(antigravity.ToolExecutionError) as failed:
        await tools["read"](path="/missing.txt")
    assert failed.value.tool_name == "read"
    assert "not found" in str(failed.value)


@pytest.mark.asyncio
async def test_input_outside_the_schema_never_reaches_the_tool(tools):
    await tools["write"](path="/notes.txt", content="a\nb\nc\n")
    with pytest.raises(antigravity.ToolExecutionError) as refused:
        await tools["read"](path="/notes.txt", offset=-1, limit=4)
    assert refused.value.tool_name == "read"
    assert "Input validation error" in str(refused.value)
    with pytest.raises(antigravity.ToolExecutionError):
        await tools["shell"]()


@pytest.mark.asyncio
async def test_a_tool_the_profile_takes_away_answers_as_the_sdk_error():
    ws = Workspace({"/": RAMVFS()}, mode=MountMode.WRITE)
    write = {tool.__name__: tool for tool in mirage_tools(ws, session_id="ro")}
    ws.create_session("ro", profile={"mounts": {"/": "read"}})
    try:
        with pytest.raises(antigravity.ToolExecutionError) as refused:
            await write["write"](path="/x", content="y")
    finally:
        await ws.close()
    assert "Tool write not found" in str(refused.value)


@pytest.mark.asyncio
async def test_the_sdk_tool_runner_calls_them(workspace):
    runner = ToolRunner(mirage_tools(workspace))
    ok, failed = await runner.process_tool_calls(
        [
            antigravity.types.ToolCall(
                name="shell", args={"command": "echo hi"}, id="1"
            ),
            antigravity.types.ToolCall(
                name="read", args={"path": "/missing.txt"}, id="2"
            ),
        ]
    )
    assert (ok.id, ok.result.strip(), ok.error) == ("1", "hi", None)
    assert failed.id == "2"
    assert "not found" in failed.error
