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

from dulwich.index import FLAG_VALID
from dulwich.objects import ObjectID
from dulwich.repo import BaseRepo

from mirage.commands.cli.builtin.git.changes import work_changes
from mirage.commands.cli.builtin.git.constants import (
    DELETED,
    GITIGNORE,
    GITLINK,
    GITLINK_MODE,
    INFO_EXCLUDE,
    LITERAL,
    TOP,
    TREE_MODE,
    UNTRACKED_ALL,
    UNTRACKED_NO,
    UNTRACKED_NORMAL,
)
from mirage.commands.cli.builtin.git.errors import (
    ConfigUsageError,
    GitError,
    UnknownPathspecError,
    UnresolvedRevisionError,
    UsageError,
)
from mirage.commands.cli.builtin.git.format import abbrev_width
from mirage.commands.cli.builtin.git.ignore import IgnoreStack
from mirage.commands.cli.builtin.git.index_file import read_index
from mirage.commands.cli.builtin.git.io import lstat, read_optional
from mirage.commands.cli.builtin.git.objects import abbrev_for
from mirage.commands.cli.builtin.git.pathspec import (
    SLASH,
    decoded,
    folder_pattern,
    left_out,
    matches,
    narrowed_untracked,
    opens_directories,
    path_base,
    pathspec_patterns,
    pathspec_selects,
    plain_patterns,
    repo_relative,
    stem_of,
    unmet,
    visible_entries,
    visible_path,
)
from mirage.commands.cli.builtin.git.ref_list import unique_abbreviations
from mirage.commands.cli.builtin.git.render import quote_path, relative_path
from mirage.commands.cli.builtin.git.repo import config_bool
from mirage.commands.cli.builtin.git.rows import entry_path, printed
from mirage.commands.cli.builtin.git.seen import place_named
from mirage.commands.cli.builtin.git.session import opened
from mirage.commands.cli.builtin.git.tree import listed_tree, resolve_tree
from mirage.commands.cli.builtin.git.types import (
    DiffLine,
    PathPattern,
    RepoLocation,
)
from mirage.commands.cli.builtin.git.util import (
    check_switches,
    render_format,
    require_vfs,
    start_point,
    verb_usage,
)
from mirage.commands.cli.builtin.git.worktree import scan
from mirage.commands.spec.flag_view import FlagView
from mirage.commands.types import Context
from mirage.core.api.base import BackendClient
from mirage.io.types import ByteSource, IOResult, Rows
from mirage.shell.bytes import decode_text, encode_text
from mirage.types import PathSpec
from mirage.workspace.files import Files

TAG_CACHED = "H"
TAG_SKIPPED = "S"
TAG_UNMERGED = "M"
TAG_REMOVED = "R"
TAG_MODIFIED = "C"
TAG_OTHER = "?"
LONG_SIZE_WIDTH = 7


def _blob_sizes(
    repo: BaseRepo, rows: list[tuple[str, str, str]]
) -> dict[str, str]:
    """Each blob's size in bytes; a tree or a submodule has none.

    Args:
        repo (BaseRepo): the opened repository.
        rows (list[tuple[str, str, str]]): path, mode and id of each entry.
    """
    return {
        oid: str(len(repo.object_store.get_raw(ObjectID(oid.encode()))[1]))
        for _, mode, oid in rows
        if mode not in (TREE_MODE, GITLINK_MODE)
    }


async def _excludes(
    ctx: Context, fl: FlagView, location: RepoLocation
) -> tuple[IgnoreStack, str | None]:
    """The exclude rules the line asks for: none unless it names some.

    Args:
        ctx (Context): the line's context.
        fl (FlagView): parsed flags.
        location (RepoLocation): the discovered repository.

    Returns:
        tuple[IgnoreStack, str | None]: the rules at the top of the tree
            and the exclude file each directory may hold.
    """
    vfs = require_vfs(ctx)
    stack = IgnoreStack([])
    for option, value in fl.occurrences("exclude_from", "exclude_standard"):
        if option == "exclude_standard":
            private = await read_optional(
                vfs, location.commondir.join(INFO_EXCLUDE)
            )
            if private is not None:
                stack = stack.push("", private)
            continue
        for name in value if isinstance(value, list) else [value]:
            data = await read_optional(vfs, start_point(fl).join(str(name)))
            if data is None:
                raise GitError(f"cannot use {name} as an exclude file")
            stack = stack.push("", data)
    per_directory = (
        GITIGNORE
        if fl.as_bool("exclude_standard")
        else fl.as_str("exclude_per_directory")
    )
    if per_directory is not None:
        root = await read_optional(vfs, location.worktree.join(per_directory))
        if root is not None:
            stack = stack.push("", root)
    typed = fl.as_list("exclude")
    if typed:
        text = "".join(f"{pattern}\n" for pattern in typed)
        stack = stack.commanded(encode_text(text))
    return stack, per_directory


