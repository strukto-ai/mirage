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

from collections import deque
from collections.abc import (
    AsyncGenerator,
    AsyncIterator,
    Awaitable,
    Callable,
    Iterator,
    Mapping,
    Sequence,
)
from contextlib import aclosing
from dataclasses import dataclass, field
from functools import partial

from mirage.commands.builtin.generic.decompress import (
    SetAttrsFn,
    beside_link,
    input_info,
    keep_attributes,
    output_taken,
    remove_input,
    replace_output,
)
from mirage.commands.builtin.utils.constants import STDIN_OPERAND
from mirage.commands.builtin.utils.links import LinkResolver
from mirage.commands.builtin.utils.operands import normalized_read
from mirage.commands.builtin.utils.output import format_records
from mirage.commands.builtin.utils.stream import stdin_stream
from mirage.commands.spec.flag_view import FlagView
from mirage.errors.constants import FS_ERRORS
from mirage.errors.fs import fs_strerror
from mirage.errors.posix import posix_phrase
from mirage.errors.types import BadDescriptorError, FsCondition
from mirage.io.spool import ByteSpool
from mirage.io.stream import OutputStream, close_quietly, drain
from mirage.io.types import ByteSource, IOResult
from mirage.types import (
    JsonValue,
    LineFacts,
    PathSpec,
    PolymorphicReadFn,
    StatFn,
)
from mirage.utils.compress import (
    CodecNotes,
    GzipDataError,
    GzipFacts,
    decode_stream,
    encode_stream,
)

# The keys a program's table answers, one for each way an input is refused.
# OPEN_TESTED is an input to test that will not open, for a program that
# words it apart from OPEN.
OPEN = "open"
OPEN_TESTED = "open_tested"
UNNAMED = "unnamed"
DIRECTORY = "directory"
LINK = "link"
HAS_SUFFIX = "has_suffix"
UNKNOWN_SUFFIX = "unknown_suffix"
OUTPUT_EXISTS = "output_exists"
CREATE = "create"
BAD_FORMAT = "bad_format"

# How every line names standard input.
STDIN_NAME = "(stdin)"

# The exit status of a warning, which xz -Q keeps out of the run's.
WARNING_STATUS = 2

# The bytes the C library holds of bzip2's standard output, to a pipe or a
# file, before it writes them out.
STDIO_BLOCK = 4096


@dataclass(frozen=True, slots=True)
class Refused:
    """What a decoder's failure comes to.

    Args:
        lines (str): what the program prints.
        code (int): the exit status it asks for.
        fatal (bool): whether the run ends here.
        leaves_output (bool): whether the output written before the run
            ends stays where it was begun, beside its input, as xz
            leaves what it had written when it exits mid-file.
        output (bytes): what it wrote to standard output first.
        stands (bool): whether the output decoded stands, as after xz's
            warning: written, and the input removed, as on success.
        returns_early (bool): whether the program left the input with
            its output still open and its ``-v`` word already said, as
            bzip2 does at trailing garbage: nothing is flushed and no
            ``-v`` line follows.
        shown_under_quiet (bool): whether the lines show whatever ``-q``,
            as the program's own words already leave out what ``-q``
            hides.
        opens (bool): whether the lines stop mid-line, as ``bzip2 -tq``
            leaves an input's name for whatever it says next.
        said (str): what the program said of its blocks before ``output``,
            as ``bzip2 -vv`` gives its account of the empty stream it
            writes.
    """

    lines: str
    code: int
    fatal: bool = False
    leaves_output: bool = False
    output: bytes = b""
    stands: bool = False
    returns_early: bool = False
    shown_under_quiet: bool = False
    opens: bool = False
    said: str = ""


@dataclass(frozen=True, slots=True)
class CompressorFlags:
    decompress: bool = False
    test: bool = False
    keep: bool = False
    force: bool = False
    to_stdout: bool = False
    quiet: int = 0
    verbose: int = 0
    level: int = -1
    suffix: str | None = None


