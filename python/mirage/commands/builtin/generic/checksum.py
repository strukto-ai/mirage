import json
from collections.abc import (
    AsyncGenerator,
    AsyncIterator,
    Awaitable,
    Callable,
    Mapping,
    Sequence,
)
from dataclasses import dataclass
from functools import partial

from pydantic import BaseModel, ConfigDict

from mirage.commands.builtin.utils.constants import (
    STDIN_HEADER_NAME,
    STDIN_OPERAND,
)
from mirage.commands.builtin.utils.operands import (
    each_operand,
    in_order,
    normalized_read,
    split_in_order,
)
from mirage.commands.builtin.utils.stream import (
    is_stdin,
    stdin_stat,
    stdin_stream,
)
from mirage.commands.errors import UsageError
from mirage.commands.spec import SPECS
from mirage.commands.spec.flag_view import FlagView
from mirage.commands.spec.types import FlagValue
from mirage.commands.spec.usage import (
    usage_exit_code,
    usage_hint,
    word_refusal_error,
)
from mirage.commands.types import Context
from mirage.errors.constants import FS_ERRORS, WALK_ERRORS
from mirage.errors.fs import enoent, fs_strerror
from mirage.errors.render import fs_error_line
from mirage.io.async_line_iterator import AsyncLineIterator
from mirage.io.spool import ByteSpool
from mirage.io.types import ByteSource, CommandOutput, IOResult, materialize
from mirage.rs import StreamRefusal, open_stream, run_stream
from mirage.rs.scan import refused
from mirage.rs.stream import reduce_stream
from mirage.shell.bytes import byte_view, encode_text, text_view
from mirage.types import JsonValue, PathSpec, PolymorphicReadFn, StatFn
from mirage.utils.key_prefix import mount_key, mount_prefix_of
from mirage.utils.path import resolve_path
from mirage.utils.quote import shell_quote


@dataclass(frozen=True, slots=True)
class ChecksumFlags:
    """One checksum command's options, read before its operands.

    ``algorithm`` is a digest (``md5``, ``blake2b-256``), one of the sums
    (``crc``, ``crc32b``, ``bsd``, ``sysv``), or empty for a cksum
    ``--check`` with no ``-a``, which takes whatever digest each line's tag
    names. ``prog`` names the command on stderr; ``cksum`` reads checksum
    lists as cksum does.
    """

    algorithm: str = "md5"
    prog: str = "md5sum"
    check: bool = False
    binary: bool = False
    tag: bool = False
    zero: bool = False
    encoding: str = "hex"
    cksum: bool = False
    strict: bool = False
    ignore_missing: bool = False
    status: bool = False
    quiet: bool = False
    warn: bool = False


# The options GNU refuses outside --check, in the order it checks them.
_CHECK_ONLY = (
    ("ignore_missing", "--ignore-missing"),
    ("status", "--status"),
    ("warn", "--warn"),
    ("quiet", "--quiet"),
    ("strict", "--strict"),
)
_VERBOSITIES = ("status", "warn", "quiet")

BLAKE2B = "blake2b"
# The bits of a whole BLAKE2b digest.
_FULL_BITS = 512
# The checksums that print a number and a size rather than a digest.
SUMS = frozenset({"crc", "crc32b", "bsd", "sysv"})
# How many lines of a --check list are taken at a time, so the files they
# name are looked up and read together.
LISTED_AHEAD = 64
# cksum's -a words, in the order its refusal lists them.
CKSUM_ALGORITHMS = (
    "bsd",
    "sysv",
    "crc",
    "crc32b",
    "md5",
    "sha1",
    "sha224",
    "sha256",
    "sha384",
    "sha512",
    BLAKE2B,
    "sm3",
)


def _read_mode(fl: FlagView) -> str | None:
    """The last of -b, -t and --tag (which reads in binary mode), as
    GNU's option loop leaves its one mode.

    Args:
        fl (FlagView): The command's flags.
    """
    order = fl.typed_order("binary", "text", "tag")
    return order[-1] if order else None


