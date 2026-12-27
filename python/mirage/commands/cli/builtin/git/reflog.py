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

import asyncio
import heapq
import posixpath
import re
from collections.abc import Sequence
from dataclasses import replace
from operator import attrgetter

from dulwich.objects import Commit, parse_timezone

from mirage.commands.cli.builtin.git.constants import HEAD, LOGS_DIR
from mirage.commands.cli.builtin.git.dates import show_date
from mirage.commands.cli.builtin.git.errors import (
    BadRevisionError,
    UnrecognizedArgumentError,
    UnresolvedRevisionError,
)
from mirage.commands.cli.builtin.git.format import (
    Decorations,
    LogFormat,
    ReflogEntry,
    reads_commit,
)
from mirage.commands.cli.builtin.git.history import (
    DO_WALK,
    LogFlags,
    Walk,
    bare_option,
    decorations,
    displayed,
    parse_flags,
    reflog_steps,
    walk_operands,
)
from mirage.commands.cli.builtin.git.io import (
    read_names,
    read_optional,
    write_file,
)
from mirage.commands.cli.builtin.git.log import (
    log_diff_flags,
    printed,
    prints_diff,
)
from mirage.commands.cli.builtin.git.ref_fields import shorten_ref
from mirage.commands.cli.builtin.git.refs import (
    ALL_REFS,
    REFS_DIR,
    other_heads,
    read_head,
    valid_ref_name,
)
from mirage.commands.cli.builtin.git.repo import (
    Repo,
    config_values,
)
from mirage.commands.cli.builtin.git.revparse import (
    expand_selector,
    resolve_object,
    unwrapped,
)
from mirage.commands.cli.builtin.git.session import opened
from mirage.commands.cli.builtin.git.types import DateMode, RepoLocation
from mirage.commands.cli.builtin.git.util import (
    check_operands,
    maybe_bool,
    require_vfs,
)
from mirage.commands.config import Context
from mirage.commands.spec.flag_view import FlagView
from mirage.core.api.base import BackendClient
from mirage.io.types import ByteSource, IOResult
from mirage.shell.bytes import decode_text, encode_text
from mirage.types import PathSpec
from mirage.utils.remnants import entry_name
from mirage.workspace.files import Files

HEAD_LOG = "logs/HEAD"
# A revision that starts a ref's log at one of its entries, and a line of a
# log up to its message: the id before and after, who, and when.
STARTED = re.compile(r"([^~^]*)@\{([0-9]+)\}(?:[~^].*)?")
RECORD = re.compile(rb"\S+ (\S+) (.*?) ?([0-9]+) ([+-][0-9]{4})")
ZERO = b"0" * 40
# What a move of HEAD or a new branch records in the reflog. There is no
# committer there, only a ref moving, so the stated identity commit uses
# is reused.
IDENTITY = b"mirage <mirage@localhost>"
LOGGED_PREFIXES = ("refs/heads/", "refs/remotes/", "refs/notes/")


def entry(
    before: bytes, after: bytes, who: bytes, when: int, message: str
) -> bytes:
    """One reflog line, in git's own format.

    ``<old> <new> <identity> <epoch> <offset>\\t<message>``, with the
    old id all zeroes when there was nothing there before. The tab is
    load-bearing: it is what separates the fixed fields from a message
    that may itself contain spaces. An empty message leaves the tab
    out, as git does.

    Args:
        before (bytes): the id the ref held, zeroes when it held none.
        after (bytes): the id it now holds.
        who (bytes): the identity, ``Name <email>``.
        when (int): epoch seconds.
        message (str): what happened, e.g. ``commit: add delta``.
    """
    tail = b"\t" + encode_text(message) if message else b""
    return b"%s %s %s %d +0000%s\n" % (before, after, who, when, tail)


async def append(vfs: Files, gitdir: PathSpec, path: str, line: bytes) -> None:
    """Add one line to a reflog, creating it if it is not there.

    Read-modify-write rather than an append op, because not every
    backend offers one and a reflog is small. Losing the history here
    would only cost the ``@{n}`` syntax, but ``git branch`` reads it to
    say where a detached HEAD detached from, so an absent log makes a
    perfectly good checkout read as ``(no branch)``.

    Args:
        vfs (Files): the session's files.
        gitdir (PathSpec): absolute virtual path of the git directory owning
            the log.
        path (str): log path relative to it, e.g. ``logs/HEAD``.
        line (bytes): the line to add, newline included.
    """
    target = gitdir.join(path)
    existing = await read_optional(vfs, target)
    await write_file(vfs, target, (existing or b"") + line)


async def logged(
    vfs: Files, location: RepoLocation, name: str, log: PathSpec
) -> bool:
    """Whether an update to a ref is logged.

    Always where its log already exists, and otherwise as
    ``core.logAllRefUpdates`` says, which defaults to HEAD and the
    branch, remote and notes refs outside a bare repository, and to
    nothing in one.

    Args:
        vfs (Files): the session's files.
        location (RepoLocation): the discovered repository.
        name (str): the full ref name.
        log (PathSpec): the path of its log.
    """
    if await read_optional(vfs, log) is not None:
        return True
    values = await config_values(vfs, location, b"core", b"logallrefupdates")
    if values and values[-1].lower() == b"always":
        return True
    if values:
        normal = bool(maybe_bool(values[-1]))
    else:
        normal = not location.bare
    return normal and (name == HEAD or name.startswith(LOGGED_PREFIXES))


