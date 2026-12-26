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

from dulwich.index import IndexEntry
from dulwich.objects import ObjectID
from dulwich.repo import BaseRepo

from mirage.commands.cli.builtin.git.changes import head_entries, work_changes
from mirage.commands.cli.builtin.git.discover import is_bare, require_work_tree
from mirage.commands.cli.builtin.git.errors import (
    AmbiguousArgumentError,
    BareResetError,
    GitError,
    InvalidPathError,
    RevisionResetError,
)
from mirage.commands.cli.builtin.git.index_file import read_index, write_index
from mirage.commands.cli.builtin.git.pathspec import (
    decoded,
    matched,
    repo_relative,
    visible_entries,
)
from mirage.commands.cli.builtin.git.revparse import resolve_commit
from mirage.commands.cli.builtin.git.session import opened
from mirage.commands.cli.builtin.git.tree import valid_path
from mirage.commands.cli.builtin.git.util import (
    check_switches,
    require_vfs,
    start_point,
)
from mirage.commands.cli.builtin.git.worktree import UNTRACKED_NO, scan
from mirage.commands.config import Context
from mirage.commands.spec.flag_view import FlagView
from mirage.core.api.base import BackendClient
from mirage.io.types import ByteSource, IOResult
from mirage.shell.bytes import encode_text
from mirage.types import PathSpec

UNSTAGED_HEADER = "Unstaged changes after reset:"


def _unmatched(repo: BaseRepo, operand: str) -> GitError:
    """Which fatal an operand that selected no path deserves.

    Two different mistakes reach here and git words them differently. A
    typo names neither a revision nor a path, and git calls that
    ambiguous. A revision names something real that this build cannot
    reset to, and answering "unknown revision" for a revision it can
    resolve perfectly well would send the caller looking for the wrong
    problem.

    Args:
        repo (BaseRepo): the opened repository, for the revision lookup.
        operand (str): the operand as the user spelled it.
    """
    try:
        resolve_commit(repo, operand)
    except GitError:
        return AmbiguousArgumentError(operand)
    return RevisionResetError(operand)


def restored(sha: ObjectID, mode: int) -> IndexEntry:
    """An index entry putting a path back to what HEAD records.

    The stat fields are zeroed for the same reason staging zeroes them:
    a mount serves none of them meaningfully, and git reads a zeroed
    entry as one whose cache it should not trust rather than as a
    corrupt one.

    Args:
        sha (bytes): the blob id HEAD holds for the path.
        mode (int): the mode HEAD holds for it.
    """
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
    file is unstaged.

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
    named = fl.as_path("work_tree") is not None
    if not named and await is_bare(vfs, location):
        raise BareResetError()
    await require_work_tree(vfs, location, named)
    state = await read_index(vfs, location.gitdir)
    tree = await asyncio.to_thread(head_entries, repo) or {}
    start = start_point(fl).virtual
    names = decoded(visible_entries(location, tree))
    names |= decoded(visible_entries(location, state.entries))
    if texts:
        selected: set[str] = set()
        for operand in texts:
            hits = matched(names, repo_relative(location, start, operand))
            if not hits:
                raise _unmatched(repo, operand)
            selected |= hits
    else:
        selected = names
    for name in sorted(selected):
        key = encode_text(name)
        recorded = tree.get(key)
        held = state.entries.get(key)
        if recorded is None:
            state.entries.pop(key, None)
            continue
        # git checks only an entry the reset changes.
        changes = held is None or (held.mode, held.sha) != recorded
        if changes and not valid_path(name, recorded[0]):
            raise InvalidPathError(
                [name],
                (GitError(f"make_cache_entry failed for path '{name}'"),),
            )
        state.entries[key] = restored(ObjectID(recorded[1]), recorded[0])
    if not texts:
        for key in visible_entries(location, state.conflicts):
            state.conflicts.pop(key)
    # The tree is walked before the index is written, so a work tree past
    # its walk_limit leaves the index as it was.
    found = await scan(
        vfs,
        location,
        decoded(state.entries),
        UNTRACKED_NO,
    )
    await write_index(vfs, location.gitdir, state)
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
