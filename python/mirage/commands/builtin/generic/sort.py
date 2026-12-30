from collections.abc import (
    AsyncIterator,
    Awaitable,
    Callable,
    Iterator,
    Mapping,
    Sequence,
)
from contextlib import aclosing
from dataclasses import dataclass, replace
from enum import Enum

from mirage.commands.builtin.errors import RandomSourceError
from mirage.commands.builtin.utils.files0 import listed_names
from mirage.commands.builtin.utils.lines import record_separator
from mirage.commands.builtin.utils.random_source import RandomSource
from mirage.commands.builtin.utils.stream import (
    is_stdin,
    stdin_stream,
    stdin_unopened,
)
from mirage.commands.constants import ROOT_CWD
from mirage.commands.spec import SPECS
from mirage.commands.spec.constants import OPERAND, REFUSED
from mirage.commands.spec.flag_view import FlagView
from mirage.commands.spec.types import FlagValue
from mirage.commands.spec.usage import usage_hint
from mirage.commands.types import Context
from mirage.errors.constants import FS_ERRORS, ZERO_LENGTH_NAME
from mirage.errors.fs import fs_strerror, is_unopened
from mirage.errors.types import BadDescriptorError, FileTooLargeError
from mirage.io.constants import IO_BUFFER_SIZE, SPOOL_MEMORY_LIMIT
from mirage.io.cooperative import chunks
from mirage.io.spool import ByteSpool
from mirage.io.stream import OutputStream, close_quietly, rechunk
from mirage.io.types import ByteSource, IOResult
from mirage.io.yield_budget import YieldBudget
from mirage.rs import StreamRefusal, open_stream, run_stream
from mirage.rs.scan import refused, scan
from mirage.rs.stream import (
    OpenStream,
    chain_output,
    close_stream,
    merge_output,
)
from mirage.shell.bytes import encode_text, from_byte_view
from mirage.shell.console.pipe import mark_pipe_reader_draining
from mirage.types import JsonValue, LineFacts, PathSpec, PolymorphicReadFn
from mirage.utils.ids import IdSource, SystemIdSource
from mirage.utils.quote import shell_quote, shell_quote_always

# The options sort's grammar in mirage-rs reads.
GRAMMAR = (
    "reverse",
    "numeric_sort",
    "general_numeric_sort",
    "human_numeric_sort",
    "version_sort",
    "month_sort",
    "ignore_case",
    "dictionary_order",
    "ignore_nonprinting",
    "ignore_leading_blanks",
    "unique",
    "stable",
    "zero_terminated",
    "field_separator",
    "key",
    "output",
    "c",
    "C",
    "check",
    "random_sort",
    "random_source",
    "sort",
    "buffer_size",
    "parallel",
    "batch_size",
    "compress_program",
    "debug",
    "merge",
)

# The options naming a file whose word the scan compares as typed.
_WORDS = ("output", "random_source")

# The variable that names the locale of every category, and the prefix of
# those that name one category's; ``--debug`` says which collation they set.
_LOCALE_DEFAULT = "LANG"
_LOCALE_PREFIX = "LC_"

# The steps GNU sort names when a file fails it. GNU checks that every
# input is readable before it reads any (`cannot read`), opens the
# output and the one input -c reads (`open failed`), stats every input
# it is about to sort (`stat failed`), and only then reads (`read
# failed`).
CANNOT_READ = "cannot read"
OPEN_FAILED = "open failed"
STAT_FAILED = "stat failed"
READ_FAILED = "read failed"


class InputStage(Enum):
    """The step at which GNU sort first meets an input's failure.

    Declared in the order GNU takes the steps, so the value is also the
    precedence: sort runs every input through one step before it moves
    any of them to the next, and a missing second input is reported
    ahead of an unreadable first one.
    """

    ACCESS = 0
    STAT = 1
    READ = 2


