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
import posixpath
import re
from collections.abc import Iterator, Sequence
from contextlib import contextmanager, suppress
from dataclasses import dataclass, field, replace
from io import BytesIO

from dulwich.config import ConfigFile
from dulwich.repo import BaseRepo

from mirage.commands.cli.builtin.git.add import stage_changes
from mirage.commands.cli.builtin.git.changes import (
    gitlinks,
    head_entries,
    work_changes,
)
from mirage.commands.cli.builtin.git.config import (
    ConfigLine,
    config_edit,
    config_lines_of,
    physical_lines,
)
from mirage.commands.cli.builtin.git.constants import GIT_DIR, GITLINK
from mirage.commands.cli.builtin.git.discover import (
    common_dir,
    follow_gitfile,
)
from mirage.commands.cli.builtin.git.embedded import embedded_location
from mirage.commands.cli.builtin.git.errors import (
    BadConfigHeaderError,
    BadConfigLineError,
    GitError,
    InvalidGitFileError,
    NotARepositoryError,
)
from mirage.commands.cli.builtin.git.index_file import read_index
from mirage.commands.cli.builtin.git.io import (
    ensure_dir,
    lstat,
    read_names,
    read_optional,
    rename_path,
    stat_of,
    write_file,
)
from mirage.commands.cli.builtin.git.pathspec import (
    pathspec_patterns,
    pathspec_selects,
    visible_path,
)
from mirage.commands.cli.builtin.git.repo import (
    open_repo,
    read_blob_bytes,
    read_config,
)
from mirage.commands.cli.builtin.git.seen import (
    check_place,
    check_rules,
    refuse_escapes,
)
from mirage.commands.cli.builtin.git.types import (
    IndexState,
    RepoLocation,
    WorkTree,
)
from mirage.commands.cli.builtin.git.util import (
    git_bool,
    multivar,
    without_section,
)
from mirage.context.session_context import current_caller
from mirage.errors.posix import posix_phrase
from mirage.errors.types import FsCondition
from mirage.io.types import IOResult
from mirage.shell.bytes import decode_text, encode_text
from mirage.types import FileStat, FileType, PathSpec
from mirage.utils.key_prefix import under_path
from mirage.workspace.files import Files, reader_of

GITMODULES = ".gitmodules"
SECTION = "submodule"


def _only(info: FileStat) -> WorkTree:
    """What a walk that met only ``.gitmodules`` found.

    Args:
        info (FileStat): what the mount says about the file.
    """
    return WorkTree(files={GITMODULES: info})


def submodules(state: IndexState) -> frozenset[str]:
    """The paths the index holds as other repositories, unmerged ones too.

    Args:
        state (IndexState): the index.
    """
    return gitlinks(state) | {
        decode_text(path)
        for path, stages in state.conflicts.items()
        if any(
            stage is not None and stage.mode == GITLINK
            for stage in (stages.ancestor, stages.this, stages.other)
        )
    }


async def check_modules(
    vfs: Files, location: RepoLocation, state: IndexState, refusal: str
) -> None:
    """Refuse to move or remove a submodule while ``.gitmodules`` has edits
    the index lacks, or where a rule keeps that file from the command.

    Args:
        vfs (Files): the session's files.
        location (RepoLocation): the discovered repository.
        state (IndexState): the index.
        refusal (str): how the verb words it.
    """
    info = await lstat(vfs, location.worktree.join(GITMODULES))
    if info is None:
        return
    check_rules(location, GITMODULES)
    key = encode_text(GITMODULES)
    entry = state.entries.get(key)
    if entry is None:
        return
    entries = {key: entry}
    if await work_changes(vfs, location.worktree, entries, _only(info)):
        raise GitError(refusal)


def _value(raw: list[bytes], line: ConfigLine) -> str | None:
    """The value of the variable on one line of a config file.

    Args:
        raw (list[bytes]): the file's physical lines.
        line (ConfigLine): the variable's line.
    """
    text = [
        raw[line.start][line.header_end :],
        *raw[line.start + 1 : line.end],
    ]
    if b"=" not in text[0]:
        return None
    parsed = ConfigFile.from_file(BytesIO(b"[x]\n" + b"".join(text)))
    return decode_text(parsed.get((b"x",), line.name or b""))


