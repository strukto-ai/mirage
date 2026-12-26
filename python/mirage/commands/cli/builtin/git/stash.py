import asyncio
import heapq
import re
from dataclasses import replace

from dulwich.objects import Commit

from mirage.commands.cli.builtin.git.constants import HEAD
from mirage.commands.cli.builtin.git.diff import diff
from mirage.commands.cli.builtin.git.errors import (
    FATAL_EXIT,
    AmbiguousArgumentError,
    BadRevisionError,
    GitError,
    InvalidRevisionNameError,
    PathNotAtStageError,
    PathNotInIndexError,
    PathNotInRevisionError,
    UnrecognizedArgumentError,
    UsageError,
)
from mirage.commands.cli.builtin.git.io import read_optional
from mirage.commands.cli.builtin.git.ref_fields import shorten_ref
from mirage.commands.cli.builtin.git.reflog import named_log
from mirage.commands.cli.builtin.git.refs import read_head, valid_ref_name
from mirage.commands.cli.builtin.git.repo import Repo
from mirage.commands.cli.builtin.git.revparse import (
    expand_selector,
    resolve_commit,
    resolve_object,
    unwrapped,
)
from mirage.commands.cli.builtin.git.session import opened
from mirage.commands.cli.builtin.git.util import split_marked
from mirage.commands.cli.refusal import HELP_SWITCH, git_usage
from mirage.commands.config import Context
from mirage.commands.spec.flag_view import FlagView
from mirage.commands.spec.types import CommandSpec
from mirage.core.api.base import BackendClient
from mirage.io.types import ByteSource, IOResult
from mirage.shell.bytes import decode_text, encode_text
from mirage.types import PathSpec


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


def _listing(
    name: str, data: bytes | None, start: int = 0
) -> list[tuple[int, bytes]]:
    """Pair each displayed selector with the time of its reflog update.

    Args:
        name (str): short name shown before each selector.
        data (bytes | None): the ref's log, oldest entry first.
        start (int): the first selector to display, counting from newest.
    """
    entries = []
    rows = (row for row in reversed((data or b"").splitlines()) if row)
    for index, row in enumerate(rows):
        if index < start:
            continue
        record, _, message = row.partition(b"\t")
        match = re.search(rb" ([0-9]+) [+-][0-9]{4}$", record)
        when = int(match[1]) if match else 0
        line = encode_text(f"{name}@{{{index}}}: ") + message + b"\n"
        entries.append((when, line))
    return entries


def _listing_ref(repo: Repo, revision: str) -> tuple[str, int] | None:
    """Validate the object, then keep the ref and offset for a reflog walk.

    Args:
        repo (Repo): the opened repository.
        revision (str): a revision supplied to stash list.
    """
    try:
        obj = resolve_object(repo, revision)
        if ":" in revision or not isinstance(
            unwrapped(repo, obj, revision), Commit
        ):
            return None
        selector = re.fullmatch(r"([^~^]*)@\{([0-9]+)\}(?:[~^].*)?", revision)
        stem = selector[1] if selector else revision
        ref = expand_selector(repo, stem, revision)
        return ref, int(selector[2]) if selector else 0
    except (
        AmbiguousArgumentError,
        InvalidRevisionNameError,
        PathNotAtStageError,
        PathNotInIndexError,
        PathNotInRevisionError,
    ) as exc:
        raise BadRevisionError(revision) from exc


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
    repo, location = await opened(ctx, FlagView(ctx.flags), work_tree=True)
    _stash_words(ctx, texts)
    assert ctx.vfs is not None
    data = await read_optional(
        ctx.vfs, location.commondir.join("logs/refs/stash")
    )
    stash = _listing("stash", data)
    if not stash:
        return b"", IOResult()
    logs = []
    for revision in texts:
        if revision.startswith("-"):
            raise UnrecognizedArgumentError(revision)
        selected = await asyncio.to_thread(_listing_ref, repo, revision)
        if selected is None:
            continue
        ref, start = selected
        if not ref:
            ref = (await read_head(ctx.vfs, location.gitdir)).ref or HEAD
        if not valid_ref_name(ref):
            continue
        name, log = await named_log(ctx.vfs, location, ref)
        if log:
            if name.startswith("refs/"):
                known = {decode_text(key) for key in repo.refs.allkeys()}
                name = shorten_ref(name, known)
            logs.append(_listing(name, log, start))
    merged = heapq.merge(
        *logs, stash, key=lambda entry: entry[0], reverse=True
    )
    return b"".join(line for _, line in merged), IOResult()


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
        data = await read_optional(
            ctx.vfs, location.commondir.join("logs/refs/stash")
        )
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
    flags = dict(ctx.flags)
    flag_view = FlagView(flags)
    if not any(
        flag_view.as_bool(name)
        for name in (
            "patch",
            "name_only",
            "name_status",
            "stat",
            "numstat",
            "shortstat",
            "summary",
            "raw",
        )
    ):
        flags["stat"] = True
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
