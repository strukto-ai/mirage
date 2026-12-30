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
from collections.abc import AsyncIterator, Mapping, Sequence
from dataclasses import dataclass
from functools import partial

from mirage.commands.builtin.constants import CPUS
from mirage.commands.builtin.generic.compressor import (
    BAD_FORMAT,
    CREATE,
    DIRECTORY,
    HAS_SUFFIX,
    LINK,
    OPEN,
    OUTPUT_EXISTS,
    STDIN_NAME,
    UNKNOWN_SUFFIX,
    UNNAMED,
    CompressorFiles,
    CompressorFlags,
    FailedInput,
    Refused,
    Tool,
    compress_files,
    last_typed,
)
from mirage.commands.builtin.utils.constants import STDIN_OPERAND
from mirage.commands.builtin.utils.links import LinkResolver
from mirage.commands.builtin.utils.operands import normalized_read
from mirage.commands.builtin.utils.output import format_records
from mirage.commands.quote import quote_text
from mirage.commands.spec import SPECS
from mirage.commands.spec.flag_view import FlagView
from mirage.commands.types import Context
from mirage.errors.constants import FS_ERRORS
from mirage.errors.fs import fs_strerror
from mirage.io.spool import ByteSpool
from mirage.io.stream import OutputStream, close_quietly
from mirage.io.types import ByteSource, IOResult
from mirage.rs.stream import close_stream, open_stream
from mirage.shell.bytes import byte_view, encode_text, from_byte_view
from mirage.types import JsonValue, PathSpec, PolymorphicReadFn
from mirage.utils.compress import describe_encoder
from mirage.utils.errors import GzipDataError

