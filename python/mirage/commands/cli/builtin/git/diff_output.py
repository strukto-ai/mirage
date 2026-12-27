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

import stat
from collections.abc import Mapping, Sequence
from dataclasses import dataclass, field, replace

from dulwich.objects import Commit, ObjectID
from dulwich.objects import Tree as GitTree
from dulwich.repo import BaseRepo

from mirage.commands.cli.builtin.git.changes import (
    ignored_submodules,
    pair_renames,
    submodule_paths,
)
from mirage.commands.cli.builtin.git.combined import combined_lines
from mirage.commands.cli.builtin.git.constants import (
    GITLINK,
    IGNORE_ALL,
    IGNORE_UNTRACKED,
    RIGHT_MARK,
    TEMPLATE_KINDS,
    TERMINATED_KINDS,
    UNMERGED,
)
from mirage.commands.cli.builtin.git.errors import (
    DiffFilterError,
    GitError,
    UsageError,
)
from mirage.commands.cli.builtin.git.format import (
    CommitDisplay,
    Cut,
    Decorations,
    ReflogEntry,
    abbrev_width,
    abbreviated_ids,
    commit_header,
)
from mirage.commands.cli.builtin.git.objects import abbrev_for
from mirage.commands.cli.builtin.git.patch import (
    DEV_NULL,
    HUNK_CONTEXT,
    OID_HEX,
    blob_data,
    entry_id,
    file_patch,
    short_oid,
)
from mirage.commands.cli.builtin.git.pathspec import pathspec_selects
from mirage.commands.cli.builtin.git.pickaxe import Pickaxe, matches
from mirage.commands.cli.builtin.git.render import quote_path
from mirage.commands.cli.builtin.git.repo import (
    Abbreviator,
    config_bool,
    read_config,
)
from mirage.commands.cli.builtin.git.rows import (
    Delta,
    Side,
    deltas,
    shown_sides,
)
from mirage.commands.cli.builtin.git.seen import (
    decoded,
    readable,
    shown_entries,
)
from mirage.commands.cli.builtin.git.summary import (
    BINARY_SNIFF,
    STAT_WIDTH,
    FileStat,
    diffstat,
    stat_table,
)
from mirage.commands.cli.builtin.git.tree import Tree, TreeEntry, tree_entries
from mirage.commands.cli.builtin.git.types import PathPattern, RepoLocation
from mirage.commands.cli.builtin.git.util import maybe_bool, multivar
from mirage.commands.spec.constants import INT_VALUE
from mirage.commands.spec.flag_view import FlagView
from mirage.shell.bytes import decode_text, encode_text
from mirage.workspace.files import Files

RENAME_SCORE = 50
MAX_CONTEXT = 2**31 - 1
CHANGE_CLASSES = "ACDMRTUXB"
# What a combined diff's mode line starts with; ``log --graph`` prints
# that line with no graph in front of it.
COMBINED_MODE = "mode "


@dataclass(frozen=True, slots=True)
class DiffFlags:
    """One interpretation of Git diff options, shared by all tree readers."""

    name_only: bool = False
    name_status: bool = False
    stat: bool = False
    stat_width: int = STAT_WIDTH
    stat_name_width: int = 0
    stat_count: int = 0
    ignore: str = ""
    numstat: bool = False
    shortstat: bool = False
    summary: bool = False
    patch: bool = False
    no_patch: bool = False
    check: bool = False
    terminator: str = "\n"
    renames: int | None = None
    merge: str = "off"
    raw: bool = False
    abbrev: bool = False
    function_context: bool = False
    force_text: bool = False
    context: int = HUNK_CONTEXT
    quote_path_fully: bool = True
    pathspecs: tuple[PathPattern, ...] = ()
    pickaxe: Pickaxe | None = None
    diff_filter: tuple[frozenset[str], bool] | None = None
    prefixes: tuple[str, str] = ("a/", "b/")
    index_width: int | None = None
    raw_width: int | None = None
    work_tree: bool = False
    reversed_sides: bool = False
    relative: str = ""
    binary: bool = False
    submodules: str = IGNORE_UNTRACKED
    same_as_index: frozenset[bytes] = frozenset()
    unmerged: Mapping[
        bytes,
        tuple[
            TreeEntry | None,
            TreeEntry | None,
            TreeEntry | None,
        ],
    ] = field(default_factory=dict)


def diff_filter_of(spelled: str | None) -> tuple[frozenset[str], bool] | None:
    """A ``--diff-filter`` value as the classes it keeps.

    Capitals keep a class and small letters drop one, so only small
    letters start from every class. ``*`` keeps a whole comparison when
    any of its paths matches.

    Args:
        spelled (str | None): the option's value.

    Returns:
        tuple[frozenset[str], bool] | None: the classes and the ``*``.

    Raises:
        DiffFilterError: a letter with no class.
    """
    if not spelled:
        return None
    letters = [char for char in spelled if char != "*"]
    star = "*" in spelled
    chosen: set[str] = (
        set(CHANGE_CLASSES)
        if letters and all(char.islower() for char in letters)
        else set()
    )
    for char in letters:
        if char.upper() not in CHANGE_CLASSES:
            raise DiffFilterError(char, spelled)
        if char.isupper():
            chosen.add(char)
        else:
            chosen.discard(char.upper())
    return frozenset(chosen), star


def filtered(rows: list["Change"], flags: DiffFlags) -> list["Change"]:
    """The changes ``--diff-filter`` keeps.

    Args:
        rows (list[Change]): the paired deltas.
        flags (DiffFlags): the parsed invocation.
    """
    if flags.diff_filter is None:
        return rows
    chosen, star = flags.diff_filter
    kept = [row for row in rows if row.status in chosen]
    return (rows if kept else []) if star else kept


def _prefixes_of(
    fl: FlagView, config: dict[str, str | None]
) -> tuple[str, str]:
    """The two labels a patch's paths go under.

    Options apply in the order typed, on top of what config says.

    Args:
        fl (FlagView): parsed flags.
        config (dict[str, str | None]): ``diff.noprefix``,
            ``diff.srcprefix`` and ``diff.dstprefix``.
    """
    source, target = "a/", "b/"
    if config.get("noprefix") is not None and maybe_bool(
        encode_text(config["noprefix"] or "")
    ):
        source, target = "", ""
    source = config.get("srcprefix") or source
    target = config.get("dstprefix") or target
    for name, value in fl.occurrences(
        "no_prefix", "default_prefix", "src_prefix", "dst_prefix"
    ):
        if name == "no_prefix":
            source, target = "", ""
        elif name == "default_prefix":
            source, target = "a/", "b/"
        elif name == "src_prefix" and isinstance(value, str):
            source = value
        elif name == "dst_prefix" and isinstance(value, str):
            target = value
    return (target, source) if fl.as_bool("R") else (source, target)