def _refusal(name: str, message: str) -> UsageError:
    return UsageError(
        f"{name}: {message}\n{usage_hint(name)}", usage_exit_code(name)
    )


def _verbosity(fl: FlagView) -> str | None:
    """How much --check says: the last of --status, --warn and --quiet, each
    of which takes back the others.

    Args:
        fl (FlagView): The command's flags.
    """
    order = fl.typed_order(*_VERBOSITIES)
    return order[-1] if order else None


def _refuse_check_only(fl: FlagView, name: str, check: bool) -> None:
    said = _verbosity(fl)
    for flag, word in _CHECK_ONLY:
        overruled = flag in _VERBOSITIES and flag != said
        if not check and not overruled and fl.as_bool(flag):
            raise _refusal(
                name,
                f"the {word} option is meaningful only when verifying "
                "checksums",
            )


def _refuse_conflicts(fl: FlagView, name: str) -> None:
    """Refuse the combinations GNU refuses after its option loop, in its
    order (coreutils 9.7).

    Args:
        fl (FlagView): The command's flags.
        name (str): The invoked command.

    Raises:
        UsageError: a combination GNU refuses.
    """
    mode = _read_mode(fl)
    check = fl.as_bool("check")
    tag = fl.as_bool("tag")
    if tag and mode == "text":
        raise _refusal(name, "--tag does not support --text mode")
    if check and fl.as_bool("zero"):
        raise _refusal(
            name, "the --zero option is not supported when verifying checksums"
        )
    if check and tag:
        raise _refusal(
            name, "the --tag option is meaningless when verifying checksums"
        )
    if check and mode is not None:
        raise _refusal(
            name,
            "the --binary and --text options are meaningless when "
            "verifying checksums",
        )
    _refuse_check_only(fl, name, check)


def _tag(algorithm: str) -> str:
    """The digest's BSD-style name, as --tag prints it and -c reads it:
    ``SHA256``, ``BLAKE2b``, ``BLAKE2b-256``.

    Args:
        algorithm (str): a hashlib name, or ``blake2b-N``.
    """
    if algorithm.startswith(BLAKE2B):
        return "BLAKE2b" + algorithm.removeprefix(BLAKE2B)
    return algorithm.upper()


def _blake2b(
    value: str | None, command: str, number_only: bool = False
) -> str | IOResult:
    """The BLAKE2b digest a -l asks for, which the digest engine reads as
    the option loop reads it, or the command's refusal of it.

    Args:
        value (str | None): -l as typed, or None for none.
        command (str): the command the refusal names.
        number_only (bool): read the length only as a whole number, as
            cksum's option loop reads each -l before it knows the digest.
    """
    if value is None:
        return BLAKE2B
    config: dict[str, JsonValue] = {
        "algorithm": BLAKE2B,
        "length": byte_view(value),
        "command": command,
        "number_only": number_only,
    }
    try:
        engine = open_stream("digest", config)
    except StreamRefusal as refusal:
        return refused(refusal)
    bits = json.loads(engine.metadata())["bits"]
    return BLAKE2B if bits == _FULL_BITS else f"{BLAKE2B}-{bits}"


def parse_flags(
    flags: Mapping[str, FlagValue], name: str
) -> ChecksumFlags | IOResult:
    """Parse the shared ``*sum`` flag set against one command's spec.

    Args:
        flags (Mapping[str, FlagValue]): The raw flag bag.
        name (str): The invoked command (md5sum, sha256sum, b2sum, ...),
            whose spec validates the names; b2sum adds -l to the set.

    Returns:
        ChecksumFlags | IOResult: the flags, or b2sum's refusal of -l.

    Raises:
        UsageError: a combination GNU refuses.
    """
    fl = FlagView(flags, spec=SPECS[name])
    algorithm = (
        _blake2b(fl.as_text("length"), "b2sum")
        if name == "b2sum"
        else name.removesuffix("sum")
    )
    if isinstance(algorithm, IOResult):
        return algorithm
    _refuse_conflicts(fl, name)
    said = _verbosity(fl)
    return ChecksumFlags(
        algorithm=algorithm,
        prog=name,
        check=fl.as_bool("check"),
        binary=_read_mode(fl) in ("binary", "tag"),
        tag=fl.as_bool("tag"),
        zero=fl.as_bool("zero"),
        strict=fl.as_bool("strict"),
        ignore_missing=fl.as_bool("ignore_missing"),
        status=said == "status",
        quiet=said == "quiet",
        warn=said == "warn",
    )


