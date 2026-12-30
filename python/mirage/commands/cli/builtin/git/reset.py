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

from dulwich.index import EXTENDED_FLAG_SKIP_WORKTREE, IndexEntry
from dulwich.objects import ObjectID
from dulwich.repo import BaseRepo

from mirage.commands.cli.builtin.git.changes import head_entries, work_changes
from mirage.commands.cli.builtin.git.constants import MARKER, UNTRACKED_NO
from mirage.commands.cli.builtin.git.discover import require_directory
from mirage.commands.cli.builtin.git.errors import (
    AmbiguousArgumentError,
    BareResetError,
    GitError,
    InvalidPathError,
    RevisionAndFilenameError,
    RevisionResetError,
)
from mirage.commands.cli.builtin.git.index_file import read_index, write_index
from mirage.commands.cli.builtin.git.io import exists
from mirage.commands.cli.builtin.git.pathspec import (
    decoded,
    named_file,
    pathspec_patterns,
    pathspec_selects,
    visible_entries,
    wildcard,
)
from mirage.commands.cli.builtin.git.revparse import resolve_commit
from mirage.commands.cli.builtin.git.session import opened
from mirage.commands.cli.builtin.git.tree import (
    resolve_tree,
    tree_entries,
    valid_path,
)
from mirage.commands.cli.builtin.git.types import RepoLocation, Tree
from mirage.commands.cli.builtin.git.util import (
    check_switches,
    require_vfs,
    split_marked,
    start_point,
)
from mirage.commands.cli.builtin.git.worktree import scan
from mirage.commands.spec.flag_view import FlagView
from mirage.commands.types import Context
from mirage.core.api.base import BackendClient
from mirage.io.types import ByteSource, IOResult
from mirage.shell.bytes import encode_text
from mirage.types import PathSpec

UNSTAGED_HEADER = "Unstaged changes after reset:"


async def _operands(
    ctx: Context,
    repo: BaseRepo,
    location: RepoLocation,
    start: str,
    texts: list[str],
) -> tuple[str | None, tuple[str, ...]]:
    """The revision a line resets the index from, None for HEAD, and the
    pathspecs it is limited to.

    Only the first word is looked at: it is the revision, or else a path
    that is a pattern or stands in the working tree. git takes every word
    after it for a path, and one that matches nothing resets nothing
    (git 2.50.1).

    Args:
        ctx (Context): the line's context.
        repo (BaseRepo): the opened repository.
        location (RepoLocation): the discovered repository.
        start (str): absolute virtual path git is running in.
        texts (list[str]): the operands.

    Raises:
        RevisionResetError: the line moves HEAD, which this build does not.
    """
    before, after = split_marked(tuple(texts), ctx.argv)
    if not before:
        return None, after
    word, rest = before[0], (*before[1:], *after)
    alone = MARKER in ctx.argv and len(before) == 1
    there = bool(word and not alone) and await exists(
        require_vfs(ctx), named_file(location, start, word)
    )
    try:
        if rest:
            await asyncio.to_thread(resolve_tree, repo, word)
        else:
            commit = resolve_commit(repo, word)
    except GitError as exc:
        if alone:
            kind = "tree" if rest else "revision"
            raise GitError(
                f"Failed to resolve '{word}' as a valid {kind}."
            ) from exc
        if not there and not wildcard(word):
            raise AmbiguousArgumentError(word) from exc
        return None, (word, *rest)
    if there:
        raise RevisionAndFilenameError(word)
    if rest:
        return word, rest
    try:
        head = repo.head()
    except KeyError:
        head = None
    if commit.id != head:
        raise RevisionResetError(word)
    return None, ()


def _recorded(repo: BaseRepo, source: str | None) -> Tree:
    """The files a revision's tree holds, nothing on an unborn branch.

    Args:
        repo (BaseRepo): the opened repository.
        source (str | None): the revision, None for HEAD.
    """
    if source is None:
        return head_entries(repo) or {}
    return tree_entries(repo, resolve_tree(repo, source))