async def prefix_config(
    vfs: Files, location: RepoLocation
) -> dict[str, str | None]:
    """The ``diff`` variables that choose a patch's prefixes.

    Args:
        vfs (Files): the session's files.
        location (RepoLocation): the discovered repository.
    """
    values: dict[str, str | None] = {}
    cfg = await read_config(vfs, location)
    for name in ("noprefix", "srcprefix", "dstprefix"):
        found = multivar(cfg, (b"diff",), encode_text(name))
        values[name] = decode_text(found[-1]) if found else None
    return values


def _relative_to(
    fl: FlagView, location: RepoLocation, configured: bool
) -> str:
    """What a path starts with to be shown, and is printed without.

    A bare ``--relative`` is the folder the line runs in. A value is taken
    as typed, so ``--relative=d`` shows ``d/a`` and ``dx/a`` alike
    (git 2.50.1).

    Args:
        fl (FlagView): parsed flags.
        location (RepoLocation): the discovered repository.
        configured (bool): what ``diff.relative`` says.
    """
    folder = location.prefix or ""
    relative = folder if configured else ""
    for name, value in fl.occurrences("relative", "no_relative"):
        if name == "no_relative":
            relative = ""
        else:
            relative = value if isinstance(value, str) else folder
    return relative


async def read_diff_flags(
    vfs: Files,
    location: RepoLocation,
    fl: FlagView,
    *,
    default_patch: bool = True,
    default_merge: str = "off",
    porcelain: bool = True,
) -> DiffFlags:
    """A line's diff options, on top of what the config says.

    Only the porcelain verbs read ``diff.renames``, ``diff.relative`` and
    the patch prefixes there (git 2.50.1).

    Args:
        vfs (Files): the session's files.
        location (RepoLocation): the discovered repository.
        fl (FlagView): parsed flags.
        default_patch (bool): whether no format option means a patch.
        default_merge (str): how a merge's diff is made.
        porcelain (bool): whether the verb is one for people.
    """
    return parse_diff_flags(
        fl,
        default_patch=default_patch,
        default_merge=default_merge,
        porcelain=porcelain,
        default_renames=porcelain and await renames_enabled(vfs, location),
        quote_path_fully=await config_bool(
            vfs, location, b"core", b"quotepath", True
        ),
        prefix_settings=await prefix_config(vfs, location)
        if porcelain
        else None,
        relative=_relative_to(
            fl,
            location,
            porcelain
            and await config_bool(vfs, location, b"diff", b"relative", False),
        ),
    )


def similarity(spelled: str) -> int:
    """A similarity option's value as a percentage.

    Args:
        spelled (str): ``50%``, or a fraction's digits as in ``-M5``.

    Raises:
        GitError: neither.
    """
    value = spelled.removesuffix("%")
    try:
        return (
            int(value)
            if spelled.endswith("%")
            else int(float("0." + value) * 100)
        )
    except ValueError as exc:
        raise GitError(f"invalid similarity index {spelled}") from exc


def parse_diff_flags(
    fl: FlagView,
    *,
    default_patch: bool = True,
    default_merge: str = "off",
    porcelain: bool = True,
    default_renames: bool = True,
    quote_path_fully: bool = True,
    prefix_settings: dict[str, str | None] | None = None,
    relative: str = "",
) -> DiffFlags:
    modes: set[str] = set()
    threshold = RENAME_SCORE if porcelain and default_renames else None
    for option, value in fl.occurrences(
        "name_only",
        "name_status",
        "check",
        "stat",
        "numstat",
        "shortstat",
        "summary",
        "raw",
        "patch",
        "no_patch",
        "unified",
        "find_renames",
        "no_renames",
        "patch_with_stat",
        "patch_with_raw",
        "stat_width",
        "binary",
    ):
        if value is False:
            continue
        if option == "no_renames":
            threshold = None
        elif option == "find_renames":
            threshold = (
                similarity(value)
                if isinstance(value, str) and value
                else RENAME_SCORE
            )
        elif option == "no_patch":
            modes = {option}
        elif option in ("name_only", "name_status", "check"):
            modes.add(option)
        else:
            modes.discard("no_patch")
            if option == "stat_width":
                modes.add("stat")
            elif option.startswith("patch_with_"):
                modes.update(("patch", option.removeprefix("patch_with_")))
            else:
                modes.add(
                    "patch" if option in ("unified", "binary") else option
                )
    if (
        len(
            modes.intersection(
                ("name_only", "name_status", "check", "no_patch")
            )
        )
        > 1
    ):
        raise GitError(
            "options '--name-only', '--name-status', '--check', and '-s' "
            "cannot be used together"
        )
    # The last option to name a format wins. Under --first-parent a merge is
    # compared with the one parent, whether or not -m asks for its diff.
    if porcelain and fl.as_bool("first_parent"):
        default_merge = "first-parent"
    merge = default_merge
    for option, value in fl.occurrences("diff_merges", "m", "c", "cc"):
        merge = value if isinstance(value, str) else option
    merge = {
        "none": "off",
        "1": "first-parent",
        "on": "separate",
        "m": "separate",
        "c": "combined",
        "cc": "dense-combined",
    }.get(merge, merge)
    if merge == "separate" and default_merge == "first-parent":
        merge = default_merge
    if merge not in (
        "off",
        "separate",
        "combined",
        "dense-combined",
        "first-parent",
    ):
        raise GitError(f"invalid value for '--diff-merges': '{merge}'")
    # A bare -U requests a patch and keeps any earlier explicit count.
    unified = fl.occurrences("unified")
    context = HUNK_CONTEXT
    for _, value in unified:
        if value is True:
            continue
        if value and not INT_VALUE.match(str(value)):
            raise UsageError("", "error: --unified expects a numerical value")
        # A context beyond the line limit covers the whole file. Clamp
        # before converting arbitrary runs of digits to a Python integer.
        context = int(
            max(-MAX_CONTEXT, min(MAX_CONTEXT, float(str(value or 0))))
        )
    if context < 0:
        raise GitError("negative context length")
    patch = "patch" in modes or (
        not modes
        and (
            default_patch
            or fl.as_bool("cc")
            or (porcelain and fl.as_bool("c"))
        )
    )
    abbreviations = fl.occurrences("abbrev", "no_abbrev")
    option, requested = abbreviations[-1] if abbreviations else ("", None)
    named = (
        abbrev_width(requested, OID_HEX)
        if isinstance(requested, str)
        else None
    )
    # Each --stat=<width>[,<name width>[,<count>]] sets the ones it spells.
    sizes = [0, 0, 0]
    for sizing, value in fl.occurrences("stat", "stat_width"):
        if not isinstance(value, str):
            continue
        parts = value.split(",") if sizing == "stat" else [value]
        if len(parts) > len(sizes) or any(
            part and not INT_VALUE.match(part) for part in parts
        ):
            raise UsageError(
                "",
                f"error: invalid --stat value: {value}"
                if sizing == "stat"
                else "error: stat-width expects a numerical value",
            )
        for at, part in enumerate(parts):
            sizes[at] = int(
                max(-MAX_CONTEXT, min(MAX_CONTEXT, float(part or 0)))
            )
    stat_width, stat_name_width, stat_count = sizes
    ignore = ""
    for flag, mode in (
        ("ignore_all_space", "all"),
        ("ignore_space_change", "change"),
        ("ignore_space_at_eol", "eol"),
        ("ignore_cr_at_eol", "cr"),
    ):
        if fl.as_bool(flag):
            ignore = mode
            break
    return DiffFlags(
        stat_width=STAT_WIDTH if stat_width in (-1, 0) else stat_width,
        stat_name_width=stat_name_width,
        stat_count=stat_count,
        ignore=ignore,
        diff_filter=diff_filter_of(fl.as_str("diff_filter")),
        prefixes=_prefixes_of(fl, prefix_settings or {}),
        index_width=OID_HEX if fl.as_bool("full_index") else named,
        raw_width=OID_HEX if option == "no_abbrev" else named,
        reversed_sides=fl.as_bool("R"),
        relative=relative,
        binary=fl.as_bool("binary"),
        submodules=ignored_submodules(fl, IGNORE_UNTRACKED),
        function_context=fl.as_bool("function_context"),
        force_text=fl.as_bool("text"),
        context=context,
        name_only="name_only" in modes,
        name_status="name_status" in modes,
        stat="stat" in modes,
        numstat="numstat" in modes,
        shortstat="shortstat" in modes,
        summary="summary" in modes,
        patch=patch,
        no_patch="no_patch" in modes,
        check="check" in modes,
        terminator="\0" if fl.as_bool("z") else "\n",
        renames=threshold,
        merge=merge,
        raw="raw" in modes or not porcelain and not modes and not patch,
        abbrev=porcelain or requested is True,
        quote_path_fully=quote_path_fully,
    )