def _cksum_mode(fl: FlagView) -> tuple[bool, str | None]:
    """Whether cksum tags its lines, and its read mode, as its option loop
    leaves them: --tag tags and reads in binary, an --untagged after an
    explicit --tag forgets that mode, and -b and -t set theirs.

    Args:
        fl (FlagView): cksum's flags.
    """
    tagged: bool | None = None
    mode: str | None = None
    for name, _ in fl.texts("binary", "text", "tag", "untagged"):
        if name == "untagged":
            if tagged:
                mode = None
            tagged = False
        elif name == "tag":
            tagged, mode = True, "binary"
        else:
            mode = name
    return tagged is not False, mode


def _failure(message: str) -> IOResult:
    """A refusal that carries no usage hint: the message and exit 1.

    Args:
        message (str): the stderr line, without its newline.
    """
    return IOResult(exit_code=1, stderr=encode_text(message + "\n"))


def parse_cksum(flags: Mapping[str, FlagValue]) -> ChecksumFlags | IOResult:
    """Parse cksum's options, refusing what coreutils 9.7 refuses in its
    order: each -a and -l as typed, then -l without BLAKE2b, BLAKE2b's
    length, --check of a sum, --base64 with --raw, --text when tagged,
    then the refusals the *sum commands share.

    Args:
        flags (Mapping[str, FlagValue]): The raw flag bag.

    Raises:
        UsageError: a refusal that carries cksum's usage hint.
    """
    fl = FlagView(flags, spec=SPECS["cksum"])
    algorithm: str | None = None
    length: str | None = None
    for name, value in fl.texts("algorithm", "length"):
        if name == "algorithm":
            if value not in CKSUM_ALGORITHMS:
                raise word_refusal_error(
                    "cksum", "--algorithm", value, CKSUM_ALGORITHMS
                )
            algorithm = value
            continue
        checked = _blake2b(value, "cksum", number_only=True)
        if isinstance(checked, IOResult):
            return checked
        length = value
    if length is not None and algorithm != BLAKE2B:
        return _failure(
            "cksum: --length is only supported with --algorithm=blake2b"
        )
    digest = _blake2b(length, "cksum") if algorithm == BLAKE2B else algorithm
    if isinstance(digest, IOResult):
        return digest
    check = fl.as_bool("check")
    if check and digest in SUMS:
        return _failure(
            "cksum: --check is not supported with "
            "--algorithm={bsd,sysv,crc,crc32b}"
        )
    base64, raw = fl.as_bool("base64"), fl.as_bool("raw")
    if base64 and raw:
        raise _refusal("cksum", "--base64 and --raw are mutually exclusive")
    tagged, mode = _cksum_mode(fl)
    if mode == "text" and tagged:
        raise _refusal(
            "cksum", "--text mode is only supported with --untagged"
        )
    if check and fl.as_bool("zero"):
        raise _refusal(
            "cksum",
            "the --zero option is not supported when verifying checksums",
        )
    if check and mode is not None:
        raise _refusal(
            "cksum",
            "the --binary and --text options are meaningless when "
            "verifying checksums",
        )
    _refuse_check_only(fl, "cksum", check)
    said = _verbosity(fl)
    return ChecksumFlags(
        algorithm=digest if digest is not None else ("" if check else "crc"),
        prog="cksum",
        check=check,
        binary=mode == "binary",
        tag=tagged,
        zero=fl.as_bool("zero"),
        encoding="raw" if raw else "base64" if base64 else "hex",
        cksum=True,
        strict=fl.as_bool("strict"),
        ignore_missing=fl.as_bool("ignore_missing"),
        status=said == "status",
        quiet=said == "quiet",
        warn=said == "warn",
    )


