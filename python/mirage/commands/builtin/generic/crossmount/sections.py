import logging
from collections.abc import AsyncIterator, Callable, Mapping, Sequence
from itertools import groupby

from mirage.commands.builtin.generic.crossmount.types import (
    CrossResult,
    RunSingle,
)
from mirage.commands.builtin.generic.ls import (
    heading,
    link_mode,
    lists_name,
    parse_flags,
)
from mirage.commands.builtin.utils.links import link_view, mount_view
from mirage.commands.builtin.utils.stream import is_stdin
from mirage.commands.spec import SPECS
from mirage.commands.spec.flag_view import FlagBag, FlagView, flag_occurrences
from mirage.commands.spec.types import FlagValue
from mirage.context.session_context import current_caller, with_caller
from mirage.errors.constants import FS_ERRORS
from mirage.io import IOResult
from mirage.io.stream import async_chain, close_quietly
from mirage.io.types import materialize
from mirage.runtime.types import DispatchFn
from mirage.shell.bytes import encode_text
from mirage.types import FileType, LsLinkMode, PathSpec
from mirage.workspace.files import Files, reader_of

logger = logging.getLogger(__name__)

# Under these ls lays its operands out together or orders them by what a
# stat says of each, so listings made one at a time do not add up to one.
JOINT_OPTIONS = frozenset(
    {
        "t",
        "S",
        "X",
        "v",
        "U",
        "f",
        "c",
        "u",
        "m",
        "C",
        "x",
        "sort",
        "time",
        "format",
        "width",
        "tabsize",
        "zero",
        "dired",
    }
)


def lists_apart(flags: dict[str, FlagValue]) -> bool:
    """Whether listing each operand on its own and joining the listings
    prints what one ls of them all does.

    Args:
        flags (dict[str, FlagValue]): the options, by the builtin's names.
    """
    return JOINT_OPTIONS.isdisjoint(
        name for name, _ in flag_occurrences(flags)
    )


async def _lists(dispatch: DispatchFn, path: PathSpec, follows: bool) -> bool:
    """Whether ls lists what an operand holds, rather than the name itself.

    Args:
        dispatch (DispatchFn): the command's dispatcher.
        path (PathSpec): the operand.
        follows (bool): a link to a directory counts as one.
    """
    try:
        info, _ = await dispatch("stat", path, nofollow=not follows)
    except FS_ERRORS as exc:
        logger.debug(
            "ls: %s is listed as a name, not looked into: %s",
            path.virtual,
            exc,
        )
        return False
    return info.type is FileType.DIRECTORY


async def run_listings(
    paths: Sequence[PathSpec],
    flags: dict[str, FlagValue],
    dispatch: DispatchFn,
    run_single: RunSingle,
    vfs: Files | None,
    env: Mapping[str, str] | None,
    starts: Callable[[PathSpec], list[PathSpec]] | None = None,
) -> CrossResult:
    """ls over mounts that list for themselves: each operand by the ls of the
    mount that holds it, joined as one ls prints them, the names first and
    then what each directory holds, both in name order, a directory's name
    above its listing where there is more than one operand. Names in a row on
    one mount are listed together, so their columns line up.

    Under ``-R`` a mount below a directory follows it only if ls would
    enter each directory on the way down from the operand.

    Args:
        paths (Sequence[PathSpec]): the operands, in command-line order.
        flags (dict[str, FlagValue]): the options, by the builtin's names.
        dispatch (DispatchFn): the command's dispatcher.
        run_single (RunSingle): lists operands of one mount.
        vfs (Files | None): the namespace's mounts and links.
        env (Mapping[str, str] | None): the environment, which can name the
            quoting style.
        starts (Callable[[PathSpec], list[PathSpec]] | None): an operand and
            the roots of the mounts below it (``mount_starts``); None where
            each run lists those itself.
    """
    parsed = parse_flags(flags, env)
    follows = (
        link_mode(FlagView(flags, spec=SPECS["ls"])) is not LsLinkMode.NONE
    )
    mounts = mount_view(vfs)
    reader = reader_of(vfs) if vfs is not None else None
    links = link_view(vfs)
    names: list[PathSpec] = []
    folders: list[PathSpec] = []
    for path in paths:
        listed = (
            not parsed.list_dir
            and path.walk_error is None
            and not is_stdin(path)
            and await _lists(dispatch, path, follows)
        )
        (folders if listed else names).append(path)
    for group in (names, folders):
        group.sort(key=lambda path: path.raw_path, reverse=parsed.reverse)
    if parsed.recursive and starts is not None:
        folders = [
            each
            for path in folders
            for each in starts(path)
            if all(
                lists_name(parsed, name)
                for name in each.virtual[len(path.virtual) :].split("/")
                if name
            )
        ]
    headed = len(paths) > 1 and not parsed.recursive
    parts = [
        (list(together), False)
        for _, together in groupby(
            names,
            key=lambda path: (
                None
                if mounts is None
                or (reader is not None and not reader.visible(path))
                else mounts.root_of(path.virtual)
            ),
        )
    ] + [([folder], True) for folder in folders]
    io = IOResult()

    async def body() -> AsyncIterator[bytes]:
        printed = False
        for part, folder in parts:
            above = (
                f"{heading(part[0].raw_path, part[0].virtual, parsed, links)}\n"
                if headed and folder
                else ""
            )
            out, run = await run_single("ls", part, [], FlagBag(flags))
            try:
                first = True
                async for data in async_chain([] if out is None else [out]):
                    if not data:
                        continue
                    if first and folder:
                        yield encode_text(
                            f"{chr(10) if printed else ''}{above}"
                        )
                    first = False
                    printed = True
                    yield data
            finally:
                await close_quietly(out)
            if first and above and run.exit_code == 0:
                # An empty directory is its name alone.
                yield encode_text(f"{chr(10) if printed else ''}{above}")
                printed = True
            if run.stderr is not None:
                io.add_stderr(await materialize(run.stderr))
            io.exit_code = max(io.exit_code, run.exit_code)

    return with_caller(body(), current_caller()), io
