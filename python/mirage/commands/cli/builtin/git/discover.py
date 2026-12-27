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

from dataclasses import replace

from mirage.commands.cli.builtin.git.constants import GIT_DIR
from mirage.commands.cli.builtin.git.errors import (
    InvalidGitFileError,
    NotARepositoryError,
    NotAWorkTreeError,
    NoWorkingDirectoryError,
    WorkTreeChdirError,
)
from mirage.commands.cli.builtin.git.io import (
    read_file,
    read_optional,
    stat_of,
)
from mirage.commands.cli.builtin.git.repo import config_bool, config_values
from mirage.commands.cli.builtin.git.types import RepoLocation
from mirage.errors.types import FsCondition
from mirage.shell.bytes import decode_text
from mirage.types import FileType, PathSpec
from mirage.workspace.files import Files

GITDIR_PREFIX = "gitdir:"
COMMON_DIR = "commondir"


async def follow_gitfile(
    vfs: Files, gitfile: PathSpec, shown: str | None = None
) -> PathSpec:
    """Read a ``.git`` file and return the directory it points at.

    A ``.git`` that is a file rather than a directory holds one
    ``gitdir: <path>`` line. git writes one for every linked worktree
    (``git worktree add``) and every submodule, so the real git
    directory sits outside the tree being worked in.

    Args:
        vfs (Files): the session's files.
        gitfile (PathSpec): absolute virtual path of the ``.git`` file.
        shown (str | None): the folder it is in as a refusal names it, from
            a line about the repository around it, which has the target
            checked too.
    """
    text = decode_text(await read_file(vfs, gitfile))
    line = text.strip()
    target = line.removeprefix(GITDIR_PREFIX).strip()
    if not line.startswith(GITDIR_PREFIX) or not target:
        raise InvalidGitFileError(
            gitfile.virtual if shown is None else f"{shown}/{GIT_DIR}"
        )
    resolved = PathSpec.from_str_path(target, cwd=gitfile.parent)
    if await stat_of(vfs, resolved) is None or (
        shown is not None and await _validated(vfs, resolved) is None
    ):
        # An absolute pointer names a path on the backend's own
        # filesystem, which is only reachable when the mount happens to
        # span it: a worktree mounted alone cannot see the repository it
        # was cut from. git says the same thing when the target is gone.
        raise NotARepositoryError(
            resolved.virtual
            if shown is None or target.startswith("/")
            else f"{shown}/{target}",
            quoted=False,
        )
    return resolved


async def _common_dir(vfs: Files, gitdir: PathSpec) -> PathSpec:
    """The shared git directory behind a per-worktree one.

    A linked worktree's git directory carries a ``commondir`` file
    naming the repository it belongs to, usually as ``../..``. Objects,
    packed-refs and branches live there; only HEAD and the index are
    the worktree's own. An ordinary checkout has no such file and is its
    own common directory.

    Args:
        vfs (Files): the session's files.
        gitdir (PathSpec): absolute virtual path of the git directory.
    """
    data = await read_optional(vfs, gitdir.join(COMMON_DIR))
    if data is None:
        return gitdir
    target = decode_text(data).strip()
    return PathSpec.from_str_path(target, cwd=gitdir) if target else gitdir


async def _validated(vfs: Files, gitdir: PathSpec) -> PathSpec | None:
    """Whether git takes this for a git directory: its common
    directory, or None.

    A git directory holds its own HEAD and finds objects and refs in its
    common directory, which is itself unless it is a linked worktree's.

    Args:
        vfs (Files): the session's files.
        gitdir (PathSpec): absolute virtual path of the candidate.
    """
    common = await _common_dir(vfs, gitdir)
    signatures = (
        (gitdir.join("HEAD"), FileType.FILE),
        (common.join("objects"), FileType.DIRECTORY),
        (common.join("refs"), FileType.DIRECTORY),
    )
    for path, kind in signatures:
        entry = await stat_of(vfs, path)
        if entry is None or entry.type is not kind:
            return None
    return common


