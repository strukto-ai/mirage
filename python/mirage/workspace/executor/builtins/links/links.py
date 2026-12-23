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

import dataclasses
import logging
import posixpath
from collections.abc import Sequence
from functools import partial

from mirage.commands.builtin.generic.cp import dest_kind
from mirage.commands.builtin.utils.paths import dispatch_stat, walk_spelling
from mirage.commands.spec import SPECS, parse_command, parse_to_kwargs
from mirage.commands.spec.flag_view import FlagView
from mirage.commands.spec.types import FlagValue
from mirage.errors.constants import FS_ERRORS
from mirage.errors.fs import fs_strerror
from mirage.errors.posix import posix_phrase
from mirage.errors.types import DotWalkLoop, FsCondition
from mirage.runtime.types import DispatchFn
from mirage.types import FileStat, FileType, Follow, PathSpec
from mirage.utils.path import CycleError
from mirage.view.types import FollowOperands, NamespaceLinks
from mirage.workspace.executor.builtins.shared import fail
from mirage.workspace.executor.builtins.types import Result
from mirage.workspace.lookup.constants import (
    SLASH_KEEPS_LAST,
    line_facts,
)
from mirage.workspace.mount.namespace.probe import stat_or_none

logger = logging.getLogger(__name__)


def follow_parent(links: NamespaceLinks, virtual: str) -> str:
    """Resolve every component of a path but the last one.

    POSIX resolves a path one component at a time, and only the last one
    is exempt for an lstat-style command: ``stat dlink/f2`` reports
    ``f2`` because ``dlink`` was resolved on the way to it, while
    ``stat dlink`` reports the link. A no-follow command therefore still
    needs its operand's directory prefix resolved. The walk is the
    namespace's (``Namespace.follow_parent``, which the dispatcher runs for
    every surface); the operand comes back without a trailing slash,
    which the slash-keeping commands read off ``raw_path`` instead.

    Args:
        links (NamespaceLinks): the session's link table
            (``Namespace.session_links``).
        virtual (str): absolute virtual path.

    Raises:
        CycleError: when a prefix loops past the hop limit (ELOOP).
    """
    trimmed = virtual.rstrip("/")
    return links.follow_parent(trimmed) if trimmed else virtual


def follow_paths(
    links: NamespaceLinks,
    items: list[str | PathSpec],
    follow_last: bool = True,
    slash_follows: bool = True,
) -> list[str | PathSpec]:
    """Rewrite path operands through the symlink table (open(2) semantics).

    The directory prefix always resolves; ``follow_last`` decides the
    final component, which is the whole difference between open(2) and
    lstat(2). A trailing slash overrides it per operand, because POSIX
    reads ``dlink/`` as ``dlink/.`` and there is no ``.`` to reach
    without resolving the link first (GNU: ``stat dlink`` is a symbolic
    link, ``stat dlink/`` is a directory).

    Non-path items and paths that resolve to themselves pass through
    untouched. A rewritten spec keeps the user-typed form in ``raw_path``
    so error messages still name the operand as typed; the mount re-stamps
    ``vfs_path`` at dispatch. A path a link loop stands in resolves to
    nothing, so it stays as typed with ``walk_error`` set, and the op that
    reaches it answers ELOOP: GNU reports the one operand in the command's
    own words and goes on to the next. A path the line's session cannot
    see stays as typed too, so the op that reaches it answers ENOENT
    rather than reading through a hidden link.

    Args:
        links (NamespaceLinks): the session's link table
            (``Namespace.session_links``).
        items (list[str | PathSpec]): classified command parts.
        follow_last (bool): whether the command resolves the final
            component of its own accord (open(2) rather than lstat(2)).
        slash_follows (bool): whether a trailing slash may override
            ``follow_last``; False only for ``tar``, which strips the
            slash before it stats.
    """
    out: list[str | PathSpec] = []
    for item in items:
        if not isinstance(item, PathSpec):
            out.append(item)
            continue
        last = follow_last or (slash_follows and item.raw_path.endswith("/"))
        spelled = walk_spelling(item, links.follow)
        try:
            followed = (
                links.follow(spelled)
                if last
                else follow_parent(links, spelled)
            )
        except CycleError:
            out.append(dataclasses.replace(item, walk_error="ELOOP"))
            continue
        # A relative target climbs from the link's own directory, which
        # is a real one, so its `..` collapses the way resolve_link
        # collapses it; left in, the path would not match the word that
        # spells it and the operand would lose its typed name
        # (`wc -c sub/al` printing `/data/sub/../a`).
        virtual = posixpath.normpath(followed)
        if followed.endswith("/") and virtual != "/":
            virtual += "/"
        if virtual == item.virtual:
            out.append(item)
            continue
        out.append(
            dataclasses.replace(
                item,
                virtual=virtual,
                directory=virtual[: virtual.rfind("/") + 1] or "/",
                vfs_path="",
            )
        )
    return out


