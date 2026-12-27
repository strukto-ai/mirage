import asyncio
import os
from pathlib import Path

import pytest

from mirage import RAMVFS, MountMode, Workspace, code_mode
from mirage.concurrency.limiter import owned_task
from mirage.runtime.js.quickjs import QUICKJS_HOME_ENV, QuickJsRuntime
from mirage.runtime.python.monty import MontyRuntime
from mirage.workspace.agent.operations import MirageToolOperations
from mirage.workspace.code_mode.input import parse_source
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


@pytest.mark.asyncio
@pytest.mark.parametrize("abort", [False, True])
async def test_termination_delivers_pending_output_once_and_releases_cell(
    abort,
):
    gate = asyncio.Event()
    ws = Workspace({"/": RAMVFS()}, mode=MountMode.EXEC)

    async def start(control):
        await gate.wait()
        control("limit", "last warning")
        return await ws.shell(":", stream=True)

    try:
        first = await ws._code_cells.run(
            ws.default_session_id, start, 0, None, None
        )
        assert first.cell_id
        waiting = owned_task(ws.tools.code_wait(first.cell_id))
        stopping = owned_task(
            ws.tools.code_wait(first.cell_id, terminate=True)
        )
        if abort:
            waiting.cancel()
            with pytest.raises(asyncio.CancelledError):
                await waiting
        gate.set()
        terminal = "Script terminated\n"
        if not abort:
            assert (await waiting).text == terminal + "last warning\n"
        assert (await stopping).text == terminal + (
            "last warning\n" if abort else ""
        )
        assert (await ws.tools.code_wait(first.cell_id)).is_error
    finally:
        gate.set()
        await ws.close()


def test_workspace_close_cancels_a_cell_when_its_paused_loop_resumes():
    monty = MontyRuntime()
    monty.external_lookup = {"blocked": asyncio.Event().wait}
    ws = Workspace({"/": RAMVFS()}, mode=MountMode.EXEC, machines=[monty])
    with asyncio.Runner() as owner:
        first = owner.run(
            ws.tools.code_execute("monty", "yield_control()\nawait blocked()")
        )
        assert first.cell_id
        cell = ws._code_cells._cells[first.cell_id]
        asyncio.run(asyncio.wait_for(ws.close(), 5))
        owner.run(asyncio.wait_for(cell.task, 5))
        assert cell.terminating and cell.finished
        assert not ws.process_table.live()


@pytest.mark.asyncio
async def test_sync_context_exit_cancels_a_cell_on_the_blocked_caller_loop():
    entered = asyncio.Event()
    gate = asyncio.Event()

    async def blocked():
        entered.set()
        await gate.wait()

    monty = MontyRuntime()
    monty.external_lookup = {"blocked": blocked}
    ws = Workspace({"/": RAMVFS()}, mode=MountMode.EXEC, machines=[monty])
    try:
        with ws:
            first = await ws.tools.code_execute(
                "monty", "await blocked()", yield_time_ms=0
            )
            assert first.cell_id
            cell = ws._code_cells._cells[first.cell_id]
            await asyncio.wait_for(entered.wait(), 5)
        assert ws._async_closed
        await asyncio.wait_for(cell.task, 5)
        assert cell.terminating and cell.finished
        assert (await ws.tools.code_wait(first.cell_id)).is_error
    finally:
        gate.set()


@pytest.mark.asyncio
@pytest.mark.parametrize("pause", ["delete", "stop"])
async def test_reused_session_owns_only_its_cells_and_views_during_close(
    monkeypatch,
    pause,
):
    ws = Workspace(
        {"/": RAMVFS()}, mode=MountMode.EXEC, machines=[MontyRuntime()]
    )
    entered, release = asyncio.Event(), asyncio.Event()

    try:
        owner = await ws.session("owner")
        old = await owner.tools.code_execute(
            "monty", "store('key', 'old')\nyield_control()"
        )
        assert old.cell_id
        target = (
            ws._session_mgr.store
            if pause == "delete"
            else ws._code_cells._cells[old.cell_id]
        )
        original = getattr(target, pause)

        async def delayed(*args):
            entered.set()
            await release.wait()
            await original(*args)

        monkeypatch.setattr(target, pause, delayed)
        closing = asyncio.create_task(ws.close_session("owner"))
        try:
            await asyncio.wait_for(entered.wait(), 5)
            replacement = await ws.session("owner")
            assert (await replacement.tools.code_wait(old.cell_id)).is_error
            await replacement.vfs_md("/VFS.md")
            fresh = await replacement.tools.code_execute(
                "monty", "print(load('key'))", yield_time_ms=0
            )
            assert fresh.cell_id
        finally:
            release.set()
            await closing
        assert replacement.vfs.is_mount("/VFS.md")
        assert (
            await replacement.tools.code_wait(fresh.cell_id)
        ).text == "Script completed\nNone\n"
    finally:
        await ws.close()


@pytest.mark.parametrize(
    "caller, program, expected", [(2**31 - 1, 0, 0), (20, 50, 20)]
)
def test_only_codex_directives_can_shorten_the_callers_wait(
    caller, program, expected
):
    source = f'// @exec: {{"yield_time_ms":{program}}}\ntext(1)'
    for raw_js in (False, True):
        parsed = parse_source(
            source, raw_js=raw_js, yield_time_ms=caller, max_output_tokens=None
        )
        assert parsed.yield_time_ms == (expected if raw_js else caller)
        assert parsed.code == ("text(1)" if raw_js else source)


def test_output_preserves_utf8_and_reports_buffer_loss():
    output = CellOutput()
    data = "π".encode()
    output.append(data[:1])
    assert output.take(None, final=False) == ""
    output.append(data[1:])
    assert output.take(None, final=False) == "π"
    output.append(data[:1])
    assert output.take(None, final=False) == ""
    output.append(data[1:])
    assert "2 bytes omitted" in output.take(0, final=True)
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