async def _enter(vfs: Files, start: PathSpec) -> None:
    """Refuse a start git cannot change into, in ``-C``'s words.

    Args:
        vfs (Files): the session's files.
        start (PathSpec): the directory git starts in.
    """
    here = await stat_of(vfs, start)
    if here is not None and here.type is FileType.DIRECTORY:
        return
    raise NoWorkingDirectoryError(
        start.raw_path if start.dotted else start.virtual,
        FsCondition.ENOENT if here is None else FsCondition.ENOTDIR,
    )


async def discover(
    vfs: Files,
    start: PathSpec,
    gitdir: PathSpec | None = None,
    worktree: PathSpec | None = None,
) -> RepoLocation:
    """Find the repository governing a path, or raise git's own fatal.

    Walks up from ``start`` looking for a ``.git`` entry, stopping at the
    mount root. Real git stops discovery at a filesystem boundary unless
    GIT_DISCOVERY_ACROSS_FILESYSTEM is set, and a mount prefix is exactly
    that boundary: crossing it would probe a different backend for a
    repository that has nothing to do with the operand.

    Existence comes from ``stat_path`` rather than one backend's stat
    because on a prefix store a directory is not an object: ``.git``
    answers on readdir while a point lookup misses it entirely. That is
    the same fact ``find`` asks about its own start point.

    What is found is not always the git directory. A ``.git`` file
    points at one elsewhere, and the directory it points at may share
    its objects with another, so the three paths are resolved here and
    carried separately rather than derived again by each verb.

    Args:
        vfs (Files): the session's files.
        start (PathSpec): absolute virtual path to start from, normally the
            session cwd or the argument of ``-C``.
        gitdir (PathSpec | None): explicit repository path; keeps the typed
            spelling for refusals and skips upward discovery.
        worktree (PathSpec | None): explicit working tree, relative to start.
    """
    root = PathSpec.from_str_path(vfs.mount_of(start) or "/", cwd="/")
    if gitdir is not None:
        await _enter(vfs, start)
        candidate = gitdir
        info = await stat_of(vfs, candidate)
        if info is None:
            raise NotARepositoryError(gitdir.raw_path)
        # git names the target a pointer leads to unquoted, as it does for
        # one met on the way up.
        pointer = info.type is not FileType.DIRECTORY
        resolved = (
            await follow_gitfile(vfs, candidate) if pointer else candidate
        )
        common = await _validated(vfs, resolved)
        if common is None:
            raise (
                NotARepositoryError(resolved.virtual, quoted=False)
                if pointer
                else NotARepositoryError(gitdir.raw_path)
            )
        return await _location(
            vfs, resolved, common, start, worktree, root, start, True
        )
    current = start
    first = True
    while True:
        candidate = current.join(GIT_DIR)
        info = await stat_of(vfs, candidate)
        if info is not None:
            gitdir = (
                candidate
                if info.type is FileType.DIRECTORY
                else await follow_gitfile(vfs, candidate)
            )
            common = await _common_dir(vfs, gitdir)
            return await _location(
                vfs, gitdir, common, current, worktree, root, start
            )
        if first:
            # git enters ``-C`` before it looks for anything, so a path it
            # cannot enter fails on its own terms even when a directory
            # above it holds a repository. A file counts as one it cannot
            # enter: tolerating it would walk up and run in the parent
            # repository, which for a write verb means mutating a
            # repository the caller did not name. Asked only after the
            # first probe missed, because a hit already proves the
            # directory is there.
            await _enter(vfs, start)
            first = False
        # A directory that is itself a git directory is taken after the
        # ``.git`` git looks for first: a bare repository, or where a
        # linked worktree or a submodule keeps its HEAD. A checkout's own
        # ``.git`` is found from the checkout above, which holds its files.
        head = await stat_of(vfs, current.join("HEAD"))
        if head is not None and head.type is FileType.FILE:
            common = await _validated(vfs, current)
            if common is not None:
                found = await _location(
                    vfs, current, common, current, worktree, root, start
                )
                in_checkout = current.virtual.endswith(f"/{GIT_DIR}")
                if not in_checkout or found.bare:
                    return found
        if current.virtual == root.virtual or current.virtual == "/":
            raise NotARepositoryError()
        current = current.parent