async def follow_directory_links(
    links: NamespaceLinks, dispatch: DispatchFn, items: list[str | PathSpec]
) -> list[str | PathSpec]:
    """Resolve each command-line link that leads to a directory.

    GNU ls's default for command-line operands (measured on coreutils
    9.7): ``ls dlink`` lists the directory, while ``ls flink`` and a
    dangling ``ls dang`` report the link itself, and so does a loop,
    whose target cannot be reached. Where a link leads takes a stat
    through the dispatcher to know, since the target may live on any mount, so
    this runs after ``follow_paths`` has resolved every operand's prefix.

    Args:
        links (NamespaceLinks): the session's link table
            (``Namespace.session_links``).
        dispatch (DispatchFn): op dispatcher used to stat each target.
        items (list[str | PathSpec]): classified command parts, their
            last components not yet resolved.
    """
    out: list[str | PathSpec] = []
    for item in items:
        if (
            not isinstance(item, PathSpec)
            or item.walk_error is not None
            or not links.is_link(item.virtual)
        ):
            out.append(item)
            continue
        followed = follow_paths(links, [item])[0]
        leads_to_dir = False
        if isinstance(followed, PathSpec) and followed.walk_error is None:
            try:
                target = await stat_or_none(dispatch, followed)
            except DotWalkLoop:
                target = None
            except FS_ERRORS as exc:
                # A stat refused other than by absence is GNU's to report
                # for that operand, and ls stats the target itself.
                logger.debug(
                    "ls: %s leads to a refusal: %s", item.virtual, exc
                )
                out.append(followed)
                continue
            leads_to_dir = (
                target is not None and target.type == FileType.DIRECTORY
            )
        out.append(followed if leads_to_dir else item)
    return out


def operand_follow(
    links: NamespaceLinks,
    dispatch: DispatchFn,
    name: str,
    words: Sequence[str | PathSpec],
    cwd: str,
) -> FollowOperands:
    """The pathname resolution a line gives its operands, as one call.

    What the kernel does to a path before the syscall: every component but
    the last resolves for every command, and the last for a command that
    follows (open(2) rather than lstat(2)) or an operand typed with a
    trailing slash; ls resolves a command-line link only once a stat has
    shown that it leads to a directory. The router runs it over the typed
    operands, and a command's glob over the names a pattern matched, which
    bash would have put on the line as words, so a link a glob matched
    resolves as the same name typed would.

    Args:
        links (NamespaceLinks): the session's link table
            (``Namespace.session_links``).
        dispatch (DispatchFn): op dispatcher, which stats where an ls
            operand's link leads.
        name (str): command name.
        words (Sequence[str | PathSpec]): the command's raw words, name
            first.
        cwd (str): the session's working directory.
    """
    follows = line_facts(name, words, cwd).follows
    follow_last = follows is Follow.LAST
    slash_follows = name not in SLASH_KEEPS_LAST

    async def follow(items: list[str | PathSpec]) -> list[str | PathSpec]:
        if not links.symlink_targets():
            return items
        out = follow_paths(links, items, follow_last, slash_follows)
        if follows is Follow.DIRECTORY:
            out = await follow_directory_links(links, dispatch, out)
        return out

    return follow