def parse_sum(flags: Mapping[str, FlagValue]) -> ChecksumFlags:
    """sum's options: the last of -r (BSD, the default) and -s.

    Args:
        flags (Mapping[str, FlagValue]): The raw flag bag.
    """
    fl = FlagView(flags, spec=SPECS["sum"])
    order = [name for name, _ in fl.texts("r", "sysv")]
    sysv = bool(order) and order[-1] == "sysv"
    return ChecksumFlags(algorithm="sysv" if sysv else "bsd", prog="sum")


# The mount's stored digest of a file for an algorithm, or None to read it.
StoredDigest = Callable[[PathSpec, str], Awaitable[str | None]]


async def hash_source(
    source: ByteSource, algorithm: str, encoding: str = "hex"
) -> bytes:
    """Hash bounded chunks without collecting the source.

    Args:
        source (ByteSource): bytes or a producer consumed through EOF.
        algorithm (str): the digest name, e.g. ``"sha256"``, ``blake2b-N``
            for BLAKE2b at N bits, or one of the sums.
        encoding (str): ``hex``, ``base64`` or ``raw``.
    """
    family, _, bits = algorithm.partition("-")
    config: dict[str, JsonValue] = {"algorithm": family, "encoding": encoding}
    if bits:
        config["length"] = bits
    return await reduce_stream("digest", config, source)


async def _report(
    io: IOResult, prog: str, path: PathSpec, exc: OSError
) -> None:
    io.stderr = await materialize(io.stderr) + encode_text(
        fs_error_line(prog, path, exc)
    )
    io.exit_code = 1


async def hash_operands(
    paths: Sequence[PathSpec | bytes],
    read: Callable[[PathSpec], ByteSource],
    algorithm: str,
    prog: str,
    render: Callable[[bytes, str], bytes],
    stored: StoredDigest | None = None,
    encoding: str = "hex",
) -> tuple[AsyncIterator[bytes], IOResult]:
    """One line per operand, its digest asked of ``stored`` before the
    file is read; one that fails is reported where it stood and the rest
    still print.

    Args:
        paths (Sequence[PathSpec | bytes]): the operands, stdin as
            ``-``, and the stderr line of each that did not read.
        read (Callable[[PathSpec], ByteSource]): an operand's bytes,
            opened when the output reaches it, as the command that asked.
        algorithm (str): the digest name.
        prog (str): the command named on stderr.
        render (Callable[[bytes, str], bytes]): the line for a checksum
            and the operand as spelled.
        stored (StoredDigest | None): the mount's stored digest, in hex.
        encoding (str): how the checksum is written.
    """
    io = IOResult()

    async def hashed(
        p: PathSpec, digest: str | None, source: ByteSource
    ) -> AsyncIterator[bytes]:
        try:
            yield render(
                digest.encode()
                if digest is not None
                else await hash_source(source, algorithm, encoding),
                p.raw_path,
            )
        except FS_ERRORS as exc:
            await _report(io, prog, p, exc)

    parts: list[tuple[PathSpec, str | None] | bytes] = []
    for p in paths:
        if isinstance(p, bytes):
            parts.append(p)
            io.exit_code = 1
            continue
        try:
            digest = (
                await stored(p, algorithm)
                if stored is not None and not is_stdin(p)
                else None
            )
        except FS_ERRORS as exc:
            parts.append(encode_text(fs_error_line(prog, p, exc)))
            io.exit_code = 1
            continue
        parts.append((p, digest))

    def open_part(part: tuple[PathSpec, str | None]) -> AsyncIterator[bytes]:
        p, digest = part
        return hashed(p, digest, b"" if digest is not None else read(p))

    return in_order(parts, io, open_part), io