def submodule_names(
    data: bytes, shown: str, warned: list[str]
) -> dict[str, str]:
    """The name ``.gitmodules`` gives the submodule at each path.

    A name's last path counts, and a path's last name. A name that would
    lead out of ``.git/modules`` is left out, with a warning for each of
    its variables, as is a path that reads as an option. Only ``path`` is
    read: git checks the values of the other keys too. Pinned against git
    2.50.1.

    Args:
        data (bytes): the file.
        shown (str): the file as git names it.
        warned (list[str]): what the verb says on stderr, added to.

    Raises:
        BadConfigLineError: a line git cannot read.
    """
    raw = physical_lines(data)
    try:
        lines = config_lines_of(raw, shown)
    except BadConfigHeaderError as exc:
        raise BadConfigLineError(exc.line, shown) from exc
    paths: dict[str, str] = {}
    name: str | None = None
    for line in lines:
        if line.header is not None:
            section, dot, rest = decode_text(line.header[0]).partition(".")
            name = rest if dot and section == SECTION else None
        if line.name is None or name is None:
            continue
        if not name or ".." in re.split(r"[/\\]", name):
            warned.append(
                f"warning: ignoring suspicious submodule name: {name}\n"
            )
            continue
        if line.name != b"path":
            continue
        path = _value(raw, line)
        if path is None:
            warned.append(
                f"error: missing value for '{SECTION}.{name}.path'\n"
            )
            raise BadConfigLineError(line.end, shown)
        if path.startswith("-"):
            warned.append(
                f"warning: ignoring '{SECTION}.{name}.path' which may be "
                f"interpreted as a command-line option: {path}\n"
            )
            continue
        paths.pop(name, None)
        paths[name] = path
    return {path: name for name, path in paths.items()}


async def _recorded_names(
    vfs: Files,
    repo: BaseRepo,
    location: RepoLocation,
    state: IndexState,
    warned: list[str],
    landing: PathSpec | None = None,
) -> dict[str, str]:
    """The submodules' names, from ``.gitmodules`` in the work tree, else
    from the one in the index, else from HEAD's.

    Args:
        vfs (Files): the session's files.
        repo (BaseRepo): the opened repository.
        location (RepoLocation): the discovered repository.
        state (IndexState): the index.
        warned (list[str]): what the verb says on stderr, added to.
        landing (PathSpec | None): where the work tree is when a refusal
            names the file, where it is now by default.
    """
    data = await read_optional(vfs, location.worktree.join(GITMODULES))
    if data is not None:
        named = (landing or location.worktree).join(GITMODULES)
        return submodule_names(data, f"file {named.virtual}", warned)
    if not visible_path(location, GITMODULES):
        return {}
    check_rules(location, GITMODULES)
    key = encode_text(GITMODULES)
    if key in state.entries:
        sha: bytes = state.entries[key].sha
    else:
        tree = await asyncio.to_thread(head_entries, repo) or {}
        if key not in tree:
            return {}
        sha = tree[key][1]
    data = await asyncio.to_thread(read_blob_bytes, repo, sha)
    return submodule_names(data, f"blob {sha.decode()}", warned)


async def tie(
    vfs: Files, folder: PathSpec, gitdir: PathSpec, warned: list[str]
) -> None:
    """Point a submodule's folder and its git directory at each other.

    Args:
        vfs (Files): the session's files.
        folder (PathSpec): the submodule's folder.
        gitdir (PathSpec): its git directory.
        warned (list[str]): what the verb says on stderr, added to.
    """
    there = posixpath.relpath(gitdir.virtual, folder.virtual)
    back = posixpath.relpath(folder.virtual, gitdir.virtual)
    await write_file(
        vfs, folder.join(GIT_DIR), encode_text(f"gitdir: {there}\n")
    )
    config = gitdir.join("config")
    key = "core.worktree"
    edited = config_edit(
        await read_optional(vfs, config) or b"",
        key,
        back,
        False,
        f"file {config.virtual}",
    )
    if isinstance(edited, IOResult):
        warned.append(f"warning: {key} has multiple values\n")
        raise GitError(f"could not set '{key}' to '{back}'")
    await write_file(vfs, config, edited)