def accepts_line(
    name: str, args: tuple[str, ...], items: list[str | PathSpec], cwd: str
) -> bool:
    """Whether the command layer will act on this line as written.

    A link entry lives in the namespace, so ``strip_link_operands``
    removes it before the command runs, and the command layer can
    neither see that nor undo it. GNU validates the whole line first and
    removes nothing when it refuses: ``rm --bogus dlink`` reports the
    option and ``unlink dlink other`` reports the extra operand, both
    with every link still in place. So the strip runs only for a line
    that layer accepts, and a refused one falls through to it unchanged
    to be reported there. Option errors are the parser's, which reports
    rather than raises them; unlink's one-operand grammar is its
    builder's, and reporting it needs the operands to arrive intact.

    Args:
        name (str): command name.
        args (tuple[str, ...]): the line's words after the name.
        items (list[str | PathSpec]): classified command parts.
        cwd (str): session working directory, which the parser resolves
            path operands against.
    """
    spec = SPECS.get(name)
    if spec is None:
        return True
    parsed = parse_command(spec, list(args), cwd, name)
    if parsed.invalid_options or parsed.ambiguous_options:
        return False
    if name == "unlink":
        return sum(1 for i in items if isinstance(i, PathSpec)) <= 1
    return True


async def strip_link_operands(
    name: str,
    dispatch: DispatchFn,
    links: NamespaceLinks,
    items: list[str | PathSpec],
    args: tuple[str, ...],
    cwd: str,
) -> tuple[list[str | PathSpec], int, list[str]]:
    """Unlink and drop ``rm``/``unlink`` operands that are symlinks.

    GNU ``rm`` removes the link itself and never follows it; a dangling
    link removes fine. Remaining operands stay for backend dispatch.

    The removal is a dispatch op, never a direct table write: the dispatcher
    is where session grants, the turf's mode, admission policies and
    the op log fire, and writing the table from here let a session
    delete a link its grant reads and a policy protecting one never
    fired (the same hole the FUSE unlink had). A refused operand does
    not stop the rest, which is also rm's rule for a backend operand;
    ``-f`` silences only the absent (a hidden link answers ENOENT, the
    no-name-leak rule).

    The refusal is voiced the way the same refusal on a backend file is
    voiced, so one grant does not describe itself two ways: GNU's
    per-operand line, a read-only region's EROFS included.

    An operand typed with a trailing slash is deliberately kept: the
    slash asked for a directory, and GNU refuses rather than removing
    the link (``rm dlink/`` is "Is a directory", ``unlink dlink/`` is
    "Not a directory"). Removing it here would delete exactly what the
    slash was protecting, so the command reports it instead.

    Args:
        name (str): the command, ``rm`` or ``unlink`` (picks the
            refusal verb, and only rm has ``-f``).
        dispatch (DispatchFn): the op dispatcher.
        links (NamespaceLinks): the session's link table
            (``Namespace.session_links``).
        items (list[str | PathSpec]): classified command parts.
        args (tuple[str, ...]): the line's words after the name, parsed
            for rm's ``-f``.
        cwd (str): session working directory the parse resolves against.

    Returns:
        tuple[list[str | PathSpec], int, list[str]]: surviving parts,
        the number of link operands consumed (removed, refused or
        force-silenced), and the refusal lines.
    """
    force = False
    if name == "rm":
        force = bool(
            parse_command(SPECS["rm"], list(args), cwd, "rm").flags.get(
                "--force"
            )
        )
    verb = "remove" if name == "rm" else "unlink"
    handled = 0
    errors: list[str] = []
    kept: list[str | PathSpec] = []
    for item in items:
        if (
            isinstance(item, PathSpec)
            and not item.raw_path.endswith("/")
            and links.is_link(item.virtual)
        ):
            handled += 1
            try:
                await dispatch("unlink", item)
            except FileNotFoundError as exc:
                if not force:
                    errors.append(
                        f"{name}: cannot {verb} '{item.raw_path}': "
                        f"{fs_strerror(exc)}\n"
                    )
            except FS_ERRORS as exc:
                errors.append(
                    f"{name}: cannot {verb} '{item.raw_path}': "
                    f"{fs_strerror(exc)}\n"
                )
            continue
        kept.append(item)
    return kept, handled, errors