# The presets, keyed as the spec names them.
PRESETS = {
    "fast": 0,
    "args_1": 1,
    **{str(n): n for n in range(2, 9)},
    "best": 9,
}
DEFAULT_PRESET = 6
# The options a filter chain is settled from beside the presets, each read
# where it was typed.
CHAINED = (
    "lzma1",
    "lzma2",
    "x86",
    "powerpc",
    "ia64",
    "arm",
    "armthumb",
    "arm64",
    "sparc",
    "riscv",
    "delta",
    "filters",
    *(f"filters{n}" for n in range(1, 10)),
    "filters_help",
    "block_size",
    "block_list",
)
FILTERS_HELP = (
    "Filter chains are set using the --filters=FILTERS or "
    "--filters1=FILTERS ...\n"
    "--filters9=FILTERS options. Each filter in the chain can be "
    "separated by\n"
    "spaces or '--'. Alternatively a preset <0-9>[e] can be specified "
    "instead of\n"
    "a filter chain.\n"
    "\n"
    "The supported filters and their options are:\n"
)
CHECKS = frozenset({"none", "crc32", "crc64", "sha256"})
DEFAULT_CHECK = "crc64"
# -F's names and the format each one is.
FORMATS: Mapping[str, str] = {
    "auto": "auto",
    "xz": "xz",
    "lzma": "lzma",
    "alone": "lzma",
    "lzip": "lzip",
    "raw": "raw",
}
# What each name xz answers to starts as: whether it decompresses, whether
# it writes to standard output, and the format it reads and writes.
NAMES: Mapping[str, tuple[bool, bool, str]] = {
    "xz": (False, False, "auto"),
    "unxz": (True, False, "auto"),
    "xzcat": (True, True, "auto"),
    "lzma": (False, False, "lzma"),
    "unlzma": (True, False, "lzma"),
    "lzcat": (True, True, "lzma"),
}
# The endings an input to compress in each format already has, the first
# one its output's.
COMPRESS_SUFFIXES: Mapping[str, Sequence[str]] = {
    "auto": (".xz", ".txz"),
    "xz": (".xz", ".txz"),
    "lzma": (".lzma", ".tlz"),
    "raw": (),
}
SUFFIXES: Sequence[tuple[str, str]] = (
    (".xz", ""),
    (".txz", ".tar"),
    (".lzma", ""),
    (".tlz", ".tar"),
    (".lz", ""),
)
XZ_MAGIC = b"\xfd7zXZ\x00"
LZIP_MAGIC = b"LZIP"
LZMA_HEADER = 13
LZMA_PROPS_MAX = (4 * 5 + 4) * 9 + 8
LZMA_SIZE_MAX = 1 << 38
UNKNOWN_SIZE = (1 << 64) - 1
DICT_UNKNOWN = (1 << 32) - 1
THREADS_MAX = 16384
MULTIPLIERS = {"k": 10, "m": 20, "g": 30}
MULTIPLIER_TAILS = frozenset({"", "i", "iB", "B"})
# xz's verbosity: errors, warnings (its default), -v's lines.
VERBOSITY_ERRORS = 1
VERBOSITY_DEFAULT = 2
VERBOSITY_VERBOSE = 3
VERBOSITY_MAX = 4
# The modes, of which the last one typed wins.
MODES = ("compress", "decompress", "test", "list")
RATIO_MAX = 9.999
# Sizes under this many bytes print as bytes, larger ones in the unit
# that keeps them under five digits.
BYTES_SHOWN_MAX = 10000
UNIT_DIGITS_MAX = 9999.9
UNITS = ("KiB", "MiB", "GiB", "TiB")
PERCENT_MAX = 99.9
WARNING_EXIT = 2
RAW_PRESET = (
    "Using a preset in raw mode is discouraged.",
    "The exact options of the presets may vary between software versions.",
)
LZIP_REFUSED = "Compression of lzip files (.lz) is not supported"
RAW_NEEDS_SUFFIX = (
    "With --format=raw, --suffix=.SUF is required unless writing to stdout"
)
UNRECOGNIZED = "File format not recognized"
ROBOT_REFUSED = (
    "Compression and decompression with --robot are not supported yet."
)
LIST_FORMATS = frozenset({"auto", "xz"})
LIST_REFUSED = "--list works only on .xz files (--format=xz or --format=auto)"
LZMAINFO_HINT = "Try 'lzmainfo' with .lzma files."
LIST_STDIN_REFUSED = "--list does not support reading from standard input"
LIST_DIRECTORY = "Is a directory, skipping"
EMPTY_NAME = "Empty filename, skipping"
PRINTABLE_FIRST = 0x20
PRINTABLE_LAST = 0x7E
WORDS: Mapping[str, tuple[str, int]] = {
    BAD_FORMAT: ("{p}: {name}: " + UNRECOGNIZED, 1),
    UNNAMED: ("{p}: " + EMPTY_NAME, 1),
    OPEN: ("{p}: {name}: {why}", 1),
    DIRECTORY: ("{p}: {name}: Is a directory, skipping", 2),
    LINK: ("{p}: {name}: Is a symbolic link, skipping", 2),
    HAS_SUFFIX: (
        "{p}: {name}: File already has '{suffix}' suffix, skipping",
        2,
    ),
    UNKNOWN_SUFFIX: (
        "{p}: {name}: Filename has an unknown suffix, skipping",
        2,
    ),
    OUTPUT_EXISTS: ("{p}: {out}: File exists", 1),
    CREATE: ("{p}: {out}: {why}", 1),
}


@dataclass(frozen=True, slots=True)
class XzSettings:
    """What xz's options say beyond the shared ones.

    Args:
        format (str): the format read and written, ``auto`` reading any
            of xz, lzip and lzma and writing xz.
        check (str): the integrity check an .xz stream ends blocks with.
        typed (Sequence[JsonValue]): the presets and the options a filter
            chain is settled from, ``[name, value]`` each in the order
            typed.
        threaded (bool): whether the stream is cut into blocks as xz's
            threaded encoder cuts it; only -T1 writes one block.
        threads (int): the threads the threaded encoder may use, the
            session's processors for -T0.
        verbosity (int): 0 silent to 4, 2 being xz's default.
        single_stream (bool): --single-stream, whatever follows the first
            stream left unread.
        ignore_check (bool): --ignore-check, integrity checks unverified.
        no_warn (bool): -Q, a warning leaving the exit status alone.
        listing (bool): -l, the mode typed last.
        robot (bool): --robot, the listing in tab-separated lines.
        robot_help (bool): --robot typed before --filters-help, which
            then lists the filters alone.
    """

    format: str
    check: str
    typed: Sequence[JsonValue]
    threaded: bool
    threads: int
    verbosity: int
    single_stream: bool = False
    ignore_check: bool = False
    no_warn: bool = False
    listing: bool = False
    robot: bool = False
    robot_help: bool = False