def input_stage(
    strerror: str, sorting: bool, unopened: bool = True
) -> InputStage:
    """Which step an input failure belongs to, told by its strerror.

    euidaccess(R_OK) passes a directory, so GNU meets one only when the
    read of it fails, and a mount's record cap refuses the same way. A
    standard input that was never open fails the fstat plain sort takes
    of every input before reading, but ``-m`` and ``-c`` never stat and
    fail on the read instead, as one open for writing only always does.
    Classified by the strerror a renderer wrote, so the stream path, which
    only holds a rendered line, sorts a failure into the same step as a
    command holding the exception.

    Args:
        strerror (str): the failure's GNU strerror text.
        sorting (bool): the run sorts, rather than merging or checking.
        unopened (bool): a bad descriptor was never open (``<&-``)
            rather than open for writing only.
    """
    if strerror == fs_strerror(BadDescriptorError()):
        return InputStage.STAT if sorting and unopened else InputStage.READ
    for exc_type in (IsADirectoryError, FileTooLargeError):
        if strerror == fs_strerror(exc_type()):
            return InputStage.READ
    return InputStage.ACCESS


def step_failure(verb: str, label: str, strerror: str) -> bytes:
    """GNU sort's line for a failed step: the step, the name, the errno.

    Args:
        verb (str): which step failed (``CANNOT_READ``, ``OPEN_FAILED``,
            ``STAT_FAILED`` or ``READ_FAILED``).
        label (str): the file, spelled for the diagnostic.
        strerror (str): the failure's GNU strerror text.
    """
    return encode_text(f"sort: {verb}: {shell_quote(label)}: {strerror}\n")


def _stage_verb(stage: InputStage, checking: bool) -> str:
    if stage is InputStage.READ:
        return READ_FAILED
    if stage is InputStage.STAT:
        return STAT_FAILED
    return OPEN_FAILED if checking else CANNOT_READ


def _earliest(
    first_failure: tuple[InputStage, bytes] | None,
    stage: InputStage,
    line: bytes,
) -> tuple[InputStage, bytes]:
    if first_failure is None or stage.value < first_failure[0].value:
        return stage, line
    return first_failure


@dataclass(frozen=True, slots=True)
class SortDebug:
    """What ``--debug`` adds to a sort.

    Args:
        warnings (bytes): the lines it warns with before any input is
            read.
        config (dict[str, JsonValue]): the engine that marks, beneath
            each record written, what every key reads of it.
    """

    warnings: bytes
    config: dict[str, JsonValue]


@dataclass(frozen=True, slots=True)
class SortFlags:
    config: dict[str, JsonValue]
    check: bool = False
    check_quiet: bool = False
    merge: bool = False
    output: PathSpec | None = None
    zero_terminated: bool = False
    random: bool = False
    debug: SortDebug | None = None


def _typed_options(
    fl: FlagView,
    paths: list[PathSpec],
    env: Mapping[str, str] | None,
    unread: bool = False,
    cut: int | None = None,
) -> list[tuple[str, str]]:
    """sort's options in the order typed, then its operands.

    An output or a random source is the word typed, which GNU compares
    (STREQ), so ``-o ./out -o out`` names two outputs though they are
    one file, and a bare ``--check`` is ``-c``, apart from
    ``--check=``'s empty word. The tape holds each such file resolved,
    so its word comes from the path the line typed in the same place.
    Under ``--debug`` the locale variables come first, by name, for the
    collation mirage-rs names.

    Args:
        fl (FlagView): sort's flags.
        paths (list[PathSpec]): the operands.
        env (Mapping[str, str] | None): the command's environment.
        unread (bool): the operands are in a ``--files0-from`` list not
            read yet, which GNU reads before it checks the options against
            each other.
        cut (int | None): how many of sort's options were typed before a
            word the parser refused. The tape stops there, as GNU's option
            loop does, and holds no operand.

    Raises:
        ValueError: the tape holds other words than the paths.
    """
    tape = fl.occurrences(*GRAMMAR)
    typed: list[tuple[str, str]] = []
    if fl.as_bool("debug"):
        typed.extend(
            (name, value)
            for name, value in (env or {}).items()
            if value
            and (name == _LOCALE_DEFAULT or name.startswith(_LOCALE_PREFIX))
        )
    words: dict[str, Iterator[str]] = {}
    for option in _WORDS:
        named = fl.as_paths(option)
        if sum(name == option for name, _ in tape) != len(named):
            raise ValueError(
                f"sort's tape holds other {option} words than its "
                f"{len(named)} paths"
            )
        words[option] = iter(
            path.raw_path if path.raw_path is not None else path.virtual
            for path in named
        )
    for name, value in tape[:cut]:
        if name in words:
            typed.append((name, next(words[name])))
        elif value is True:
            typed.append(("c" if name == "check" else name, ""))
        elif isinstance(value, str):
            typed.append((name, value))
    if cut is not None:
        typed.append((REFUSED, ""))
        return typed
    if unread:
        typed.append(("files0_from", ""))
    typed.extend((OPERAND, path.raw_path) for path in paths)
    return typed


