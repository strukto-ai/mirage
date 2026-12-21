# Refusal wording and exit codes from Info-ZIP UnZip 6.00 (Info-ZIP
# license; see licenses/third_party/info-zip.txt).

import logging
from collections.abc import Awaitable, Callable, Mapping, Sequence
from dataclasses import dataclass
from types import MappingProxyType

from mirage.commands.builtin.generic.archive.extract import extract_dest
from mirage.commands.builtin.utils.stream import is_stdin
from mirage.commands.builtin.utils.stream_host import (
    StreamHost,
    hosted_stream,
)
from mirage.commands.config import Context
from mirage.commands.errors import UsageError
from mirage.commands.spec import SPECS
from mirage.commands.spec.constants import OPERAND
from mirage.commands.spec.flag_view import FlagView
from mirage.commands.spec.standard import help_page, version_line
from mirage.errors.classify import is_entry_error
from mirage.io.types import ByteSource, IOResult
from mirage.policy.errors import PolicyError
from mirage.runtime.types import DispatchFn
from mirage.shell.bytes import byte_view
from mirage.types import (
    JsonValue,
    LineFacts,
    PathSpec,
    ReadStreamFn,
    SetAttrFields,
)
from mirage.utils.timezone import zone_from_env

logger = logging.getLogger(__name__)

# Info-ZIP answers an option it does not know with its usage block and
# exit 10; -1, -2, -s, -m and -h are zipinfo's letters and mean nothing to
# unzip proper (Info-ZIP's `unzip -h` is its help screen).
USAGE_EXIT = 10
ZIPINFO_LETTERS = ("1", "2", "s", "m", "h")
# The letters mirage-rs reads, by the flag each one is.
LETTERS = {
    "l": "args_l",
    "v": "v",
    "t": "t",
    "p": "p",
    "c": "c",
    "Z": "Z",
    "1": "args_1",
    "2": "2",
    "s": "s",
    "m": "m",
    "h": "h",
    "o": "o",
    "n": "n",
    "j": "j",
    "u": "u",
    "f": "f",
    "z": "z",
    "C": "C",
}


@dataclass(frozen=True, slots=True)
class UnzipFlags:
    letters: Mapping[str, bool]
    quiet: int = 0
    dest: PathSpec | str | None = None
    text_mode: int = 0
    lower: int = 0


def parse_flags(fl: FlagView) -> UnzipFlags:
    dest = fl.raw("d")
    return UnzipFlags(
        letters=MappingProxyType(
            {key: fl.as_bool(flag) for key, flag in LETTERS.items()}
        ),
        # Only none, -q and -qq differ; mirage-rs takes a byte.
        quiet=min(fl.as_int("q", 0), 2),
        dest=dest if isinstance(dest, (PathSpec, str)) else None,
        text_mode=min(fl.as_int("a", 0), 2),
        lower=min(fl.as_int("L", 0), 2),
    )


def _usage_block() -> str:
    """mirage's unzip usage, from its ``Usage:`` line on.

    Info-ZIP answers a bare line, and a line whose options it cannot
    read, with its usage block and no message of its own.
    """
    page = help_page("unzip", SPECS["unzip"]).decode()
    return page[page.index("Usage: ") :].rstrip("\n")


def _patterns(fl: FlagView, texts: list[str]) -> tuple[list[str], list[str]]:
    """The member patterns and the ``-x`` patterns, as Info-ZIP reads them.

    After the archive, ``-x`` starts an exclusion list. A destination
    ends a list already underway, but can precede all the patterns.
    An empty filter still requests a filtered summary, as a literal
    wildcard would. A direct call supplies a list of exclusions.

    Args:
        fl (FlagView): options and operands in command-line order.
        texts (list[str]): the operands after the archive.
    """
    if not fl.as_bool("x") and (not texts or fl.raw("d") is None):
        return texts, fl.as_list("x")
    member_end = None
    start = None
    index = -1
    for name, _ in fl.occurrences("x", "d", OPERAND):
        if name == OPERAND:
            index += 1
        elif name == "x" and index >= 0:
            start = index
        elif name == "d":
            if start is not None:
                break
            if index > 0:
                member_end = index
    if start is None and member_end is None:
        return texts, fl.as_list("x")
    members = texts[: member_end or start] if index else ["*"]
    return members, texts[start:index] if start is not None else []


