from collections.abc import AsyncIterator
from contextlib import aclosing

from mirage.commands.spec.flag_view import FlagView
from mirage.io.stream import OutputStream, close_quietly
from mirage.io.types import ByteSource, IOResult
from mirage.rs.errors import StreamRefusal
from mirage.rs.stream import (
    OpenStream,
    close_stream,
    open_stream,
    stream_output_chunks,
)
from mirage.shell.bytes import byte_view, encode_text
from mirage.types import JsonValue


def typed(fl: FlagView, name: str) -> list[str]:
    """Every value of an option, a bare --header counting one record.

    Args:
        fl (FlagView): the numfmt flags.
        name (str): the repeated option.
    """
    return [
        "1" if name == "header" and value is True else str(value)
        for _, value in fl.occurrences(name)
    ]


async def numfmt_generic(
    *texts: str,
    stdin: ByteSource | None = None,
    to_mode: str = "none",
    from_mode: str = "none",
    suffix: str = "",
    from_unit: str | None = None,
    to_unit: str | None = None,
    round_mode: str = "from-zero",
    padding: str | None = None,
    layout: str | None = None,
    invalid: str = "abort",
    grouping: bool = False,
    fields: list[str] | None = None,
    delimiters: list[str] | None = None,
    headers: list[str] | None = None,
    zero_terminated: bool = False,
) -> tuple[ByteSource | None, IOResult]:
    # mirage's one locale is C, whose thousands separator is empty, so
    # --grouping groups nothing; GNU still refuses it beside a --to scale.
    if grouping and to_mode != "none":
        return None, IOResult(
            exit_code=1,
            stderr=b"numfmt: grouping cannot be combined with --to\n",
        )
    if grouping and layout is not None:
        return None, IOResult(
            exit_code=1,
            stderr=b"numfmt: --grouping cannot be combined with --format\n",
        )
    options = {
        "from_unit": from_unit,
        "to_unit": to_unit,
        "padding": padding,
        "format": layout,
    }
    config: dict[str, JsonValue] = {
        "to": to_mode,
        "from": from_mode,
        "suffix": byte_view(suffix),
        "operands": [byte_view(text) for text in texts],
        "fields": [byte_view(text) for text in fields or []],
        "delimiters": [byte_view(text) for text in delimiters or []],
        "headers": [byte_view(text) for text in headers or []],
        "zero_terminated": zero_terminated,
        "round": round_mode,
        "invalid": invalid,
        **{
            name: None if text is None else byte_view(text)
            for name, text in options.items()
        },
    }
    try:
        stream = open_stream("numfmt", config)
    except StreamRefusal as refusal:
        return None, IOResult(
            exit_code=1, stderr=encode_text(f"{refusal.message}\n")
        )
    io = IOResult()
    source = b"" if texts or stdin is None else stdin
    return _converted(stream, source, io), io


def _converted(
    stream: OpenStream, source: ByteSource, io: IOResult
) -> OutputStream:
    """The records converted; a refusal stops after the ones before it.
    Closing it releases the stream and, unread, the records.

    Args:
        stream (OpenStream): the opened numfmt stream.
        source (ByteSource): the records, empty when operands are given.
        io (IOResult): takes the refusal's exit status and line.
    """
    started = False

    async def output() -> AsyncIterator[bytes]:
        nonlocal started
        started = True
        try:
            async with aclosing(stream_output_chunks(stream, source)) as parts:
                async for part in parts:
                    yield part
        except StreamRefusal as refusal:
            io.exit_code = refusal.status
            io.stderr = encode_text(f"{refusal.message}\n")
            if refusal.output:
                yield refusal.output
        else:
            # The fields --invalid let through, said of and counted.
            io.exit_code = stream.status()
            io.stderr = stream.take_stderr() or None

    async def close() -> None:
        await close_stream(stream)
        if not started:
            await close_quietly(source)

    return OutputStream(output(), close)


__all__ = ["numfmt_generic", "typed"]