@dataclass(frozen=True, slots=True)
class Change:
    """A paired tree delta; every output format consumes these same rows.

    Args:
        path (bytes): the path the change is listed by.
        old_path (bytes): the path it had, a rename's source.
        old (TreeEntry | None): the old (mode, id).
        new (TreeEntry | None): the new (mode, id).
        status (str): the change's letter.
        score (int): a rename's similarity.
        names (tuple[bytes, bytes] | None): the two files ``--no-index``
            compares, ``/dev/null`` for a side with none; None for a change
            to one path.
    """

    path: bytes
    old_path: bytes
    old: TreeEntry | None
    new: TreeEntry | None
    status: str
    score: int = 0
    names: tuple[bytes, bytes] | None = None


def compare(
    repo: BaseRepo,
    before: Tree,
    after: Tree,
    threshold: int | None,
) -> list[Change]:
    changed = sorted(
        p for p in set(before) | set(after) if before.get(p) != after.get(p)
    )
    names = {decode_text(p): p for p in changed}
    codes = {
        name: (
            "A"
            if p not in before
            else "D"
            if p not in after
            else "T"
            if stat.S_IFMT(before[p][0]) != stat.S_IFMT(after[p][0])
            else "M"
        )
        for name, p in names.items()
    }
    entries = {name: after.get(p, before.get(p)) for name, p in names.items()}
    pairs = (
        {p: (code, None, 0) for p, code in codes.items()}
        if threshold is None
        else pair_renames(
            repo.object_store,
            codes,
            {p: e[1] for p, e in entries.items() if e is not None},
            {
                p: stat.S_IFMT(e[0])
                for p, e in entries.items()
                if e is not None
            },
            threshold,
        )
    )
    rows = []
    for path, (status, origin, score) in sorted(
        pairs.items(), key=lambda item: names[item[0]]
    ):
        name, old_path = names[path], names[origin or path]
        old, new = before.get(old_path), after.get(name)
        rows.append(Change(name, old_path, old, new, status, score))
    return rows


def rename_name(old: str, new: str, fully: bool = True) -> str:
    """How a rename names its paths in a diffstat, as git prints it.

    When either side needs quoting the two quoted paths stand whole;
    otherwise the shared leading and trailing directories fold into
    ``pre/{old => new}/post``.

    Args:
        old (str): the source path, surrogate-escaped.
        new (str): the destination path, surrogate-escaped.
        fully (bool): ``core.quotePath``.
    """
    quoted_old = quote_path(old, False, fully)
    quoted_new = quote_path(new, False, fully)
    if quoted_old != old or quoted_new != new:
        return f"{quoted_old} => {quoted_new}"
    a, b = old.split("/"), new.split("/")
    prefix = []
    while len(a) > 1 and len(b) > 1 and a[0] == b[0]:
        prefix.append(a.pop(0))
        b.pop(0)
    suffix: list[str] = []
    while len(a) > 1 and len(b) > 1 and a[-1] == b[-1]:
        suffix.insert(0, a.pop())
        b.pop()
    middle = "/".join(a) + " => " + "/".join(b)
    return (
        "/".join([*prefix, "{" + middle + "}", *suffix])
        if prefix or suffix
        else middle
    )


def shown_path(path: bytes, relative: str) -> str:
    """A path as a diff names it, without what ``--relative`` takes off.

    Args:
        path (bytes): repository-relative path.
        relative (str): what the path starts with.
    """
    name = decode_text(path)
    return name.removeprefix(relative).removeprefix("/") if relative else name


def _raw_sides(
    row: Change, flags: DiffFlags, hashed: bool
) -> tuple[TreeEntry | None, TreeEntry | None]:
    """The sides whose ids a raw row prints. A file read where it stands
    has none git knows of, unless looking for renames hashed it.

    Args:
        row (Change): the paired delta.
        flags (DiffFlags): the parsed invocation.
        hashed (bool): whether a rename was looked for.
    """
    if row.names is not None and row.status != "R":
        return None, None
    known = (
        not flags.work_tree
        or row.path in flags.same_as_index
        or (hashed and row.status in ("A", "D", "R"))
    )
    old = row.old if known or not flags.reversed_sides else None
    new = row.new if known or flags.reversed_sides else None
    return old, None if row.status == UNMERGED else new