@dataclass(frozen=True, slots=True)
class Chains:
    """What xz's options settle of its filter chains.

    Args:
        refusal (Sequence[str]): xz's lines for a value it refuses where
            the value was typed.
        help (str | None): what ``--filters-help`` lists, None unless it
            was reached.
        custom (bool): whether the default chain was typed, not a
            preset's.
        warnings (Sequence[str]): what xz warns of before it starts.
        unfit (Sequence[str]): xz's lines for chains it will not code
            with, once every option is read.
    """

    refusal: Sequence[str] = ()
    help: str | None = None
    custom: bool = False
    warnings: Sequence[str] = ()
    unfit: Sequence[str] = ()


# What presets alone settle: no chain typed, nothing refused or warned of.
NO_CHAINS = Chains()


def typed_options(fl: FlagView) -> list[JsonValue]:
    """xz's presets and the options a filter chain is settled from, in
    the order typed: ``[name, value]`` each, a preset as its digit and any
    other value one character per byte.

    Args:
        fl (FlagView): the line's flags.
    """
    typed: list[JsonValue] = []
    for name, text in fl.texts(*PRESETS, "extreme", *CHAINED):
        if name in PRESETS:
            typed.append(["preset", str(PRESETS[name])])
        else:
            typed.append([name, byte_view(text)])
    return typed


async def settle(
    typed: Sequence[JsonValue], form: str, threaded: bool, used: bool
) -> Chains:
    """What the engine makes of the options typed: xz's refusal of one,
    or the chains they settle. A line that types presets alone settles
    nothing more than a preset's chain.

    Args:
        typed (Sequence[JsonValue]): the options in the order typed.
        form (str): the format read and written.
        threaded (bool): whether the encoder is xz's threaded one.
        used (bool): whether the chains will code data, as they do when
            compressing and when reading a raw stream.
    """
    if all(
        isinstance(entry, list) and entry[0] in ("preset", "extreme")
        for entry in typed
    ):
        return NO_CHAINS
    engine = open_stream(
        "compress",
        {
            "operation": "settle",
            "format": form,
            "typed": list(typed),
            "threaded": threaded,
            "used": used,
        },
    )
    try:
        told = json.loads(engine.metadata())
    finally:
        await close_stream(engine)
    return Chains(
        refusal=told.get("refusal", ()),
        help=told.get("help"),
        custom=told.get("custom", False),
        warnings=told.get("warnings", ()),
        unfit=told.get("unfit") or (),
    )


def _verbosity_of(fl: FlagView) -> int:
    """xz's verbosity: each -q a step down and each -v a step up from
    the default, held between silent and debug as each is read.

    Args:
        fl (FlagView): the line's flags.
    """
    level = VERBOSITY_DEFAULT
    for name, value in fl.occurrences("quiet", "verbose"):
        count = value if isinstance(value, int) else 0
        if name == "quiet":
            level = max(0, level - count)
        else:
            level = min(VERBOSITY_MAX, level + count)
    return level


def thread_count(given: str, command: str) -> tuple[int, bool] | str:
    """``-T``'s value as xz reads it: blanks skipped, ``max``, digits with
    an optional KiB, MiB or GiB multiplier, at most 16384, and whether a
    leading ``+`` asked for the threaded encoder even for one thread.
    Text answers xz's refusal lines.

    Args:
        given (str): the value typed.
        command (str): the name xz was run under.
    """
    forced = given.startswith("+")
    value = (given[1:] if forced else given).lstrip(" \t")
    if value == "max":
        return THREADS_MAX, forced
    digits = len(value) - len(value.lstrip("0123456789"))
    if digits == 0:
        return (
            f"{command}: {value}: Value is not a non-negative decimal integer"
        )
    count = int(value[:digits])
    rest = value[digits:]
    if rest:
        shift = MULTIPLIERS.get(rest[0].lower())
        if shift is None or rest[1:] not in MULTIPLIER_TAILS:
            return (
                f"{command}: {rest}: Invalid multiplier suffix\n"
                f"{command}: Valid suffixes are 'KiB' (2^10), "
                "'MiB' (2^20), and 'GiB' (2^30)."
            )
        count <<= shift
    if count > THREADS_MAX:
        return (
            f"{command}: Value of the option 'threads' must be in the "
            f"range [0, {THREADS_MAX}]"
        )
    return count, forced


