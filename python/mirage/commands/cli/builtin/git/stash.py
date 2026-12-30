import asyncio
import re
from dataclasses import replace

from mirage.commands.cli.builtin.git.diff import diff
from mirage.commands.cli.builtin.git.errors import (
    FATAL_EXIT,
    AmbiguousArgumentError,
    GitError,
    UnrecognizedArgumentError,
    UsageError,
)
from mirage.commands.cli.builtin.git.history import (
    bare_option,
    displayed,
    parse_flags,
)
from mirage.commands.cli.builtin.git.io import read_optional
from mirage.commands.cli.builtin.git.reflog import shown_reflogs
from mirage.commands.cli.builtin.git.revparse import (
    resolve_commit,
)
from mirage.commands.cli.builtin.git.session import opened
from mirage.commands.cli.builtin.git.types import LogFormat
from mirage.commands.cli.builtin.git.util import require_vfs, split_marked
from mirage.commands.cli.constants import HELP_SWITCH
from mirage.commands.cli.refusal import git_usage
from mirage.commands.spec.flag_view import FlagView, spec_flag_names
from mirage.commands.spec.types import CommandSpec
from mirage.commands.types import Context
from mirage.core.api.base import BackendClient
from mirage.io.types import ByteSource, IOResult
from mirage.shell.bytes import encode_text
from mirage.types import PathSpec

STASH_REF = "refs/stash"
STASH_LOG = "logs/refs/stash"
LISTED = LogFormat("tformat", "%gd: %gs")


def _stash_error(message: str) -> tuple[None, IOResult]:
    return None, IOResult(
        exit_code=FATAL_EXIT, stderr=encode_text(f"{message}\n")
    )


def _stash_words(
    ctx: Context, texts: list[str]
) -> tuple[tuple[str, ...], tuple[str, ...]]:
    """Handle short help before stash passes options to log or diff.

    Args:
        ctx (Context): the selected stash subcommand.
        texts (list[str]): operands and unrecognized options.
    """
    leading, paths = split_marked(tuple(texts), ctx.argv)
    if HELP_SWITCH in leading:
        spec = ctx.spec or CommandSpec()
        raise UsageError(git_usage(f"stash {spec.name}", spec), "")
    return leading, paths


async def stash_list(
    client: BackendClient,
    paths: list[PathSpec],
    texts: list[str],
    ctx: Context,
) -> tuple[ByteSource | None, IOResult]:
    """List the stash reflog newest first, including stashes from real Git.

    Args:
        client (BackendClient): git reaches no service.
        paths (list[PathSpec]): the path operands; git declares none.
        texts (list[str]): the operands.
        ctx (Context): the line's context.
    """
    vfs = require_vfs(ctx)
    fl = FlagView(ctx.flags)
    repo, location = await opened(ctx, fl, work_tree=True)
    _stash_words(ctx, texts)
    parsed = parse_flags(fl, ctx.env)
    if not await read_optional(vfs, location.commondir.join(STASH_LOG)):
        return b"", IOResult()
    for revision in texts:
        if revision.startswith("-"):
            raise UnrecognizedArgumentError(revision)
    if (bare := bare_option(fl)) is not None:
        raise UnrecognizedArgumentError(bare)
    mailmap, mapped, decorate = await displayed(
        vfs, location, fl, parsed.pretty
    )
    formats = fl.occurrences("oneline", "pretty", "format")
    parsed = replace(
        parsed,
        mailmap=mailmap,
        use_mailmap=mapped,
        decorate=decorate,
        first_parent=True,
        pretty=parsed.pretty if formats else LISTED,
    )
    # git runs this log from the top of the work tree.
    top = replace(location, prefix="")
    return await shown_reflogs(vfs, fl, repo, top, (*texts, STASH_REF), parsed)


async def stash_show(
    client: BackendClient,
    paths: list[PathSpec],
    texts: list[str],
    ctx: Context,
) -> tuple[ByteSource | None, IOResult]:
    """Show a stash's working tree against its first parent, not HEAD.

    Args:
        client (BackendClient): git reaches no service.
        paths (list[PathSpec]): the path operands; git declares none.
        texts (list[str]): the optional stash selector.
        ctx (Context): the line's context, with the diff options.
    """
    repo, location = await opened(ctx, FlagView(ctx.flags), work_tree=True)
    assert ctx.vfs is not None
    leading, marked = _stash_words(ctx, texts)
    revisions = [word for word in texts if not word.startswith("-")]
    if len(revisions) > 1:
        names = " ".join(f"'{word}'" for word in revisions)
        return _stash_error(f"Too many revisions specified: {names}")
    selector = revisions[0] if revisions else "stash@{0}"
    if re.fullmatch(r"[0-9]+", selector):
        selector = f"refs/stash@{{{selector}}}"
    match = re.fullmatch(r"((?:refs/)?stash)@\{([0-9]+)\}", selector)
    if match is not None:
        data = await read_optional(ctx.vfs, location.commondir.join(STASH_LOG))
        rows = [row for row in reversed((data or b"").splitlines()) if row]
        index = int(match.group(2))
        if not rows:
            return _stash_error(
                f"error: {selector} is not a valid reference"
                if revisions
                else "No stash entries found."
            )
        if index >= len(rows):
            raise GitError(
                f"log for '{match.group(1)}' only has {len(rows)} entries"
            )
        selector = rows[index].split(b" ", 2)[1].decode()
    try:
        commit = await asyncio.to_thread(resolve_commit, repo, selector)
    except AmbiguousArgumentError:
        return _stash_error(f"error: {selector} is not a valid reference")
    if len(commit.parents) < 2:
        raise GitError(f"'{selector}' is not a stash-like commit")
    if any(word.startswith("-") for word in leading):
        raise UsageError(
            "", git_usage("stash show", ctx.spec or CommandSpec())
        )
    # Any option asks for a patch, unless it asks for another format.
    options = spec_flag_names(ctx.spec or CommandSpec())
    flags = ctx.flags
    if not FlagView(flags).occurrences(*options):
        flags = {**flags, "stat": True}
    patterns = [word for word in marked if word.startswith("-")]
    argv = ctx.argv
    if marked:
        argv = (*argv[: -len(marked)], *patterns)
    return await diff(
        client,
        paths,
        [commit.parents[0].decode(), commit.id.decode(), *patterns],
        replace(ctx, flags=flags, argv=argv),
    )