def _asks_stored(parsed: ChecksumFlags) -> bool:
    """Whether a mount's stored digest may stand in for the read: a
    digest the ``checksum`` op names (MD5, the SHA family, BLAKE2b),
    written in hex, never a sum or SM3.

    Args:
        parsed (ChecksumFlags): the options.
    """
    return (
        parsed.encoding == "hex"
        and parsed.algorithm not in SUMS
        and parsed.algorithm != "sm3"
    )


def _escaped_name(name: str) -> str:
    """A name a digest line cannot hold as it is, escaped as GNU escapes it:
    backslash, newline and carriage return as two characters each.

    Args:
        name (str): the operand as spelled.
    """
    return name.replace("\\", "\\\\").replace("\n", "\\n").replace("\r", "\\r")


def _hash_line(
    digest: bytes, label: str, parsed: ChecksumFlags, named: bool
) -> bytes:
    """One operand's line: a sum's number and size, then the name when the
    line named operands; a digest BSD-style or before its name, the line
    marked with a backslash when the name is escaped; or the bare bytes
    for --raw.

    Args:
        digest (bytes): the checksum as the engine wrote it.
        label (str): the operand as spelled.
        parsed (ChecksumFlags): the options.
        named (bool): whether the line named operands; a sum read from
            stdin for want of any prints no name.
    """
    if parsed.encoding == "raw":
        return digest
    ending = b"\0" if parsed.zero else b"\n"
    if parsed.algorithm in SUMS:
        name = b" " + encode_text(label) if named else b""
        return digest + name + ending
    escape = not parsed.zero and any(c in label for c in "\\\n\r")
    lead = b"\\" if escape else b""
    shown = _escaped_name(label) if escape else label
    if parsed.tag:
        head = encode_text(f"{_tag(parsed.algorithm)} ({shown}) = ")
        return lead + head + digest + ending
    marker = "*" if parsed.binary else " "
    return lead + digest + encode_text(f" {marker}{shown}") + ending


class CheckLine(BaseModel):
    model_config = ConfigDict(strict=True, extra="forbid")
    line: int
    parsed: tuple[str, str, str, str] | None
    tag: str = ""
    reversed: bool | None = None
    error: str | None = None


@dataclass(slots=True)
class _ListState:
    """What the lists read so far leave for the next one: the form their
    first untagged line settled, and the tag a malformed line is reported
    under when any tag may come."""

    reversed: bool | None
    tag: str


async def _check_lines(
    source: ByteSource, parsed: ChecksumFlags, state: _ListState
) -> AsyncGenerator[CheckLine, None]:
    config: dict[str, JsonValue] = {
        "check_lines": True,
        "cksum": parsed.cksum,
        "reversed": state.reversed,
        "tag": state.tag,
    }
    algorithm = parsed.algorithm.partition("-")[0]
    if algorithm:
        config["algorithm"] = algorithm
    lines = AsyncLineIterator(run_stream("digest", config, source))
    try:
        async for line in lines:
            yield CheckLine.model_validate_json(line)
    except StreamRefusal as refusal:
        # A line too long to hold ends the list as a read error does.
        yield CheckLine(line=0, parsed=None, error=refusal.message)
    finally:
        await lines.discard()


async def _check_note(store: ByteSpool, line: str) -> None:
    await store.append(encode_text(line + "\n"))


def _check_target(filename: str, cwd: str, mount_prefix: str) -> PathSpec:
    """PathSpec for a recorded name, resolved like GNU against the cwd.

    Args:
        filename (str): the name exactly as the checksum file records it.
        cwd (str): the invoking command's working directory.
        mount_prefix (str): the checksum file's mount prefix.
    """
    virtual = resolve_path(filename, cwd)
    return PathSpec(
        virtual=virtual,
        directory=virtual,
        vfs_path=mount_key(virtual, mount_prefix),
        raw_path=filename,
    )