@dataclass(frozen=True, slots=True)
class FailedInput:
    """The input a refusal is for.

    Args:
        program (str): the name the program was run under.
        name (str): the input, ``(stdin)`` for standard input.
        out (str | None): its output, None for standard output.
        flags (CompressorFlags): the program's options.
        longest (int): the width of the ``-v`` name column.
        why (str | None): the error a read of an input that opened
            failed with, as a directory's does; None when the input read.
        written (int): the bytes it had become when it failed.
        size (int | None): its length, None for standard input or when
            unknown.
    """

    program: str
    name: str
    out: str | None
    flags: CompressorFlags
    longest: int
    why: str | None = None
    written: int = 0
    size: int | None = None


@dataclass(frozen=True, slots=True)
class Tool:
    """One compressor's words and names.

    Args:
        program (str): the name it was run under, which starts every line.
        codec (str): the stream format.
        words (Mapping[str, tuple[str, int]]): each refusal's line and
            exit status, with ``{p}`` for the program, ``{name}`` for the
            input, ``{out}`` for its output, ``{suffix}`` and ``{why}``.
            A program with words for ``UNNAMED`` passes over an operand
            that is the empty word with them.
        suffixes (Sequence[tuple[str, str]]): each ending decompression
            takes off and what it leaves in its place, ahead of ``-S``'s.
        first_error_sticks (bool): an error stays the exit status whatever
            a warning later says, where the other family keeps the highest.
        decode_failed (Callable): what a decoder's failure comes to, for
            the input it failed on.
        read_failed (Callable): what standard input that opened and then
            failed to read comes to; None decodes it as empty, the
            decoder's failure naming the read's error.
        silenced_at (Mapping[int, int]): how many ``-q`` hide a line, by
            its exit status; a status not here is never hidden.
        skips_dash (bool): a ``-`` operand names no input, as bzip2 reads
            it as an empty option; with no other operand the input is
            standard input all the same.
        guessed_ending (str | None): what an input with no known ending
            gets instead of being passed over.
        recognizes (Callable | None): whether an input's first bytes are
            in a format the run decodes, judged before its name as xz
            judges it; None leaves that to the decoder.
        header (int): how many first bytes ``recognizes`` judges by.
        summary (Callable | None): the ``-v`` line for a compressed input,
            from its name, the bytes read and written and the name
            column's width.
        decoded_note (Callable | None): the ``-v`` line for a tested or
            decompressed input, from the same and whether it was a test.
        encode_options (Mapping[str, JsonValue]): the codec's settings
            besides the level when compressing.
        decode_options (Mapping[str, JsonValue]): its settings when
            decompressing or testing.
        compress_suffixes (Sequence[str] | None): the endings an input to
            compress is refused for, ahead of ``-S``'s, the first one the
            output's; None for the endings of ``suffixes``.
        bare_ending (bool): a name that is nothing but an ending has it,
            as bzip2 judges; otherwise it needs a name before it that is
            not a directory's, as xz judges.
        preamble (Sequence[str]): the lines a run starts with.
        checks_suffix_to_stdout (bool): an input already carrying an
            ending is refused even when compressed to standard output.
        no_warn (bool): a warning leaves the exit status alone, as
            ``xz -Q`` has it.
        counts_taken (bool): the decoder counts the input its data took,
            which ``-v`` reports in place of the bytes read, as xz stops
            short of what follows an .lz member.
        lead (Callable | None): what ``-v`` prints of an input's line
            before any of its output, from its name and the name column's
            width, as bzip2 names an input before it writes; None prints
            the whole line once the input is done. Every line the input
            gets after it starts with it.
        mask (Callable | None): how a name shows in the program's lines,
            as xz shows each byte that is not printable ASCII as ``?``;
            None shows it as typed.
        traced_from (int | None): the ``-v`` count from which the codec
            gives its account of each block, as ``bzip2 -vv`` does; None
            for a codec that gives none.
        trace_opening (str): what follows the lead of an input being
            compressed with an account, before the account.
        trace_closing (str): what follows the account of an input
            decoded whole, before its ``-v`` word.
        buffers_output (bool): standard output goes out as a C library
            buffers it, after the writes the codec says the program
            makes, so a line said between writes lands among them as the
            program's does.
    """

    program: str
    codec: str
    words: Mapping[str, tuple[str, int]]
    suffixes: Sequence[tuple[str, str]]
    first_error_sticks: bool
    decode_failed: Callable[[GzipDataError, FailedInput], Refused]
    read_failed: Callable[[FailedInput], Refused | None]
    silenced_at: Mapping[int, int]
    skips_dash: bool = False
    guessed_ending: str | None = None
    recognizes: Callable[[bytes], bool] | None = None
    header: int = 0
    summary: Callable[[str, int, int, int], str] | None = None
    decoded_note: Callable[[str, int, int, int, bool], str] | None = None
    encode_options: Mapping[str, JsonValue] = field(default_factory=dict)
    decode_options: Mapping[str, JsonValue] = field(default_factory=dict)
    compress_suffixes: Sequence[str] | None = None
    bare_ending: bool = False
    preamble: Sequence[str] = ()
    checks_suffix_to_stdout: bool = False
    no_warn: bool = False
    counts_taken: bool = False
    lead: Callable[[str, int], str] | None = None
    mask: Callable[[str], str] | None = None
    traced_from: int | None = None
    trace_opening: str = ""
    trace_closing: str = ""
    buffers_output: bool = False

    def named(self, name: str) -> str:
        """A name as the program's lines show it.

        Args:
            name (str): the name as typed.
        """
        return name if self.mask is None else self.mask(name)