async def loop_refusal(
    ctx: Context, refusals: Sequence[tuple[int, str]]
) -> tuple[bytes, int] | None:
    """What sort refuses among the options typed before a refused word.

    GNU sort checks each option as its getopt loop takes it, and the loop
    stops at the first word getopt refuses, so `sort --sort=bogus -S`
    refuses the word, exit 1, and `sort -t ab --nope` the tab. Only the
    options before that word are read, and none is checked against the
    others, which GNU does once the loop is done: `sort -g -n -S` is
    refused for the missing value.

    Args:
        ctx (Context): the line's context, its flags as the loop reads
            them.
        refusals (Sequence[tuple[int, str]]): the parser's refusals, each
            as how many tape entries it read before it and the line getopt
            printed for it; sort's loop stops at the first.

    Returns:
        tuple[bytes, int] | None: sort's stderr and exit status, or None
            when nothing before the word is refused.
    """
    fl = FlagView(ctx.flags, spec=SPECS["sort"])
    cut = len(fl.occurrences_before(refusals[0][0], *GRAMMAR))
    try:
        scan("sort", _typed_options(fl, [], None, cut=cut))
    except StreamRefusal as refusal:
        return from_byte_view(f"{refusal.message}\n"), refusal.status
    return None


def engine_config(values: Mapping[str, JsonValue]) -> dict[str, JsonValue]:
    """The configuration a sort scan read, which every sort engine takes.

    Args:
        values (Mapping[str, JsonValue]): what ``scan("sort", ...)`` read.

    Raises:
        ValueError: the scan read no configuration.
    """
    config = values.get("config")
    if isinstance(config, dict) and isinstance(
        config.get("zero_terminated"), bool
    ):
        return config
    raise ValueError(f"sort's scan read no config: {values!r}")


def _debug(
    values: Mapping[str, JsonValue], config: dict[str, JsonValue]
) -> SortDebug | None:
    """What a sort scan read of ``--debug``, None for a line without it.

    Args:
        values (Mapping[str, JsonValue]): what ``scan("sort", ...)`` read.
        config (dict[str, JsonValue]): the engine's configuration.

    Raises:
        ValueError: the scan read no warnings.
    """
    marks = values.get("debug")
    if marks is None:
        return None
    warnings = marks.get("warnings") if isinstance(marks, dict) else None
    if (
        not isinstance(marks, dict)
        or not isinstance(warnings, list)
        or not all(isinstance(line, str) for line in warnings)
    ):
        raise ValueError(f"sort's scan read no warnings: {values!r}")
    return SortDebug(
        warnings=b"".join(from_byte_view(f"{line}\n") for line in warnings),
        config={
            **config,
            "mode": "debug",
            "keyed": marks.get("keyed"),
            "utf8": marks.get("utf8"),
        },
    )


