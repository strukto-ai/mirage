import json
from collections.abc import AsyncIterator
from dataclasses import dataclass, field
from typing import Literal

from pydantic import TypeAdapter

from mirage.commands.builtin.rg_search import Totals, folds_case
from mirage.commands.builtin.types import RgFlags, Tally
from mirage.commands.errors import UsageError
from mirage.io.errors import PipeClosed
from mirage.io.stream import close_quietly, discard_streams
from mirage.io.yield_budget import YieldBudget
from mirage.rs.errors import StreamRefusal
from mirage.rs.stream import OpenStream, drained, open_stream
from mirage.shell.bytes import byte_view
from mirage.types import JsonValue

# How ripgrep gets an input's bytes: from a file it maps or reads, or from
# standard input, which is a file a redirect opened or a pipe.
Origin = Literal["mapped", "file", "stdin", "pipe"]
TALLY = TypeAdapter(Tally)
BLOCK_BYTES = 64 * 1024
OUTPUT_BYTES = 64 * 1024


@dataclass(frozen=True, slots=True)
class RgProgram:
    stream: OpenStream


def stream_config(patterns: list[str], f: RgFlags) -> dict[str, JsonValue]:
    # PCRE2 folds as -S reads the patterns here, which the default engine
    # works out itself; --engine auto hands it the same answer.
    pcre = f.engine != "default"
    config: dict[str, JsonValue] = {
        "engine": f.engine,
        "ignore_case": (
            folds_case(patterns, f.fixed_string, f) if pcre else f.ignore_case
        ),
        "smart_case": f.smart_case and not pcre,
        "whole_word": f.whole_word,
        "line_regexp": f.line_regexp,
        "fixed_string": f.fixed_string,
        "unicode": f.unicode,
        "multiline": f.multiline,
        "multiline_dotall": f.multiline_dotall,
        "crlf": f.crlf,
        "null_data": f.null_data,
        "invert": f.invert,
        "line_numbers": f.line_numbers,
        "column": f.column,
        "vimgrep": f.vimgrep,
        "byte_offsets": f.byte_offsets,
        "only_matching": f.only_matching,
        "trim": f.trim,
        "max_columns_preview": f.max_columns_preview,
        "null": f.null,
        "quiet": f.quiet,
        "count_only": f.count_only,
        "count_matches": f.count_matches,
        "include_zero": f.include_zero,
        "files_only": f.files_only,
        "files_without_match": f.files_without_match,
        "heading": f.heading,
        "passthru": f.passthru,
        "stop_on_nonmatch": f.stop_on_nonmatch,
        # Under -q --json prints no records, and its summary counts a file
        # as --stats does.
        "stats": f.stats or (f.json and f.quiet),
        "json": f.json and not f.quiet,
        "max_columns": f.max_columns,
        "max_count": f.max_count,
        "context_after": f.context_after,
        "context_before": f.context_before,
    }
    config.update(
        patterns=list(dict.fromkeys(patterns)),
        ban_nul=not (f.text or f.null_data),
        regex_size_limit=f.regex_size_limit,
        dfa_size_limit=f.dfa_size_limit,
        replace=None if f.replace is None else byte_view(f.replace),
        context_separator=(
            None
            if f.context_separator is None
            else byte_view(f.context_separator)
        ),
        field_match_separator=byte_view(f.field_match_separator),
        field_context_separator=byte_view(f.field_context_separator),
    )
    return config


def open_rg(patterns: list[str], f: RgFlags) -> RgProgram:
    try:
        "\n".join(patterns).encode("utf-8")
    except UnicodeEncodeError as exc:
        raise UsageError("rg: pattern given is not valid UTF-8") from exc
    try:
        return RgProgram(open_stream("rg", stream_config(patterns, f)))
    except StreamRefusal as exc:
        raise UsageError(f"rg: {exc.message}") from exc


def settle(stream: OpenStream, tally: Tally) -> None:
    progress = TALLY.validate_json(stream.metadata())
    tally.selected = progress.selected
    tally.binary = progress.binary
    tally.skipped = progress.skipped
    tally.matches = progress.matches
    tally.matched_lines = progress.matched_lines
    tally.searched = progress.searched
    tally.nul = progress.nul
    tally.error = progress.error