def with_unmerged(rows: list[Change], flags: DiffFlags) -> list[Change]:
    """The rows with a ``U`` row before each conflicted path's own.

    Args:
        rows (list[Change]): the paired deltas.
        flags (DiffFlags): carrying the conflicted paths.
    """
    if not flags.unmerged:
        return rows
    marks = [
        Change(path, path, None, ends[2], UNMERGED)
        for path, ends in flags.unmerged.items()
        if decode_text(path).startswith(flags.relative)
    ]
    return sorted(
        [*marks, *rows], key=lambda row: (row.path, row.status != UNMERGED)
    )


def _unmerged_patch(
    repo: BaseRepo, ids: Abbreviator, path: bytes, flags: DiffFlags
) -> bytes:
    """A conflicted path's dense combined diff against the working tree.

    Args:
        repo (BaseRepo): repository to read blobs from.
        ids (Abbreviator): the command's abbreviations, shared by
            everything it prints.
        path (bytes): the conflicted path.
        flags (DiffFlags): carrying the path's stages.
    """
    ours, theirs, work = flags.unmerged[path]
    maps = [
        {path: Change(path, path, ours, work, "M")},
        {path: Change(path, path, theirs, work, "M")},
    ]
    return combined_patch(
        repo,
        ids,
        maps,
        {path},
        True,
        flags.quote_path_fully,
        flags.context,
        flags.prefixes,
        flags.index_width,
        True,
        flags.ignore,
    )


def render_changes(
    repo: BaseRepo, ids: Abbreviator, rows: list[Change], flags: DiffFlags
) -> bytes:
    """Every requested format for one two-tree comparison, in git's order.

    ``--name-only`` and ``--name-status`` stand alone; otherwise raw
    rows come first, then numstat, stat and summary, then a blank line
    and the patch. ``--relative`` shortens every name but those of the
    summary, of a conflicted path's diffstat row and of its combined
    diff (git 2.50.1).

    Args:
        repo (BaseRepo): repository to read blobs from.
        ids (Abbreviator): the command's abbreviations, shared by
            everything it prints.
        rows (list[Change]): the paired tree deltas.
        flags (DiffFlags): the parsed invocation.
    """
    letters = {row.status for row in rows}
    hashed = flags.renames is not None and (
        "R" in letters or {"A", "D"} <= letters
    )
    rows = filtered(with_unmerged(rows, flags), flags)
    if flags.no_patch:
        return b""
    width = (
        flags.raw_width
        if flags.raw_width is not None
        else abbrev_for(repo)
        if flags.abbrev
        else OID_HEX
    )
    fully = flags.quote_path_fully
    lines: list[str] = []
    stats: list[FileStat] = []
    numbers: list[str] = []
    summaries: list[str] = []
    patches: list[bytes] = []
    combined: set[bytes] = set()
    ids.learn_blocking(
        entry_id(side)
        for row in (
            rows
            if flags.raw
            and width < OID_HEX
            and not (flags.name_only or flags.name_status)
            else []
        )
        for side in (row.old, row.new)
    )
    for row in rows:
        name = shown_path(row.path, flags.relative)
        origin = shown_path(row.old_path, flags.relative)
        shown = quote_path(name, False, fully)
        status = f"R{row.score:03d}" if row.status == "R" else row.status
        nul = flags.terminator == "\0"
        field = "\0" if nul else "\t"
        paths = name if nul else shown
        if row.status == "R":
            paths = (
                (origin if nul else quote_path(origin, False, fully))
                + field
                + paths
            )
        ends = row.names or (row.old_path, row.path)
        first, second = (shown_path(end, flags.relative) for end in ends)
        if flags.name_only:
            lines.append(second if nul else quote_path(second, False, fully))
            continue
        if flags.name_status:
            lines.append(status + field + paths)
            continue
        if flags.raw:
            old, new = _raw_sides(row, flags, hashed)
            lines.append(
                f":{_mode(row.old):06o} {_mode(row.new):06o} "
                f"{short_oid(old, width, ids.cut)} "
                f"{short_oid(new, width, ids.cut)} "
                f"{status}{field}{paths}"
            )
        paired = row.names is not None or row.status == "R"
        display = rename_name(first, second, fully) if paired else shown
        if flags.stat or flags.numstat or flags.shortstat:
            stats.append(
                FileStat(
                    quote_path(decode_text(row.path), False, fully),
                    0,
                    0,
                    False,
                    0,
                    0,
                    True,
                )
                if row.status == UNMERGED
                else _row_stat(repo, row, display, flags.ignore)
            )
            if flags.ignore and _unchanged(row, stats[-1]):
                stats.pop()
                continue
        if flags.numstat:
            counts = (
                "-\t-"
                if stats[-1].binary
                else f"{stats[-1].insertions}\t{stats[-1].deletions}"
            )
            path = display
            if nul:
                path = f"\0{first}\0{second}" if paired else name
            numbers.append(f"{counts}\t{path}")
        if flags.summary:
            summaries.extend(_summary_lines(row, fully))
        if not flags.patch:
            continue
        stages = flags.unmerged.get(row.path)
        if stages and stages[0] and stages[1]:
            if row.path not in combined:
                combined.add(row.path)
                patches.append(_unmerged_patch(repo, ids, row.path, flags))
        elif row.status == UNMERGED:
            patches.append(encode_text(f"* Unmerged path {name}\n"))
        else:
            patches.append(
                file_patch(
                    repo,
                    ids,
                    second if row.new else first,
                    first if row.old else second,
                    row.old,
                    row.new,
                    row.score if row.status == "R" else None,
                    flags.index_width
                    if flags.index_width is not None
                    else abbrev_for(repo),
                    fully,
                    flags.context,
                    flags.function_context,
                    flags.force_text,
                    flags.prefixes,
                    flags.ignore,
                    flags.binary,
                )
            )
    output = encode_text(
        "".join(line + flags.terminator for line in lines + numbers)
    )
    if not (flags.name_only or flags.name_status):
        table = stat_table(
            stats, flags.stat_width, flags.stat_name_width, flags.stat_count
        )
        text = [
            *(table if flags.stat else ()),
            *(table[-1:] if flags.shortstat else ()),
            *summaries,
        ]
        output += encode_text("".join(line + "\n" for line in text))
    body = b"".join(patches)
    return (
        output + (flags.terminator.encode() if output and body else b"") + body
    )