def parse_flags(
    flags: Mapping[str, FlagValue],
    paths: list[PathSpec],
    env: Mapping[str, str] | None = None,
    unread: bool = False,
) -> SortFlags | IOResult:
    """Read sort's options and operands in mirage-rs, before any input.

    Args:
        flags (Mapping[str, FlagValue]): the dispatcher's flag bag.
        paths (list[PathSpec]): the operands.
        env (Mapping[str, str] | None): the command's environment.
        unread (bool): the operands are in a ``--files0-from`` list not
            read yet.

    Returns:
        SortFlags | IOResult: what the options decide, or what GNU sort
            refuses first, exit 1 for a refused ``--check`` or ``--sort``
            word and 2 for the rest.

    Raises:
        ValueError: the scan read no configuration, check mode or
            ``--debug`` warnings.
    """
    fl = FlagView(flags, spec=SPECS["sort"])
    try:
        values = scan("sort", _typed_options(fl, paths, env, unread))
    except StreamRefusal as refusal:
        return refused(refusal)
    config = engine_config(values)
    check = values["check"]
    if check not in (None, "c", "C"):
        raise ValueError(f"sort's scan read no check mode: {check!r}")
    outputs = fl.as_paths("output")
    return SortFlags(
        config=config,
        check=check is not None,
        check_quiet=check == "C",
        merge=fl.as_bool("merge"),
        output=outputs[-1] if outputs else None,
        zero_terminated=config["zero_terminated"] is True,
        random=values.get("random") is True,
        debug=_debug(values, config),
    )


def _refusal(line: str) -> IOResult:
    return IOResult(exit_code=2, stderr=encode_text(line + "\n"))


async def _listed(
    source: PathSpec,
    paths: list[PathSpec],
    stream: Callable[[PathSpec], AsyncIterator[bytes]],
    cwd: PathSpec,
) -> list[PathSpec] | IOResult:
    """The inputs a ``--files0-from`` list names, every one vetted before
    any is read, or what GNU sort refuses first.

    Args:
        source (PathSpec): the list, ``-`` for stdin.
        paths (list[PathSpec]): the operands, which the list excludes.
        stream (Callable[[PathSpec], AsyncIterator[bytes]]): the reader.
        cwd (PathSpec): where a relative name is resolved.
    """
    label = source.raw_path if source.raw_path is not None else source.virtual
    if paths:
        word = paths[0].raw_path
        return _refusal(
            f"sort: extra operand {shell_quote_always(word)}\n"
            "file operands cannot be combined with --files0-from\n"
            + usage_hint("sort")
        )
    try:
        names = await listed_names(source, stream)
    except IsADirectoryError:
        return _refusal(
            f"sort: cannot read file names from {shell_quote_always(label)}"
        )
    except FS_ERRORS as exc:
        strerror = fs_strerror(exc) or str(exc)
        return IOResult(
            exit_code=2, stderr=step_failure(OPEN_FAILED, label, strerror)
        )
    if not names:
        return _refusal(f"sort: no input from {shell_quote_always(label)}")
    for run, name in enumerate(names):
        if name == "":
            return _refusal(
                f"sort: {shell_quote(label)}:{run + 1}: {ZERO_LENGTH_NAME}"
            )
        if name == "-" and is_stdin(source):
            return _refusal(
                "sort: when reading file names from stdin, "
                "no file name of '-' allowed"
            )
    return [PathSpec.from_str_path(name, cwd=cwd) for name in names]


async def _salted(
    config: dict[str, JsonValue],
    source: PathSpec | None,
    stream: Callable[[PathSpec], AsyncIterator[bytes]],
    ids: IdSource,
) -> dict[str, JsonValue] | IOResult:
    """The configuration with the salt ``-R`` hashes keys under: the
    first 16 bytes of ``--random-source``, or 16 random ones.

    Args:
        config (dict[str, JsonValue]): the engine's, as mirage-rs read it.
        source (PathSpec | None): the ``--random-source`` file.
        stream (Callable[[PathSpec], AsyncIterator[bytes]]): its reader.
        ids (IdSource): the randomness without one.
    """
    if source is None:
        salt = ids.random_words(4)[:16]
    else:
        random = RandomSource("sort", source, stream, opening=OPEN_FAILED)
        try:
            salt = await random.take(16)
        except RandomSourceError as exc:
            return _refusal(str(exc))
        finally:
            await random.close()
    compare = config["compare"]
    if not isinstance(compare, dict):
        raise ValueError(f"sort's scan read no compare: {config!r}")
    return {**config, "compare": {**compare, "salt": list(salt)}}