@dataclass(frozen=True, slots=True)
class _ListedFiles:
    """How the files a ``--check`` list names are looked up and read, on
    whatever mount holds each: a list names files anywhere, not on its own
    mount.

    ``stream`` is the command's stdin-aware reader, which reads a stdin name
    (``-``, ``/dev/stdin``) on the cursor the list itself reads from. ``read``
    takes a file its stat has shown to be no directory. ``window`` is told
    the files read next.
    """

    stat: StatFn
    read: PolymorphicReadFn
    stream: Callable[[PathSpec], AsyncIterator[bytes]]
    window: Callable[[list[PathSpec]], None] | None

    async def failures(
        self, targets: list[PathSpec]
    ) -> list[Exception | None]:
        """What keeps each file from being read, None for one that opens.
        An empty name names no file, as opening the empty path finds none.

        Args:
            targets (list[PathSpec]): the listed names, resolved.
        """
        if self.window is not None:
            self.window([path for path in targets if path.raw_path])

        async def failure(path: PathSpec) -> Exception | None:
            if not path.raw_path:
                return enoent(path)
            if is_stdin(path):
                return None
            try:
                await self.stat(path)
            except WALK_ERRORS as exc:
                return exc.with_traceback(None)
            return None

        return await each_operand(targets, failure)

    def bytes_of(self, path: PathSpec) -> AsyncIterator[bytes]:
        """The bytes of a file ``failures`` let through.

        Args:
            path (PathSpec): the listed name, resolved.
        """
        if is_stdin(path):
            return self.stream(path)
        return normalized_read(self.read)(path)


async def _look_ahead(
    records: AsyncIterator[CheckLine],
    listed: _ListedFiles,
    cwd: str,
    mount_prefix: str,
) -> AsyncGenerator[tuple[CheckLine, PathSpec | None, Exception | None], None]:
    """A list's lines in order, each with the file it names and what keeps
    that file from being read. They are taken ``LISTED_AHEAD`` at a time, so
    the files are looked up and read together and a list of any length is
    held no further than that.

    A line that names standard input ends its window: reading it takes the
    rest of the input, which may be the list itself.

    Args:
        records (AsyncIterator[CheckLine]): the list's lines.
        listed (_ListedFiles): looks the files up.
        cwd (str): the invoking command's working directory.
        mount_prefix (str): the checksum file's mount prefix.
    """
    window: list[tuple[CheckLine, PathSpec | None]] = []

    async def checked() -> list[
        tuple[CheckLine, PathSpec | None, Exception | None]
    ]:
        targets = [target for _, target in window if target is not None]
        failures = iter(await listed.failures(targets) if targets else [])
        return [
            (record, target, None if target is None else next(failures))
            for record, target in window
        ]

    async for record in records:
        target = (
            None
            if record.parsed is None
            else _check_target(text_view(record.parsed[1]), cwd, mount_prefix)
        )
        window.append((record, target))
        if len(window) == LISTED_AHEAD or (
            target is not None and is_stdin(target)
        ):
            for line in await checked():
                yield line
            window = []
    for line in await checked():
        yield line


def _count_noun(count: int, singular: str, plural: str) -> str:
    return singular if count == 1 else f"{count} {plural}"


def _check_list_error(prog: str, path: PathSpec, exc: BaseException) -> bytes:
    """GNU stderr line for a checksum-list operand that cannot be read.

    GNU verifies every ``--check`` operand in turn and keeps going when
    one cannot be read; a directory operand reports the literal ``read
    error`` (its ``fopen`` succeeds and the read fails), everything else
    reports the strerror (pinned on coreutils 9.7).

    Args:
        prog (str): the command named on stderr.
        path (PathSpec): the list operand as resolved.
        exc (BaseException): the failure raised by the list read.
    """
    detail = (
        "read error"
        if isinstance(exc, IsADirectoryError)
        else (fs_strerror(exc) or str(exc))
    )
    return encode_text(f"{prog}: {shell_quote(path.raw_path)}: {detail}\n")