def commit_summary(
    repo: BaseRepo,
    before: Tree,
    after: Tree,
    fully: bool = True,
) -> bytes:
    """The counts and summary lines ``git commit`` prints under its title.

    ``--shortstat --summary`` of the change, with renames found at git's
    default score whatever ``diff.renames`` says, which is how git's
    commit summary reads (pinned against git 2.50).

    Args:
        repo (BaseRepo): repository to read blobs from.
        before (dict): the parent tree, path to (mode, blob id).
        after (dict): the new tree, path to (mode, blob id).
        fully (bool): ``core.quotePath``.
    """
    return render_changes(
        repo,
        Abbreviator(repo),
        compare(repo, before, after, RENAME_SCORE),
        DiffFlags(shortstat=True, summary=True, quote_path_fully=fully),
    )


def _mode(entry: TreeEntry | None) -> int:
    """An entry's mode, zero for the side that does not exist.

    Args:
        entry (TreeEntry | None): the (mode, id) pair or None.
    """
    return entry[0] if entry else 0


def _unchanged(row: Change, stat: FileStat) -> bool:
    return (
        row.status == "M"
        and _mode(row.old) != GITLINK
        and _mode(row.old) == _mode(row.new)
        and not (stat.binary or stat.insertions or stat.deletions)
    )


def differs(
    repo: BaseRepo, rows: list[Change], flags: DiffFlags, quiet: bool
) -> bool:
    raw_only = flags.raw and not (
        flags.stat or flags.numstat or flags.shortstat
    )
    if not flags.ignore or (
        not quiet
        and (flags.name_only or flags.name_status or flags.check or raw_only)
    ):
        return bool(rows)
    return any(
        row.status != "M"
        or not _unchanged(row, _row_stat(repo, row, "", flags.ignore))
        for row in rows
    )


def _row_stat(
    repo: BaseRepo, row: Change, display: str, ignore: str = ""
) -> FileStat:
    """The diffstat row for one change, named the way git prints it.

    Args:
        repo (BaseRepo): repository to read blobs from.
        row (Change): the paired delta.
        display (str): the quoted or rename-folded name.
        ignore (str): whitespace comparison mode.
    """
    before = {row.path: row.old} if row.old else {}
    after = {row.path: row.new} if row.new else {}
    # Counting lines reads both sides, as a patch does.
    for side in (row.old, row.new):
        if side is not None:
            readable(repo, side[1])
    counted = diffstat(repo.object_store, before, after, ignore)
    if counted:
        return replace(counted[0], path=display)
    fresh = diffstat(repo.object_store, {}, after)[0]
    return replace(fresh, path=display, insertions=0, deletions=0, new_size=0)


def _summary_lines(row: Change, fully: bool) -> list[str]:
    """The ``--summary`` lines for one change, as git prints them.

    Args:
        row (Change): the paired delta.
        fully (bool): ``core.quotePath``.
    """
    old, new = row.old, row.new
    name = decode_text(row.path)
    shown = quote_path(name, False, fully)
    if row.status == "R":
        display = rename_name(decode_text(row.old_path), name, fully)
        lines = [f" rename {display} ({row.score}%)"]
        if old and new and old[0] != new[0]:
            lines.append(f" mode change {old[0]:06o} => {new[0]:06o}")
        return lines
    if old is None and new:
        return [f" create mode {new[0]:06o} {shown}"]
    if new is None and old:
        return [f" delete mode {old[0]:06o} {shown}"]
    if old and new and old[0] != new[0]:
        return [f" mode change {old[0]:06o} => {new[0]:06o} {shown}"]
    return []


def entries(
    repo: BaseRepo,
    tree: bytes | None,
    recursive: bool,
    pathspecs: tuple[PathPattern, ...] = (),
) -> Tree:
    """A tree's entries a diff compares, limited to a pathspec.

    Args:
        repo (BaseRepo): repository to read.
        tree (bytes | None): the tree id, None for the empty tree.
        recursive (bool): whether to descend into subtrees.
        pathspecs (tuple[PathPattern, ...]): the pathspecs, all paths
            when empty.
    """
    if recursive or tree is None:
        found = tree_entries(repo, tree)
    else:
        obj = repo.object_store[ObjectID(tree)]
        assert isinstance(obj, GitTree)
        found = {e.path: (e.mode, e.sha) for e in decoded(obj).iteritems()}
    # A commit's tree stands at the root; what the session cannot see
    # there is no side of any change, so no patch, count or match.
    return limited(shown_entries(repo, found), pathspecs)


def changed_entries(
    repo: BaseRepo,
    before: bytes | None,
    after: bytes | None,
    pathspecs: tuple[PathPattern, ...] = (),
) -> Side:
    """The entries two trees disagree about, a dict for each side,
    limited to a pathspec.

    The trees are walked side by side and a subtree both name by the
    same id is skipped, as git's tree diff skips it, so a commit that
    touches one file reads the trees on that file's path, not every tree
    it holds. What both sides hold alike is no change, so leaving it out
    changes no comparison (``deltas`` drops it too). Synchronous, for a
    worker thread: it reads trees.

    Args:
        repo (BaseRepo): repository to read.
        before (bytes | None): the old tree id, None for the empty tree.
        after (bytes | None): the new tree id, None for the empty tree.
        pathspecs (tuple[PathPattern, ...]): the pathspecs, all paths
            when empty.
    """
    old: Tree = {}
    fresh: Tree = {}

    def items(tree: bytes | None) -> Tree:
        if tree is None:
            return {}
        obj = repo.object_store[ObjectID(tree)]
        assert isinstance(obj, GitTree)
        return {e.path: (e.mode, e.sha) for e in decoded(obj).iteritems()}

    def walk(left: bytes | None, right: bytes | None, prefix: bytes) -> None:
        a, b = items(left), items(right)
        for name in {**a, **b}:
            x, y = a.get(name), b.get(name)
            if x == y:
                continue
            path = prefix + b"/" + name if prefix else name
            x_tree = x is not None and stat.S_ISDIR(x[0])
            y_tree = y is not None and stat.S_ISDIR(y[0])
            if x_tree or y_tree:
                walk(
                    x[1] if x is not None and x_tree else None,
                    y[1] if y is not None and y_tree else None,
                    path,
                )
            if x is not None and not x_tree:
                old[path] = x
            if y is not None and not y_tree:
                fresh[path] = y

    walk(before, after, b"")
    return (
        limited(shown_entries(repo, old), pathspecs),
        limited(shown_entries(repo, fresh), pathspecs),
    )