def _label(path: PathSpec | None) -> str:
    if path is None:
        return "-"
    return path.raw_path


# Completed records spill when their bytes, overhead and the open record
# reach SORT_RUN_BYTES. A single record may exceed that target. Merging
# retains one complete head per input and, with -u, the previous record.
# Spooling bounds completed output, not these record buffers.
SORT_RUN_BYTES = 8 * 1024 * 1024
MERGE_FAN_IN = 16


def _merged_output(
    runs: list[ByteSpool], config: Mapping[str, JsonValue]
) -> OutputStream:
    """Merge sorted spools directly, owning them even before the first pull.

    The native binding takes bounded spool reads directly; the Wasm twin
    recuts reads for its fixed input window.

    Args:
        runs (list[ByteSpool]): the runs, closed once merged.
        config (Mapping[str, JsonValue]): the engine's, as mirage-rs read it.
    """
    engine = open_stream(
        "sort", {**config, "mode": "merge", "inputs": len(runs)}
    )
    stream: OpenStream | None = engine
    positions = [0] * len(runs)

    async def read(index: int) -> bytes | None:
        if positions[index] >= runs[index].size:
            return None
        data = await runs[index].read(positions[index], SPOOL_MEMORY_LIMIT)
        positions[index] += len(data)
        return data or None

    output = rechunk(merge_output(engine, read), SPOOL_MEMORY_LIMIT)

    async def close() -> None:
        nonlocal stream
        closing, stream = stream, None
        try:
            if closing is not None:
                await close_stream(closing)
        finally:
            for run in runs:
                await run.close()

    return OutputStream(output, close)


async def _spool_records(source: OutputStream) -> ByteSpool:
    output = ByteSpool(buffer_size=SPOOL_MEMORY_LIMIT)
    try:
        await output.fill(source)
        return output
    except BaseException:
        await output.close()
        raise


async def _merge_spools(
    runs: list[ByteSpool], config: Mapping[str, JsonValue]
) -> ByteSpool:
    return await _spool_records(_merged_output(runs, config))


async def _add_run(
    levels: list[list[ByteSpool]],
    run: ByteSpool,
    config: Mapping[str, JsonValue],
) -> None:
    level = 0
    while True:
        if level == len(levels):
            levels.append([])
        levels[level].append(run)
        if len(levels[level]) < MERGE_FAN_IN:
            return
        group, levels[level] = levels[level], []
        run = await _merge_spools(group, config)
        level += 1


async def _merge_operands(
    paths: list[PathSpec],
    read: PolymorphicReadFn,
    stdin: ByteSource | None,
    config: Mapping[str, JsonValue],
) -> ByteSpool | OutputStream | bytes:
    stream = stdin_stream(read, stdin)
    first_failure: tuple[InputStage, bytes] | None = None
    levels: list[list[ByteSpool]] = [[]]

    async def source(path: PathSpec | None) -> AsyncIterator[bytes]:
        nonlocal first_failure
        try:
            async with aclosing(
                chunks(stream(path) if path is not None else stdin or b"")
            ) as parts:
                async for part in parts:
                    yield part
        except FS_ERRORS as exc:
            strerror = fs_strerror(exc) or str(exc)
            stage = input_stage(strerror, False)
            first_failure = _earliest(
                first_failure,
                stage,
                step_failure(
                    _stage_verb(stage, False), _label(path), strerror
                ),
            )

    try:
        operands = list(paths) if paths else [None]
        for start in range(0, len(operands), MERGE_FAN_IN):
            group = operands[start : start + MERGE_FAN_IN]
            engine = open_stream(
                "sort", {**config, "mode": "merge", "inputs": len(group)}
            )
            output = ByteSpool(buffer_size=SPOOL_MEMORY_LIMIT)
            try:
                await output.fill(
                    chain_output(engine, [source(path) for path in group])
                )
                await _add_run(levels, output, config)
            except BaseException:
                await output.close()
                raise
        if first_failure is not None:
            return first_failure[1]
        runs = [run for level in reversed(levels) for run in level]
        while len(runs) > MERGE_FAN_IN:
            merging = runs[:MERGE_FAN_IN]
            merged = await _merge_spools(merging, config)
            levels.append([merged])
            runs[: len(merging)] = [merged]
        merged_output = (
            _merged_output(runs, config) if len(runs) > 1 else runs[0]
        )
        levels.clear()
        return merged_output
    finally:
        for level in levels:
            for run in level:
                await run.close()