async def _tracked_ignored(
    vfs: Files,
    location: RepoLocation,
    stack: IgnoreStack,
    per_directory: str | None,
    names: list[str],
) -> set[str]:
    """Which index paths the exclude rules cover, for ``-i -c``.

    Args:
        vfs (Files): the session's files.
        location (RepoLocation): the discovered repository.
        stack (IgnoreStack): the rules at the top of the tree.
        per_directory (str | None): the exclude file each directory may hold.
        names (list[str]): the repository-relative paths to test.
    """
    stacks = {"": (stack, False)}

    async def rules_of(directory: str) -> tuple[IgnoreStack, bool]:
        known = stacks.get(directory)
        if known is not None:
            return known
        rules, covered = await rules_of(posixpath.dirname(directory))
        # git reads no rule below a directory one already covers.
        covered = covered or rules.is_ignored(directory, True)
        if per_directory is not None and not covered:
            local = await read_optional(
                vfs, location.worktree.join(directory).join(per_directory)
            )
            if local is not None:
                rules = rules.push(directory, local)
        stacks[directory] = rules, covered
        return rules, covered

    ignored = set()
    for name in names:
        rules, covered = await rules_of(posixpath.dirname(name))
        if covered or rules.is_ignored(name):
            ignored.add(name)
    return ignored