def limited(found: Tree, pathspecs: tuple[PathPattern, ...]) -> Tree:
    """The entries a pathspec names, all of them for none.

    Applied before pairing, so a rename is found only where both paths
    match (pinned against git 2.54).

    Args:
        found (Tree): path to (mode, id).
        pathspecs (tuple[PathPattern, ...]): the pathspecs.
    """
    if not pathspecs:
        return found
    return {
        path: entry
        for path, entry in found.items()
        if pathspec_selects(
            decode_text(path),
            pathspecs,
            stat.S_ISDIR(entry[0]),
        )
    }


def narrowed(sides: Side, flags: DiffFlags) -> Side:
    """Two sides without what ``--relative`` and ``--ignore-submodules``
    leave out.

    Applied before pairing, so a file moved across the ``--relative``
    folder's edge is added or deleted, not renamed (git 2.50.1).

    Args:
        sides (Side): the old side and the new.
        flags (DiffFlags): the parsed invocation.
    """
    before, after = sides
    if flags.relative:
        before, after = (
            {
                path: entry
                for path, entry in side.items()
                if decode_text(path).startswith(flags.relative)
            }
            for side in (before, after)
        )
    if flags.submodules == IGNORE_ALL:
        gone = submodule_paths(before, after)
        before, after = (
            {path: entry for path, entry in side.items() if path not in gone}
            for side in (before, after)
        )
    return before, after


def picked(
    repo: BaseRepo, rows: list[Change], pickaxe: Pickaxe | None
) -> list[Change]:
    """The pairs of one comparison a pickaxe keeps: the ones it matches,
    or every pair under ``--pickaxe-all`` once one matches, and none
    when none does.

    The search runs on the pairs as renames left them, so a rename that
    keeps the count matches nothing however many times the string
    occurs (git 2.47.3).

    Args:
        repo (BaseRepo): repository holding the blobs.
        rows (list[Change]): one comparison's pairs.
        pickaxe (Pickaxe | None): the search, None for none.
    """
    if pickaxe is None:
        return rows
    kept = [row for row in rows if matches(repo, pickaxe, row.old, row.new)]
    return rows if kept and pickaxe.every else kept


def _rows_of(
    repo: BaseRepo,
    before: Tree,
    after: Tree,
    flags: DiffFlags,
) -> list[Change]:
    """The pairs one comparison's diff block shows, the pickaxe applied.

    Args:
        repo (BaseRepo): repository to read.
        before (dict): the old side, path to (mode, id).
        after (dict): the new side.
        flags (DiffFlags): the diff flags.
    """
    if flags.reversed_sides:
        before, after = after, before
    return picked(
        repo, compare(repo, before, after, flags.renames), flags.pickaxe
    )


def commit_sides(
    repo: BaseRepo,
    commit: Commit,
    flags: DiffFlags,
    recursive: bool = True,
    root: bool = True,
) -> list[Side]:
    """The comparisons a commit's diff makes, one per parent the merge
    mode compares, each limited to the pathspec.

    A root commit compares with the empty tree when ``root`` says so,
    and a merge under ``--diff-merges=off`` makes none. Synchronous, for
    a worker thread: it reads trees.

    Args:
        repo (BaseRepo): repository to read.
        commit (Commit): the commit to diff.
        flags (DiffFlags): the diff flags.
        recursive (bool): whether to descend into subtrees.
        root (bool): whether a root commit diffs against the empty tree.
    """
    parents = [repo.object_store[p] for p in commit.parents]
    assert all(isinstance(p, Commit) for p in parents)
    trees = [p.tree for p in parents if isinstance(p, Commit)]
    if not trees and not root:
        return []
    if len(trees) == 1 or flags.merge == "first-parent":
        trees = trees[:1]
    elif len(trees) > 1 and flags.merge == "off":
        return []
    if recursive:
        sides = [
            changed_entries(repo, tree, commit.tree, flags.pathspecs)
            for tree in trees or [None]
        ]
    else:
        after = entries(repo, commit.tree, recursive, flags.pathspecs)
        sides = [
            (entries(repo, tree, recursive, flags.pathspecs), after)
            for tree in trees or [None]
        ]
    return [narrowed(side, flags) for side in sides]


def shows(repo: BaseRepo, commit: Commit, flags: DiffFlags) -> bool:
    """Whether a log the pickaxe or ``--diff-filter`` narrows prints a commit.

    A commit with one parent or none is printed when the pickaxe keeps a
    pair of its diff. A merge follows the merge diff: never by default,
    when its first parent's diff keeps one under first-parent, when any
    parent's does under ``-m``, and always under ``-c`` and ``--cc``,
    whatever the pickaxe says (git 2.47.3).

    Args:
        repo (BaseRepo): repository to read.
        commit (Commit): the commit.
        flags (DiffFlags): the diff flags, carrying the pickaxe.
    """
    if (flags.pickaxe is None and flags.diff_filter is None) or is_combined(
        commit, flags
    ):
        return True
    return any(
        filtered(_rows_of(repo, before, after, flags), flags)
        for before, after in commit_sides(repo, commit, flags)
    )


def commit_deltas(
    repo: BaseRepo,
    location: RepoLocation,
    commits: list[Commit],
    flags: DiffFlags,
    recursive: bool = True,
    root: bool = True,
) -> tuple[list[Delta], dict[bytes, range]]:
    """Every commit's comparisons as rows, and which comparisons are
    whose.

    Made one commit at a time, so only the changed paths of a long log
    are held. Synchronous, for a worker thread: it reads trees.

    Args:
        repo (BaseRepo): repository to read.
        location (RepoLocation): the discovered repository.
        commits (list[Commit]): the commits whose diffs print.
        flags (DiffFlags): the diff flags.
        recursive (bool): whether to descend into subtrees.
        root (bool): whether a root commit diffs against the empty tree.
    """
    rows: list[Delta] = []
    spans: dict[bytes, range] = {}
    count = 0
    for commit in commits:
        if commit.id in spans:
            continue
        sides = commit_sides(repo, commit, flags, recursive, root)
        rows.extend(deltas(location, sides, count))
        spans[commit.id] = range(count, count + len(sides))
        count += len(sides)
    return rows, spans


def commit_shown(
    shown: list[Delta], spans: dict[bytes, range]
) -> dict[bytes, list[Side]]:
    """Each commit's comparisons, holding only the rows the session sees.

    Args:
        shown (list[Delta]): the rows the command boundary kept.
        spans (dict[bytes, range]): which comparisons are whose.
    """
    sides = shown_sides(shown, sum(len(span) for span in spans.values()))
    return {
        commit: sides[span.start : span.stop] for commit, span in spans.items()
    }