async def _external_records(
    paths: list[PathSpec],
    read: PolymorphicReadFn,
    stdin: ByteSource | None,
    parsed: SortFlags,
) -> ByteSpool | OutputStream | bytes:
    separator = record_separator(parsed.zero_terminated)
    config = parsed.config
    if parsed.merge:
        return await _merge_operands(paths, read, stdin, config)
    levels: list[list[ByteSpool]] = [[]]
    first_failure: tuple[InputStage, bytes] | None = None
    stream = stdin_stream(read, stdin)
    sorter = open_stream(
        "sort", {**config, "mode": "sort", "run_bytes": SORT_RUN_BYTES}
    )
    budget = YieldBudget()

    async def add_sorted(stream: OpenStream) -> None:
        # While the stream is busy each drain is one bounded step of a run
        # and what it writes belongs to that run, so the loop yields between
        # steps; a feed of no bytes then starts a run already buffered.
        while stream.busy():
            run = ByteSpool(buffer_size=SPOOL_MEMORY_LIMIT)
            try:
                while stream.busy():
                    if piece := stream.drain():
                        await run.append(piece)
                    await budget.run()
                await _add_run(levels, run, config)
            except BaseException:
                await run.close()
                raise
            stream.feed(b"")

    # With standard input never open, the first file read takes its
    # descriptor and GNU keeps it open at its end, where a later `-`
    # finds nothing.
    taken = False
    try:
        for path in list(paths) if paths else [None]:
            source = (
                b""
                if taken and path is not None and is_stdin(path)
                else stream(path)
                if path is not None
                else stdin or b""
            )
            taken = taken or (
                path is not None
                and not is_stdin(path)
                and stdin_unopened(stdin)
            )
            last = separator
            try:
                async with aclosing(chunks(source)) as bounded:
                    async for chunk in bounded:
                        if not chunk:
                            continue
                        last = chunk[-1:]
                        sorter.feed(chunk)
                        await add_sorted(sorter)
                # Each input's last record ends at its end, as GNU reads it.
                if last != separator:
                    sorter.feed(separator)
                    await add_sorted(sorter)
            except FS_ERRORS as exc:
                strerror = fs_strerror(exc) or str(exc)
                stage = input_stage(strerror, True, is_unopened(exc))
                first_failure = _earliest(
                    first_failure,
                    stage,
                    step_failure(
                        _stage_verb(stage, False), _label(path), strerror
                    ),
                )
                if stage is InputStage.ACCESS:
                    break
        if first_failure is not None:
            return first_failure[1]
        sorter.finish()
        await add_sorted(sorter)
        runs = [run for level in reversed(levels) for run in level]
        # Ownership remains in levels until each merge closes its inputs.
        while len(runs) > MERGE_FAN_IN:
            next_runs = []
            for start in range(0, len(runs), MERGE_FAN_IN):
                merged_run = await _merge_spools(
                    runs[start : start + MERGE_FAN_IN], config
                )
                levels.append([merged_run])
                next_runs.append(merged_run)
            runs = next_runs
        output = (
            _merged_output(runs, config)
            if len(runs) > 1
            else runs[0]
            if runs
            else ByteSpool()
        )
        levels.clear()
        return output
    finally:
        await close_stream(sorter)
        for level in levels:
            for run in level:
                await run.close()


