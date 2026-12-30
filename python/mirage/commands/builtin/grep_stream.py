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
from collections.abc import AsyncGenerator, AsyncIterator, Sequence

from mirage.commands.builtin.constants import PROBE_BLOCK_BYTES
from mirage.commands.builtin.grep_binary import group_line
from mirage.commands.builtin.grep_pushdown import SearchLookup
from mirage.commands.builtin.types import GrepFlags, RegexSyntax
from mirage.commands.errors import UsageError
from mirage.io.async_line_iterator import SharedInput
from mirage.io.stream import close_quietly
from mirage.io.types import IOResult
from mirage.io.yield_budget import YieldBudget
from mirage.rs.errors import StreamRefusal
from mirage.rs.stream import OpenStream, drained, open_stream
from mirage.shell.bytes import byte_view, encode_text, text_view
from mirage.types import JsonValue


def stream_config(
    f: GrepFlags,
    pattern: str | None,
    utf8: bool,
    *,
    lookup: SearchLookup = "none",
    origins: Sequence[str] = (),
) -> dict[str, JsonValue]:
    """The mirage-rs grep stream's configuration for a command line.

    Args:
        f (GrepFlags): parsed flags.
        pattern (str | None): the newline-separated pattern list, None
            for a -f list of no patterns, which matches nothing.
        utf8 (bool): lines are text under a UTF-8 locale.
        lookup (SearchLookup): the index to prepare hints for.
        origins (Sequence[str]): from ``pattern_origins``, for a refusal.
    """
    patterns = [] if pattern is None else encode_text(pattern).split(b"\n")
    if f.fixed_string:
        syntax = "fixed"
    elif f.syntax is RegexSyntax.PERL:
        syntax = "perl"
    elif f.syntax is RegexSyntax.EXTENDED:
        syntax = "extended"
    else:
        syntax = "basic"
    separator = group_line(f)
    return {
        "patterns": [byte_view(part) for part in patterns],
        "origins": [byte_view(origin) for origin in origins],
        "lookup": lookup,
        "syntax": syntax,
        "ignore_case": f.ignore_case,
        "word": f.whole_word,
        "line": f.line_regexp,
        "utf8": utf8,
        "invert": f.invert,
        "line_numbers": f.line_numbers,
        "byte_offsets": f.byte_offsets,
        "count": f.count_only,
        "files_with_matches": f.files_only,
        "files_without_match": f.files_without_match,
        "quiet": f.quiet,
        "only_matching": f.only_matching,
        "max_count": f.max_count,
        "after": f.after_context or 0,
        "before": f.before_context or 0,
        "binary": f.binary_mode,
        "null_data": f.null_data,
        "null": f.null,
        "initial_tab": f.initial_tab,
        "separator": byte_view(separator) if separator else None,
    }


def open_grep(config: dict[str, JsonValue]) -> tuple[OpenStream, bytes]:
    """Compile the pattern list once for the whole command line.

    Args:
        config (dict[str, JsonValue]): from ``stream_config``.

    Returns:
        tuple[OpenStream, bytes]: the stream, and GNU's warnings about
            the patterns as stderr.

    Raises:
        UsageError: a pattern GNU grep refuses, in its wording (exit 2).
    """
    try:
        stream = open_stream("grep", config)
    except StreamRefusal as exc:
        raise UsageError(f"grep: {text_view(exc.message)}") from exc
    return stream, stream.take_stderr()


async def stream_input(
    source: AsyncIterator[bytes],
    stream: OpenStream,
    path: str,
    show_filename: bool,
    io: IOResult,
    size: int | None = None,
    consume_all: bool = False,
    list_label: str | None = None,
    shared: SharedInput | None = None,
) -> AsyncGenerator[bytes, None]:
    """Run one input through the grep stream, yielding grep's output for it.

    Each chunk the backend serves is cut into probe-sized blocks, every one
    a block of the binary-file probe. A back-reference search that needs
    more than one call's steps leaves the stream busy, and the rest runs
    a bounded step per ``drain``, so a timeout or cancellation lands
    between steps. The notice follows the lines the input printed, and
    lands even where a read fails or the reader stops early.

    Args:
        source (AsyncIterator[bytes]): the input's bytes.
        stream (OpenStream): from ``open_grep``.
        path (str): the name output lines and the notice carry.
        show_filename (bool): whether output lines carry the name.
        io (IOResult): receives the exit status and any notice.
        size (int | None): the input's size for -T, None for a pipe.
        consume_all (bool): Drain input after selection stops to validate a trailer.
        list_label (str | None): A separate name for -l/-L output.
        shared (SharedInput | None): standard input read from a file, which
            -m leaves just past its last selected line, as GNU does, so the
            next command reads on from there.
    """
    budget = YieldBudget()
    stream.begin(
        {
            "label": byte_view(path),
            "show_filename": show_filename,
            "list_label": None
            if list_label is None
            else byte_view(list_label),
            "size": size,
        }
    )
    io.exit_code = 1
    kept: list[bytes] | None = None
    fed = 0
    notices: list[bytes] = []
    try:
        try:
            # -m0 reads nothing.
            if not stream.done() or consume_all:
                async for chunk in source:
                    await budget.run()
                    for offset in range(0, len(chunk), PROBE_BLOCK_BYTES):
                        if (offset or consume_all) and stream.done():
                            if kept is not None:
                                kept.append(chunk[offset:])
                            break
                        if offset:
                            await budget.run()
                        block = chunk[offset : offset + PROBE_BLOCK_BYTES]
                        output = stream.feed(block)
                        settle(stream, io, notices)
                        if output:
                            yield output
                        if stream.busy():
                            async for part in drained(
                                stream, budget, every_step=True
                            ):
                                settle(stream, io, notices)
                                if part:
                                    yield part
                        if shared is not None:
                            kept = _past_position(stream, kept, block, fed)
                        fed += len(block)
                    if stream.done() and not consume_all:
                        break
        finally:
            if shared is not None and kept:
                shared.lines.unread(b"".join(kept))
            await close_quietly(source)
        async for output in drained(
            stream, budget, stream.finish(), every_step=True
        ):
            settle(stream, io, notices)
            if output:
                yield output
    finally:
        io.add_stderr(b"".join(notices))


def _past_position(
    stream: OpenStream, kept: list[bytes] | None, block: bytes, fed: int
) -> list[bytes] | None:
    """What grep was fed past where -m leaves standard input, once it has
    reached -m.

    Args:
        stream (OpenStream): the grep stream.
        kept (list[bytes] | None): what is kept so far, None before -m.
        block (bytes): the block just fed.
        fed (int): the bytes fed before it.
    """
    if kept is not None:
        kept.append(block)
        return kept
    at = json.loads(stream.metadata())["positioned"]
    if at is None:
        return None
    return [block[min(at - fed, len(block)) :]]


def groups_of(stream: OpenStream) -> tuple[bool, bool]:
    """Whether the inputs so far had a line selected, printed or left out,
    and whether the separator goes before the first group of lines when
    another search had one.

    Args:
        stream (OpenStream): the grep stream.
    """
    said = json.loads(stream.metadata())
    return bool(said.get("selected")), bool(said.get("opened"))


def settle(stream: OpenStream, io: IOResult, notices: list[bytes]) -> None:
    """Record the input's status as soon as it changes, and keep any notice.

    Args:
        stream (OpenStream): the grep stream.
        io (IOResult): the input's result.
        notices (list[bytes]): what the stream said, for the input's end.
    """
    io.exit_code = stream.status()
    if notice := stream.take_stderr():
        notices.append(notice)