def commit_output(
    repo: BaseRepo,
    ids: Abbreviator,
    commit: Commit,
    flags: DiffFlags,
    sides: list[Side],
) -> list[bytes | None]:
    return commit_result(repo, ids, commit, flags, sides)[0]


def commit_result(
    repo: BaseRepo,
    ids: Abbreviator,
    commit: Commit,
    flags: DiffFlags,
    sides: list[Side],
    report: bool = False,
    quiet: bool = False,
) -> tuple[list[bytes | None], bool]:
    """A commit's diff blocks, one per comparison ``commit_sides`` made.

    A skipped comparison has no header. An ignored whitespace change
    still prints the commit id, even when the exit status is zero.
    A combined merge diff leaves the status zero even with changes.

    Args:
        repo (BaseRepo): repository to read.
        ids (Abbreviator): the command's abbreviations, shared by
            everything it prints.
        commit (Commit): the commit to diff.
        flags (DiffFlags): the diff flags.
        sides (list[Side]): its comparisons, as the session sees them.
        report (bool): compute the exit status for diff-tree.
        quiet (bool): compare content without rendering a patch.
    """
    if not sides or not is_combined(commit, flags):
        bodies: list[bytes | None] = []
        changed = False
        for before, after in sides:
            rows = _rows_of(repo, before, after, flags)
            kept = filtered(rows, flags)
            if not kept:
                bodies.append(None)
                continue
            bodies.append(
                b"" if quiet else render_changes(repo, ids, rows, flags)
            )
            if report and not changed:
                changed = differs(repo, kept, flags, quiet)
        return bodies, changed
    if quiet or flags.no_patch:
        return ([b""] if report else []), False
    comparisons = [
        _rows_of(repo, before, after, flags) for before, after in sides
    ]
    common = set.intersection(
        *({row.path for row in rows} for rows in comparisons)
    )
    maps = [{row.path: row for row in rows} for rows in comparisons]
    common = _combined_paths(maps, common, flags)
    width = flags.raw_width or (abbrev_for(repo) if flags.abbrev else OID_HEX)
    names = flags.name_only or flags.name_status
    stat = (
        render_changes(
            repo,
            ids,
            comparisons[0],
            replace(flags, patch=False, raw=False),
        )
        if (
            not names
            and any(
                (flags.stat, flags.numstat, flags.shortstat, flags.summary)
            )
        )
        else b""
    )
    ids.learn_blocking(
        entry_id(end)
        for path in (
            common if flags.raw and not names and width < OID_HEX else []
        )
        for end in (*(m[path].old for m in maps), maps[0][path].new)
    )
    lines = []
    for path in sorted(common) if names or flags.raw else []:
        status = "".join(m[path].status for m in maps)
        name = decode_text(path)
        shown = (
            name
            if flags.terminator == "\0"
            else quote_path(name, False, flags.quote_path_fully)
        )
        field = "\0" if flags.terminator == "\0" else "\t"
        if flags.name_only:
            lines.append(shown)
        elif flags.name_status:
            lines.append(status + field + shown)
        else:
            ends = [*(m[path].old for m in maps), maps[0][path].new]
            lines.append(
                ":" * len(maps)
                + " ".join(f"{_mode(e):06o}" for e in ends)
                + " "
                + " ".join(short_oid(e, width, ids.cut) for e in ends)
                + f" {status}{field}{shown}"
            )
    head = stat + encode_text(
        "".join(line + flags.terminator for line in lines)
    )
    patch = (
        combined_patch(
            repo,
            ids,
            maps,
            common,
            flags.merge == "dense-combined",
            flags.quote_path_fully,
            flags.context,
            flags.prefixes,
            flags.index_width,
            ignore=flags.ignore,
        )
        if flags.patch and not names
        else b""
    )
    body = (
        head + (flags.terminator.encode() if head and patch else b"") + patch
    )
    return [body], False


def _combined_paths(
    maps: list[dict[bytes, Change]], paths: set[bytes], flags: DiffFlags
) -> set[bytes]:
    """The paths ``--diff-filter`` keeps in a combined diff.

    A path stays only when its status against every parent is one the
    filter keeps; with ``*`` one kept status anywhere keeps them all.

    Args:
        maps (list[dict[bytes, Change]]): per parent, its rows by path.
        paths (set[bytes]): the paths changed against every parent.
        flags (DiffFlags): the parsed invocation.
    """
    if flags.diff_filter is None:
        return paths
    chosen, star = flags.diff_filter
    if star:
        met = any(m[path].status in chosen for path in paths for m in maps)
        return paths if met else set()
    return {
        path for path in paths if all(m[path].status in chosen for m in maps)
    }