async def ls_files(
    client: BackendClient,
    paths: list[PathSpec],
    texts: list[str],
    ctx: Context,
) -> tuple[ByteSource | None, IOResult]:
    """List index paths, and what the work tree holds beside them.

    Without a pathspec the listing is the start directory's subtree;
    with one it is whatever the pathspec names, anywhere in the tree,
    spelled relative to the start directory (``ls-files ..`` from a
    subdirectory prints ``../README.md``). Untracked files come first,
    then each index entry once for every selection it answers to.

    Args:
        client (BackendClient): git reaches no service.
        paths (list[PathSpec]): the path operands; git declares none.
        texts (list[str]): the pathspecs.
        ctx (Context): the line's context.
    """
    fl = FlagView(ctx.flags)
    check_switches(ctx, texts)
    others = fl.as_bool("others")
    modified = fl.as_bool("modified")
    deleted = fl.as_bool("deleted")
    ignored = fl.as_bool("ignored")
    unmerged = fl.as_bool("unmerged")
    stage = fl.as_bool("stage") or unmerged
    template = fl.as_str("format")
    tags = fl.as_bool("t") or fl.as_bool("v") or fl.as_bool("f")
    deduplicate = fl.as_bool("deduplicate")
    if template is not None and (stage or others or tags or deduplicate):
        raise UsageError(
            "",
            "fatal: --format cannot be used with -s, -o, -k, -t, "
            f"--resolve-undo, --deduplicate, --eol\n\n{verb_usage(ctx)}",
        )
    cached = fl.as_bool("cached") or (
        fl.as_bool("stage") or not (others or modified or deleted or unmerged)
    )
    if ignored and not (others or fl.as_bool("cached")):
        raise GitError("ls-files -i must be used with either -o or -c")
    repo, location = await opened(
        ctx, fl, work_tree=others or modified or deleted or ignored
    )
    vfs = require_vfs(ctx)
    fully = await config_bool(vfs, location, b"core", b"quotepath", True)
    state = await read_index(vfs, location.gitdir)
    start = path_base(location)
    prefix = repo_relative(location, start, ".")
    patterns = pathspec_patterns(location, start, texts, prefix)
    scope = patterns or (folder_pattern(prefix),)
    full_name = fl.as_bool("full_name")
    nul = fl.as_bool("z")
    end = "\0" if nul else "\n"
    stack, per_directory = await _excludes(ctx, fl, location)

    def label_of(name: str) -> str:
        shown = name if full_name else relative_path(name, prefix)
        return shown if nul else quote_path(shown, False, fully)

    out: list[DiffLine] = []
    seen: set[PathPattern] = set()
    changes: dict[str, str] = {}

    def chosen(name: str) -> bool:
        # A pathspec that names a listed path is met, whether or not an
        # exclusion then leaves the path out, and a hidden path is not listed.
        met = {
            spec for spec in scope if not spec.exclude and matches(name, spec)
        }
        if not met <= seen and visible_path(location, stem_of(name)):
            seen.update(met)
        return bool(met) and not left_out(name, scope)

    keep_empty = fl.as_bool("directory") and not fl.as_bool(
        "no_empty_directory"
    )
    if others or modified or deleted:
        tracked = decoded(visible_entries(location, state.entries))
        tracked |= decoded(visible_entries(location, state.conflicts))
        found = await scan(
            vfs,
            location,
            tracked,
            (UNTRACKED_NORMAL if fl.as_bool("directory") else UNTRACKED_ALL)
            if others
            else UNTRACKED_NO,
            ignored,
            scope,
            stack,
            per_directory,
            keep_empty,
        )
        changes = await work_changes(
            vfs, location.worktree, state.entries, found
        )
        for path, entry in visible_entries(location, state.entries).items():
            # Only what stands there goes unread for an assume-unchanged
            # entry: whether anything does is still looked at.
            name = decode_text(path)
            if (
                (deleted or modified)
                and entry.flags & FLAG_VALID
                and not entry.skip_worktree
                and pathspec_selects(name, scope)
                and await lstat(vfs, location.worktree.join(name)) is None
            ):
                changes[name] = DELETED
        if others:
            untracked = found.untracked
            if not ignored:
                files: list[str] = []
                if opens_directories(untracked, scope):
                    every = await scan(
                        vfs,
                        location,
                        tracked,
                        UNTRACKED_ALL,
                        False,
                        scope,
                        stack,
                        per_directory,
                    )
                    files = every.untracked
                untracked = narrowed_untracked(
                    untracked, files, scope, keep_empty
                )
            for name in sorted(found.ignored if ignored else untracked):
                # The walk lists an ignored directory for what it holds.
                if not chosen(name) and ignored and not name.endswith("/"):
                    continue
                tag = f"{TAG_OTHER} " if tags else ""
                out.append(
                    DiffLine(
                        location.worktree.join(name.rstrip("/")),
                        f"{tag}{label_of(name)}{end}",
                    )
                )
    rows = [(path, 0, entry) for path, entry in state.entries.items()]
    rows.extend(
        (path, number, entry)
        for path, conflict in state.conflicts.items()
        for number, entry in enumerate(
            (conflict.ancestor, conflict.this, conflict.other), 1
        )
        if entry is not None
    )
    rows.sort(key=lambda row: row[:2])
    excluded: set[str] = set()
    if ignored and cached:
        excluded = await _tracked_ignored(
            vfs,
            location,
            stack,
            per_directory,
            [decode_text(path) for path, _, _ in rows],
        )
    wanted_abbrev = fl.raw("abbrev")
    width = (
        None
        if wanted_abbrev is None
        else abbrev_width(wanted_abbrev, abbrev_for(repo))
    )
    lengths: dict[str, int] = {}
    if width is not None and stage:
        lengths = await unique_abbreviations(
            repo, {row[2].sha.decode(): width for row in rows}
        )
    printed_paths: set[bytes] = set()
    for path, number, entry in rows:
        name = decode_text(path)
        if unmerged and number == 0:
            continue
        if ignored and cached and name not in excluded:
            continue
        code = changes.get(name)
        hexid = entry.sha.decode()
        short = hexid[: lengths.get(hexid, len(hexid))]
        listed = TAG_SKIPPED if entry.skip_worktree else TAG_CACHED
        selections = (
            (cached or unmerged, TAG_UNMERGED if number else listed),
            (deleted and code == DELETED, TAG_REMOVED),
            (modified and code is not None, TAG_MODIFIED),
        )
        for wanted, letter in selections:
            if not wanted or (deduplicate and path in printed_paths):
                continue
            if fl.as_bool("v") and entry.flags & FLAG_VALID:
                letter = letter.lower()
            if not chosen(name):
                break
            printed_paths.add(path)
            label = label_of(name)
            if template is not None:
                text = render_format(
                    template,
                    {
                        "objectmode": f"{entry.mode:06o}",
                        "objecttype": "commit"
                        if entry.mode == GITLINK
                        else "blob",
                        "objectname": hexid,
                        "stage": str(number),
                        "path": label,
                    },
                    "ls-files",
                )
            else:
                metadata = (
                    f"{entry.mode:06o} {short} {number}\t" if stage else ""
                )
                tag = f"{letter} " if tags else ""
                text = f"{tag}{metadata}{label}"
            out.append(DiffLine(entry_path(location, path), text + end))
    io = IOResult(rows=Rows(out, printed))
    if fl.as_bool("error_unmatch"):
        told = "".join(
            f"error: {UnknownPathspecError(typed)}\n"
            for typed in unmet(patterns, seen)
        )
        if told:
            io.exit_code = 1
            io.stderr = encode_text(f"{told}Did you forget to 'git add'?\n")
    return None, io