@dataclass(frozen=True, slots=True)
class CompressorFiles:
    """The mount's operations a compressor needs.

    Args:
        read (PolymorphicReadFn): reads an input.
        write (Callable | None): writes an output.
        unlink (Callable | None): removes an input.
        stat (StatFn | None): stats a name.
        set_attrs (SetAttrsFn | None): sets an output's attributes.
    """

    read: PolymorphicReadFn
    write: Callable[..., Awaitable[None]] | None = None
    unlink: Callable[..., Awaitable[None]] | None = None
    stat: StatFn | None = None
    set_attrs: SetAttrsFn | None = None


def compressor_facts(
    fl: FlagView,
    operands: Sequence[str | PathSpec],
    modes: Sequence[str] = ("compress", "decompress", "test"),
) -> LineFacts:
    """A compressor line replaces its operands unless ``-c``, or unless
    the mode typed last only reads, as ``-t`` and ``xz -l`` do.

    Args:
        fl (FlagView): spec-validated view over the raw flag kwargs.
        operands (Sequence[str | PathSpec]): the line's operands.
        modes (Sequence[str]): the program's mode family, the last one
            typed winning.
    """
    mode = last_typed(fl, *modes)
    return LineFacts(
        writes=len(operands) > 0
        and not fl.as_bool("stdout")
        and mode not in ("test", "list")
    )


def last_typed(fl: FlagView, *names: str) -> str | None:
    """Of a family where the last one typed wins, that one's key.

    Args:
        fl (FlagView): the line's flags.
        names (str): the family's flags.
    """
    typed = [name for name in fl.typed_order(*names) if fl.as_bool(name)]
    return typed[-1] if typed else None


def _has_ending(raw: str, ending: str, tool: Tool) -> bool:
    """Whether ``raw`` ends in ``ending`` as the program judges a name.

    Args:
        raw (str): the input as typed.
        ending (str): the ending.
        tool (Tool): the program.
    """
    if not raw.endswith(ending):
        return False
    stem = raw[: len(raw) - len(ending)]
    return tool.bare_ending or (stem != "" and not stem.endswith("/"))


def _ending_of(raw: str, tool: Tool, suffix: str | None) -> tuple[str, str]:
    """The ending decompression takes off a name and what it leaves, the
    ending empty when no known one fits.

    Args:
        raw (str): the input as typed.
        tool (Tool): the program.
        suffix (str | None): the ``-S`` suffix.
    """
    custom = () if suffix is None else ((suffix, ""),)
    for ending, swap in (*tool.suffixes, *custom):
        if _has_ending(raw, ending, tool):
            return ending, swap
    return "", ""


def _compress_endings(tool: Tool, suffix: str | None) -> list[str]:
    """The endings an input to compress is refused for, in the order the
    program tries them.

    Args:
        tool (Tool): the program.
        suffix (str | None): the ``-S`` suffix.
    """
    known = (
        [ending for ending, _ in tool.suffixes]
        if tool.compress_suffixes is None
        else list(tool.compress_suffixes)
    )
    return known if suffix is None else [*known, suffix]