async def record(
    vfs: Files,
    gitdir: PathSpec,
    commondir: PathSpec,
    ref: str | None,
    before: bytes | None,
    after: bytes,
    who: bytes,
    when: int,
    message: str,
) -> None:
    """Record one move of HEAD, and of the branch it is on.

    git writes both logs on every update: ``logs/HEAD`` always, and the
    branch's own log when HEAD is attached to one. Both carry the same
    line. HEAD's log belongs to the checkout and a branch's to the
    repository, so a linked worktree splits them the way git does.

    Args:
        vfs (Files): the session's files.
        gitdir (PathSpec): absolute virtual path of this checkout's git
            directory, which owns HEAD's log.
        commondir (PathSpec): absolute virtual path of the shared git
            directory, which owns the branches' logs.
        ref (str | None): the branch ref that also moved, None when
            HEAD is detached.
        before (bytes | None): the id HEAD held, None when it held none.
        after (bytes): the id it now holds.
        who (bytes): the identity to record.
        when (int): epoch seconds.
        message (str): what happened.
    """
    line = entry(before or ZERO, after, who, when, message)
    await append(vfs, gitdir, HEAD_LOG, line)
    if ref is not None:
        await append(vfs, commondir, posixpath.join(LOGS_DIR, ref), line)


async def _log_of(
    vfs: Files, location: RepoLocation, ref: str
) -> bytes | None:
    """A ref's reflog, from the git directory that owns it.

    Args:
        vfs (Files): the session's files.
        location (RepoLocation): the discovered repository.
        ref (str): the ref name, ``HEAD`` or a full ``refs/`` name.
    """
    root = location.gitdir if ref == HEAD else location.commondir
    return await read_optional(vfs, root.join(LOGS_DIR, ref))


async def named_log(
    vfs: Files, location: RepoLocation, revision: str
) -> tuple[str, bytes | None]:
    """The log a reflog walk reads, and the name its rows print.

    As git looks a reflog up: the name as typed, then under ``refs/``
    and ``refs/heads/``, keep the spelling;
    only a log found by the full rev-parse rules (a tag, a remote) is
    printed by its full name (git 2.47.3 and 2.50.1).

    Args:
        vfs (Files): the session's files.
        location (RepoLocation): the discovered repository.
        revision (str): the ref as typed.
    """
    for ref in (revision, f"refs/{revision}", f"refs/heads/{revision}"):
        data = await _log_of(vfs, location, ref)
        if data:
            return revision, data
    for ref in (
        f"refs/tags/{revision}",
        f"refs/remotes/{revision}",
        f"refs/remotes/{revision}/HEAD",
    ):
        data = await _log_of(vfs, location, ref)
        if data:
            return ref, data
    return revision, None


def _log_start(repo: Repo, revision: str) -> tuple[str, int | None] | None:
    """The ref whose log a revision names, empty for the current branch, and
    the entry ``@{n}`` starts it at; None for one that names no commit.

    Args:
        repo (Repo): the opened repository.
        revision (str): a revision off the line.

    Raises:
        BadRevisionError: it names nothing.
    """
    try:
        obj = resolve_object(repo, revision)
        if ":" in revision or not isinstance(
            unwrapped(repo, obj, revision), Commit
        ):
            return None
        selector = STARTED.fullmatch(revision)
        stem = selector[1] if selector else revision
        ref = expand_selector(repo, stem, revision)
        return ref, int(selector[2]) if selector else None
    except UnresolvedRevisionError as exc:
        raise BadRevisionError(revision) from exc


def _entries(
    name: str,
    short: str,
    data: bytes | None,
    start: int,
    date: DateMode | None,
) -> list[ReflogEntry]:
    """A log's moves, newest first.

    Args:
        name (str): the ref as the line names it.
        short (str): its name shortened.
        data (bytes | None): the log, oldest move first.
        start (int): the first move to give, counting from the newest.
        date (DateMode | None): how a move is told by its date, None to
            tell it by its number.
    """
    rows = [row for row in reversed((data or b"").split(b"\n")) if row]
    entries = []
    for index, row in enumerate(rows):
        record, _, message = row.partition(b"\t")
        found = RECORD.fullmatch(record)
        if index < start or found is None:
            continue
        oid, who, seconds, zone = found.groups()
        when = int(seconds)
        at = (
            str(index)
            if date is None
            else show_date(when, parse_timezone(zone)[0], date)
        )
        entries.append(
            ReflogEntry(
                oid,
                when,
                decode_text(who),
                decode_text(message),
                f"{name}@{{{at}}}",
                f"{short}@{{{at}}}",
            )
        )
    return entries