async def _check_stream(
    source: ByteSource,
    path: PathSpec | None,
    parsed: SortFlags,
) -> IOResult:
    config = {**parsed.config, "mode": "check", "quiet": parsed.check_quiet}
    try:
        async with aclosing(run_stream("sort", config, source)) as checked:
            async for _ in checked:
                pass
    except StreamRefusal as disorder:
        # A disorder's message is the record's number, its output the
        # record, which sort writes with its own terminator; any other
        # refusal is sort's own line.
        if disorder.status != 1:
            return IOResult(
                exit_code=disorder.status,
                stderr=encode_text(f"{disorder.message}\n"),
            )
        error = None
        if not parsed.check_quiet:
            error = (
                encode_text(
                    f"sort: {_label(path)}:{disorder.message}: disorder: "
                )
                + disorder.output
                + record_separator(parsed.zero_terminated)
            )
        return IOResult(stderr=error, exit_code=1)
    except FS_ERRORS as exc:
        strerror = fs_strerror(exc) or str(exc)
        stage = input_stage(strerror, False)
        return IOResult(
            stderr=step_failure(
                _stage_verb(stage, True), _label(path), strerror
            ),
            exit_code=2,
        )
    return IOResult()


async def sort_generic(
    paths: list[PathSpec],
    *,
    read: PolymorphicReadFn,
    write_bytes: Callable[..., Awaitable[None]] | None = None,
    stdin: ByteSource | None = None,
    flags: Mapping[str, FlagValue],
    cwd: PathSpec = ROOT_CWD,
    ids: IdSource | None = None,
    env: Mapping[str, str] | None = None,
    read_operands: Callable[[list[PathSpec]], None] | None = None,
) -> tuple[ByteSource | None, IOResult]:
    """GNU sort over the given inputs.

    The refusals come in GNU's order: what mirage-rs refuses in the
    options and the operands, then the inputs, and last the output.
    Deliberate divergence: GNU opens ``-o`` before it reads any input and
    this writes it once every input has been read, so when an input fails
    only at its stat or its read (a directory), GNU reports an unopenable
    output first and leaves a new one behind empty, and this reports the
    input and writes nothing. An output is named by the word typed, as
    GNU echoes it.
    ``--debug`` warns once the operands are read, ahead of whatever an
    input then fails with, and marks each record written.

    Args:
        paths (list[PathSpec]): the operands; none reads standard input.
        read (Callable): reads one operand's bytes.
        write_bytes (Callable | None): writes ``-o``'s file, or None where
            the backend cannot write.
        stdin (ByteSource | None): standard input.
        flags (Mapping[str, FlagValue]): the dispatcher's flag bag.
        cwd (PathSpec): where a ``--files0-from`` name is resolved.
        ids (IdSource | None): the randomness ``-R`` salts keys with
            when no ``--random-source`` names a file.
        env (Mapping[str, str] | None): the command's environment, whose
            locale ``--debug`` names.
        read_operands (Callable[[list[PathSpec]], None] | None): told every
            input, typed or listed, before the first is read.
    """
    fl = FlagView(flags, spec=SPECS["sort"])
    listed = fl.as_path("files0_from")
    parsed = parse_flags(flags, paths, env, unread=listed is not None)
    if isinstance(parsed, IOResult):
        return b"", parsed
    if listed is not None:
        named = await _listed(listed, paths, stdin_stream(read, stdin), cwd)
        if isinstance(named, IOResult):
            return b"", named
        paths = named
        parsed = parse_flags(flags, paths, env)
        if isinstance(parsed, IOResult):
            return b"", parsed
    if read_operands is not None:
        read_operands(paths)
    ordered, io = await _sorted(
        paths, parsed, fl, read, write_bytes, stdin, ids
    )
    debug = parsed.debug
    if debug is None:
        return ordered, io
    if io.stderr is not None:
        return ordered, await IOResult(stderr=debug.warnings).merge(io)
    return _marked(ordered or b"", debug, io), io


