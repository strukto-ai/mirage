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


from collections.abc import Awaitable, Sequence
from functools import partial
from typing import cast

from mirage.commands.builtin.utils.links import (
    link_location,
    link_view,
    mount_view,
)
from mirage.commands.cli.builtin.git.constants import GIT_DIR
from mirage.commands.cli.builtin.git.embedded import embedded_location
from mirage.commands.cli.builtin.git.errors import WorkTreeLimitError
from mirage.commands.cli.builtin.git.ignore import (
    GITIGNORE,
    IgnoreStack,
    load_ignores,
)
from mirage.commands.cli.builtin.git.io import (
    read_names,
    read_optional,
    stat_of,
)
from mirage.commands.cli.builtin.git.pathspec import (
    covers,
    left_out,
    left_whole,
    may_hold,
    may_skip,
    named_whole,
    pathspec_selects,
    stem_of,
    under,
)
from mirage.commands.cli.builtin.git.types import (
    PathPattern,
    RepoLocation,
    WorkTree,
)
from mirage.errors.constants import MISS_ERRORS
from mirage.types import FileStat, FileType, PathSpec
from mirage.utils.remnants import entry_name
from mirage.workspace.files import Files
from mirage.workspace.planner.walk import dispatched_read_tree, tree_walk

# git's three untracked modes. "normal" names an untracked directory
# once instead of everything inside it, "all" names every file, and "no"
# leaves them out and is the reason the mode is threaded into the walk
# rather than filtered afterwards: not reporting them means not looking
# for them, which is the whole saving.
UNTRACKED_NO = "no"
UNTRACKED_NORMAL = "normal"
UNTRACKED_ALL = "all"


def tracked_directories(tracked: set[str]) -> set[str]:
    """Every directory that holds a tracked path, at any depth.

    Answering "does this directory contain anything tracked" per
    directory would rescan the index once per directory walked; the same
    question asked of a prepared set is a lookup.

    Args:
        tracked (set[str]): repository-relative paths the index holds.
    """
    directories: set[str] = set()
    for path in tracked:
        parts = path.split("/")[:-1]
        for depth in range(len(parts)):
            directories.add("/".join(parts[: depth + 1]))
    return directories


class FileCount:
    """The files one walk has come to on each mount, held to the mount's
    ``walk_limit``. Each counts on the mount that serves it, which a link
    on the way to it may change.

    Args:
        vfs (Files): the session's files.
        place (str): what holds the files, for the refusal.
    """

    def __init__(self, vfs: Files, place: str = "the work tree") -> None:
        self._mounts = mount_view(vfs, crossing=True)
        self._links = link_view(vfs)
        self._place = place
        self._counted: dict[str, int] = {}

    def _served(self, path: PathSpec) -> str:
        """Where a path stands, every link above its name followed.

        Args:
            path (PathSpec): the path.
        """
        if self._links is None:
            return path.virtual
        return link_location(self._links, path.dotted or path.virtual)

    def left(self, path: PathSpec) -> int | None:
        """How many more files the walk may come to on the mount serving a
        path, None for any number.

        Args:
            path (PathSpec): the path.
        """
        if self._mounts is None or self._mounts.walk_limit is None:
            return None
        at = self._served(path)
        limit = self._mounts.walk_limit(at)
        spent = self._counted.get(self._mounts.root_of(at), 0)
        return None if limit < 0 else max(limit - spent, 0)

    def add(self, path: PathSpec) -> None:
        """Count one file against the mount serving it.

        Args:
            path (PathSpec): the file.

        Raises:
            WorkTreeLimitError: the mount's ``walk_limit`` is spent.
        """
        if self._mounts is None or self._mounts.walk_limit is None:
            return
        at = self._served(path)
        root, limit = self._mounts.root_of(at), self._mounts.walk_limit(at)
        spent = self._counted.get(root, 0)
        if 0 <= limit <= spent:
            raise WorkTreeLimitError(limit, self._place)
        self._counted[root] = spent + 1


