from collections.abc import AsyncIterator, Callable, Sequence

from mirage.commands.builtin.generic.crossmount.types import (
    CrossResult,
    RunSingle,
)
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
from mirage.types import FileType, PathSpec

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
    except FS_ERRORS:
        # The run on it says why.
        return False
    return info.type is FileType.DIRECTORY


async def run_listings(
    paths: Sequence[PathSpec],
    flags: dict[str, FlagValue],
    dispatch: DispatchFn,
    run_single: RunSingle,
    starts: Callable[[PathSpec], list[PathSpec]] | None = None,
) -> CrossResult:
    """ls over mounts that list for themselves: each operand by the ls of the
    mount that holds it, joined as one ls prints them, the names first and
    then what each directory holds, both in name order, a directory's name
    above its listing where there is more than one operand.

    Under ``-R`` the mounts below a directory follow it, each listed by its
    own ls.

    Args:
        paths (Sequence[PathSpec]): the operands, in command-line order.
        flags (dict[str, FlagValue]): the options, by the builtin's names.
        dispatch (DispatchFn): the command's dispatcher.
        run_single (RunSingle): lists one operand on its mount.
        starts (Callable[[PathSpec], list[PathSpec]] | None): an operand and
            the roots of the mounts below it (``mount_starts``); None where
            each run lists those itself.
    """
    view = FlagView(flags, spec=SPECS["ls"])
    recursive = view.as_bool("recursive")
    itself = view.as_bool("directory")
    # A long listing shows a link operand rather than what it leads to.
    follows = (
        view.as_bool("dereference")
        or view.as_bool("dereference_command_line")
        or not (view.as_bool("args_l") or view.as_bool("classify"))
    )
    names: list[PathSpec] = []
    folders: list[PathSpec] = []
    for path in paths:
        listed = (
            not itself
            and path.walk_error is None
            and not is_stdin(path)
            and await _lists(dispatch, path, follows)
        )
        (folders if listed else names).append(path)
    backwards = view.as_bool("reverse")
    for group in (names, folders):
        group.sort(key=lambda path: path.raw_path, reverse=backwards)
    if recursive and starts is not None:
        folders = [each for path in folders for each in starts(path)]
    headed = len(paths) > 1 and not recursive
    io = IOResult()

    async def body() -> AsyncIterator[bytes]:
        printed = False
        for path in (*names, *folders):
            folder = path in folders
            out, run = await run_single("ls", [path], [], FlagBag(flags))
            try:
                first = True
                async for data in async_chain([] if out is None else [out]):
                    if not data:
                        continue
                    if first and folder:
                        if printed:
                            yield b"\n"
                        if headed:
                            yield encode_text(f"{path.raw_path}:\n")
                    first = False
                    printed = True
                    yield data
            finally:
                await close_quietly(out)
            if first and folder and headed and run.exit_code == 0:
                # An empty directory is its name alone.
                yield encode_text(
                    f"{chr(10) if printed else ''}{path.raw_path}:\n"
                )
                printed = True
            if run.stderr is not None:
                io.add_stderr(await materialize(run.stderr))
            io.exit_code = max(io.exit_code, run.exit_code)

    return with_caller(body(), current_caller()), io