async def _every_log(
    vfs: Files, folder: PathSpec, prefix: str
) -> dict[str, bytes]:
    """Every log under a folder, by the full name of its ref.

    Args:
        vfs (Files): the session's files.
        folder (PathSpec): the folder of logs.
        prefix (str): what the names in it start with.
    """
    logs: dict[str, bytes] = {}
    for found in await read_names(vfs, folder):
        name = entry_name(found)
        data = await read_optional(vfs, folder.join(name))
        if data is None:
            logs |= await _every_log(
                vfs, folder.join(name), f"{prefix}/{name}"
            )
        else:
            logs[f"{prefix}/{name}"] = data
    return logs


async def shown_reflogs(
    vfs: Files,
    fl: FlagView,
    repo: Repo,
    location: RepoLocation,
    words: Sequence[str],
    parsed: LogFlags,
) -> tuple[ByteSource | None, IOResult]:
    """Print where refs have pointed, as ``log`` prints history: the newest
    move first, whichever ref it is of.

    ``--date`` tells a move by its date, unless the line starts the log at
    ``@{n}`` (git 2.50.1).

    Args:
        vfs (Files): the session's files.
        fl (FlagView): parsed flags.
        repo (Repo): the opened repository.
        location (RepoLocation): the discovered repository.
        words (Sequence[str]): the refs, ``--all`` for every one.
        parsed (LogFlags): the parsed invocation.
    """
    dated = None if fl.raw("date") is None else parsed.date
    known = {decode_text(ref) for ref in repo.refs.allkeys()}
    logs: list[list[ReflogEntry]] = []
    for word in words:
        found: list[tuple[str, bytes | None]] = []
        start = None
        if word == ALL_REFS:
            folder = location.commondir.join(LOGS_DIR, REFS_DIR)
            found += sorted((await _every_log(vfs, folder, REFS_DIR)).items())
            found.append((HEAD, await _log_of(vfs, location, HEAD)))
            for name, gitdir, _ in await other_heads(vfs, location, repo.refs):
                log = gitdir.join(LOGS_DIR, HEAD)
                found.append((name, await read_optional(vfs, log)))
        elif named := await asyncio.to_thread(_log_start, repo, word):
            ref, start = named
            ref = ref or (await read_head(vfs, location.gitdir)).ref or HEAD
            if valid_ref_name(ref):
                found.append(await named_log(vfs, location, ref))
        for name, data in found:
            short = (
                shorten_ref(name, known) if name.startswith("refs/") else name
            )
            date = dated if start is None else None
            logs.append(_entries(name, short, data, start or 0, date))
    entries = heapq.merge(*logs, key=attrgetter("when"), reverse=True)
    diff = await log_diff_flags(vfs, location, fl, parsed)
    whole = reads_commit(parsed.pretty) or prints_diff(diff)

    def collect() -> tuple[
        list[tuple[Commit, ReflogEntry]], Decorations | None
    ]:
        # On a worker thread: it reads commits.
        return (
            reflog_steps(repo, entries, parsed, diff, whole),
            decorations(repo, parsed.decorate),
        )

    steps, decor = await asyncio.to_thread(collect)
    return await printed(
        repo,
        location,
        [commit for commit, _ in steps],
        Walk((), frozenset()),
        parsed,
        diff,
        decor,
        [entry for _, entry in steps],
    )


async def reflog(
    client: BackendClient,
    paths: list[PathSpec],
    texts: list[str],
    ctx: Context,
) -> tuple[ByteSource | None, IOResult]:
    """Show where HEAD or other refs have pointed, newest first: ``log``
    over a ref's own history, one abbreviated line a move by default.

    Args:
        client (BackendClient): git reaches no service.
        paths (list[PathSpec]): the path operands; git declares none.
        texts (list[str]): the optional show verb, the refs and the paths.
        ctx (Context): the line's context.
    """
    vfs = require_vfs(ctx)
    fl = FlagView(ctx.flags)
    texts = texts[1:] if texts[:1] == ["show"] else texts
    check_operands(ctx, texts)
    parsed = parse_flags(fl, ctx.env)
    repo, location = await opened(ctx, fl)
    words, patterns = await walk_operands(ctx, fl, repo, location, texts)
    if (bare := bare_option(fl)) is not None:
        raise UnrecognizedArgumentError(bare)
    mailmap, mapped, decorate = await displayed(
        vfs, location, fl, parsed.pretty
    )
    widths = fl.occurrences("abbrev_commit", "no_abbrev_commit", "oneline")
    formats = fl.occurrences("oneline", "pretty", "format")
    parsed = replace(
        parsed,
        pathspecs=patterns,
        mailmap=mailmap,
        use_mailmap=mapped,
        decorate=decorate,
        abbrev_commit=parsed.abbrev_commit
        or not (widths or parsed.pretty.kind == "raw"),
        pretty=parsed.pretty if formats else LogFormat("oneline"),
    )
    # A log is no walk, whatever its count says.
    names = [word for word in words if word != DO_WALK]
    return await shown_reflogs(
        vfs, fl, repo, location, names or (HEAD,), parsed
    )
