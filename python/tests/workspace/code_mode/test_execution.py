import asyncio
import os
from pathlib import Path

import pytest

from mirage import RAMVFS, MountMode, Workspace, code_mode
from mirage.runtime.js.quickjs import QUICKJS_HOME_ENV, QuickJsRuntime
from mirage.runtime.python.monty import MontyRuntime
from mirage.workspace.agent.operations import MirageToolOperations
from mirage.workspace.code_mode.output import CellOutput


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "runtime",
    [
        "monty",
        pytest.param("quickjs", marks=pytest.mark.runtime_assets),
    ],
)
async def test_code_observations_follow_session_and_drain_once(runtime):
    js = runtime == "quickjs"
    if (
        js
        and not (
            Path(os.environ.get(QUICKJS_HOME_ENV, "")) / "qjs-wasi.wasm"
        ).is_file()
    ):
        pytest.skip(f"{QUICKJS_HOME_ENV} does not contain qjs-wasi.wasm")
    ws = Workspace(
        {"/": RAMVFS()},
        mode=MountMode.EXEC,
        machines=[QuickJsRuntime() if js else MontyRuntime()],
    )
    try:
        session = await ws.session("owner")
        code = code_mode(session)
        assert code.wait.name == "code_wait"
        assert "code_wait" in await session.tools.offered()
        assert code.wait.input_schema["required"] == ["cell_id"]
        program = (
            "text('π🐍'); yield_control(); text('last'); exit(); text('wrong')"
            if js
            else "print('π🐍')\nyield_control()\nprint('last')\nexit()\nprint('wrong')"
        )
        started = await code.execute({"code": program})
        cell_id = started.cell_id
        assert cell_id
        assert started.text == f"Script running with cell ID {cell_id}\nπ🐍\n"
        assert (await ws.tools.code_wait(cell_id, terminate=True)).is_error
        result = await MirageToolOperations(session).call(
            "code_wait", {"cell_id": cell_id}
        )
        assert result.text == "Script completed\nlast\n"
        assert not result.is_error and result.cell_id is None
        assert (await code.wait.execute({"cell_id": cell_id})).is_error
        progress = "notify('almost'); " + (
            "text('ok')" if js else "print('ok')"
        )
        notes = []
        answer = await session.tools.code_execute(
            runtime, progress, notify=notes.append
        )
        assert answer.text == "ok\n" and notes == ["almost"]
        assert (
            "[Notification] almost"
            in (await code.execute({"code": progress})).text
        )
        limited = await code.execute(
            {
                "code": "text('abc🐍')" if js else "print('abc🐍')",
                "max_output_tokens": 1,
            }
        )
        assert (
            limited.text
            == "abc\n[Code Mode output truncated, 5 bytes omitted]\n"
        )
        if js:
            args = {"code": '// @exec: {"yield_time_ms": 0}\ntext("done")'}
            result = await code.execute(args)
            assert result.cell_id
            assert (
                await code.wait.execute({"cell_id": result.cell_id})
            ).text == "Script completed\ndone\n"
            for header in (
                "{",
                "[]",
                '{"unknown": 2}',
                '{"yield_time_ms": true}',
            ):
                assert (
                    await code.execute({"code": f"// @exec: {header}\nexit()"})
                ).is_error
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_wait_timeouts_do_not_cancel_the_cell_and_termination_joins_it():
    entered = asyncio.Event()
    gate = asyncio.Event()

    async def blocked():
        entered.set()
        await gate.wait()

    monty = MontyRuntime()
    monty.external_lookup = {"blocked": blocked}
    ws = Workspace({"/": RAMVFS()}, mode=MountMode.EXEC, machines=[monty])
    try:
        code = code_mode(ws)
        first = await code.execute(
            {"code": "await blocked()", "yield_time_ms": 0}
        )
        assert first.cell_id
        args = {"cell_id": first.cell_id}
        await asyncio.wait_for(entered.wait(), 5)
        assert (
            await code.wait.execute({**args, "yield_time_ms": 0})
        ).cell_id == first.cell_id
        pending = asyncio.Task(
            ws.tools.code_wait(first.cell_id),
            loop=asyncio.get_running_loop(),
            eager_start=True,
        )
        assert "active waiter" in (await code.wait.execute(args)).text
        pending.cancel()
        with pytest.raises(asyncio.CancelledError):
            await pending
        assert (
            await code.wait.execute({**args, "terminate": True})
        ).text == "Script terminated\n"
        assert (await code.wait.execute(args)).is_error
        assert (await code.execute({"code": "print('ok')"})).text == "ok\n"
        for key, bad in [
            ("yield_time_ms", -1),
            ("max_output_tokens", None),
            ("max_output_tokens", False),
            ("unknown", 0),
        ]:
            assert (await code.execute({"code": "exit()", key: bad})).is_error
        for args in [
            {},
            {"cell_id": ""},
            {"cell_id": "x", "max_tokens": -1},
            {"cell_id": "x", "terminate": 1},
        ]:
            assert (await code.wait.execute(args)).is_error
    finally:
        gate.set()
        await ws.close()


def test_output_preserves_utf8_and_reports_buffer_loss():
    output = CellOutput()
    data = "π".encode()
    output.append(data[:1])
    assert output.take(None, final=False) == ""
    output.append(data[1:])
    assert output.take(None, final=False) == "π"
    output.append(b"A" * (1024 * 1024 + 4))
    text = output.take(1024 * 1024, final=True)
    assert text.count("A") == 1024 * 1024
    assert "4 bytes omitted" in text


@pytest.mark.asyncio
async def test_progress_after_yield_is_independent_of_wait_and_owned_by_session():
    gate = asyncio.Event()
    delivered = asyncio.Event()
    messages: list[str] = []

    def notify(text: str) -> None:
        messages.append(text)
        delivered.set()

    monty = MontyRuntime()
    monty.external_lookup = {"blocked": gate.wait}
    ws = Workspace({"/": RAMVFS()}, mode=MountMode.EXEC, machines=[monty])
    try:
        session = await ws.session("owner")
        first = await session.tools.code_execute(
            "monty",
            "print('start')\nyield_control()\nawait blocked()\n"
            "notify('progress')\nprint('end')",
            notify=notify,
        )
        assert first.cell_id and first.text.endswith("start\n")
        assert not messages
        gate.set()
        await asyncio.wait_for(delivered.wait(), 5)
        assert messages == ["progress"]
        last = await session.tools.code_wait(first.cell_id)
        assert last.text == "Script completed\nend\n"
        failed = await session.tools.code_execute(
            "monty", "yield_control()\n1 / 0"
        )
        assert failed.cell_id
        error = await session.tools.code_wait(failed.cell_id, max_tokens=1)
        assert error.is_error and "Script failed" in error.text
        assert "truncated" in error.text
        stale = await session.tools.code_execute("monty", "yield_control()")
        assert stale.cell_id
        await ws.close_session("owner")
        reopened = await ws.session("owner")
        assert (await reopened.tools.code_wait(stale.cell_id)).is_error
    finally:
        gate.set()
        await ws.close()