class _BufferedOutput:
    """Standard output as the C library buffers it for bzip2, from what
    bzip2's lines and data show of it: a write that does not fit sends
    the buffer and every whole block of the rest, keeping what is left;
    one that fits waits, even one that just fills the buffer, until the
    next byte or a flush. Before the first write there is no buffer, so
    that write sends every whole block it holds.
    """

    def __init__(self) -> None:
        self._held = bytearray()
        self._started = False

    def write(self, data: bytes, each: int) -> bytes:
        """What goes out of writes of ``each`` bytes, ``data`` in all.

        Args:
            data (bytes): the bytes written.
            each (int): each write's size.
        """
        if each > STDIO_BLOCK:
            self._held += data
            self._started = True
            cut = len(self._held) - len(self._held) % STDIO_BLOCK
            sent = bytes(self._held[:cut])
            del self._held[:cut]
            return sent
        return b"".join(
            self._one(data[start : start + each])
            for start in range(0, len(data), each)
        )

    def _one(self, data: bytes) -> bytes:
        room = STDIO_BLOCK - len(self._held)
        if self._started and len(data) <= room:
            self._held += data
            return b""
        take = room if self._started else 0
        sent = bytes(self._held) + data[:take]
        rest = data[take:]
        whole = len(rest) - len(rest) % STDIO_BLOCK
        self._held = bytearray(rest[whole:])
        self._started = True
        return sent + rest[:whole]

    def flush(self) -> bytes:
        """What a flush sends: everything held."""
        sent = bytes(self._held)
        self._held.clear()
        return sent