@dataclass(slots=True)
class HeldOutput:
    """A search's output, held until ``OUTPUT_BYTES`` of it gather or the
    chunk it came from is searched, so the pipe takes it in a few writes
    rather than one a feed or drain. Each piece handed on settles the
    tally first, which a reader of the piece may look at.

    Args:
        stream (OpenStream): the search.
        tally (Tally): what it selected so far.
    """

    stream: OpenStream
    tally: Tally
    parts: list[bytes] = field(default_factory=list)
    size: int = 0

    def add(self, output: bytes) -> bytes | None:
        """Hold ``output``, and hand on what is held once it reaches
        ``OUTPUT_BYTES``.

        Args:
            output (bytes): what a feed or drain gave back.
        """
        if output:
            self.parts.append(output)
            self.size += len(output)
        return self.take() if self.size >= OUTPUT_BYTES else None

    def take(self) -> bytes | None:
        """What is held, in one piece, or None when nothing is."""
        if not self.parts:
            return None
        settle(self.stream, self.tally)
        piece = self.parts[0] if len(self.parts) == 1 else b"".join(self.parts)
        self.parts.clear()
        self.size = 0
        return piece


def format_message(message: dict[str, JsonValue]) -> bytes:
    return open_stream("rg_format", {}).feed(json.dumps(message).encode())


async def stream_haystack(
    source: AsyncIterator[bytes],
    program: RgProgram,
    f: RgFlags,
    name: str,
    label: str | None,
    tally: Tally,
    named: bool,
    origin: Origin,
    size: int | None = None,
) -> AsyncIterator[bytes]:
    stream = program.stream
    binary_mode = (
        "text"
        if f.text or f.null_data
        else "convert"
        if named or f.binary
        else "quit"
    )
    shown = byte_view(name)
    stream.begin(
        {
            "name": shown,
            "label": shown
            if label == name
            else None
            if label is None
            else byte_view(label),
            "binary_mode": binary_mode,
            "encoding": f.encoding,
            "origin": origin,
            **({"size": size} if f.multiline else {}),
        }
    )
    budget = YieldBudget()
    held = HeldOutput(stream, tally)
    final_piece = None
    try:
        if not stream.done():
            async for chunk in source:
                await budget.run()
                if not chunk:
                    continue
                for offset in range(0, len(chunk), BLOCK_BYTES):
                    if offset:
                        if stream.done():
                            break
                        await budget.run()
                    block = chunk[offset : offset + BLOCK_BYTES]
                    output = stream.feed(block)
                    if output and (piece := held.add(output)) is not None:
                        yield piece
                    if stream.busy():
                        async for output in drained(stream, budget):
                            if (piece := held.add(output)) is not None:
                                yield piece
                if (piece := held.take()) is not None:
                    yield piece
                if stream.done():
                    break
        async for output in drained(stream, budget, stream.finish()):
            if (piece := held.add(output)) is not None:
                yield piece
        final_piece = held.take()
        if final_piece is not None:
            yield final_piece
    except BaseException as exc:
        if not isinstance(exc, (GeneratorExit, PipeClosed)):
            await discard_streams(source)
        raise
    finally:
        # A final piece already settled the tally before it reached the reader.
        if final_piece is None:
            settle(stream, tally)
        await close_quietly(source)


def format_output(program: RgProgram, message: dict[str, JsonValue]) -> bytes:
    return program.stream.feed_input(2, json.dumps(message).encode())


def totals_config(totals: Totals) -> dict[str, JsonValue]:
    return {
        "matches": totals.matches,
        "matched_lines": totals.matched_lines,
        "with_match": totals.with_match,
        "searched": totals.searched,
        "printed": totals.printed,
        "bytes_searched": totals.bytes_searched,
        "elapsed": totals.elapsed,
    }


def format_totals(
    totals: Totals, kind: Literal["summary", "stats"], total: float
) -> bytes:
    stream = open_stream("rg_format", {})
    return stream.feed(
        json.dumps(
            {"kind": kind, "totals": totals_config(totals), "total": total}
        ).encode()
    )