def parse_flags(
    fl: FlagView, command: str
) -> tuple[CompressorFlags, XzSettings] | str:
    """xz's options as ``command`` reads them; ``-z``, ``-d``, ``-t``
    and ``-l`` are a family where the last typed wins, and the name sets
    where each starts. A value xz refuses answers its lines, and exits 1.

    Args:
        fl (FlagView): the line's flags.
        command (str): the name xz was run under.
    """
    threads = fl.as_str("threads")
    counted = (0, False) if threads is None else thread_count(threads, command)
    if isinstance(counted, str):
        return counted
    count, forced = counted
    for name, valid, why in (
        ("check", CHECKS, "Unsupported integrity check type"),
        ("format", FORMATS, "Unknown file format type"),
    ):
        given = fl.as_str(name)
        if given is not None and given not in valid:
            return f"{command}: {quote_text(given)}: {why}"
    suffix = fl.as_str("suffix")
    if suffix is not None and (suffix == "" or "/" in suffix):
        return f"{command}: {quote_text(suffix)}: Invalid filename suffix"
    decompress, to_stdout, default_format = NAMES[command]
    mode = last_typed(fl, *MODES)
    preset = last_typed(fl, *PRESETS)
    given = fl.as_str("format")
    form = default_format if given is None else FORMATS[given]
    verbosity = _verbosity_of(fl)
    flags = CompressorFlags(
        decompress=mode == "decompress" or (mode is None and decompress),
        test=mode == "test",
        keep=fl.as_bool("keep"),
        force=fl.as_bool("force"),
        to_stdout=fl.as_bool("stdout") or to_stdout,
        quiet=max(0, VERBOSITY_DEFAULT - verbosity),
        verbose=max(0, verbosity - VERBOSITY_DEFAULT),
        level=DEFAULT_PRESET if preset is None else PRESETS[preset],
        suffix=suffix,
    )
    order = [name for name, _ in fl.texts("robot", "filters_help")]
    return flags, XzSettings(
        format=form,
        check=fl.as_str("check") or DEFAULT_CHECK,
        typed=typed_options(fl),
        threaded=forced or count != 1,
        threads=count or CPUS,
        verbosity=verbosity,
        single_stream=fl.as_bool("single_stream"),
        ignore_check=fl.as_bool("ignore_check"),
        no_warn=fl.as_bool("no_warn"),
        listing=mode == "list",
        robot=fl.as_bool("robot"),
        robot_help=order[:1] == ["robot"],
    )


def masked(name: str) -> str:
    """A name as xz shows it in the C locale: each byte that is not
    printable ASCII a question mark.

    Args:
        name (str): the name as typed.
    """
    return "".join(
        chr(byte) if PRINTABLE_FIRST <= byte <= PRINTABLE_LAST else "?"
        for byte in name.encode("utf-8", errors="surrogateescape")
    )


def is_lzma(head: bytes) -> bool:
    """Whether ``head`` opens a .lzma file as xz judges one: properties in
    range, a dictionary of 2^n or 2^n + 2^(n-1) bytes, and a size under
    256 GiB unless unknown.

    Args:
        head (bytes): the input's first bytes.
    """
    if len(head) < LZMA_HEADER or head[0] > LZMA_PROPS_MAX:
        return False
    if head[0] % 9 + (head[0] % 45) // 9 > 4:
        return False
    dict_size = int.from_bytes(head[1:5], "little")
    if dict_size != DICT_UNKNOWN:
        rounded = dict_size - 1
        for shift in (2, 3, 4, 8, 16):
            rounded |= rounded >> shift
        if dict_size == 0 or rounded + 1 != dict_size:
            return False
    size = int.from_bytes(head[5:LZMA_HEADER], "little")
    return size == UNKNOWN_SIZE or size <= LZMA_SIZE_MAX


def recognizes(head: bytes, form: str) -> bool:
    """Whether xz in ``form`` reads ``head`` as an input it decodes.

    Args:
        head (bytes): the input's first bytes.
        form (str): the format the run reads.
    """
    if form == "raw":
        return True
    return (
        (form in ("auto", "xz") and head.startswith(XZ_MAGIC))
        or (form in ("auto", "lzip") and head.startswith(LZIP_MAGIC))
        or (form in ("auto", "lzma") and is_lzma(head))
    )


