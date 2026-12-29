from collections.abc import Callable, Sequence

from mirage.commands.builtin.generic.grep import parse_flags as grep_flags
from mirage.commands.builtin.generic.rg import parse_flags as rg_flags
from mirage.commands.builtin.grep_pattern import (
    pattern_lines,
    pattern_origins,
    typed_patterns,
)
from mirage.commands.builtin.rg_scan import os_error_text
from mirage.commands.builtin.utils.paths import dispatch_stat
from mirage.commands.builtin.utils.stream import is_stdin, resolve_source
from mirage.commands.errors import UsageError
from mirage.commands.spec import SPECS
from mirage.commands.spec.builtins import is_search_command
from mirage.commands.spec.flag_view import FlagBag, FlagView
from mirage.commands.spec.types import FlagValue
from mirage.core.jq import load_failure
from mirage.errors.constants import FS_ERRORS
from mirage.errors.fs import eisdir, strerror_of
from mirage.errors.render import fs_error_line
from mirage.io.types import ByteSource, IOResult, materialize
from mirage.runtime.types import DispatchFn
from mirage.shell.bytes import decode_text, encode_text, lossy_text
from mirage.types import FileType, PathSpec

# The commands whose program files the executor reads before routing and
# lowers to their inline form. jq reads its -f file itself, after its
# option loop (OWN_OPTION_LOOP), so an option it refuses is reported
# first; FILE_KEYS still names its dest, so routing leaves the file out.
PROGRAM_FILE_COMMANDS = frozenset({"grep", "rg", "zgrep", "sed", "awk"})
# The dest each command's spec gives its program file.
FILE_KEYS = {
    "grep": "file",
    "rg": "file",
    "zgrep": "file",
    "sed": "file",
    "awk": "f",
    "jq": "from_file",
}

# ripgrep reads patterns from stdin once, and refuses both a second
# `-f -` and a `-` operand after it, exit 2 (14.1.1).
RG_STDIN_REREAD = (
    "rg: error reading -f/--file from stdin: stdin has already been consumed\n"
)
RG_STDIN_SEARCHED = (
    "rg: error: attempted to read patterns from stdin "
    "while also searching stdin\n"
)


def program_file_refusal(
    name: str, path: PathSpec, exc: BaseException
) -> tuple[str, int]:
    """A program file the command cannot read, in its own words and code.

    sed could not open the file, exit 4. mawk quotes the name after
    ``cannot open``, and a file it opened and then failed to read, which
    is how a directory fails, is a bare ``read error``. jq could not open
    it, and calls a directory one in words of its own. ripgrep appends
    the errno, with no space after the colon for a failed read. zgrep
    copies each pattern file with cat, so the line is cat's. grep names
    it as any operand. Every other code is 2. Pinned on
    debian:stable-slim (grep 3.11, sed 4.9, mawk 1.3.4, jq 1.7.1, ripgrep
    14.1.1, gzip 1.13).

    Args:
        name (str): a PROGRAM_FILE_COMMANDS member.
        path (PathSpec): the program file, as typed.
        exc (BaseException): why it could not be read.
    """
    shown = path.raw_path
    strerror = strerror_of(exc)
    read_failed = isinstance(exc, IsADirectoryError)
    if name == "sed":
        return f"sed: couldn't open file {shown}: {strerror}\n", 4
    if name == "awk":
        if read_failed:
            return f"awk: read error ({strerror})\n", 2
        return f'awk: cannot open "{shown}" ({strerror})\n', 2
    if name == "jq":
        return f"jq: {load_failure(shown, exc)}\n", 2
    if name == "rg":
        gap = "" if read_failed else " "
        line = f"rg: {shown}:{gap}{os_error_text(exc)}\n"
        return lossy_text(line), 2
    if name == "zgrep":
        return fs_error_line("cat", path, exc), 2
    return fs_error_line(name, path, exc), 2


async def read_program_file(
    name: str, path: PathSpec, dispatch: DispatchFn
) -> bytes:
    """One program file's bytes, read through the dispatcher.

    A directory opens and fails at its read, which a keyed store's own
    read cannot tell from nothing being there, so a stat goes first; sed
    alone reads a directory as an empty script (sed 4.9).

    Args:
        name (str): a PROGRAM_FILE_COMMANDS member.
        path (PathSpec): the program file.
        dispatch (DispatchFn): the policy-gated workspace reader.
    """
    if (await dispatch_stat(dispatch, path)).type is FileType.DIRECTORY:
        if name == "sed":
            return b""
        raise eisdir(path)
    data, _ = await dispatch("read", path)
    return await materialize(data)