class _ProgramOutput:
    """A program's output and what it says between its writes, put in
    the order they reach a terminal showing both: each write through the
    buffered output, each piece said once the writes before it are made.
    """

    def __init__(self) -> None:
        self._buffer = _BufferedOutput()
        self._writes: deque[tuple[int, int]] = deque()
        self._said: deque[tuple[int, str]] = deque()
        self._data = bytearray()
        self._written = 0

    def note(self, notes: CodecNotes) -> None:
        """Takes what the codec says of the writes and pieces to come.

        Args:
            notes (CodecNotes): the codec's notes.
        """
        self._writes.extend(notes.writes)
        self._said.extend(notes.said)

    def take(self, data: bytes) -> list[bytes | str]:
        """What goes out now with ``data`` come, in order: bytes for
        standard output, text said on standard error.

        Args:
            data (bytes): the program's next output.
        """
        self._data += data
        out: list[bytes | str] = []
        at = 0
        while True:
            while self._said and self._said[0][0] <= self._written:
                out.append(self._said.popleft()[1])
            if not self._writes:
                break
            size, count = self._writes[0]
            whole = min(count, (len(self._data) - at) // size)
            if whole == 0:
                break
            if self._said:
                before = (self._said[0][0] - self._written) // size
                whole = max(1, min(whole, before))
            span = whole * size
            sent = self._buffer.write(bytes(self._data[at : at + span]), size)
            at += span
            self._written += span
            if whole == count:
                self._writes.popleft()
            else:
                self._writes[0] = (size, count - whole)
            if sent:
                out.append(sent)
        del self._data[:at]
        return out

    def flush(self) -> bytes:
        """What a flush of the program's output sends."""
        return self._buffer.flush()


def _exit_after(tool: Tool, current: int, code: int) -> int:
    if tool.first_error_sticks and 1 in (current, code):
        return 1
    return max(current, code)


def _taken_into(count: list[int]) -> Callable[[GzipFacts], None]:
    """What hears a decoder's count of the input it took, kept in
    ``count`` over the bytes read.

    Args:
        count (list[int]): the input's byte count.
    """

    def heard(facts: GzipFacts) -> None:
        count[0] = facts.compressed

    return heard


def _renamed(path: str, ending: str, addition: str) -> str:
    return path[: len(path) - len(ending)] + addition


async def _counted(
    source: AsyncIterator[bytes], count: list[int]
) -> AsyncIterator[bytes]:
    try:
        async for chunk in source:
            count[0] += len(chunk)
            yield chunk
    finally:
        await close_quietly(source)


async def _leading(
    first: bytes | None, rest: AsyncIterator[bytes], size: int
) -> bytes | None:
    """An input's first chunk with the chunks after it up to ``size``
    bytes, as far as the input goes.

    Args:
        first (bytes | None): the first chunk, None for an empty input.
        rest (AsyncIterator[bytes]): the chunks after it.
        size (int): how many bytes are wanted.
    """
    while first is not None and len(first) < size:
        more = await anext(rest, None)
        if more is None:
            break
        first += more
    return first


async def _resumed(
    first: bytes | None, rest: AsyncIterator[bytes]
) -> AsyncIterator[bytes]:
    try:
        if first is not None:
            yield first
            async for chunk in rest:
                yield chunk
    finally:
        await close_quietly(rest)


async def compress_files(
    paths: list[PathSpec],
    tool: Tool,
    flags: CompressorFlags,
    files: CompressorFiles,
    stdin: ByteSource | None,
    resolver: LinkResolver | None,
) -> tuple[ByteSource | None, IOResult]:
    """Compress, decompress or test each operand, standard input for none
    or for ``-``, an in-place output replacing its input.

    Args:
        paths (list[PathSpec]): the operands.
        tool (Tool): the program.
        flags (CompressorFlags): its options.
        files (CompressorFiles): the mount's operations.
        stdin (ByteSource | None): the line's standard input.
        resolver (LinkResolver | None): the namespace's links.
    """
    named = [p for p in paths if not tool.skips_dash or p.raw_path != "-"]
    operands = named or [STDIN_OPERAND]
    source = normalized_read(files.read)
    piped = stdin_stream(source, stdin)
    decoding = flags.decompress or flags.test
    endings = _compress_endings(tool, flags.suffix)
    default_suffix = flags.suffix or (endings[0] if endings else "")
    longest = max(7, *(len(p.raw_path) for p in operands))
    io = IOResult()
    lines: list[str] = list(tool.preamble)
    opened: list[str] = []
    tracing = (
        tool.traced_from is not None and flags.verbose >= tool.traced_from
    )
    verbosity: Mapping[str, JsonValue] = (
        {} if tool.traced_from is None else {"verbosity": flags.verbose}
    )
    program = _ProgramOutput() if tool.buffers_output else None
    if lines:
        io.stderr = format_records(lines)

    def shown() -> None:
        text = opened[1] if opened else ""
        io.stderr = format_records(lines) + text.encode(
            "utf-8", errors="surrogateescape"
        )

    def note(line: str) -> None:
        line = line.removesuffix("\n")
        if opened:
            lead, text = opened
            kept = lead and line.startswith(lead)
            line = text + (line[len(lead) :] if kept else line)
            opened.clear()
        lines.append(line)
        shown()

    def open_line(lead: str, text: str) -> None:
        opened[:] = [lead, text]
        shown()

    def extend_line(text: str) -> None:
        opened[1] += text
        shown()

    def report(
        line: str, code: int, heard: bool = False, opens: bool = False
    ) -> None:
        status = 0 if tool.no_warn and code == WARNING_STATUS else code
        io.exit_code = _exit_after(tool, io.exit_code, status)
        if not line:
            return
        if heard or flags.quiet < tool.silenced_at.get(code, flags.quiet + 1):
            if opens:
                open_line("", (opened[1] if opened else "") + line)
            else:
                note(line)

    def refuse(refused: Refused) -> None:
        report(
            refused.lines,
            refused.code,
            refused.shown_under_quiet,
            refused.opens,
        )

    def open_traced(name: str, heard: list[CodecNotes]) -> None:
        """Opens an input's ``-v`` line: its lead, and what bzip2 has
        said of its blocks so far.

        Args:
            name (str): the input.
            heard (list[CodecNotes]): the codec's notes not yet taken.
        """
        if not flags.verbose or tool.lead is None:
            return
        lead = tool.lead(tool.named(name), longest)
        opening = tool.trace_opening if tracing and not decoding else ""
        said = "".join(text for notes in heard for _, text in notes.said)
        heard.clear()
        open_line(lead, lead + opening + said)

    def parts_of(chunk: bytes, heard: list[CodecNotes]) -> Iterator[bytes]:
        """The output that goes out now with ``chunk`` come, what the
        program says between its writes put on the open line as the
        writes before it go.

        Args:
            chunk (bytes): the codec's next output.
            heard (list[CodecNotes]): the codec's notes not yet taken.
        """
        if program is None:
            if chunk and not flags.test:
                yield chunk
            return
        for notes in heard:
            program.note(notes)
        heard.clear()
        for part in program.take(chunk):
            if isinstance(part, str):
                extend_line(part)
            elif not flags.test:
                yield part

    def flushed() -> Iterator[bytes]:
        if program is not None and (rest := program.flush()):
            if not flags.test:
                yield rest

    def say(key: str, **fields: str) -> None:
        template, code = tool.words[key]
        shown = {
            key: tool.named(value) if key in ("name", "out") else value
            for key, value in fields.items()
        }
        report(template.format(p=tool.program, **shown), code)

    def told(name: str, read_in: int, written: int) -> None:
        name = tool.named(name)
        if flags.verbose and decoding and tool.decoded_note is not None:
            if tracing and opened:
                extend_line(tool.trace_closing)
            note(
                tool.decoded_note(name, read_in, written, longest, flags.test)
            )
        elif flags.verbose and not decoding and tool.summary is not None:
            note(tool.summary(name, read_in, written, longest))

    def suffixed(raw: str) -> bool:
        known = [e for e in endings if _has_ending(raw, e, tool)]
        if known:
            say(HAS_SUFFIX, name=raw, suffix=known[0])
        return bool(known)

    def naming(raw: str, head: bytes | None) -> tuple[str, str] | None:
        """What an in-place input's name loses and gains for its output,
        None when the input is passed over.

        Args:
            raw (str): the input as typed.
            head (bytes | None): the input's first chunk.
        """
        if not decoding:
            return None if suffixed(raw) else ("", default_suffix)
        if tool.recognizes is not None and not tool.recognizes(head or b""):
            say(BAD_FORMAT, name=raw)
            return None
        ending, swap = _ending_of(raw, tool, flags.suffix)
        if ending:
            return ending, swap
        say(UNKNOWN_SUFFIX, name=raw)
        guess = tool.guessed_ending
        return None if guess is None else ("", guess)

    async def inputs() -> AsyncGenerator[bytes, None]:
        for p in operands:
            if p.raw_path == "" and UNNAMED in tool.words:
                say(UNNAMED)
                continue
            on_stdin = p.raw_path == "-"
            name = STDIN_NAME if on_stdin else p.raw_path
            in_place = not (flags.to_stdout or flags.test or on_stdin)
            link = (
                resolver.link_at(p)
                if resolver is not None and not on_stdin
                else None
            )
            if link is not None and in_place and not flags.force:
                say(LINK, name=name)
                continue
            reading = (piped if on_stdin else source)(p)
            why = None
            try:
                first = await anext(reading, None)
                if in_place and decoding:
                    first = await _leading(first, reading, tool.header)
            except (IsADirectoryError, BadDescriptorError) as exc:
                if not on_stdin:
                    say(DIRECTORY, name=name)
                    continue
                why = fs_strerror(exc) or str(exc)
                refused = tool.read_failed(
                    FailedInput(
                        tool.program,
                        tool.named(name),
                        None,
                        flags,
                        longest,
                        why,
                    )
                )
                if refused is not None:
                    open_traced(name, [])
                    wrote = CodecNotes(
                        writes=[(len(refused.output), 1)]
                        if refused.output
                        else [],
                        said=[(0, refused.said)] if refused.said else [],
                    )
                    for part in parts_of(refused.output, [wrote]):
                        yield part
                    for part in flushed():
                        yield part
                    refuse(refused)
                    if refused.fatal:
                        return
                    continue
                first = None
            except FS_ERRORS as exc:
                tested = flags.test and OPEN_TESTED in tool.words
                say(
                    OPEN_TESTED if tested else OPEN,
                    name=name,
                    why=fs_strerror(exc) or str(exc),
                )
                continue
            opened = _resumed(first, reading)
            try:
                if (
                    tool.checks_suffix_to_stdout
                    and not (decoding or in_place or on_stdin)
                    and suffixed(p.raw_path)
                ):
                    continue
                renaming = naming(p.raw_path, first) if in_place else None
                if in_place and renaming is None:
                    continue
                wanted = None
                out = None
                if renaming is not None:
                    wanted = _renamed(p.raw_path, *renaming)
                    if not wanted:
                        say(
                            CREATE,
                            out=wanted,
                            why=posix_phrase(FsCondition.ENOENT),
                        )
                        continue
                    out = (
                        beside_link(link, wanted)
                        if link is not None
                        else PathSpec.from_str_path(
                            "/" + _renamed(p.virtual, *renaming).strip("/")
                        )
                    )
                    existed = await output_taken(out, files.stat, resolver)
                    if existed and not flags.force:
                        say(OUTPUT_EXISTS, out=wanted, name=name)
                        continue
                info = (
                    await input_info(files.stat, p, link, resolver)
                    if out is not None
                    or (flags.verbose and decoding and not on_stdin)
                    else None
                )
                size = None if info is None else info.size
                read_in = [0]
                written = [0]
                heard: list[CodecNotes] = []
                coded = _counted(
                    decode_stream(
                        _counted(opened, read_in),
                        tool.codec,
                        flags.test,
                        {**tool.decode_options, **verbosity},
                        _taken_into(read_in) if tool.counts_taken else None,
                        heard.append,
                    )
                    if decoding
                    else encode_stream(
                        _counted(opened, read_in),
                        tool.codec,
                        flags.level,
                        {**tool.encode_options, **verbosity},
                        heard.append,
                    ),
                    written,
                )
                if out is None or wanted is None:
                    open_traced(name, [])
                    try:
                        async for chunk in coded:
                            for part in parts_of(chunk, heard):
                                yield part
                    except GzipDataError as exc:
                        for part in parts_of(b"", heard):
                            yield part
                        refused = tool.decode_failed(
                            exc,
                            FailedInput(
                                tool.program,
                                tool.named(name),
                                None,
                                flags,
                                longest,
                                why,
                                written[0],
                                size,
                            ),
                        )
                        refuse(refused)
                        if refused.fatal:
                            return
                        if not refused.stands or refused.returns_early:
                            continue
                    else:
                        for part in parts_of(b"", heard):
                            yield part
                    for part in flushed():
                        yield part
                    told(name, read_in[0], written[0])
                    continue
                write, unlink = files.write, files.unlink
                if write is None or unlink is None:
                    raise ValueError(
                        "in-place compression requires write and unlink"
                    )
                returned_early = False
                abandoned = False
                async with ByteSpool() as spool:
                    try:
                        await spool.fill(coded)
                    except GzipDataError as exc:
                        open_traced(name, heard)
                        refused = tool.decode_failed(
                            exc,
                            FailedInput(
                                tool.program,
                                tool.named(name),
                                tool.named(wanted),
                                flags,
                                longest,
                                written=written[0],
                                size=size,
                            ),
                        )
                        refuse(refused)
                        abandoned = refused.fatal
                        if abandoned and not refused.leaves_output:
                            return
                        if not (refused.stands or abandoned):
                            continue
                        returned_early = refused.returns_early
                    try:
                        await replace_output(
                            out,
                            spool.stream(),
                            write,
                            resolver,
                            link is not None,
                        )
                    except FS_ERRORS as exc:
                        say(
                            CREATE,
                            out=wanted,
                            why=fs_strerror(exc) or str(exc),
                        )
                        if abandoned:
                            return
                        continue
                if abandoned:
                    return
                await keep_attributes(files.set_attrs, out, info)
                if not returned_early:
                    open_traced(name, heard)
                    told(name, read_in[0], written[0])
                if not flags.keep:
                    await remove_input(p, link, unlink, resolver)
            finally:
                await close_quietly(opened)

    async def run() -> AsyncIterator[bytes]:
        async with aclosing(inputs()) as each:
            async for chunk in each:
                yield chunk
        for part in flushed():
            yield part

    body = OutputStream(run(), partial(close_quietly, stdin))
    if not flags.to_stdout and all(p.raw_path != "-" for p in operands):
        await drain(body)
        return None, io
    return body, io