@dataclass
class Links:
    """The ``.git`` files of a submodule and of those inside it, which name
    git directories outside its folder and move with it.

    Args:
        places (list[tuple[str, PathSpec]]): the git directories, each with
            where the folder it belongs to is below the submodule's.
        warned (list[str]): what git says on stderr as it looks for the ones
            inside, once the folder has moved.
        fault (GitError | None): what stops it there.
    """

    places: list[tuple[str, PathSpec]] = field(default_factory=list)
    warned: list[str] = field(default_factory=list)
    fault: GitError | None = None


async def links(
    vfs: Files, location: RepoLocation, path: str, landing: str
) -> Links:
    """What names a submodule's folder and will have to name its new one,
    looked up before it moves.

    Args:
        vfs (Files): the session's files.
        location (RepoLocation): the repository it is in.
        path (str): the submodule, repository-relative.
        landing (str): repository-relative path it moves to.

    Raises:
        GitError: its own ``.git`` file leads to no repository.
    """
    found = Links()
    pointer = location.worktree.join(path).join(GIT_DIR)
    info = await stat_of(vfs, pointer)
    if info is None or info.type is FileType.DIRECTORY:
        return found
    gitdir = await follow_gitfile(vfs, pointer, f"{path}/{GIT_DIR}", True)
    found.places.append(("", gitdir))
    inner = RepoLocation(
        gitdir,
        gitdir,
        pointer.parent,
        location.mount_root,
        vfs,
        location.overrides,
    )
    try:
        await _links_inside(vfs, inner, location.worktree.join(landing), found)
    except GitError as exc:
        found.fault = exc
    return found


def _seen_inside(location: RepoLocation, state: IndexState) -> list[str]:
    """The submodules in a repository that the session sees, in order.

    Args:
        location (RepoLocation): the repository.
        state (IndexState): its index.
    """
    return sorted(p for p in gitlinks(state) if visible_path(location, p))


async def _links_inside(
    vfs: Files,
    location: RepoLocation,
    landing: PathSpec,
    found: Links,
    above: str = "",
) -> None:
    """Add the links of the submodules inside one.

    One in use is found by its name, whatever its ``.git`` file says (git
    2.50.1). git leaves those of the others behind, which breaks them; here
    they follow too where that file leads to a repository.

    Args:
        vfs (Files): the session's files.
        location (RepoLocation): the submodule's own repository.
        landing (PathSpec): where its folder moves to.
        found (Links): added to.
        above (str): the way to it from the one that moves, ending in a
            slash unless it is empty.

    Raises:
        GitError: git cannot read what names the ones inside.
    """
    state = await read_index(vfs, location.gitdir)
    inside = _seen_inside(location, state)
    if not inside:
        return
    repo = await open_repo(vfs, location)
    names = await _recorded_names(
        vfs, repo, location, state, found.warned, landing
    )
    for path in inside:
        folder = location.worktree.join(path)
        name = names.get(path)
        if name is not None and await _in_use(vfs, location, name, path):
            gitdir = location.gitdir.join(f"modules/{name}")
        else:
            own = await stat_of(vfs, folder.join(GIT_DIR))
            if own is None or own.type is FileType.DIRECTORY:
                continue
            try:
                gitdir = await follow_gitfile(
                    vfs, folder.join(GIT_DIR), checked=True
                )
            except (InvalidGitFileError, NotARepositoryError):
                continue
        found.places.append((f"{above}{path}", gitdir))
        inner = replace(
            location, gitdir=gitdir, commondir=gitdir, worktree=folder
        )
        await _links_inside(
            vfs, inner, landing.join(path), found, f"{above}{path}/"
        )