class Scanner:
    """One walk of the working tree, carrying what the walk needs.

    Args:
        vfs (Files): the session's files.
        worktree (PathSpec): absolute virtual path of the working tree root.
        tracked (set[str]): repository-relative paths the index holds.
        mode (str): which untracked files to report, one of
            ``UNTRACKED_NO`` / ``UNTRACKED_NORMAL`` / ``UNTRACKED_ALL``.
        patterns (Sequence[PathPattern]): the pathspecs the walk is
            narrowed to, none for the whole tree.
        keep_empty (bool): list a directory holding nothing to report.
        gitlinks (frozenset[str]): the gitlinks the index holds, whose
            directory the walk never enters.
        through_repos (bool): walk an untracked embedded repository as a
            plain directory, its ``.git`` one untracked entry, rather than
            report it whole.
        closed (bool): pass over a gitlink without looking for its
            repository, which nothing is then asked of.
    """

    def __init__(
        self,
        vfs: Files,
        worktree: PathSpec,
        tracked: set[str],
        mode: str,
        show_ignored: bool = False,
        patterns: Sequence[PathPattern] = (),
        per_directory: str | None = GITIGNORE,
        keep_empty: bool = False,
        gitlinks: frozenset[str] = frozenset(),
        through_repos: bool = False,
        closed: bool = False,
    ) -> None:
        self._vfs = vfs
        self._gitlinks = gitlinks
        self._through_repos = through_repos
        self._closed = closed
        self._per_directory = per_directory
        self._keep_empty = keep_empty
        self._worktree = worktree
        self._tracked = tracked
        self._directories = tracked_directories(tracked)
        self._mode = mode
        self._show_ignored = show_ignored
        self._patterns = patterns
        self._named = {
            stem_of(pattern.path)
            for pattern in patterns
            if not pattern.exclude
        }
        self._files = FileCount(vfs)
        links = link_view(vfs)
        self._read_tree = dispatched_read_tree(
            vfs.dispatch,
            mount_view(vfs),
            None if links is None else partial(link_location, links),
            True,
        )
        self._tree_readdir, self._tree_lstat = tree_walk(
            self._subtree, vfs.readdir, partial(vfs.stat, nofollow=True)
        )
        self.found = WorkTree()

    def _absolute(self, relative: str) -> PathSpec:
        """The virtual path a repository-relative path names.

        Args:
            relative (str): repository-relative path, empty at the root.
        """
        return self._worktree.join(relative) if relative else self._worktree

    def _count(self, relative: str) -> None:
        """Count one file against the mount serving it; a file a pathspec
        spells costs nothing, as a file handed to grep does.

        Args:
            relative (str): repository-relative path of the file.

        Raises:
            WorkTreeLimitError: the mount's ``walk_limit`` is spent.
        """
        if relative not in self._named:
            self._files.add(self._absolute(relative))

    async def _subtree(
        self, path: PathSpec, limit: int | None = None, level: bool = False
    ) -> dict[str, FileStat] | None:
        """A directory's whole subtree in one read, given up once it holds
        more entries than the walk keeps at once (``limit``) or than files
        the walk may still count on its mount; with ``level``, its one
        level.

        Args:
            path (PathSpec): the directory.
            limit (int | None): the most entries the walk keeps at once.
            level (bool): read the directory's children alone.
        """
        if level:
            return await self._read_tree(path, level=True)
        left = self._files.left(path)
        if left is not None:
            limit = left + 1 if limit is None else min(left + 1, limit)
        if limit is None:
            return await self._read_tree(path)
        return await self._read_tree(path, limit=limit)

    def _whole(self, relative: str) -> bool:
        """Whether the walk reads a directory's whole subtree, which a
        mount's ``read_tree`` may then answer in one call: any below the
        work tree's root, whose own subtree holds the git directory the
        walk skips, that a pathspec names and below which no exclusion
        leaves out a folder.

        Args:
            relative (str): repository-relative path of the directory.
        """
        return (
            bool(relative)
            and self._takes(relative)
            and not may_skip(relative, self._patterns)
        )

    def _skips(self, relative: str, ignored: bool) -> bool:
        """Whether an exclusion leaves out a directory: all it may hold, or
        for one with nothing tracked in it and no ignore rule on it, the
        directory as git lists it (git 2.50.1).

        Args:
            relative (str): repository-relative path of the directory.
            ignored (bool): whether an ignore rule caught it.
        """
        return left_whole(relative, self._patterns) or (
            not ignored
            and relative not in self._directories
            and relative not in self._tracked
            and left_out(f"{relative}/", self._patterns)
        )

    def _takes(self, relative: str) -> bool:
        """Whether the pathspecs name everything in a directory.

        Args:
            relative (str): repository-relative path of the directory.
        """
        return not self._patterns or covers(relative, self._patterns)

    async def _names(self, relative: str) -> list[str]:
        """A directory's entries, empty when it does not exist.

        Args:
            relative (str): repository-relative path, empty at the root.
        """
        path = self._absolute(relative)
        if not self._whole(relative):
            return await read_names(self._vfs, path)
        try:
            return cast(list[str], await self._tree_readdir(path))
        except MISS_ERRORS:
            return []

    async def _entry_stat(self, relative: str) -> FileStat | None:
        """What the walk sees at one path, without following a link.

        Args:
            relative (str): repository-relative path of the entry.
        """
        try:
            return cast(
                FileStat, await self._tree_lstat(self._absolute(relative))
            )
        except MISS_ERRORS:
            return None

    def _names_file(self, relative: str) -> bool:
        """Whether the pathspecs keep a file.

        Args:
            relative (str): repository-relative path of the file.
        """
        return not self._patterns or pathspec_selects(relative, self._patterns)

    def _drops(self, name: str) -> bool:
        """Whether an exclusion leaves out an untracked name the walk listed;
        a directory it listed holds one that stays.

        Args:
            name (str): the name, a directory's ending in ``/``.
        """
        return not name.endswith("/") and left_out(name, self._patterns)

    async def _holds_a_file(
        self,
        relative: str,
        ignores: IgnoreStack,
        include_ignored: bool = False,
    ) -> bool:
        """Whether a directory holds anything git would call untracked.

        git lists a directory only when something inside it would be
        reported, so a directory holding nothing but ignored files, or
        nothing at all, is not mentioned. Nor is one whose files are all
        left out by the pathspecs, and what they leave out whole is not
        read. Stops at the first find, so it lists one directory at a time
        rather than reading a subtree whole.

        Args:
            relative (str): repository-relative path of the directory.
            ignores (IgnoreStack): the rules governing it.
            include_ignored (bool): the directory is an ignored one, which
                takes a file the pathspecs name (git 2.50.1).
        """
        entries = await self._listed(
            relative, ignores, read_names(self._vfs, self._absolute(relative))
        )
        rules = await self._descend(relative, ignores, entries)
        for entry in entries:
            name = entry_name(entry)
            if not name:
                continue
            child = f"{relative}/{name}" if relative else name
            if (
                include_ignored
                and self._patterns
                and not may_hold(child, self._patterns)
            ):
                continue
            info = await self._entry_stat(child)
            if info is None:
                continue
            directory = info.type is FileType.DIRECTORY
            if directory:
                dropped = left_whole(child, self._patterns)
            elif include_ignored:
                dropped = not self._names_file(child)
            else:
                dropped = left_out(child, self._patterns)
            if dropped:
                continue
            if not directory:
                self._count(child)
            if not include_ignored and rules.is_ignored(child, directory):
                continue
            if not directory:
                return True
            if await self._holds_a_file(child, rules, include_ignored):
                return True
        return False

    async def _listed(
        self,
        relative: str,
        ignores: IgnoreStack,
        listing: Awaitable[list[str]],
    ) -> list[str]:
        """A directory's listing. One that refuses to be listed is asked
        for its ignore file first, so what the walk reports is the refusal
        it always met first there.

        Args:
            relative (str): repository-relative path of the directory.
            ignores (IgnoreStack): the rules governing its parent.
            listing (Awaitable[list[str]]): the listing asked for.
        """
        try:
            return await listing
        except Exception:
            await self._descend(relative, ignores, [self._per_directory or ""])
            raise

    async def _descend(
        self, relative: str, ignores: IgnoreStack, entries: list[str]
    ) -> IgnoreStack:
        """The ignore rules inside a directory, given the ones outside. A
        directory that lists no ignore file is not asked for one, unless
        the file is named by a path, which no listing holds.

        Args:
            relative (str): repository-relative path of the directory.
            ignores (IgnoreStack): the rules governing its parent.
            entries (list[str]): the directory's listing.
        """
        if not relative or self._per_directory is None:
            return ignores
        if "/" not in self._per_directory and all(
            entry_name(entry) != self._per_directory for entry in entries
        ):
            return ignores
        local = await read_optional(
            self._vfs, self._absolute(relative).join(self._per_directory)
        )
        return ignores if local is None else ignores.push(relative, local)

    async def _embedded(self, relative: str) -> bool:
        """Whether a directory holds a repository of its own, which git
        neither enters nor lists file by file, whatever the untracked
        mode: a ``.git`` inside it that git could open.

        Args:
            relative (str): repository-relative path of the directory.
        """
        path = self._absolute(relative)
        if await stat_of(self._vfs, path.join(GIT_DIR)) is None:
            return False
        return await embedded_location(self._vfs, path) is not None

    async def _visit_directory(
        self, relative: str, ignored: bool, ignores: IgnoreStack
    ) -> None:
        """Decide what a subdirectory contributes, then walk it or not.

        An ignored directory is still walked when the index holds
        something inside it. Ignore rules govern untracked files only, so
        a tracked file under an ignored directory is still compared, and
        skipping the directory outright would report it deleted.

        Args:
            relative (str): repository-relative path of the directory.
            ignored (bool): whether an ignore rule already caught it.
            ignores (IgnoreStack): the rules governing its parent.
        """
        holds_tracked = relative in self._directories
        if ignored:
            if holds_tracked or (
                self._show_ignored and self._mode == UNTRACKED_ALL
            ):
                await self.walk(relative, True, ignores)
            elif (
                self._show_ignored
                and self._mode != UNTRACKED_NO
                and (
                    self._keep_empty
                    or await self._holds_a_file(relative, ignores, True)
                )
            ):
                self.found.ignored.append(f"{relative}/")
            return
        if holds_tracked or self._mode == UNTRACKED_ALL:
            await self.walk(relative, False, ignores)
            return
        if self._show_ignored and self._mode == UNTRACKED_NORMAL:
            first = len(self.found.untracked)
            ignored_first = len(self.found.ignored)
            await self.walk(relative, False, ignores)
            if not all(map(self._drops, self.found.untracked[first:])):
                self.found.untracked[first:] = [f"{relative}/"]
                return
            # With no untracked file left, a directory a pathspec names is
            # listed for the ignored ones it keeps (git 2.50.1).
            del self.found.untracked[first:]
            kept = [
                name
                for name in self.found.ignored[ignored_first:]
                if name.endswith("/") or self._names_file(name)
            ]
            whole = not self._patterns or named_whole(relative, self._patterns)
            self.found.ignored[ignored_first:] = (
                [f"{relative}/"] if kept and whole else kept
            )
            return
        if self._mode == UNTRACKED_NORMAL and (
            self._keep_empty or await self._holds_a_file(relative, ignores)
        ):
            self.found.untracked.append(f"{relative}/")

    async def walk(
        self, relative: str, ignored: bool, ignores: IgnoreStack
    ) -> None:
        """Walk one directory, recording files and untracked entries.

        Args:
            relative (str): repository-relative path, empty at the root.
            ignored (bool): whether this directory is itself ignored, in
                which case nothing inside it is reported untracked.
            ignores (IgnoreStack): the rules governing its parent.
        """
        entries = sorted(
            await self._listed(relative, ignores, self._names(relative))
        )
        rules = await self._descend(relative, ignores, entries)
        every = self._takes(relative)
        for entry in entries:
            name = entry_name(entry)
            if not name or name == GIT_DIR:
                continue
            child = f"{relative}/{name}" if relative else name
            if not every and not may_hold(child, self._patterns):
                continue
            info = await self._entry_stat(child)
            if info is None:
                continue
            if info.type is FileType.DIRECTORY:
                skipped = ignored or rules.is_ignored(child, True)
                if self._skips(child, skipped):
                    continue
                if self._closed and child in self._gitlinks:
                    continue
                if skipped and not ignored:
                    self._stopped(child)
                # An ignored directory the walk passes over is not probed:
                # nothing about it would be reported either way.
                needed = (
                    not skipped
                    or self._show_ignored
                    or child in self._tracked
                    or child in self._named
                )
                if (
                    child not in self._directories
                    and needed
                    and await self._embedded(child)
                ):
                    self.found.repos.append(child)
                    if child in self._tracked or self._mode == UNTRACKED_NO:
                        continue
                    if self._through_repos:
                        # A switch writes into it as into any directory,
                        # and its .git is untracked content there too
                        # (git 2.47.3).
                        if not skipped:
                            self.found.untracked.append(f"{child}/{GIT_DIR}")
                        await self._visit_directory(child, skipped, rules)
                        continue
                    if not skipped:
                        self.found.untracked.append(f"{child}/")
                    elif self._show_ignored:
                        self.found.ignored.append(f"{child}/")
                    continue
                # A gitlink whose repository is not there: what its
                # directory holds is not this one's.
                if child in self._gitlinks:
                    continue
                await self._visit_directory(child, skipped, rules)
                continue
            self._count(child)
            self.found.files[child] = info
            if child in self._tracked or self._mode == UNTRACKED_NO:
                continue
            if not ignored and not rules.is_ignored(child, False):
                self.found.untracked.append(child)
                continue
            if self._show_ignored:
                self.found.ignored.append(child)
            if not ignored:
                self._stopped(child)

    def _stopped(self, relative: str) -> None:
        """Note a path an ignore rule covers when a pathspec spells it, or
        something below it.

        Args:
            relative (str): repository-relative path of the entry.
        """
        if any(
            name == relative or under(name, relative) for name in self._named
        ):
            self.found.caught.append(relative)