async def ls_tree(
    client: BackendClient,
    paths: list[PathSpec],
    texts: list[str],
    ctx: Context,
) -> tuple[ByteSource | None, IOResult]:
    """List tree metadata without reading file contents.

    Args:
        client (BackendClient): git reaches no service.
        paths (list[PathSpec]): the path operands; git declares none.
        texts (list[str]): the tree-ish, then the paths to list.
        ctx (Context): the line's context.
    """
    fl = FlagView(ctx.flags)
    check_switches(ctx, texts)
    if not texts:
        raise UsageError("", verb_usage(ctx))
    repo, location = await opened(ctx, fl)
    assert ctx.vfs is not None
    name, *pathspecs = texts
    try:
        tree = await asyncio.to_thread(resolve_tree, repo, name)
    except UnresolvedRevisionError as exc:
        raise GitError(f"Not a valid object name {name}") from exc
    # Each row stands where the tree does, so the hides it is
    # filtered by are the ones at that place, not at the root.
    base = await asyncio.to_thread(place_named, repo, name, tree)
    full_tree = fl.as_bool("full_tree")
    start = location.worktree.virtual if full_tree else path_base(location)
    prefix = repo_relative(location, start, ".")
    patterns = tuple(
        # A path that climbs, or is the folder itself, names a directory.
        pattern.path + SLASH
        if pattern.path
        and not pattern.path.endswith(SLASH)
        and pattern.typed.rpartition(SLASH)[2] in ("", ".", "..")
        else pattern.path
        for pattern in plain_patterns(
            location, start, pathspecs, frozenset({TOP, LITERAL})
        )
    )
    if not patterns and prefix:
        patterns = (prefix + "/",)
    rows = await asyncio.to_thread(
        listed_tree,
        repo,
        tree,
        patterns,
        fl.as_bool("r"),
        fl.as_bool("t"),
        fl.as_bool("d"),
    )
    fully = await config_bool(ctx.vfs, location, b"core", b"quotepath", True)
    nul = fl.as_bool("z")
    names = fl.as_bool("name_only") or fl.as_bool("name_status")
    long = fl.as_bool("long")
    object_only = fl.as_bool("object_only")
    template = fl.as_str("format")
    if names and long:
        raise ConfigUsageError(
            "options '--name-only' and '-l' cannot be used together"
        )
    if names and object_only:
        raise ConfigUsageError(
            "options '--name-only' and '--object-only' cannot be used together"
        )
    if template is not None and (names or long or object_only):
        raise UsageError(
            "",
            "fatal: --format can't be combined with other format-altering "
            f"options\n\n{verb_usage(ctx)}",
        )
    full_name = full_tree or fl.as_bool("full_name")
    terminator = "\0" if nul else "\n"
    wanted_abbrev = fl.raw("abbrev")
    width = (
        None
        if wanted_abbrev is None
        else abbrev_width(wanted_abbrev, abbrev_for(repo))
    )
    lengths: dict[str, int] = (
        {}
        if width is None
        else await unique_abbreviations(repo, {row[2]: width for row in rows})
    )
    sizes = (
        await asyncio.to_thread(_blob_sizes, repo, rows)
        if long or (template is not None and "%(objectsize" in template)
        else {}
    )
    out: list[DiffLine] = []
    for path, mode, oid in rows:
        relative = path if full_name else relative_path(path, prefix)
        label = relative if nul else quote_path(relative, False, fully)
        kind = (
            "tree"
            if mode == TREE_MODE
            else "commit"
            if mode == GITLINK_MODE
            else "blob"
        )
        shown = oid[: lengths.get(oid, len(oid))]
        size = sizes.get(oid, "-")
        padded = size.rjust(LONG_SIZE_WIDTH)
        if template is not None:
            text = (
                render_format(
                    template,
                    {
                        "objectmode": mode,
                        "objecttype": kind,
                        "objectname": shown,
                        "objectsize": size,
                        "objectsize:padded": padded,
                        "path": label,
                    },
                    "ls-tree",
                )
                + terminator
            )
        elif object_only:
            text = shown + terminator
        elif long:
            text = f"{mode} {kind} {shown} {padded}\t{label}{terminator}"
        else:
            text = (
                ("" if names else f"{mode} {kind} {shown}\t")
                + label
                + terminator
            )
        out.append(
            DiffLine(location.worktree.join(posixpath.join(base, path)), text)
        )
    return None, IOResult(rows=Rows(out, printed))