async def _in_use(
    vfs: Files, location: RepoLocation, name: str, path: str
) -> bool:
    """Whether git counts a submodule as active (gitsubmodules(7)): by its
    own ``active``, else by the pathspecs of ``submodule.active``, else by
    whether it has a ``url``.

    Args:
        vfs (Files): the session's files.
        location (RepoLocation): the repository it is in.
        name (str): its name.
        path (str): where it is, repository-relative.
    """
    config = await read_config(vfs, location)
    section = encode_text(SECTION)
    # `multivar` would look in the section above where this one is missing.
    own = dict[str, list[bytes]]()
    for key, value in config.items((section, encode_text(name))):
        own.setdefault(decode_text(key).lower(), []).append(value)
    if "active" in own:
        return git_bool(own["active"], f"{SECTION}.{name}.active", False)
    specs = multivar(config, (section,), b"active")
    if specs:
        top = location.worktree.virtual
        typed = [decode_text(spec) for spec in specs]
        return pathspec_selects(path, pathspec_patterns(location, top, typed))
    return "url" in own


async def relink(
    vfs: Files, folder: PathSpec, moved: Links, warned: list[str]
) -> None:
    """Tie a submodule that has moved to its git directory again, and those
    inside it to theirs.

    Args:
        vfs (Files): the session's files.
        folder (PathSpec): where the submodule is now.
        moved (Links): what names it.
        warned (list[str]): what the verb says on stderr, added to.

    Raises:
        GitError: git goes no further, with the folder already moved.
    """
    warned += moved.warned
    for below, gitdir in moved.places:
        at = folder.join(below) if below else folder
        if below:
            own = await stat_of(vfs, at.join(GIT_DIR))
            if own is not None and own.type is FileType.DIRECTORY:
                raise GitError(
                    f"could not open '{at.join(GIT_DIR).virtual}' for "
                    f"writing: {posix_phrase(FsCondition.EISDIR)}"
                )
            await ensure_dir(vfs, at)
            await ensure_dir(vfs, gitdir)
        await tie(vfs, at, gitdir, warned)
    if moved.fault is not None:
        raise moved.fault


async def absorb(
    vfs: Files,
    repo: BaseRepo,
    location: RepoLocation,
    state: IndexState,
    paths: Sequence[str],
    warned: list[str],
) -> None:
    """Take the history of submodules out of their folders, before those go.

    One that keeps a ``.git`` folder of its own has it moved to
    ``.git/modules/<name>``, as git does, and is refused when
    ``.gitmodules`` has no name for it: its history would go with the
    folder. The submodules inside it are next, and one whose ``.git`` file
    then leads nowhere is linked again by its name. What has moved stays
    moved when the line is refused later. Pinned against git 2.50.1.

    Args:
        vfs (Files): the session's files.
        repo (BaseRepo): the opened repository.
        location (RepoLocation): the discovered repository.
        state (IndexState): its index.
        paths (Sequence[str]): the submodules, in index order.
        warned (list[str]): what the verb says on stderr, added to.

    Raises:
        PolicyDenied: a rule keeps one of the places from the command.
    """
    if current_caller().gate is not None:
        # The rules are asked about every place before anything moves. What
        # stops git on the way is told once it gets there.
        with suppress(GitError):
            await _absorb_into(
                vfs, repo, location, state, paths, [], location.gitdir, []
            )
    await _absorb_into(
        vfs, repo, location, state, paths, warned, location.gitdir
    )