async def scan(
    vfs: Files,
    location: RepoLocation,
    tracked: set[str],
    mode: str,
    show_ignored: bool = False,
    patterns: Sequence[PathPattern] = (),
    ignores: IgnoreStack | None = None,
    per_directory: str | None = GITIGNORE,
    keep_empty: bool = False,
    gitlinks: frozenset[str] = frozenset(),
    through_repos: bool = False,
    closed: bool = False,
) -> WorkTree:
    """Walk a working tree once, for both halves of a status report.

    One walk answers two questions, which is why they are not asked
    separately: which tracked files still exist and how big they are,
    and which untracked ones git would mention. Statting each index path
    instead would miss every untracked file, and listing untracked files
    alone would leave the deletions unfound.

    Args:
        vfs (Files): the session's files.
        location (RepoLocation): the discovered repository.
        tracked (set[str]): repository-relative paths the index holds.
        mode (str): which untracked files to report, one of
            ``UNTRACKED_NO`` / ``UNTRACKED_NORMAL`` / ``UNTRACKED_ALL``.
        show_ignored (bool): whether to report ignored files too.
        patterns (Sequence[PathPattern]): the pathspecs that say what the
            verb reads: the walk goes only where one may name something,
            and never into a directory an exclusion leaves out whole.
            None of them walks it all.
        ignores (IgnoreStack | None): the rules at the top of the tree;
            None for the repository's own files.
        per_directory (str | None): the exclude file each directory may
            hold, None for none.
        keep_empty (bool): list a directory holding nothing to report.
        gitlinks (frozenset[str]): the gitlinks the index holds, whose
            directory the walk never enters.
        through_repos (bool): walk an untracked embedded repository as a
            plain directory, its ``.git`` one untracked entry, as a switch
            checks what it would write over.
        closed (bool): pass over a gitlink without looking for its
            repository.
    """
    rules = (
        ignores
        if ignores is not None
        else await load_ignores(vfs, location.commondir, location.worktree)
    )
    scanner = Scanner(
        vfs,
        location.worktree,
        tracked,
        mode,
        show_ignored,
        patterns,
        per_directory,
        keep_empty,
        gitlinks,
        through_repos,
        closed,
    )
    await scanner.walk("", False, rules)
    return scanner.found
