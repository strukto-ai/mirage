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

from collections.abc import AsyncIterator

import pytest

from mirage.commands.builtin.generic.rg import parse_flags
from mirage.commands.builtin.grep_pushdown import SearchHints, compiled_hints
from mirage.commands.builtin.rg_search import RgFlags, Tally
from mirage.commands.builtin.rg_stream import (
    OUTPUT_BYTES,
    open_rg,
    stream_config,
    stream_haystack,
)
from mirage.commands.errors import UsageError
from mirage.commands.spec import SPECS
from mirage.commands.spec.flag_view import FlagView
from mirage.commands.spec.types import FlagValue
from mirage.io.yield_budget import YieldBudget


def _flags(**flags: FlagValue) -> RgFlags:
    return parse_flags(FlagView(flags, spec=SPECS["rg"]))


def test_compile_limits_come_from_the_parsed_flags() -> None:
    flags = _flags(regex_size_limit="2K", dfa_size_limit="4K")
    config = stream_config("needle", False, flags)
    assert config["regex_size_limit"] == 2048
    assert config["dfa_size_limit"] == 4096


@pytest.mark.parametrize(
    "pattern, flags, want",
    [
        ("needle", {}, SearchHints(("needle",), False, False)),
        (
            "needle",
            {"word_regexp": True},
            SearchHints(("needle",), True, False),
        ),
        ("n.*e", {}, None),
    ],
)
def test_compiled_terms_describe_safe_backend_candidates(
    pattern: str, flags: dict[str, FlagValue], want: SearchHints | None
) -> None:
    program = open_rg(pattern, False, _flags(**flags))
    try:
        assert compiled_hints(program.stream).containing == want
    finally:
        program.stream.close()


@pytest.mark.parametrize(
    "pattern",
    ["query|", "query|ab", "query|a.*b", r"query\|other", "(?i)query"],
)
def test_grouped_literals_reject_incomplete_alternatives(pattern: str) -> None:
    program = open_rg(pattern, False, _flags(ignore_case=True))
    try:
        assert compiled_hints(program.stream).grouped is None
    finally:
        program.stream.close()


@pytest.mark.parametrize(
    "pattern,folds", [("needles", True), ("Needles", False)]
)
def test_grouped_literals_follow_smart_case(pattern: str, folds: bool) -> None:
    flags = _flags(smart_case=True, word_regexp=True)
    program = open_rg(pattern, False, flags)
    try:
        hints = compiled_hints(program.stream)
        assert (hints.grouped or hints.containing) == SearchHints(
            (pattern,), True, folds
        )
    finally:
        program.stream.close()


def test_invalid_native_pattern_is_a_usage_error() -> None:
    with pytest.raises(UsageError):
        open_rg("(", False, _flags())


@pytest.mark.asyncio
async def test_streaming_preserves_byte_offsets_and_settles_counts() -> None:
    data = b"x" * 65535 + "é needle\nneedle\n".encode()
    f = _flags(
        only_matching=True,
        byte_offset=True,
        line_number=True,
        text=True,
        stats=True,
    )
    program = open_rg("needle", False, f)
    tally = Tally()

    async def source() -> AsyncIterator[bytes]:
        yield data[:65536]
        yield data[65536:]

    chunks = [
        chunk
        async for chunk in stream_haystack(
            source(), program, f, "f", None, tally, True, "file"
        )
    ]
    assert b"".join(chunks) == b"1:65538:needle\n2:65545:needle\n"
    assert tally == Tally(
        selected=True, matches=2, matched_lines=2, searched=len(data)
    )


@pytest.mark.parametrize("binary", [False, True])
@pytest.mark.asyncio
async def test_stopped_search_closes_source_before_the_next_chunk(
    binary: bool,
) -> None:
    f = _flags() if binary else _flags(quiet=True, text=True)
    program = open_rg("needle", False, f)
    tally = Tally()
    closed = False
    reads = 0

    async def source() -> AsyncIterator[bytes]:
        nonlocal closed, reads
        try:
            reads += 1
            yield b"x" * 10000 + b"\0" if binary else b"needle\n"
            reads += 1
            raise AssertionError("read beyond the stopped search")
        finally:
            closed = True

    chunks = [
        chunk
        async for chunk in stream_haystack(
            source(), program, f, "f", None, tally, not binary, "file"
        )
    ]
    assert b"".join(chunks) == b""
    assert tally.selected is not binary
    if binary:
        assert tally.skipped
        assert tally.nul == 10000
    assert reads == 1
    assert closed