async def _hash_check(
    path: PathSpec,
    listed: _ListedFiles,
    parsed: ChecksumFlags,
    state: _ListState,
    cwd: str,
    cwd_prefix: str,
) -> tuple[ByteSource, ByteSource, int]:
    prog = parsed.prog
    # A list read from stdin names files on the mount the command runs on.
    mount_prefix = (
        cwd_prefix
        if is_stdin(path)
        else mount_prefix_of(path.virtual, path.vfs_path)
    )
    check_label = shell_quote(
        STDIN_HEADER_NAME if path.raw_path == "-" else path.raw_path
    )
    lines = ByteSpool()
    stderr_lines = ByteSpool()
    parsed_lines = 0
    verified = 0
    mismatched = 0
    read_failures = 0
    malformed = 0
    records = _check_lines(listed.stream(path), parsed, state)
    lines_ahead = _look_ahead(records, listed, cwd, mount_prefix)
    try:
        async for record, target, failure in lines_ahead:
            if record.error is not None:
                await _check_note(
                    stderr_lines, f"{prog}: {check_label}: {record.error}"
                )
                return await lines.output(), await stderr_lines.output(), 1
            state.reversed, state.tag = record.reversed, record.tag
            if record.parsed is None or target is None:
                malformed += 1
                if parsed.warn:
                    await _check_note(
                        stderr_lines,
                        f"{prog}: {check_label}: {record.line}: improperly "
                        f"formatted {record.tag} checksum line",
                    )
                continue
            parsed_lines += 1
            expected_hash, _, named, shown = record.parsed
            shown = text_view(shown)
            try:
                if failure is not None:
                    raise failure
                digest = await hash_source(listed.bytes_of(target), named)
            except WALK_ERRORS as exc:
                # GNU --ignore-missing skips only absence; a permission or
                # transport-shaped failure still reports and fails the check.
                if parsed.ignore_missing and isinstance(
                    exc, (FileNotFoundError, ValueError)
                ):
                    continue
                await stderr_lines.append(
                    encode_text(fs_error_line(prog, target, exc))
                )
                if not parsed.status:
                    await _check_note(lines, f"{shown}: FAILED open or read")
                read_failures += 1
                continue
            if digest.decode() == expected_hash:
                verified += 1
                if not parsed.status and not parsed.quiet:
                    await _check_note(lines, f"{shown}: OK")
            else:
                if not parsed.status:
                    await _check_note(lines, f"{shown}: FAILED")
                mismatched += 1
        # GNU's terminal diagnostics and WARNING block, in its order (pinned
        # against coreutils 9.7): a file with no properly formatted line is
        # fatal on its own, even under --status. "No file was verified" means
        # --ignore-missing left zero OK lines — mismatches included — and
        # follows the summaries; --status silences it (and the summaries, but
        # not the per-file strerror lines) while its exit 1 stands.
        if not parsed_lines:
            await _check_note(
                stderr_lines,
                f"{prog}: {check_label}: no properly formatted checksum lines "
                "found",
            )
            return await lines.output(), await stderr_lines.output(), 1
        nothing_verified = parsed.ignore_missing and not verified
        if not parsed.status:
            if malformed:
                noun = _count_noun(malformed, "1 line is", "lines are")
                await _check_note(
                    stderr_lines,
                    f"{prog}: WARNING: {noun} improperly formatted",
                )
            if read_failures:
                noun = _count_noun(
                    read_failures, "1 listed file", "listed files"
                )
                await _check_note(
                    stderr_lines, f"{prog}: WARNING: {noun} could not be read"
                )
            if mismatched:
                noun = _count_noun(
                    mismatched, "1 computed checksum", "computed checksums"
                )
                await _check_note(
                    stderr_lines, f"{prog}: WARNING: {noun} did NOT match"
                )
            if nothing_verified:
                await _check_note(
                    stderr_lines,
                    f"{prog}: {check_label}: no file was verified",
                )
        exit_code = (
            1
            if (
                mismatched
                or read_failures
                or nothing_verified
                or (parsed.strict and malformed)
            )
            else 0
        )
        return await lines.output(), await stderr_lines.output(), exit_code
    except BaseException:
        await lines.close()
        await stderr_lines.close()
        raise
    finally:
        await lines_ahead.aclose()
        await records.aclose()