async def _absorb_into(
    vfs: Files,
    repo: BaseRepo,
    location: RepoLocation,
    state: IndexState,
    paths: Sequence[str],
    warned: list[str],
    gitdir: PathSpec,
    gone: list[PathSpec] | None = None,
    above: str = "",
) -> None:
    """``absorb`` for the submodules of one repository.

    Args:
        vfs (Files): the session's files.
        repo (BaseRepo): the opened repository.
        location (RepoLocation): the discovered repository.
        state (IndexState): its index.
        paths (Sequence[str]): the submodules, in index order.
        warned (list[str]): what the verb says on stderr, added to.
        gitdir (PathSpec): where its git directory is by then, which only
            differs from ``location`` while asking.
        gone (list[PathSpec] | None): only ask the rules; the ``.git``
            folders that have moved by then, added to.
        above (str): the way to this repository from the one the line is
            about, ending in a slash unless it is empty.
    """
    names: dict[str, str] | None = None
    for path in paths:
        folder = location.worktree.join(path)
        own = folder.join(GIT_DIR)
        info = await stat_of(vfs, own)
        if info is None:
            continue
        home = None
        embedded = info.type is FileType.DIRECTORY
        lost = (
            gone is not None
            and not embedded
            and await _leads_into(vfs, own, gone)
        )
        with _inside(path, warned):
            inner = None if lost else await embedded_location(vfs, folder)
        if (
            embedded
            or lost
            or (inner is None and await _astray(vfs, own, path))
        ):
            if names is None:
                names = await _recorded_names(
                    vfs, repo, location, state, warned
                )
            if path not in names:
                raise GitError(f"could not lookup name for submodule '{path}'")
            home = gitdir.join(f"modules/{names[path]}")
            check_place(vfs, home.join("config"))
            if embedded and inner is None:
                raise GitError(
                    f"could not open '{path}/{GIT_DIR}' for writing: "
                    f"{posix_phrase(FsCondition.EISDIR)}"
                )
            store = _followed(vfs, own)
            if embedded:
                await refuse_escapes(vfs, store, home)
            if gone is not None:
                if embedded:
                    gone.append(store)
                else:
                    # Where a history of that name is now, if there is one.
                    here = location.gitdir.join(f"modules/{names[path]}")
                    inner = replace(
                        location, gitdir=here, commondir=here, worktree=folder
                    )
            else:
                if embedded:
                    await _migrate(vfs, store, home, f"{above}{path}", warned)
                await ensure_dir(vfs, home)
                await tie(vfs, folder, home, warned)
                with _inside(path, warned):
                    inner = await embedded_location(vfs, folder)
                    if inner is None:
                        raise NotARepositoryError(GIT_DIR, gitfile=True)
        if inner is None:
            continue
        with _inside(path, warned):
            held = await read_index(vfs, inner.gitdir)
            below = _seen_inside(inner, held)
            if below:
                await _absorb_into(
                    vfs,
                    await open_repo(vfs, inner),
                    inner,
                    held,
                    below,
                    warned,
                    home or inner.gitdir,
                    gone,
                    f"{above}{path}/",
                )


async def accounted(vfs: Files, location: RepoLocation) -> bool:
    """Whether git can tell what is in the submodules inside one: each has
    a name in ``.gitmodules``, and none has its work tree elsewhere.

    Args:
        vfs (Files): the session's files.
        location (RepoLocation): the submodule's own repository.
    """
    state = await read_index(vfs, location.gitdir)
    inside = _seen_inside(location, state)
    if not inside:
        return True
    repo = await open_repo(vfs, location)
    names = await _recorded_names(vfs, repo, location, state, [])
    for path in inside:
        if path not in names:
            return False
        folder = location.worktree.join(path)
        if await stat_of(vfs, folder.join(GIT_DIR)) is None:
            continue
        inner = await embedded_location(vfs, folder)
        if inner is None or not await accounted(vfs, inner):
            return False
    return True


async def _astray(vfs: Files, gitfile: PathSpec, shown: str) -> bool:
    """Whether a ``.git`` file leads to no repository, as that of a
    submodule does once the one around it has had its history moved.

    Args:
        vfs (Files): the session's files.
        gitfile (PathSpec): the ``.git`` file.
        shown (str): the file as a refusal names it.
    """
    try:
        await follow_gitfile(vfs, gitfile, shown, True)
    except NotARepositoryError:
        return True
    return False


def _followed(vfs: Files, path: PathSpec) -> PathSpec:
    """Where a path leads, every link on the way followed.

    Args:
        vfs (Files): the session's files.
        path (PathSpec): the path.
    """
    return PathSpec.from_str_path(reader_of(vfs).follow(path.virtual))


async def _leads_into(
    vfs: Files, gitfile: PathSpec, folders: Sequence[PathSpec]
) -> bool:
    """Whether a ``.git`` file leads to one of some folders or into it, or
    has its objects there.

    Args:
        vfs (Files): the session's files.
        gitfile (PathSpec): the ``.git`` file.
        folders (Sequence[PathSpec]): the folders.
    """
    if not folders:
        return False
    try:
        found = await follow_gitfile(vfs, gitfile)
    except (InvalidGitFileError, NotARepositoryError):
        return False
    return any(
        under_path(_followed(vfs, place).virtual, folder.virtual)
        for place in (found, await common_dir(vfs, found))
        for folder in folders
    )