def size_text(value: int) -> str:
    """A byte count as xz -v prints one.

    Args:
        value (int): the bytes.
    """
    if value < BYTES_SHOWN_MAX:
        return f"{value} B"
    scaled = float(value)
    unit = -1
    while True:
        scaled /= 1024
        unit += 1
        if scaled <= UNIT_DIGITS_MAX or unit == len(UNITS) - 1:
            return f"{scaled:.1f} {UNITS[unit]}"


def sizes_text(compressed: int, uncompressed: int) -> str:
    """xz -v's sizes and their ratio, past the name.

    Args:
        compressed (int): the compressed side's bytes.
        uncompressed (int): the other side's.
    """
    ratio = compressed / uncompressed if uncompressed else RATIO_MAX + 1
    said = f"> {RATIO_MAX}" if ratio > RATIO_MAX else f"= {ratio:.3f}"
    return f"{size_text(compressed)} / {size_text(uncompressed)} {said}"


def summary(name: str, read_in: int, written: int, longest: int) -> str:
    """xz -v's line for an input compressed.

    Args:
        name (str): the input.
        read_in (int): the bytes it held.
        written (int): the bytes it became.
        longest (int): the name column's width, which xz does not use.
    """
    return f"{name}: {sizes_text(written, read_in)}"


def decoded_note(
    name: str, read_in: int, written: int, longest: int, test: bool
) -> str:
    """xz -v's line for an input decompressed or tested.

    Args:
        name (str): the input.
        read_in (int): the bytes it held.
        written (int): the bytes it became.
        longest (int): the name column's width, which xz does not use.
        test (bool): whether the run only tests.
    """
    return f"{name}: {sizes_text(read_in, written)}"


def decode_failed(exc: GzipDataError, failed: FailedInput) -> Refused:
    """xz's lines for an input that will not code, or that decoded
    with a warning: the name typed in place of the stream's stand-in, and
    on to the next input, unless xz gives the run up there, what it had
    written of the output left behind. Under -v a line the decoder said
    once it had taken and made something is framed by the progress then,
    a file of known length saying how much of it that is, and an error
    is followed by that progress again. After warnings alone the output
    stands, its summary to follow as on success; ``-q`` hides the
    warnings.

    Args:
        exc (GzipDataError): what the decoder said.
        failed (FailedInput): the input it failed on.
    """
    flags = failed.flags
    warned = exc.exit_code == WARNING_EXIT

    def framed(at: tuple[int, int]) -> str:
        taken, made = at
        done = (
            f"{min(taken / failed.size * PERCENT_MAX, PERCENT_MAX):.1f} %, "
            if failed.size
            else ""
        )
        return f"{failed.name}: {done}{sizes_text(taken, made)}"

    lines: list[str] = []
    last = len(exc.reasons) - 1
    for index, (reason, at) in enumerate(
        zip(exc.reasons, exc.progress, strict=True)
    ):
        if (warned or index < last) and flags.quiet:
            continue
        if flags.verbose and at is not None:
            lines.append(framed(at))
        lines.append(
            failed.program
            + reason.replace("({})", failed.name).removeprefix("xz")
        )
    final = exc.progress[last] if exc.progress else None
    if flags.verbose and not warned and final is not None:
        lines.append(framed(final))
    return Refused(
        "\n".join(lines),
        exc.exit_code,
        fatal=exc.fatal,
        leaves_output=exc.fatal,
        stands=warned,
    )


def read_failed(failed: FailedInput) -> Refused:
    """xz's line for standard input that opened and then failed to read,
    in every mode; the run goes on to the next input.

    Args:
        failed (FailedInput): standard input, and the read's error.
    """
    return Refused(
        f"{failed.program}: {failed.name}: Read error: {failed.why}", 1
    )