def combined_patch(
    repo: BaseRepo,
    ids: Abbreviator,
    maps: list[dict[bytes, Change]],
    paths: set[bytes],
    dense: bool,
    fully: bool = True,
    context: int = HUNK_CONTEXT,
    prefixes: tuple[str, str] = ("a/", "b/"),
    index_width: int | None = None,
    work_tree: bool = False,
    ignore: str = "",
) -> bytes:
    """Render ``-c``/``--cc`` for the paths that differ from every parent.

    A path with no hunk left and no mode change prints nothing at all,
    and the headers are the ones git prints for it. Binary combined
    patches stay binary under ``--text``, as in Git 2.50.1.

    Args:
        repo (BaseRepo): repository to read blobs from.
        ids (Abbreviator): the command's abbreviations, shared by
            everything it prints.
        maps (list[dict[bytes, Change]]): per parent, its rows by path.
        paths (set[bytes]): the paths changed against every parent.
        dense (bool): ``--cc`` rather than ``-c``.
        fully (bool): ``core.quotePath``.
        context (int): the requested number of context lines.
        prefixes (tuple[str, str]): what precedes the old and new names.
        index_width (int | None): the digits of each id, None for the
            repository's abbreviation.
        work_tree (bool): whether the new side is the working tree, whose
            id git shows as zeros.
        ignore (str): whitespace comparison mode.
    """
    out = []
    for path in sorted(paths):
        changes = [m[path] for m in maps]
        new = changes[0].new
        old = [row.old for row in changes]
        new_data = blob_data(repo, new)
        old_data = [blob_data(repo, entry) for entry in old]
        binary = any(
            b"\0" in data[:BINARY_SNIFF] for data in [*old_data, new_data]
        )
        body = (
            []
            if binary
            else combined_lines(
                [text_lines(data) for data in old_data],
                text_lines(new_data),
                dense,
                context,
                ignore,
            )
        )
        mode = new[0] if new else 0
        moved = any((entry[0] if entry else 0) != mode for entry in old)
        if not (binary or body or moved or work_tree):
            continue
        deleted = new is None
        created = not deleted and all(row.status == "A" for row in changes)
        name = decode_text(path)
        width = abbrev_for(repo) if index_width is None else index_width
        out.append(
            f"diff --{'cc' if dense else 'combined'} "
            f"{quote_path(name, False, fully)}\n"
        )
        shown = None if work_tree else new
        ids.learn_blocking(
            [entry_id(entry) for entry in (*old, shown)]
            if width < OID_HEX
            else []
        )
        out.append(
            "index "
            + ",".join(short_oid(entry, width, ids.cut) for entry in old)
            + ".."
            + short_oid(shown, width, ids.cut)
            + "\n"
        )
        if moved and created:
            out.append(f"new file mode {mode:06o}\n")
        elif moved:
            out.append(
                ("deleted file mode " if deleted else COMBINED_MODE)
                + ",".join(f"{entry[0] if entry else 0:06o}" for entry in old)
                + ("" if deleted else f"..{mode:06o}")
                + "\n"
            )
        if binary:
            out.append("Binary files differ\n")
            continue
        out.append(
            "--- "
            + (
                DEV_NULL
                if created
                else quote_path(f"{prefixes[0]}{name}", False, fully)
            )
            + "\n"
        )
        out.append(
            "+++ "
            + (
                DEV_NULL
                if deleted
                else quote_path(f"{prefixes[1]}{name}", False, fully)
            )
            + "\n"
        )
        out.extend(body)
    return encode_text("".join(out))


def text_lines(data: bytes) -> list[str]:
    """Split a blob at each newline only, the way git does, keeping them.

    Args:
        data (bytes): the blob's bytes.
    """
    *whole, rest = decode_text(data).split("\n")
    return [line + "\n" for line in whole] + ([rest] if rest else [])


async def renames_enabled(vfs: Files, location: RepoLocation) -> bool:
    cfg = await read_config(vfs, location)
    try:
        value = cfg.get((b"diff",), b"renames")
    except KeyError:
        return True
    return value.lower() not in (b"false", b"no", b"off", b"0", b"")


def is_combined(commit: Commit, flags: DiffFlags) -> bool:
    """Whether a commit's diff is a combined one (``-c``, ``--cc``),
    which only a merge gets.

    Args:
        commit (Commit): the commit whose diff follows.
        flags (DiffFlags): the diff flags.
    """
    return len(commit.parents) > 1 and flags.merge in (
        "combined",
        "dense-combined",
    )


def separator_line(commit: Commit, kind: str, flags: DiffFlags) -> str:
    """The separator between a commit's text and its diff, terminator included.

    ``---`` when both a diffstat and a patch follow, otherwise an empty
    line, and none under oneline. A combined diff (``-c``, ``--cc``)
    always gets the empty line, oneline included. Pinned against git
    2.50.1.

    Args:
        commit (Commit): the commit whose diff follows.
        kind (str): the pretty format's kind.
        flags (DiffFlags): the diff flags.
    """
    if is_combined(commit, flags):
        return flags.terminator
    if kind == "oneline":
        return ""
    return "---\n" if flags.stat and flags.patch else "\n"


def join_output(
    commit: Commit,
    header: bytes,
    bodies: list[bytes | None],
    kind: str,
    width: int,
    cut: Cut,
    flags: DiffFlags,
    empty_summary: bool = False,
) -> bytes:
    if not bodies:
        return header
    line = encode_text(separator_line(commit, kind, flags))
    blocks = []
    for index, body in enumerate(bodies):
        if body is None:
            continue
        head = header
        if len(bodies) > 1 and kind not in TEMPLATE_KINDS:
            shown = cut(commit.id, width)
            parent = cut(commit.parents[index], width)
            head = head.replace(
                encode_text(shown), encode_text(f"{shown} (from {parent})"), 1
            )
        gap = line if head and (body or is_combined(commit, flags)) else b""
        if not body and head and not gap and empty_summary:
            gap = b"\n"
        blocks.append(head + gap + body)
    separator = (
        flags.terminator.encode()
        if kind not in TEMPLATE_KINDS + TERMINATED_KINDS
        else b""
    )
    return separator.join(blocks) or header


def commit_entry(
    repo: BaseRepo,
    ids: Abbreviator,
    commit: Commit,
    display: CommitDisplay,
    diff: DiffFlags,
    sides: list[Side],
    decor: Decorations | None,
    empty_summary: bool = False,
    parents: Sequence[bytes] | None = None,
    mark: str = RIGHT_MARK,
    entry: ReflogEntry | None = None,
) -> bytes:
    """A commit's log entry and its diff against its parents, as ``log``
    and ``show`` print it.

    A commit that changes nothing the pathspec names prints nothing at
    all. Synchronous, for a worker thread: the diff reads objects.

    Args:
        repo (BaseRepo): repository to read.
        ids (Abbreviator): the command's abbreviations, shared by
            everything it prints.
        commit (Commit): the commit to show.
        display (CommitDisplay): the invocation's presentation flags.
        diff (DiffFlags): the diff options.
        sides (list[Side]): its comparisons, as the session sees them.
        decor (Decorations | None): ref labels when the format asked.
        empty_summary (bool): put a blank line under a header whose
            diff is empty, as ``show`` does for a summary or a combined
            diff.
        parents (Sequence[bytes] | None): the parents the header
            prints, the commit's own when None.
        mark (str): what the header's %m prints.
        entry (ReflogEntry | None): the ref's move that named the commit.
    """
    width = diff.raw_width or abbrev_for(repo)
    merged = display.abbrev_commit and len(commit.parents) > 1
    ids.learn_blocking(
        [
            *abbreviated_ids(
                commit, display.pretty, display.abbrev_commit, parents
            ),
            *(commit.parents if merged else []),
        ]
        if width < OID_HEX
        else []
    )
    header = commit_header(
        commit,
        display,
        width,
        ids.cut,
        decor,
        parents,
        diff.terminator,
        mark,
        entry,
    )
    return join_output(
        commit,
        header,
        commit_output(repo, ids, commit, diff, sides),
        display.pretty.kind,
        width if display.abbrev_commit else OID_HEX,
        ids.cut,
        diff,
        empty_summary,
    )
