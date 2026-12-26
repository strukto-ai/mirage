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

from collections.abc import Mapping, Sequence

from mirage.commands.builtin.generic.compressor import (
    CREATE,
    DIRECTORY,
    HAS_SUFFIX,
    LINK,
    OPEN,
    OPEN_TESTED,
    OUTPUT_EXISTS,
    STDIN_NAME,
    UNKNOWN_SUFFIX,
    CompressorFiles,
    CompressorFlags,
    FailedInput,
    Refused,
    Tool,
    compress_files,
    last_typed,
)
from mirage.commands.builtin.utils.links import LinkResolver
from mirage.commands.config import Context
from mirage.commands.spec import SPECS
from mirage.commands.spec.constants import SPELLED
from mirage.commands.spec.flag_view import FlagView
from mirage.io.types import ByteSource, IOResult
from mirage.shell.bytes import encode_text
from mirage.types import PathSpec
from mirage.utils.compress import GzipDataError

# The sizes, keyed as the spec names them.
LEVELS = {"fast": 1, **{str(n): n for n in range(2, 9)}, "best": 9}
# What each name bzip2 answers to starts as: whether it decompresses, and
# whether it writes to standard output.
NAMES: Mapping[str, tuple[bool, bool]] = {
    "bzip2": (False, False),
    "bunzip2": (True, False),
    "bzcat": (True, True),
}
TEST_TO_STDOUT = "-c and -t cannot be used together."
WORDS: Mapping[str, tuple[str, int]] = {
    OPEN: ("{p}: Can't open input file {name}: {why}.", 1),
    OPEN_TESTED: ("{p}: Can't open input {name}: {why}.", 1),
    DIRECTORY: ("{p}: Input file {name} is a directory.", 1),
    LINK: ("{p}: Input file {name} is not a normal file.", 1),
    HAS_SUFFIX: ("{p}: Input file {name} already has {suffix} suffix.", 1),
    UNKNOWN_SUFFIX: (
        "{p}: Can't guess original name for {name} -- using {name}.out",
        0,
    ),
    OUTPUT_EXISTS: ("{p}: Output file {out} already exists.", 1),
    CREATE: ("{p}: Can't create output file {out}: {why}.", 1),
}
SUFFIXES: Sequence[tuple[str, str]] = (
    (".bz2", ""),
    (".bz", ""),
    (".tbz2", ".tar"),
    (".tbz", ".tar"),
)
GUESSED_ENDING = ".out"
RECOVER_HINT = (
    "\nYou can use the `bzip2recover' program to attempt to recover\n"
    "data from undamaged sections of corrupted files."
)
READS_NOT = "is not a bzip2 file"
READS_ENDS = "ends unexpectedly"
TRAILING = "trailing garbage after EOF ignored"
# The -v count from which libbzip2 gives its account of each block.
TRACED_FROM = 2
NOSUCH = "No such file or directory"
TTY_WORDS = "Inappropriate ioctl for device"
SUCCESS = "Success"
# What follows ``BZh`` and the block size in a stream of no data: the end
# of stream marker and a combined CRC of zero.
EMPTY_STREAM_END = bytes.fromhex("17724538509000000000")
# What libbzip2 says, from -vv, as it writes a stream of no data.
EMPTY_STREAM_TRACE = "    final combined CRC = 0x00000000\n   "


def parse_flags(fl: FlagView, command: str) -> CompressorFlags:
    """bzip2's options as ``command`` reads them; ``-z``, ``-d`` and
    ``-t`` are a family where the last typed wins, and the name sets
    where each starts. ``--fast`` and ``--best`` are read after every
    digit, wherever they are typed.

    Args:
        fl (FlagView): the line's flags.
        command (str): ``bzip2``, ``bunzip2`` or ``bzcat``.
    """
    decompress, to_stdout = NAMES[command]
    mode = last_typed(fl, "compress", "decompress", "test")
    spelled = [text[2:] for _, text in fl.texts(SPELLED)]
    level = spelled[-1] if spelled else last_typed(fl, *LEVELS)
    return CompressorFlags(
        decompress=mode == "decompress" or (mode is None and decompress),
        test=mode == "test",
        keep=fl.as_bool("keep"),
        force=fl.as_bool("force"),
        to_stdout=fl.as_bool("stdout") or to_stdout,
        quiet=1 if fl.as_bool("quiet") else 0,
        verbose=fl.as_int("verbose") or 0,
        level=-1 if level is None else LEVELS[level],
    )