def _tool_for(
    command: str,
    flags: CompressorFlags,
    settings: XzSettings,
    chains: Chains,
    described: Sequence[str] = (),
) -> Tool:
    form = settings.format
    decode_options: dict[str, JsonValue] = {
        "passthrough": flags.decompress and flags.to_stdout and flags.force,
        "single_stream": settings.single_stream,
        "ignore_check": settings.ignore_check,
    }
    if form == "raw":
        decode_options["typed"] = list(settings.typed)
    warned = _warnings(settings, chains)
    return Tool(
        program=command,
        codec=form,
        words=WORDS,
        suffixes=() if form == "raw" else SUFFIXES,
        first_error_sticks=True,
        decode_failed=decode_failed,
        read_failed=read_failed,
        silenced_at={1: 2, 2: 1},
        summary=summary,
        decoded_note=decoded_note,
        encode_options={
            "typed": list(settings.typed),
            "check": settings.check,
            "threaded": settings.threaded,
        },
        decode_options=decode_options,
        compress_suffixes=COMPRESS_SUFFIXES.get(form, ()),
        recognizes=partial(recognizes, form=form),
        header=LZMA_HEADER,
        preamble=tuple(f"{command}: {line}" for line in (*warned, *described)),
        no_warn=settings.no_warn,
        counts_taken=True,
        mask=masked,
    )


def _warnings(settings: XzSettings, chains: Chains) -> list[str]:
    """What xz warns of before it starts, unless ``-q`` hides warnings:
    what the engine says of the options, and under ``-F raw`` that a
    preset's chain is no stable one.

    Args:
        settings (XzSettings): xz's options.
        chains (Chains): what they settle.
    """
    if settings.verbosity < VERBOSITY_DEFAULT:
        return []
    raw = settings.format == "raw" and not chains.custom
    return [*chains.warnings, *(RAW_PRESET if raw else ())]


async def list_files(
    paths: list[PathSpec],
    read: PolymorphicReadFn,
    stdin: ByteSource | None,
    command: str,
    settings: XzSettings,
    warned: Sequence[str] = (),
) -> tuple[ByteSource | None, IOResult]:
    """``xz -l``: each operand's streams and blocks as its index tells
    them, read through the spans the engine asks for, and the totals after
    the last. Under ``-v`` each operand gets a heading numbered among them
    all, failing ones included; standard input is refused, a directory
    skipped with a warning.

    Args:
        paths (list[PathSpec]): the operands, empty for standard input.
        read (PolymorphicReadFn): reads an operand.
        stdin (ByteSource | None): the line's standard input, unread.
        command (str): the name xz was run under.
        settings (XzSettings): its options.
        warned (Sequence[str]): what xz warned of before it started.
    """
    lines: list[str] = [f"{command}: {line}" for line in warned]
    if settings.format not in LIST_FORMATS:
        refused = [LIST_REFUSED] + (
            [LZMAINFO_HINT] if settings.format == "lzma" else []
        )
        shown = settings.verbosity >= VERBOSITY_ERRORS
        said = [f"{command}: {line}" for line in refused] if shown else []
        return None, IOResult(
            exit_code=1, stderr=format_records([*lines, *said])
        )
    engine = open_stream(
        "compress",
        {
            "operation": "list",
            "verbosity": settings.verbosity,
            "robot": settings.robot,
        },
    )
    operands = paths or [STDIN_OPERAND]
    source = normalized_read(read)
    io = IOResult()
    if lines:
        io.stderr = format_records(lines)

    def report(line: str, code: int) -> None:
        status = 0 if settings.no_warn and code == WARNING_EXIT else code
        io.exit_code = (
            1 if 1 in (io.exit_code, status) else max(io.exit_code, status)
        )
        least = VERBOSITY_DEFAULT if code == WARNING_EXIT else VERBOSITY_ERRORS
        if settings.verbosity >= least:
            lines.append(f"{command}: {line}")
            io.stderr = format_records(lines)

    async def run() -> AsyncIterator[bytes]:
        headed = False
        try:
            for number, p in enumerate(operands, 1):
                if p.raw_path == "":
                    report(EMPTY_NAME, 1)
                    continue
                on_stdin = p.raw_path == "-"
                name = masked(STDIN_NAME if on_stdin else p.raw_path)
                if (
                    settings.verbosity >= VERBOSITY_VERBOSE
                    and not settings.robot
                    and (len(operands) > 1 or not on_stdin)
                ):
                    gap = "\n" if headed else ""
                    yield encode_text(
                        f"{gap}{name} ({number}/{len(operands)})\n"
                    )
                    headed = True
                if on_stdin:
                    report(LIST_STDIN_REFUSED, 1)
                    continue
                reading = source(p)
                try:
                    async with ByteSpool() as spool:
                        try:
                            await spool.fill(reading)
                        except IsADirectoryError:
                            report(f"{name}: {LIST_DIRECTORY}", WARNING_EXIT)
                            continue
                        except FS_ERRORS as exc:
                            report(f"{name}: {fs_strerror(exc) or exc}", 1)
                            continue
                        engine.begin({"name": name, "size": spool.size})
                        while (taken := engine.request()) is not None:
                            request, _ = taken
                            offset, size = request["offset"], request["size"]
                            assert isinstance(offset, int)
                            assert isinstance(size, int)
                            data = await spool.read(offset, size)
                            if output := engine.respond({}, data):
                                yield output
                finally:
                    await close_quietly(reading)
                said = json.loads(engine.metadata())
                if said["error"] is not None:
                    report(f"{name}: {said['error']}", 1)
            if totals := engine.finish():
                yield totals
        finally:
            await close_stream(engine)

    return OutputStream(run(), partial(close_quietly, stdin)), io