@contextmanager
def _inside(path: str, warned: list[str]) -> Iterator[None]:
    """Word a refusal met inside a submodule as git does, which goes there
    with a process of its own.

    Args:
        path (str): the submodule, as the repository around it names it.
        warned (list[str]): what the verb says on stderr, added to.
    """
    try:
        yield
    except GitError as exc:
        warned.append(f"fatal: {exc}\n")
        raise GitError(f"could not recurse into submodule '{path}'") from exc


async def _migrate(
    vfs: Files, own: PathSpec, home: PathSpec, shown: str, warned: list[str]
) -> None:
    """Move a submodule's ``.git`` folder to its place in ``.git/modules``.

    Args:
        vfs (Files): the session's files.
        own (PathSpec): the ``.git`` folder, or the one a link leads to.
        home (PathSpec): its place.
        shown (str): the submodule, from the repository the line is about.
        warned (list[str]): what the verb says on stderr, added to.
    """
    warned.append(
        f"Migrating git directory of '{shown}' from\n"
        f"'{own.virtual}' to\n'{home.virtual}'\n"
    )
    refusal = None
    if await read_names(vfs, home):
        refusal = FsCondition.ENOTEMPTY
    elif vfs.mount_of(own) != vfs.mount_of(home):
        refusal = FsCondition.EXDEV
    if refusal is not None:
        raise GitError(
            f"could not migrate git directory from '{own.virtual}' to "
            f"'{home.virtual}': {posix_phrase(refusal)}"
        )
    await ensure_dir(vfs, home.parent)
    await rename_path(vfs, own, home)


async def edit_section(
    vfs: Files,
    location: RepoLocation,
    state: IndexState,
    path: str,
    destination: str | None,
    warned: list[str],
) -> bool:
    """Have ``.gitmodules`` follow a submodule that has moved or gone.

    The path is rewritten where it stands, or the section taken out, and
    every other line stays. Without the file there is nothing to do, and
    without a section for the path a warning. Pinned against git 2.50.1.

    Args:
        vfs (Files): the session's files.
        location (RepoLocation): the discovered repository.
        state (IndexState): the index.
        path (str): where the submodule was, repository-relative.
        destination (str | None): where it is now, None when it is gone.
        warned (list[str]): what the verb says on stderr, added to.

    Returns:
        bool: whether the file is now to be staged.
    """
    file = location.worktree.join(GITMODULES)
    data = await read_optional(vfs, file)
    if data is None:
        return False
    if encode_text(GITMODULES) in state.conflicts:
        raise GitError(
            f"Cannot change unmerged {GITMODULES}, resolve merge conflicts "
            "first"
        )
    shown = f"file {file.virtual}"
    name = submodule_names(data, shown, warned).get(path)
    if name is None:
        warned.append(
            f"warning: Could not find section in {GITMODULES} where "
            f"path={path}\n"
        )
        return False
    if destination is None:
        await vfs.write(file, without_section(data, SECTION, name))
        return True
    key = f"{SECTION}.{name}.path"
    edited = config_edit(data, key, destination, False, shown)
    if isinstance(edited, IOResult):
        warned.append(f"warning: {key} has multiple values\n")
        return False
    await vfs.write(file, edited)
    return True


async def stage_modules(
    vfs: Files, location: RepoLocation, state: IndexState
) -> None:
    """Stage ``.gitmodules`` as it stands.

    Args:
        vfs (Files): the session's files.
        location (RepoLocation): the discovered repository.
        state (IndexState): the index, updated in place.
    """
    info = await lstat(vfs, location.worktree.join(GITMODULES))
    if info is None:
        raise GitError(
            f"unable to stat '{GITMODULES}': "
            f"{posix_phrase(FsCondition.ENOENT)}"
        )
    await stage_changes(vfs, location, state, _only(info), {GITMODULES}, set())
