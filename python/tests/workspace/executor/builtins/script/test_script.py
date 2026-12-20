import pytest

from mirage.errors.fs import enoent
from mirage.io import IOResult
from mirage.io.async_line_iterator import SharedInput
from mirage.types import FileStat, FileType, PolicyDecision
from mirage.workspace.executor.builtins.script import read_script_text
from mirage.workspace.executor.builtins.script.script import (
    read_script_bytes,
    run_input,
)
from mirage.workspace.session import SessionState


@pytest.mark.asyncio
async def test_read_script_text_reports_a_missing_file():
    session = SessionState(session_id="s", cwd="/")

    async def dispatch(op, path, **kwargs):
        raise enoent(path)

    with pytest.raises(FileNotFoundError):
        await read_script_text(dispatch, "/missing.sh", session.cwd)


@pytest.mark.asyncio
async def test_read_script_text_calls_a_directory_a_directory():
    session = SessionState(session_id="s", cwd="/")
    stat = FileStat(name="sub", type=FileType.DIRECTORY, size=0)

    async def dispatch(op, path, **kwargs):
        if op == "stat":
            return stat, None
        raise enoent(path)

    with pytest.raises(IsADirectoryError):
        await read_script_text(dispatch, "/sub", session.cwd)


@pytest.mark.asyncio
async def test_read_script_bytes_samples_only_the_head_bash_looks_at():
    # A binary check reads no more of a file than bash samples, and stops
    # the read there, however long the file is.
    pulled: list[int] = []

    async def body():
        for index in range(100):
            pulled.append(index)
            yield b"#" * 1024

    async def dispatch(op, path, **kwargs):
        if op == "stat":
            return FileStat(name="big.sh", type=FileType.FILE), None
        assert kwargs == {"stream": True}
        return body(), None

    head = await read_script_bytes(dispatch, "/big.sh", "/", sample=True)
    assert head == b"#" * 80
    assert pulled == [0]


@pytest.mark.asyncio
async def test_read_script_text_propagates_a_non_filesystem_failure():
    session = SessionState(session_id="s", cwd="/")

    async def dispatch(op, path, **kwargs):
        raise RuntimeError("token expired")

    with pytest.raises(RuntimeError, match="token expired"):
        await read_script_text(dispatch, "/script.sh", session.cwd)


@pytest.mark.asyncio
async def test_run_input_keeps_the_latest_refusal_as_a_c_string_does():
    # A refused command's decision rides the shell's result past the
    # commands after it, as merging a `-c` string's results keeps it.
    session = SessionState(session_id="s", cwd="/")
    refusal = PolicyDecision(kind="deny", reason="rm is off", policy="NoRm")
    ran: list[str] = []

    async def execute(text: str) -> IOResult:
        ran.append(text)
        if text.startswith("rm"):
            return IOResult(exit_code=126, decision=refusal)
        return IOResult()

    io = await run_input(execute, session, SharedInput(b"rm x\necho ok\n"))
    assert (ran, io.exit_code, io.decision) == (
        ["rm x\n", "echo ok\n"],
        0,
        refusal,
    )