async def xz_generic(
    paths: list[PathSpec],
    ctx: Context,
    files: CompressorFiles,
    resolver: LinkResolver | None,
    command: str,
) -> tuple[ByteSource | None, IOResult]:
    """Run xz under one of its names over resolved operands. Pinned
    against xz 5.8.1.

    Args:
        paths (list[PathSpec]): Glob-resolved operands, empty for stdin.
        ctx (Context): Flags and stdin from the dispatcher.
        files (CompressorFiles): the mount's operations.
        resolver (LinkResolver | None): the namespace's links.
        command (str): ``xz``, ``unxz``, ``xzcat``, ``lzma``, ``unlzma``
            or ``lzcat``.
    """
    parsed = parse_flags(FlagView(ctx.flags, spec=SPECS[command]), command)
    if isinstance(parsed, str):
        return None, IOResult(exit_code=1, stderr=encode_text(f"{parsed}\n"))
    flags, settings = parsed
    decoding = flags.decompress or flags.test
    raw = settings.format == "raw"
    coding = not settings.listing and (raw or not decoding)
    chains = await settle(
        settings.typed, settings.format, settings.threaded, coding
    )
    shown = settings.verbosity >= VERBOSITY_ERRORS

    def refused(
        lines: Sequence[str], warned: Sequence[str] = ()
    ) -> tuple[ByteSource | None, IOResult]:
        said = [*warned, *(lines if shown else ())]
        text = "".join(f"{command}: {line}\n" for line in said)
        return None, IOResult(exit_code=1, stderr=from_byte_view(text))

    if chains.refusal:
        return refused(chains.refusal)
    if chains.help is not None:
        lead = "" if settings.robot_help else FILTERS_HELP
        return (lead + chains.help).encode(), IOResult()
    noted = (
        list(chains.warnings)
        if settings.verbosity >= VERBOSITY_DEFAULT
        else []
    )
    if settings.listing:
        return await list_files(
            paths, files.read, ctx.stdin, command, settings, noted
        )
    if settings.format == "lzip" and not decoding:
        return refused([LZIP_REFUSED])
    if (
        raw
        and flags.suffix is None
        and not (flags.to_stdout or flags.test)
        and any(p.raw_path != "-" for p in paths)
    ):
        return refused([RAW_NEEDS_SUFFIX], noted)
    if chains.unfit:
        return refused(chains.unfit, noted)
    described = (
        await describe_encoder(
            settings.format,
            flags.level,
            settings.threads,
            {
                "typed": list(settings.typed),
                "threaded": settings.threaded,
                "decode": decoding,
            },
        )
        if settings.verbosity >= VERBOSITY_MAX and coding
        else []
    )
    tool = _tool_for(command, flags, settings, chains, described)
    if settings.robot:
        robot = [ROBOT_REFUSED] if shown else []
        lines = [*tool.preamble, *(f"{command}: {line}" for line in robot)]
        return None, IOResult(exit_code=1, stderr=format_records(lines))
    return await compress_files(paths, tool, flags, files, ctx.stdin, resolver)


__all__ = ["xz_generic"]