async def _slashed_link_refusal(
    links: NamespaceLinks,
    dispatch: DispatchFn,
    src: PathSpec,
    dst: PathSpec,
    dst_stat: FileStat | None,
) -> Result:
    """GNU's refusal for an ``mv`` source that is a link typed with a slash.

    rename(2) never follows, so the slash is not resolved away: POSIX
    reads ``dlink/`` as ``dlink/.``, which asks for a directory the call
    will not resolve, and GNU refuses with everything left in place --
    where a bare ``dlink`` renames the link entry. Which of the four
    wordings applies follows mv's own order, source stat before
    destination type before the rename itself, and all four are pinned
    against GNU coreutils 9.7.

    Args:
        links (NamespaceLinks): the session's link table
            (``Namespace.session_links``).
        dispatch (DispatchFn): op dispatcher used to stat the target.
        src (PathSpec): the slashed link source.
        dst (PathSpec): destination as typed.
        dst_stat (FileStat | None): the destination's stat, None when it
            does not exist.
    """
    try:
        followed = links.follow(src.virtual)
    except CycleError:
        return fail(
            "mv",
            f"mv: cannot stat '{src.raw_path}': {posix_phrase(FsCondition.ELOOP)}\n",
        )
    target = await stat_or_none(dispatch, PathSpec.from_str_path(followed))
    if target is None:
        return fail(
            "mv",
            f"mv: cannot stat '{src.raw_path}': No such file or directory\n",
        )
    if target.type != FileType.DIRECTORY:
        return fail(
            "mv", f"mv: cannot stat '{src.raw_path}': Not a directory\n"
        )
    if dst_stat is not None and dst_stat.type != FileType.DIRECTORY:
        return fail(
            "mv",
            f"mv: cannot overwrite non-directory '{dst.raw_path}' "
            f"with directory '{src.raw_path}'\n",
        )
    landing = dst.raw_path
    if dst_stat is not None:
        landing = landing.rstrip("/") + "/" + posixpath.basename(src.virtual)
    return fail(
        "mv",
        f"mv: cannot move '{src.raw_path}' to '{landing}': Not a directory\n",
    )


async def prepare_mv(
    links: NamespaceLinks,
    dispatch: DispatchFn,
    items: list[str | PathSpec],
    args: tuple[str, ...],
    cwd: str,
) -> tuple[list[str | PathSpec], Result | None]:
    """Resolve the destination directory without transferring any source.

    Args:
        links (NamespaceLinks): the session's link table
            (``Namespace.session_links``).
        dispatch (DispatchFn): The dispatcher, used to probe the destination.
        items (list[str | PathSpec]): Classified command parts.
        args (tuple[str, ...]): Original arguments, including target flags.
        cwd (str): Working directory for parsing.
    """
    paths = [p for p in items if isinstance(p, PathSpec)]
    fl = FlagView(
        parse_to_kwargs(parse_command(SPECS["mv"], list(args), cwd, "mv")),
        spec=SPECS["mv"],
    )
    target = fl.raw("target_directory")
    if target is not None or len(paths) > 2:
        return _prepare_many(links, items, paths, target)
    if len(paths) != 2:
        return items, None
    return await _prepare_pair(links, dispatch, items, paths, fl)


def _landing_key(path: str) -> str:
    return path.rstrip("/") or "/"


def _prepare_many(
    links: NamespaceLinks,
    items: list[str | PathSpec],
    paths: list[PathSpec],
    target: FlagValue | None,
) -> tuple[list[str | PathSpec], Result | None]:
    """An ``mv`` of sources into one destination directory.

    ``mv a b dst`` and ``mv -t dst a ...``. GNU stats the destination
    through its link before anything moves: a link to a directory takes
    the sources, a link to anything else is not a directory, a dangling
    one is missing and a loop is ELOOP, each worded by the generic mv from
    the destination handed to it here (coreutils 9.7). Every source then
    lands at the directory plus its basename: a link source through the
    namespace, which no backend mv can see, and every other one with its
    node entries re-anchored once the backend confirms the move.

    Args:
        links (NamespaceLinks): the session's link table
            (``Namespace.session_links``).
        items (list[str | PathSpec]): classified command parts.
        paths (list[PathSpec]): the PathSpecs among them, in line order.
        target (FlagValue | None): ``-t``'s resolved value, if given.
    """
    if target is not None:
        spelled = (
            target.virtual if isinstance(target, PathSpec) else str(target)
        )
        dst = next(
            (
                p
                for p in paths
                if _landing_key(p.virtual) == _landing_key(spelled)
            ),
            None,
        )
        if dst is None:
            return items, None
    else:
        dst = paths[-1]
    if dst.walk_error is not None:
        return items, None
    followed = follow_paths(links, [dst])[0]
    assert isinstance(followed, PathSpec)
    rewritten = [followed if item is dst else item for item in items]
    return rewritten, None