def program_files(name: str, flags: dict[str, FlagValue]) -> list[PathSpec]:
    """The invocation's program files, or an empty list for inline programs.

    grep's --exclude-from files count: they are read the same way, once,
    before routing. rg reads no pattern to list files or types.

    Args:
        name (str): a PROGRAM_FILE_COMMANDS member.
        flags (dict[str, FlagValue]): spec-bound flags with PATH values.
    """
    fl = FlagView(flags, spec=SPECS[name])
    if name == "rg" and (fl.as_bool("files") or fl.as_bool("type_list")):
        return []
    files = fl.as_paths(FILE_KEYS[name])
    return [*files, *fl.as_paths("exclude_from")] if name == "grep" else files


def stdin_reader(fl: FlagView) -> str | None:
    """Which of grep's -f and --exclude-from reads stdin: the first of
    them on the line to name it; the other then reads nothing.

    Args:
        fl (FlagView): grep's flag view.
    """
    paths = {
        name: iter(fl.as_paths(name)) for name in ("file", "exclude_from")
    }
    for name, _ in fl.occurrences("file", "exclude_from"):
        path = next(paths[name], None)
        if path is not None and is_stdin(path):
            return name
    return None


async def lower_exclude_from(
    fl: FlagView,
    flags: dict[str, FlagValue],
    source: ByteSource,
    dispatch: DispatchFn,
    capture_stdin: Callable[[bytes], None] | None,
) -> tuple[dict[str, FlagValue], bool, IOResult | None]:
    """grep's --exclude-from files read into the globs they hold.

    GNU grep takes one glob per line, trailing blanks dropped and blank
    lines skipped, and ``-`` is stdin. Each file's globs replace just
    its own occurrence on the tape, leaving the surrounding --include,
    --exclude and other options in place. A file grep cannot read stops
    it before it searches anything, exit 2.

    Args:
        fl (FlagView): grep's flag view.
        flags (dict[str, FlagValue]): grep's spec-bound flags.
        source (ByteSource): the invocation's stdin, shared with -f.
        dispatch (DispatchFn): the policy-gated workspace reader.
        capture_stdin (Callable[[bytes], None] | None): save the first read.

    Returns:
        tuple[dict[str, FlagValue], bool, IOResult | None]: the flags,
            whether stdin was read, and the refusal if a file failed.
    """
    groups: list[list[str]] = []
    consumed = False
    reader = stdin_reader(fl)
    for path in fl.as_paths("exclude_from"):
        try:
            if is_stdin(path):
                data = b"" if reader == "file" else await materialize(source)
                if (
                    reader != "file"
                    and not consumed
                    and capture_stdin is not None
                ):
                    capture_stdin(data)
                consumed = reader != "file"
            else:
                data = await read_program_file("grep", path, dispatch)
        except FS_ERRORS as exc:
            line = fs_error_line("grep", path, exc)
            return (
                flags,
                consumed,
                IOResult(exit_code=2, stderr=encode_text(line)),
            )
        globs: list[str] = []
        for line in decode_text(data).split("\n"):
            glob = line.rstrip(" \t\n\v\f\r")
            if glob:
                globs.append(glob)
        groups.append(globs)
    lowered = FlagBag(flags)
    lowered["exclude_from"] = [glob for group in groups for glob in group]
    lists = iter(groups)
    tape = lowered.occurrences
    lowered.occurrences = []
    for name, value in tape:
        if name == "exclude_from":
            lowered.occurrences.extend((name, glob) for glob in next(lists))
        else:
            lowered.occurrences.append((name, value))
    return lowered, consumed, None


def value_refusal(name: str, flags: dict[str, FlagValue]) -> IOResult | None:
    """grep's or rg's refusal of an option value on the line, or None.

    Both check every value in their option loop and answer --help and
    --version only once it is done (grep 3.11, ripgrep 14.1.1: `grep -D
    bogus -V` and `rg --sort bogus --version` are refused). The pattern is
    not compiled yet, as neither has by then.

    Args:
        name (str): grep or rg.
        flags (dict[str, FlagValue]): the line's spec-bound flags.
    """
    fl = FlagView(flags, spec=SPECS[name])
    try:
        if name == "grep":
            grep_flags(fl, never_match=False)
        elif name == "rg":
            rg_flags(fl)
    except UsageError as exc:
        return IOResult(
            exit_code=exc.exit_code, stderr=encode_text(f"{exc}\n")
        )
    return None