async def unzip_generic(
    paths: list[PathSpec],
    texts: list[str],
    ctx: Context,
    stream: ReadStreamFn,
    dispatch: DispatchFn | None,
    sized: Callable[[PathSpec], Awaitable[int | None]] | None = None,
) -> tuple[ByteSource | None, IOResult]:
    """List, test, pipe or extract an archive through mirage-rs's unzip,
    which can list through versioned byte ranges and writes each member
    where ``-d`` or the working directory says, on whichever mount owns it.

    Args:
        paths (list[PathSpec]): the archive.
        texts (list[str]): Info-ZIP member filespecs, as typed.
        ctx (Context): the command's context.
        stream (ReadStreamFn): reads the archive.
        dispatch (DispatchFn | None): stats, makes and writes what
            extraction reaches.
        sized (Callable[[PathSpec], Awaitable[int | None]] | None): length
            of an operand the stream can read by versioned byte ranges.
    """
    fl = FlagView(ctx.flags, spec=SPECS["unzip"])
    parsed = parse_flags(fl)
    letters = parsed.letters
    if not paths:
        # Info-ZIP answers -v without an archive with its version banner,
        # and mirage's version line is that banner here.
        if letters["v"]:
            return version_line("unzip"), IOResult()
        if (
            not any(letters.values())
            and parsed.dest is None
            and parsed.quiet == 0
            and fl.raw("x") is None
        ):
            return (_usage_block() + "\n").encode(), IOResult()
        raise UsageError(_usage_block(), exit_code=USAGE_EXIT)
    # Info-ZIP reads every dash word before the archive as options, so one
    # that reached here held a letter it does not know.
    if paths[0].raw_path.startswith("-"):
        raise UsageError(_usage_block(), exit_code=USAGE_EXIT)
    if not letters["Z"]:
        if letters["c"] and (letters["f"] or letters["t"] or letters["u"]):
            raise UsageError(_usage_block(), exit_code=USAGE_EXIT)
        for letter in ZIPINFO_LETTERS:
            if letters[letter]:
                raise UsageError(
                    f"unzip: -{letter} is a ZipInfo option and needs -Z",
                    exit_code=USAGE_EXIT,
                )
    archive = paths[0]
    members, excludes = _patterns(fl, texts)
    dest = parsed.dest
    config: dict[str, JsonValue] = {
        "archive": byte_view(archive.raw_path),
        "members": [byte_view(member) for member in members],
        "excludes": [byte_view(pattern) for pattern in excludes],
        "base": byte_view(extract_dest(dest, ctx.cwd).rstrip("/")),
        "q": parsed.quiet,
        "a": parsed.text_mode,
        "L": parsed.lower,
        **letters,
    }
    if dest is not None:
        typed = dest.raw_path if isinstance(dest, PathSpec) else dest
        config["dest"] = byte_view(typed)

    versioned_archive_size = None
    if (
        sized is not None
        and (letters["l"] or letters["v"])
        and not (letters["t"] or letters["p"] or letters["c"])
        and not is_stdin(archive, dash=False)
    ):
        try:
            versioned_archive_size = await sized(archive)
        except Exception as exc:
            if isinstance(exc, PolicyError) or not is_entry_error(exc):
                raise
            logger.debug("unzip: archive size unavailable for a ranged read")
    if (
        versioned_archive_size is not None
        and 0 <= versioned_archive_size < 2**53
    ):
        config["versioned_archive_size"] = versioned_archive_size

    async def held_size(_path: PathSpec) -> int | None:
        return versioned_archive_size

    async def set_attrs(path: PathSpec, fields: SetAttrFields) -> None:
        if dispatch is not None:
            await dispatch("setattr", path, **fields)

    host = StreamHost(
        [archive],
        stream,
        ctx.stdin,
        dispatch,
        ctx.cwd,
        dash=False,
        sized=held_size if "versioned_archive_size" in config else None,
        set_attrs=set_attrs,
        zone=zone_from_env(ctx.env),
    )
    io = IOResult()
    return hosted_stream("unzip", config, host, io), io


def facts(fl: FlagView, operands: Sequence[str | PathSpec]) -> LineFacts:
    """An unzip line writes unless it lists, tests or pipes (``-l``,
    ``-t``, ``-v``, ``-p``, ``-c``, ``-Z``).

    Args:
        fl (FlagView): spec-validated view over the raw flag kwargs.
        operands (Sequence[str | PathSpec]): the line's operands.
    """
    return LineFacts(
        writes=not any(
            fl.as_bool(dest) for dest in ("args_l", "t", "v", "p", "c", "Z")
        )
    )


__all__ = ["facts", "unzip_generic"]