def restored(
    sha: ObjectID, mode: int, held: IndexEntry | None = None
) -> IndexEntry:
    """An index entry putting a path back to what HEAD records.

    The stat fields are zeroed for the same reason staging zeroes them:
    a mount serves none of them meaningfully, and git reads a zeroed
    entry as one whose cache it should not trust rather than as a
    corrupt one.

    Args:
        sha (bytes): the blob id HEAD holds for the path.
        mode (int): the mode HEAD holds for it.
        held (IndexEntry | None): the entry it takes the place of, which
            passes on a skip-worktree mark and no other (git 2.50.1).
    """
    marks = 0 if held is None else held.extended_flags
    return IndexEntry(
        ctime=0,
        mtime=0,
        dev=0,
        ino=0,
        mode=mode,
        uid=0,
        gid=0,
        size=0,
        sha=sha,
        extended_flags=marks & EXTENDED_FLAG_SKIP_WORKTREE,
    )


async def reset(
    client: BackendClient,
    paths: list[PathSpec],
    texts: list[str],
    ctx: Context,
) -> tuple[ByteSource | None, IOResult]:
    """Put the index back to what HEAD records, staging nothing.

    The working tree is never touched: this is ``git reset`` in its
    default mixed mode, which unstages. ``--hard`` is deliberately not
    offered, because it destroys uncommitted work and there is no
    reflog here to recover it from.

    A pathspec limits the reset to those paths, which is how a single
    file is unstaged, and lets a revision before it say what they are
    put back to.

    An entry that says so already is left as it is, marks and all.

    Args:
        client (BackendClient): git reaches no service.
        paths (list[PathSpec]): the path operands; git declares none.
        texts (list[str]): the operands.
        ctx (Context): the line's context; git reads its repository
            through ``ctx.vfs``.
    """
    vfs = require_vfs(ctx)
    flags = ctx.flags
    fl = FlagView(flags)
    check_switches(ctx, texts)
    repo, location = await opened(ctx, fl)
    if fl.as_path("work_tree") is None and location.bare:
        raise BareResetError()
    await require_directory(vfs, location)
    start = start_point(fl).virtual
    source, pathspecs = await _operands(ctx, repo, location, start, texts)
    patterns = pathspec_patterns(location, start, pathspecs)
    state = await read_index(vfs, location.gitdir)
    tree = await asyncio.to_thread(_recorded, repo, source)
    names = decoded(visible_entries(location, tree))
    names |= decoded(visible_entries(location, state.entries))
    names |= decoded(visible_entries(location, state.conflicts))
    for name in sorted(names):
        if patterns and not pathspec_selects(name, patterns):
            continue
        key = encode_text(name)
        state.conflicts.pop(key, None)
        recorded = tree.get(key)
        held = state.entries.get(key)
        if recorded is None:
            state.entries.pop(key, None)
            continue
        if held is not None and (held.mode, held.sha) == recorded:
            continue
        if not valid_path(name, recorded[0]):
            raise InvalidPathError(
                [name],
                (GitError(f"make_cache_entry failed for path '{name}'"),),
            )
        state.entries[key] = restored(ObjectID(recorded[1]), recorded[0], held)
    # The tree is walked before the index is written, so a work tree past
    # its walk_limit leaves the index as it was.
    found = await scan(
        vfs,
        location,
        decoded(state.entries),
        UNTRACKED_NO,
    )
    await write_index(vfs, location, state)
    unstaged = await work_changes(
        vfs,
        location.worktree,
        visible_entries(location, state.entries),
        found,
    )
    if not unstaged or fl.as_bool("quiet"):
        return None, IOResult()
    lines = [UNSTAGED_HEADER]
    lines.extend(
        f"{letter}\t{path}" for path, letter in sorted(unstaged.items())
    )
    return encode_text("".join(f"{line}\n" for line in lines)), IOResult()
