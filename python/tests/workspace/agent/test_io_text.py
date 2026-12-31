import errno

import pytest

from mirage.io.types import IOResult
from mirage.policy import PolicyDenied
from mirage.types import PolicyDecision
from mirage.workspace.agent.constants import READ_BYTES
from mirage.workspace.agent.errors import ReadTooLongError
from mirage.workspace.agent.io_text import (
    decode,
    error_text,
    held_lines,
    io_to_str,
    replace_text,
    whole_or_stream,
    with_decision_bytes,
)


def test_decode_none_returns_empty():
    assert decode(None) == ""


def test_decode_bytes():
    assert decode(b"hello") == "hello"


def test_decode_invalid_utf8_replaces():
    assert decode(b"\xff") == "�"


def test_io_to_str_stdout_only():
    assert io_to_str(IOResult(stdout=b"out")) == "out"


def test_io_to_str_stderr_only():
    assert io_to_str(IOResult(stderr=b"err")) == "err"


def test_io_to_str_combines_stdout_and_stderr():
    assert io_to_str(IOResult(stdout=b"out", stderr=b"err")) == "out\nerr"


async def _stream():
    yield b"streamed"


def test_io_to_str_ignores_unmaterialized_stream():
    assert io_to_str(IOResult(stdout=_stream())) == ""


def test_io_to_str_appends_the_refusal_after_stderr():
    io = IOResult(
        stderr=b"rm: Permission denied\n",
        exit_code=126,
        decision=PolicyDecision(
            kind="deny", reason="no deletes", policy="RulePolicy"
        ),
    )
    assert (
        io_to_str(io) == "rm: Permission denied\npolicy denied: no deletes\n"
    )


def test_io_to_str_starts_a_line_for_the_refusal_when_needed():
    pending = PolicyDecision(kind="pending", reason="sign-off", ask_id="a1")
    assert (
        io_to_str(IOResult(stdout=b"partial", decision=pending))
        == "partial\nrequires approval: sign-off (ask a1)\n"
    )
    assert (
        io_to_str(IOResult(decision=pending))
        == "requires approval: sign-off (ask a1)\n"
    )


def test_with_decision_bytes_appends_after_stderr():
    denied = PolicyDecision(
        kind="deny", reason="no deletes", policy="RulePolicy"
    )
    assert (
        with_decision_bytes(b"rm: Permission denied\n", denied)
        == b"rm: Permission denied\npolicy denied: no deletes\n"
    )


def test_with_decision_bytes_starts_a_line_when_needed():
    pending = PolicyDecision(kind="pending", reason="sign-off", ask_id="a1")
    assert (
        with_decision_bytes(b"partial", pending)
        == b"partial\nrequires approval: sign-off (ask a1)\n"
    )
    assert (
        with_decision_bytes(b"", pending)
        == b"requires approval: sign-off (ask a1)\n"
    )


def test_with_decision_bytes_leaves_the_bytes_alone_otherwise():
    # No record: the bytes pass through untouched, invalid UTF-8 included.
    assert with_decision_bytes(b"\xff raw", None) == b"\xff raw"


def test_with_decision_describes_a_command_refusal_the_output_quotes():
    # `V=secret; printf 'secrets stay put'; echo "$V" 2>/dev/null`: the
    # bare `Permission denied` was redirected away and the earlier
    # output carries the reason by coincidence; a record is never
    # already said, so the line is still appended.
    denied = PolicyDecision(
        kind="deny", reason="secrets stay put", policy="DenySecret"
    )
    assert (
        io_to_str(
            IOResult(
                stdout=b"secrets stay put", exit_code=126, decision=denied
            )
        )
        == "secrets stay put\npolicy denied: secrets stay put\n"
    )


def test_replace_text_first_occurrence_counts_every_one():
    assert replace_text("a-a-a", "a", "b", False) == ("b-a-a", 3)


def test_replace_text_replace_all():
    assert replace_text("a-a-a", "a", "b", True) == ("b-b-b", 3)


def test_replace_text_writes_dollar_patterns_literally():
    assert replace_text("x=1", "1", "$$ $& $1", False) == ("x=$$ $& $1", 1)


def test_replace_text_miss_is_a_zero_count():
    assert replace_text("abc", "z", "y", False) == ("abc", 0)


def test_error_text_adds_the_policy_line_to_a_plain_eacces():
    refused = PolicyDenied(
        errno.EACCES,
        "Permission denied",
        "/data/x",
        decision=PolicyDecision(kind="deny", reason="sealed"),
    )
    assert error_text(refused) == (
        "Error: /data/x: Permission denied\npolicy denied: sealed\n"
    )
    missing = FileNotFoundError(errno.ENOENT, "No such file or directory")
    assert error_text(missing) == "Error: No such file or directory"
    assert error_text(PermissionError("Permission denied")) == (
        "Error: Permission denied"
    )
    assert error_text(FileNotFoundError("/data/x")) == (
        "Error: /data/x: No such file or directory"
    )
    named = IsADirectoryError(errno.EISDIR, "Is a directory", "Is a directory")
    assert error_text(named) == "Error: Is a directory: Is a directory"


@pytest.mark.asyncio
@pytest.mark.parametrize("size", [READ_BYTES, READ_BYTES + 1, 3 * READ_BYTES])
async def test_a_file_is_held_whole_or_streamed_again_and_closed(size):
    closed = []

    async def source():
        try:
            yield b""
            yield b"a\n"
            yield b"b" * (size - 4)
            yield b"\nc"
        finally:
            closed.append(True)

    found = await whole_or_stream(source())
    if size <= READ_BYTES:
        assert isinstance(found, bytes) and len(found) == size
    else:
        assert not isinstance(found, bytes) and not closed
        assert await held_lines(found, 0, 1) == b"a\n"
    assert closed == [True]


@pytest.mark.asyncio
async def test_fewer_lines_are_asked_for_when_the_first_just_fits():
    async def source():
        yield bytes(READ_BYTES - 1)
        yield b"\nmore"

    with pytest.raises(ReadTooLongError, match="read fewer with limit"):
        await held_lines(source(), 0, 2)


@pytest.mark.asyncio
async def test_what_a_source_reuses_is_copied():
    async def reused():
        buffer = bytearray(b"a\n")
        yield buffer
        buffer[:] = b"b\n"
        yield buffer

    assert await held_lines(reused(), 0, 2) == b"a\nb\n"
    assert await whole_or_stream(reused()) == b"a\nb\n"