@pytest.mark.parametrize("quiet", [False, True])
@pytest.mark.asyncio
async def test_unused_capture_groups_do_not_block_an_ordinary_search(
    quiet: bool,
) -> None:
    f = _flags(line_regexp=True, quiet=quiet, text=True)
    program = open_rg("(a)" * 10000, False, f)
    tally = Tally()
    data = b"a" * 10000 + b"\n"

    async def source() -> AsyncIterator[bytes]:
        yield data

    chunks = [
        chunk
        async for chunk in stream_haystack(
            source(), program, f, "f", None, tally, True, "file"
        )
    ]
    assert b"".join(chunks) == (b"" if quiet else data)
    assert tally.selected


def test_capture_memory_refusal_is_a_usage_error() -> None:
    with pytest.raises(UsageError, match="working memory"):
        open_rg("(a)" * 10000, False, _flags(replace="$1"))


@pytest.mark.asyncio
async def test_empty_progress_settles_final_counts_without_repeated_metadata(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    f = _flags(text=True, stats=True)
    program = open_rg("needle", False, f)
    tally = Tally()
    calls = 0
    original_metadata = program.stream.metadata

    def metadata() -> bytes:
        nonlocal calls
        calls += 1
        return original_metadata()

    monkeypatch.setattr(program.stream, "metadata", metadata)
    data = b"event=42 status=ok\n" * 10000

    async def source() -> AsyncIterator[bytes]:
        yield data

    output = [
        chunk
        async for chunk in stream_haystack(
            source(), program, f, "f", None, tally, True, "file"
        )
    ]
    assert output == []
    assert tally == Tally(searched=len(data))
    assert calls == 1


@pytest.mark.asyncio
async def test_final_count_settles_once_per_file(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    f = _flags(count=True)
    program = open_rg("needle", False, f)
    calls = 0
    original_metadata = program.stream.metadata

    def metadata() -> bytes:
        nonlocal calls
        calls += 1
        return original_metadata()

    monkeypatch.setattr(program.stream, "metadata", metadata)
    data = b"needle\nmiss\nneedle"

    async def source() -> AsyncIterator[bytes]:
        yield data

    for name in ("a", "café"):
        tally = Tally()
        output = [
            chunk
            async for chunk in stream_haystack(
                source(), program, f, name, name, tally, False, "file"
            )
        ]
        assert b"".join(output) == f"{name}:2\n".encode()
        assert tally.selected and tally.searched == len(data)
    assert calls == 2


@pytest.mark.asyncio
async def test_closing_after_visible_output_keeps_current_tally() -> None:
    f = _flags(text=True, stats=True)
    program = open_rg("needle", False, f)
    tally = Tally()
    closed = False

    async def source() -> AsyncIterator[bytes]:
        nonlocal closed
        try:
            yield b"needle\n" + b"x" * 64000 + b"\n"
            raise AssertionError("read beyond the consumer's selected record")
        finally:
            closed = True

    output = stream_haystack(
        source(), program, f, "f", None, tally, True, "file"
    )
    assert await anext(output) == b"needle\n"
    assert tally.selected
    assert tally.matches == 1
    await output.aclose()
    assert closed
    assert tally.selected
    assert tally.matched_lines == 1


@pytest.mark.asyncio
async def test_a_chunks_output_is_handed_on_in_few_pieces() -> None:
    # What the feeds and drains of one chunk give back is held and handed
    # on whole once OUTPUT_BYTES gather or the chunk is searched, so the
    # pipe takes it in a few writes; the next chunk's output is its own.
    f = _flags(text=True)
    program = open_rg("needle", False, f)
    tally = Tally()
    data = (b"needle " + b"x" * 92 + b"\n") * 3000

    async def source() -> AsyncIterator[bytes]:
        yield data
        yield b"needle\n"

    pieces = [
        chunk
        async for chunk in stream_haystack(
            source(), program, f, "f", None, tally, True, "file"
        )
    ]
    assert b"".join(pieces) == data + b"needle\n"
    assert pieces[-1] == b"needle\n"
    assert all(len(piece) >= OUTPUT_BYTES for piece in pieces[:-2])
    assert len(pieces) <= len(data) // OUTPUT_BYTES + 2
    assert tally.selected


@pytest.mark.asyncio
async def test_every_pull_of_the_input_spends_the_yield_budget(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # A source can hand over empty chunks without suspending; each pull
    # still spends the budget, so a run of them yields to the loop and
    # meets cancellation, as the chunks() wrapper rg no longer takes did.
    runs = 0
    run = YieldBudget.run

    async def counted(self: YieldBudget) -> None:
        nonlocal runs
        runs += 1
        await run(self)

    monkeypatch.setattr(YieldBudget, "run", counted)
    f = _flags()
    program = open_rg("needle", False, f)
    tally = Tally()

    async def source() -> AsyncIterator[bytes]:
        for _ in range(5000):
            yield b""
        yield b"needle\n"

    pieces = [
        chunk
        async for chunk in stream_haystack(
            source(), program, f, "f", None, tally, True, "file"
        )
    ]
    assert b"".join(pieces) == b"needle\n"
    assert runs >= 5001