def _marked(
    ordered: ByteSource, debug: SortDebug, io: IOResult
) -> OutputStream:
    """The sorted records as ``--debug`` writes them, each with a line
    beneath it for every key. Its warnings are said as the first record
    is asked for, so they come ahead of the records for a reader of both.
    Closing it unread says them and releases the records.

    Args:
        ordered (ByteSource): the records, in order.
        debug (SortDebug): the warnings, and the engine that marks.
        io (IOResult): takes the warnings.
    """
    started = False

    async def output() -> AsyncIterator[bytes]:
        nonlocal started
        started = True
        io.add_stderr(debug.warnings)
        marked = run_stream("sort", debug.config, ordered)
        async with aclosing(marked) as parts:
            async for part in parts:
                yield part

    async def close() -> None:
        if not started:
            io.add_stderr(debug.warnings)
            await close_quietly(ordered)

    return OutputStream(output(), close)


async def _sorted(
    paths: list[PathSpec],
    parsed: SortFlags,
    fl: FlagView,
    read: PolymorphicReadFn,
    write_bytes: Callable[..., Awaitable[None]] | None,
    stdin: ByteSource | None,
    ids: IdSource | None,
) -> tuple[ByteSource | None, IOResult]:
    """The sort itself, once the options and the operands are read: the
    records in order, checked, or written to ``-o``'s file.

    Args:
        paths (list[PathSpec]): the inputs; none reads standard input.
        parsed (SortFlags): what the options decide.
        fl (FlagView): sort's flags.
        read (PolymorphicReadFn): reads one input's bytes.
        write_bytes (Callable[..., Awaitable[None]] | None): writes
            ``-o``'s file, or None where the backend cannot write.
        stdin (ByteSource | None): standard input.
        ids (IdSource | None): the randomness ``-R`` salts keys with
            when no ``--random-source`` names a file.
    """
    if parsed.random:
        sources = fl.as_paths("random_source")
        salted = await _salted(
            parsed.config,
            sources[-1] if sources else None,
            stdin_stream(read, stdin),
            ids if ids is not None else SystemIdSource(),
        )
        if isinstance(salted, IOResult):
            return b"", salted
        parsed = replace(parsed, config=salted)
    if parsed.check:
        path = paths[0] if paths else None
        source = (
            stdin_stream(read, stdin)(path)
            if path is not None
            else stdin or b""
        )
        return b"", await _check_stream(source, path, parsed)
    # A merge writes as it reads, so its own reader can end it early.
    release = (
        mark_pipe_reader_draining(stdin)
        if not paths and not parsed.merge
        else None
    )
    try:
        ordered = await _external_records(paths, read, stdin, parsed)
        if parsed.output is not None and isinstance(ordered, OutputStream):
            ordered = await _spool_records(ordered)
    except StreamRefusal as refusal:
        return b"", IOResult(
            stderr=encode_text(f"{refusal.message}\n"),
            exit_code=refusal.status,
        )
    finally:
        if release is not None:
            release()
    if isinstance(ordered, bytes):
        return b"", IOResult(stderr=ordered, exit_code=2)
    if isinstance(ordered, OutputStream):
        return ordered, IOResult()

    if parsed.output is not None:
        if write_bytes is None:
            await ordered.close()
            return b"", IOResult(
                stderr=b"sort: output is not writable on this backend\n",
                exit_code=2,
            )
        try:
            await write_bytes(
                parsed.output, ordered.stream(piece=IO_BUFFER_SIZE)
            )
        except FS_ERRORS as exc:
            strerror = fs_strerror(exc) or str(exc)
            return b"", IOResult(
                stderr=step_failure(
                    OPEN_FAILED, parsed.output.raw_path, strerror
                ),
                exit_code=2,
            )
        finally:
            await ordered.close()
        return b"", IOResult()
    return await ordered.output(), IOResult()


def facts(fl: FlagView, operands: Sequence[str | PathSpec]) -> LineFacts:
    """A sort line writes only the file ``-o`` names.

    Args:
        fl (FlagView): spec-validated view over the raw flag kwargs.
        operands (Sequence[str | PathSpec]): the line's operands.
    """
    return LineFacts(writes=fl.raw("output") is not None)


__all__ = ["facts", "sort_generic"]