async def _verify(
    parsed: ChecksumFlags,
    paths: list[PathSpec],
    ctx: Context,
    listed: _ListedFiles,
) -> CommandOutput:
    cwd_prefix = mount_prefix_of(ctx.cwd.virtual, ctx.cwd.vfs_path)
    state = _ListState(reversed=None, tag="CRC")
    outs = ByteSpool()
    errs = ByteSpool()
    exit_code = 0
    try:
        # Every operand is its own checksum list: GNU verifies each in turn
        # and keeps going when one cannot be read (coreutils 9.7). With no
        # operand the checksum list is stdin. The form untagged lines take
        # and the last tag named carry from one list to the next.
        for p in paths or [STDIN_OPERAND]:
            try:
                out, stderr, code = await _hash_check(
                    p,
                    listed,
                    parsed,
                    state,
                    ctx.cwd.virtual,
                    cwd_prefix,
                )
            except WALK_ERRORS as exc:
                await errs.append(_check_list_error(parsed.prog, p, exc))
                exit_code = 1
                continue
            await outs.fill(out)
            if stderr is not None:
                await errs.fill(stderr)
            if code:
                exit_code = 1
        return await outs.output(), IOResult(
            exit_code=exit_code, stderr=await errs.output()
        )
    except BaseException:
        await outs.close()
        await errs.close()
        raise


async def checksum_generic(
    parsed: ChecksumFlags,
    paths: list[PathSpec],
    ctx: Context,
    stat: StatFn,
    stream: PolymorphicReadFn,
    *,
    stored: StoredDigest | None = None,
    read: PolymorphicReadFn | None = None,
    reads_window: Callable[[list[PathSpec]], None] | None = None,
) -> CommandOutput:
    """Run a GNU ``*sum``, ``cksum`` or ``sum`` over resolved operands;
    mirrors checksumGeneric.

    The wiring resolves globs and binds one backend reader; everything
    else lives here: the per-operand report-and-continue split, the
    ``--check`` verification pass (which resolves recorded names against
    ``ctx.cwd``), and the stdin fallback.

    Args:
        parsed (ChecksumFlags): the options, read before the operands were.
        paths (list[PathSpec]): Glob-resolved operands, empty for stdin.
        ctx (Context): Flags, stdin and cwd from the dispatcher.
        stat (StatFn): Bound stat called as ``stat(path)``.
        stream (PolymorphicReadFn): Bound reader called as
            ``stream(path)``.
        stored (StoredDigest | None): the mount's ``checksum``, the
            digest it keeps in hex, asked before an operand is read.
        read (PolymorphicReadFn | None): reads a file ``--check`` has
            already stat'ed; None reads it with ``stream``.
        reads_window (Callable[[list[PathSpec]], None] | None): told the
            files ``--check`` reads next, a window of its list at a time.
    """
    stat = stdin_stat(stat)
    if parsed.check:
        reader = stdin_stream(stream, ctx.stdin)
        listed = _ListedFiles(stat, read or stream, reader, reads_window)
        return await _verify(parsed, paths, ctx, listed)
    stream = stdin_stream(stream, ctx.stdin)
    if parsed.encoding == "raw" and len(paths) > 1:
        return None, _failure(
            f"{parsed.prog}: the --raw option is not supported with "
            "multiple files"
        )
    order = await split_in_order(paths, stat, parsed.prog)
    if order and all(isinstance(p, bytes) for p in order):
        return None, IOResult(
            exit_code=1,
            stderr=b"".join(p for p in order if isinstance(p, bytes)),
        )
    return await hash_operands(
        order or [STDIN_OPERAND],
        normalized_read(stream),
        parsed.algorithm,
        parsed.prog,
        partial(_hash_line, parsed=parsed, named=bool(paths)),
        stored if _asks_stored(parsed) else None,
        parsed.encoding,
    )


__all__ = [
    "StoredDigest",
    "checksum_generic",
]