async def prepare_program(
    name: str,
    texts: list[str],
    flags: dict[str, FlagValue],
    stdin: ByteSource | None,
    dispatch: DispatchFn,
    operands: Sequence[PathSpec] = (),
    capture_stdin: Callable[[bytes], None] | None = None,
) -> tuple[
    list[str], dict[str, FlagValue], ByteSource | None, IOResult | None
]:
    """Read program files once, before input routing or traversal fan-out.

    The program belongs to the invocation, not any input mount. Lower it
    to the command's inline form so every native sub-run sees the same
    program, including when reading it consumed stdin. GNU behavior is
    pinned in integ against debian:stable-slim (grep 3.11, sed 4.9,
    ripgrep 14.1.1).

    Args:
        name (str): a PROGRAM_FILE_COMMANDS member.
        texts (list[str]): parsed positional text operands.
        flags (dict[str, FlagValue]): spec-bound flags with PATH values.
        stdin (ByteSource | None): the invocation's original input.
        dispatch (DispatchFn): the policy-gated workspace reader.
        operands (Sequence[PathSpec]): the path operands, which rg
            checks for a `-` once `-f -` has read stdin.
        capture_stdin (Callable[[bytes], None] | None): retain stdin read
            as a program for handlers that receive the original options.
    """
    fl = FlagView(flags, spec=SPECS[name])
    source = resolve_source(stdin)
    consumed = False
    if name == "grep" and fl.as_paths("exclude_from"):
        flags, consumed, refusal = await lower_exclude_from(
            fl, flags, source, dispatch, capture_stdin
        )
        if refusal is not None:
            return texts, flags, stdin, refusal
        fl = FlagView(flags, spec=SPECS[name])
    key = FILE_KEYS[name]
    files = fl.as_paths(key)
    if not files:
        return texts, flags, source if consumed else stdin, None
    # Only a literal `-` takes stdin in ripgrep's sense: `-f /dev/stdin`
    # reads the same bytes as a file, so neither refusal follows from it.
    taken = False
    pieces: list[bytes] = []
    for path in files:
        try:
            if is_stdin(path):
                if name == "rg" and path.raw_path == "-":
                    if taken:
                        return (
                            texts,
                            flags,
                            stdin,
                            IOResult(
                                exit_code=2, stderr=RG_STDIN_REREAD.encode()
                            ),
                        )
                    taken = True
                pieces.append(await materialize(source))
                if not consumed and capture_stdin is not None:
                    capture_stdin(pieces[-1])
                consumed = True
            else:
                pieces.append(await read_program_file(name, path, dispatch))
        except FS_ERRORS as exc:
            # Match GNU's fatal script-open status; ordinary input-file
            # failures still belong to the native command handlers.
            line, code = program_file_refusal(name, path, exc)
            return (
                texts,
                flags,
                stdin,
                IOResult(exit_code=code, stderr=encode_text(line)),
            )
    if taken and any(p.raw_path == "-" for p in operands):
        return (
            texts,
            flags,
            stdin,
            IOResult(exit_code=2, stderr=RG_STDIN_SEARCHED.encode()),
        )
    out = FlagBag(flags) if is_search_command(name) else dict(flags)
    out.pop(key)
    if name in ("grep", "rg", "zgrep"):
        read = [pattern_lines(name, data) for data in pieces]
        out["regexp"] = typed_patterns(fl, read)
        # Once read, the option holds where each pattern is from, which only
        # grep's refusal of one says. An empty list still tells no pattern
        # from no -f.
        out[key] = (
            []
            if name == "rg" or fl.as_bool("fixed_strings")
            else pattern_origins(
                fl, list(zip(files, map(len, read), strict=True))
            )
        )
    elif name == "sed":
        expressions = iter(fl.as_list("expression"))
        scripts = iter(decode_text(data) for data in pieces)
        out["expression"] = [
            next(expressions) if kind == "expression" else next(scripts)
            for kind, _ in fl.occurrences("expression", "file")
        ]
    else:
        texts = [
            "\n".join(decode_text(data) for data in pieces),
            *texts,
        ]
    return texts, out, source if consumed else stdin, None