async def _prepare_pair(
    links: NamespaceLinks,
    dispatch: DispatchFn,
    items: list[str | PathSpec],
    paths: list[PathSpec],
    fl: FlagView,
) -> tuple[list[str | PathSpec], Result | None]:
    """A two-operand ``mv``: one source and the destination it replaces
    or lands inside.

    Args:
        links (NamespaceLinks): the session's link table
            (``Namespace.session_links``).
        dispatch (DispatchFn): op dispatcher used to stat the destination.
        items (list[str | PathSpec]): classified command parts.
        paths (list[PathSpec]): the two PathSpecs, source first.
        fl (FlagView): the parsed line, read for ``-T``.
    """
    src, dst = paths
    if src.walk_error is not None or dst.walk_error is not None:
        # The walk refused the operand, so there is no entry to move or
        # land on; the generic mv reports it through its own stat, which
        # cannot see a link source. A link is a non-directory, and GNU
        # stats an empty destination as a directory (see mv_generic).
        if (
            dst.raw_path == ""
            and src.walk_error is None
            and links.is_link(src.virtual)
        ):
            return items, fail(
                "mv",
                "mv: cannot overwrite directory '' with "
                f"non-directory '{src.raw_path}'\n",
            )
        if (
            dst.walk_error == "ELOOP"
            and src.walk_error is None
            and links.is_link(src.virtual)
        ):
            return items, fail(
                "mv",
                f"mv: cannot stat '{dst.raw_path}': "
                f"{posix_phrase(FsCondition.ELOOP)}\n",
            )
        return items, None
    if not links.is_link(src.virtual) and not links.is_link(dst.virtual):
        return items, None

    # Where the move lands, read only when one end is a link (the generic
    # mv stats a plain pair itself): inside a directory destination
    # (followed, so node-meta keys line up with the followed paths stat
    # merges on), else the destination itself, replaced like rename(2). A
    # destination a link loop stands in stats ELOOP, which mv reads as not
    # a directory: the rename replaces the link itself (GNU 9.7).
    try:
        followed: str | None = links.follow(dst.virtual)
    except CycleError:
        followed = None
    try:
        stat = (
            None
            if followed is None
            else await stat_or_none(dispatch, PathSpec.from_str_path(followed))
        )
    except PermissionError as exc:
        # A refused destination: the generic mv names it through its stat.
        logger.debug("mv: destination %s refused: %s", dst.virtual, exc)
        return items, None
    into_dir = (
        not fl.as_bool("no_target_directory")
        and stat is not None
        and stat.type == FileType.DIRECTORY
    )
    if links.is_link(src.virtual):
        if src.raw_path.endswith("/"):
            return items, await _slashed_link_refusal(
                links, dispatch, src, dst, stat
            )
        if not into_dir and dst.raw_path.endswith("/"):
            # rename(2) never follows the source, so a link is not a
            # directory whatever it points at, and a slashed destination
            # asks for one: GNU 9.7 refuses `mv dlnk missing/` at the
            # rename and `mv dlnk reg/` at the destination's stat, the
            # same two wordings a regular source gets from the generic,
            # whose chain walk also keeps an absent parent's ENOENT
            # (`mv dlnk nodir/name/`) ahead of the slash.
            _, _, verdict = await dest_kind(
                partial(dispatch_stat, dispatch), dst
            )
            if verdict is FsCondition.ENOTDIR:
                return items, fail(
                    "mv",
                    f"mv: cannot stat '{dst.raw_path}': Not a directory\n",
                )
            return items, fail(
                "mv",
                f"mv: cannot move '{src.raw_path}' to "
                f"'{dst.raw_path}': "
                f"{posix_phrase(verdict or FsCondition.ENOTDIR)}\n",
            )
    rewritten = items
    if into_dir and links.is_link(dst.virtual):
        rewritten = [
            follow_paths(links, [item])[0] if item is dst else item
            for item in items
        ]
    return rewritten, None
