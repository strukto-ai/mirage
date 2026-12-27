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
from collections.abc import Sequence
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
from mirage.commands.cli.builtin.git.discover import follow_gitfile
from mirage.commands.cli.builtin.git.embedded import embedded_location
from mirage.commands.cli.builtin.git.errors import (
    BadConfigHeaderError,
    BadConfigLineError,
    GitError,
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
from mirage.commands.cli.builtin.git.pathspec import visible_path
from mirage.commands.cli.builtin.git.repo import open_repo, read_blob_bytes
from mirage.commands.cli.builtin.git.seen import check_rules, refuse_escapes
from mirage.commands.cli.builtin.git.types import (
    IndexState,
    RepoLocation,
    WorkTree,
)
from mirage.commands.cli.builtin.git.util import without_section
from mirage.errors.posix import posix_phrase
from mirage.errors.types import FsCondition
from mirage.io.types import IOResult
from mirage.shell.bytes import decode_text, encode_text
from mirage.types import FileStat, FileType, PathSpec
from mirage.workspace.files import Files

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
) -> dict[str, str]:
    """The submodules' names, from ``.gitmodules`` in the work tree, else
    from the one in the index, else from HEAD's.

    Args:
        vfs (Files): the session's files.
        repo (BaseRepo): the opened repository.
        location (RepoLocation): the discovered repository.
        state (IndexState): the index.
        warned (list[str]): what the verb says on stderr, added to.
    """
    path = location.worktree.join(GITMODULES)
    data = await read_optional(vfs, path)
    if data is not None:
        return submodule_names(data, f"file {path.virtual}", warned)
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


async def pointers(
    vfs: Files, folder: PathSpec, shown: str
) -> list[tuple[str, PathSpec]]:
    """The git directories outside a submodule's folder that ``.git`` files
    in it name, its own and those of the submodules inside it: where each
    file's folder is below this one, and the git directory.

    ``tie`` brings them up to date once the folder has moved, since they
    are relative.

    Args:
        vfs (Files): the session's files.
        folder (PathSpec): the submodule's folder.
        shown (str): the folder as git names it.
    """
    pointer = folder.join(GIT_DIR)
    info = await stat_of(vfs, pointer)
    if info is None or info.type is FileType.DIRECTORY:
        return []
    gitdir = await follow_gitfile(vfs, pointer, f"{shown}/{GIT_DIR}", True)
    found = [("", gitdir)]
    for name in sorted(gitlinks(await read_index(vfs, gitdir))):
        below = await pointers(vfs, folder.join(name), f"{shown}/{name}")
        found += [(posixpath.join(name, inner), at) for inner, at in below]
    return found


async def absorb(
    vfs: Files,
    repo: BaseRepo,
    location: RepoLocation,
    state: IndexState,
    paths: Sequence[str],
    warned: list[str],
    above: str = "",
) -> None:
    """Take the history of submodules out of their folders, before those go.

    One that keeps a ``.git`` folder of its own has it moved to
    ``.git/modules/<name>``, as git does, and is refused when
    ``.gitmodules`` has no name for it: its history would go with the
    folder. The submodules inside it are next. What has moved stays moved
    when the line is refused later. Pinned against git 2.50.1.

    Args:
        vfs (Files): the session's files.
        repo (BaseRepo): the opened repository.
        location (RepoLocation): the discovered repository.
        state (IndexState): its index.
        paths (Sequence[str]): the submodules, in index order.
        warned (list[str]): what the verb says on stderr, added to.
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
        if info.type is FileType.DIRECTORY:
            if names is None:
                names = await _recorded_names(
                    vfs, repo, location, state, warned
                )
            if path not in names:
                raise GitError(f"could not lookup name for submodule '{path}'")
            if await embedded_location(vfs, folder) is None:
                raise GitError(
                    f"could not open '{path}/{GIT_DIR}' for writing: "
                    f"{posix_phrase(FsCondition.EISDIR)}"
                )
            home = location.gitdir.join(f"modules/{names[path]}")
            warned.append(
                f"Migrating git directory of '{above}{path}' from\n"
                f"'{own.virtual}' to\n'{home.virtual}'\n"
            )
            refusal = None
            if await read_names(vfs, home):
                refusal = FsCondition.ENOTEMPTY
            elif vfs.mount_of(own) != vfs.mount_of(home):
                refusal = FsCondition.EXDEV
            if refusal is not None:
                raise GitError(
                    "could not migrate git directory from "
                    f"'{own.virtual}' to '{home.virtual}': "
                    f"{posix_phrase(refusal)}"
                )
            await refuse_escapes(vfs, own, home)
            await ensure_dir(vfs, home.parent)
            await rename_path(vfs, own, home)
            await tie(vfs, folder, home, warned)
        inner = await embedded_location(vfs, folder)
        if inner is None:
            continue
        held = await read_index(vfs, inner.gitdir)
        below = sorted(gitlinks(held))
        if not below:
            continue
        try:
            await absorb(
                vfs,
                await open_repo(vfs, inner),
                inner,
                held,
                below,
                warned,
                f"{above}{path}/",
            )
        except GitError as exc:
            warned.append(f"fatal: {exc}\n")
            raise GitError(
                f"could not recurse into submodule '{path}'"
            ) from exc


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