def decode_failed(exc: GzipDataError, failed: FailedInput) -> Refused:
    """bzip2's lines for an input that will not decode. ``-t`` names what
    was wrong and goes on; ``-d`` stops at a broken stream, as it does at
    anything but an input that is no bzip2 at all. ``-v`` has named the
    input already, so its line goes on from there; ``-q`` keeps a broken
    stream's first line and nothing of one that ended early. A stream that
    ended early gives the errno bzip2 holds then as its reason: a terminal
    check's on standard input, none for a file read to standard output, the
    removed output's for one decompressed in place, or a failed read's own.

    Args:
        exc (GzipDataError): what the decoder said.
        failed (FailedInput): the input it failed on.
    """
    program, name, out, flags = (
        failed.program,
        failed.name,
        failed.out,
        failed.flags,
    )
    reason = "".join(exc.reasons)
    if TRAILING in reason:
        return _trailing(failed)
    not_bzip2 = READS_NOT in reason
    ends = READS_ENDS in reason
    lead = _spaced(name, failed.longest) if flags.verbose else ""
    if flags.test:
        said = (
            "bad magic number (file not created by bzip2)"
            if not_bzip2
            else "file ends unexpectedly"
            if ends
            else "data integrity (CRC) error in data"
        )
        hint = "" if flags.quiet else f"\n{RECOVER_HINT}\n\n"
        return Refused(f"{lead or f'{program}: {name}: '}{said}{hint}", 2)
    if not_bzip2:
        if lead:
            return Refused(f"{lead}not a bzip2 file.", 2)
        return Refused(f"{program}: {name} is not a bzip2 file.", 2)
    text = reason.replace("({})", name).replace("bzip2:", f"{program}:")
    if flags.quiet:
        first = "" if ends else text.split("\n\t", 1)[0]
        return Refused(lead + first, 2, fatal=True)
    errno_words = failed.why or (
        TTY_WORDS if name == STDIN_NAME else SUCCESS if out is None else NOSUCH
    )
    text = text.replace(TTY_WORDS, errno_words)
    if out is None:
        return Refused(f"{lead}{text}\n", 2, fatal=True)
    text = text.replace("(stdout)", out)
    return Refused(
        f"{lead}{text}\n{program}: Deleting output file {out}, if it exists.",
        2,
        fatal=True,
    )


def _trailing(failed: FailedInput) -> Refused:
    """bzip2's lines for bytes after a whole stream that start no stream,
    which it ignores and exits 0 over, its output kept. ``-t`` without
    ``-v`` names the input even under ``-q``, which leaves the name for
    whatever comes next; ``-d`` warns on a line of its own. bzip2 leaves
    the input there, so its ``-v`` word follows the warning and its output
    waits in the buffer.

    Args:
        failed (FailedInput): the input.
    """
    program, name, flags = failed.program, failed.name, failed.flags
    lead = _spaced(name, failed.longest) if flags.verbose else ""
    if flags.test:
        said = "" if flags.quiet else f"{TRAILING}\n"
        prefix = lead or f"{program}: {name}: "
        return Refused(
            f"{prefix}{said}{'ok' if lead else ''}",
            0,
            returns_early=True,
            shown_under_quiet=True,
            opens=not (lead or said),
        )
    warning = "" if flags.quiet else f"\n{program}: {name}: {TRAILING}\n"
    return Refused(
        f"{lead}{warning}{'done' if lead else ''}",
        0,
        stands=True,
        returns_early=True,
        shown_under_quiet=True,
    )