async def _location(
    vfs: Files,
    gitdir: PathSpec,
    common: PathSpec,
    default_worktree: PathSpec,
    worktree: PathSpec | None,
    root: PathSpec,
    start: PathSpec,
    typed: bool = False,
) -> RepoLocation:
    """Resolve the work tree once for every verb, after locating metadata.

    CLI/environment paths are relative to -C; core.worktree is relative
    to the git directory, as in native git 2.54.0, which enters a relative
    one before any verb runs. A bare repository keeps the default, and
    only a verb that needs a work tree refuses it (``require_work_tree``).
    git parses core.bare whichever tree wins, so a value it cannot read
    fails every verb, a named work tree and a linked worktree included.

    A work tree the line names always is one. Otherwise a bare repository
    has none. Nor has a line run in the git directory, unless the config
    names a work tree, or the line names that directory: where it runs is
    then the work tree (git 2.50.1).

    Divergence: the ``config.worktree`` that ``extensions.worktreeConfig``
    adds is not read, so a linked worktree never takes either key; and a
    bare repository that also names a core.worktree stays bare without
    git's "do not make sense" warning.

    Args:
        vfs (Files): the session's files.
        gitdir (PathSpec): resolved checkout metadata directory.
        common (PathSpec): shared repository directory.
        default_worktree (PathSpec): discovered root, or start for explicit gitdir.
        worktree (PathSpec | None): command-line or environment override.
        root (PathSpec): mount boundary used for discovery.
        start (PathSpec): the folder the line runs in.
        typed (bool): whether the line names the git directory.

    Raises:
        BadConfigValueError: a core.bare git cannot read as a boolean.
        WorkTreeChdirError: a relative core.worktree git cannot enter.
    """
    located = RepoLocation(gitdir, common, default_worktree, root)
    bare = await config_bool(vfs, located, b"core", b"bare", False)
    # A linked worktree takes neither key from its repository's config.
    linked = gitdir.virtual != common.virtual
    located = replace(located, bare=bare and not linked)
    if worktree is not None:
        return _standing(replace(located, worktree=worktree), start)
    if linked or bare:
        configured = []
    else:
        configured = await config_values(vfs, located, b"core", b"worktree")
    if not configured:
        entered = typed or not in_git_dir(start.virtual, located)
        return _standing(located, start, entered and not located.bare)
    spelled = decode_text(configured[-1])
    selected = PathSpec.from_str_path(spelled, cwd=gitdir)
    if not spelled.startswith("/"):
        info = await stat_of(vfs, selected)
        if info is None:
            raise WorkTreeChdirError(spelled)
        if info.type is not FileType.DIRECTORY:
            raise WorkTreeChdirError(spelled, FsCondition.ENOTDIR)
    return _standing(replace(located, worktree=selected), start)


def _standing(
    location: RepoLocation, start: PathSpec, has_tree: bool = True
) -> RepoLocation:
    """The location with where the line stands filled in.

    Args:
        location (RepoLocation): the repository and its work tree.
        start (PathSpec): the folder the line runs in.
        has_tree (bool): whether the line has a work tree.
    """
    top = location.worktree.virtual.rstrip("/") + "/"
    here = start.virtual.rstrip("/") + "/"
    inside = has_tree and here.startswith(top)
    return replace(
        location,
        no_work_tree=not has_tree,
        prefix=here[len(top) :] if inside else None,
    )


def in_git_dir(start: str, location: RepoLocation) -> bool:
    """Whether a directory is the git directory or inside it.

    Args:
        start (str): the absolute virtual directory.
        location (RepoLocation): the discovered repository.
    """
    return start == location.gitdir.virtual or start.startswith(
        location.gitdir.virtual + "/"
    )


async def require_directory(vfs: Files, location: RepoLocation) -> None:
    """Refuse, in git's words, a work tree that is not a directory.

    A mistyped ``--work-tree`` would otherwise read as a tree with every
    file deleted.

    Args:
        vfs (Files): the session's files.
        location (RepoLocation): the discovered repository.

    Raises:
        NotAWorkTreeError: the work tree is not a directory.
    """
    info = await stat_of(vfs, location.worktree)
    if info is None or info.type is not FileType.DIRECTORY:
        raise NotAWorkTreeError()