def read_failed(failed: FailedInput) -> Refused | None:
    """bzip2 over standard input that opened and then failed to read. A
    decode goes on as over an empty input, whose failure names the read's
    error; a compress has written its empty stream by the time it bails
    out, and ``-q`` drops the names.

    Args:
        failed (FailedInput): standard input, and the read's error.
    """
    flags = failed.flags
    if flags.decompress or flags.test:
        return None
    program = failed.program
    lead = _spaced(failed.name, failed.longest) if flags.verbose else ""
    names = (
        ""
        if flags.quiet
        else f"\n\tInput file = {failed.name}, output file = (stdout)"
    )
    level = 9 if flags.level < 0 else flags.level
    return Refused(
        f"{lead}\n{program}: I/O or other error, bailing out.  "
        f"Possible reason follows.\n{program}: {failed.why}{names}",
        1,
        fatal=True,
        output=f"BZh{level}".encode() + EMPTY_STREAM_END,
        said=EMPTY_STREAM_TRACE if flags.verbose >= TRACED_FROM else "",
    )


def _spaced(name: str, longest: int) -> str:
    return f"  {name}: {' ' * (longest - len(name))}"


def summary(name: str, read_in: int, written: int, longest: int) -> str:
    """``bzip2 -v``'s line for an input compressed.

    Args:
        name (str): the input.
        read_in (int): the bytes it held.
        written (int): the bytes it became.
        longest (int): the name column's width.
    """
    if read_in == 0:
        return f"{_spaced(name, longest)} no data compressed."
    ratio = read_in / written
    bits = written * 8 / read_in
    saved = (1 - written / read_in) * 100
    return (
        f"{_spaced(name, longest)}{ratio:6.3f}:1, {bits:6.3f} bits/byte, "
        f"{saved:5.2f}% saved, {read_in} in, {written} out."
    )


def decoded_note(
    name: str, read_in: int, written: int, longest: int, test: bool
) -> str:
    """``bzip2 -v``'s line for an input tested or decompressed.

    Args:
        name (str): the input.
        read_in (int): the bytes it held, which bzip2 does not say.
        written (int): the bytes it became, which bzip2 does not say.
        longest (int): the name column's width.
        test (bool): whether the run only tests.
    """
    return f"{_spaced(name, longest)}{'ok' if test else 'done'}"


async def bzip2_generic(
    paths: list[PathSpec],
    ctx: Context,
    files: CompressorFiles,
    resolver: LinkResolver | None,
    command: str,
) -> tuple[ByteSource | None, IOResult]:
    """Run bzip2 under one of its names over resolved operands. -t
    refuses a typed -c, and bzcat's own once a file is named, since its
    files would go to standard output. Pinned against bzip2 1.0.8.

    Args:
        paths (list[PathSpec]): Glob-resolved operands, empty for stdin.
        ctx (Context): Flags and stdin from the dispatcher.
        files (CompressorFiles): the mount's operations.
        resolver (LinkResolver | None): the namespace's links.
        command (str): ``bzip2``, ``bunzip2`` or ``bzcat``.
    """
    fl = FlagView(ctx.flags, spec=SPECS[command])
    parsed = parse_flags(fl, command)
    if (
        parsed.test
        and parsed.to_stdout
        and (fl.as_bool("stdout") or any(p.raw_path != "-" for p in paths))
    ):
        line = f"{command}: {TEST_TO_STDOUT}\n"
        return None, IOResult(exit_code=1, stderr=encode_text(line))
    tool = Tool(
        program=command,
        codec="bzip2",
        words=WORDS,
        suffixes=SUFFIXES,
        first_error_sticks=False,
        decode_failed=decode_failed,
        read_failed=read_failed,
        silenced_at={0: 1},
        skips_dash=True,
        guessed_ending=GUESSED_ENDING,
        summary=summary,
        decoded_note=decoded_note,
        lead=_spaced,
        bare_ending=True,
        checks_suffix_to_stdout=True,
        traced_from=TRACED_FROM,
        trace_opening="\n",
        trace_closing="\n    ",
        buffers_output=True,
    )
    return await compress_files(
        paths, tool, parsed, files, ctx.stdin, resolver
    )


__all__ = ["bzip2_generic"]
