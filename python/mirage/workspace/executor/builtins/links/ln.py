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

import logging
import posixpath
from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from functools import partial

from mirage.commands.builtin.utils.backup import backup_control, backup_target
from mirage.commands.builtin.utils.constants import DEFAULT_BACKUP_SUFFIX
from mirage.commands.builtin.utils.paths import (
    absent_dest_error,
    dispatch_stat,
    dot_refusal,
)
from mirage.commands.errors import UsageError
from mirage.commands.spec import SPECS, parse_command
from mirage.commands.spec.flag_view import FlagView
from mirage.commands.spec.parser import ParsedArgs, parse_to_kwargs
from mirage.commands.spec.types import FlagValue
from mirage.commands.spec.usage import (
    ambiguous_option_error,
    missing_value_error,
    unexpected_value_error,
    unknown_option_error,
    usage_hint,
)
from mirage.errors.classify import classify
from mirage.errors.constants import FS_ERRORS
from mirage.errors.fs import fs_strerror
from mirage.errors.posix import posix_phrase
from mirage.errors.types import DotWalkLoop, FsCondition
from mirage.io.spool import spooled
from mirage.io.stream import discard_streams
from mirage.io.types import ByteSource
from mirage.runtime.types import DispatchFn
from mirage.shell.bytes import decode_text, encode_text
from mirage.types import FileStat, FileType, PathSpec, word_text
from mirage.utils.path import CycleError, dotted_spelling
from mirage.view.types import NamespaceLinks
from mirage.workspace.dispatcher.reader import NamespaceReader
from mirage.workspace.executor.builtins.shared import (
    abs_path,
    fail,
    result,
    standard_answer,
)
from mirage.workspace.executor.builtins.types import Result
from mirage.workspace.mount.namespace import Namespace
from mirage.workspace.mount.namespace.probe import (
    link_target_stat,
    miss_condition,
    path_readdir,
    path_stat,
)
from mirage.workspace.session import SessionState

logger = logging.getLogger(__name__)

_TARGET_DIR_LONG = "--target-directory"
_SUFFIX_LONG = "--suffix"
_VALUED_SHORTS = "tS"


@dataclass(frozen=True, slots=True)
class LnFlags:
    """The ln flag bag, parsed once.

    Args:
        symbolic (bool): ``-s``; the link is a namespace symlink rather
            than a byte copy.
        force (bool): ``-f``; remove an occupied destination first.
        no_dereference (bool): ``-n``; a destination that is a link to a
            directory is the link itself, not the directory.
        verbose (bool): ``-v``; report each link made.
        relative (bool): ``-r``; store the target relative to the link.
        logical (bool): ``-L``; a hard link of a symlink copies the
            target's bytes instead of the link.
        directory (bool): ``-d``/``-F``; attempt a hard link of a
            directory, which GNU refuses for everyone but root.
        no_target (bool): ``-T``; the last operand is the link name
            even when it is a directory.
        backup (str | None): canonical backup control, or None.
        suffix (str): simple-backup suffix.
    """

    symbolic: bool
    force: bool
    no_dereference: bool
    verbose: bool
    relative: bool
    logical: bool
    directory: bool
    no_target: bool
    backup: str | None
    suffix: str


@dataclass(frozen=True, slots=True)
class LinkPlan:
    """One link to make: its source operand and where it lands.

    Args:
        source (str | PathSpec): the TARGET operand as classified.
        link_abs (str): absolute virtual path of the link name.
        link_typed (str): the link name as GNU would spell it in a
            message (``d/f.txt`` for a directory destination).
    """

    source: str | PathSpec
    link_abs: str
    link_typed: str


def parse_flags(fl: FlagView) -> LnFlags:
    """Parse the ln flag bag once into a frozen struct.

    ``-L`` and ``-P`` are one switch and the later occurrence wins, as
    in GNU (``-LP`` links the symlink itself, ``-PL`` its target); a
    hard link of a symlink is the ``-P`` default. Raises ``UsageError``
    for a ``--backup`` control GNU does not know.

    Args:
        fl (FlagView): flag view constructed with the ln spec.
    """
    raw: FlagValue | None = fl.raw("backup")
    backup_raw = raw if isinstance(raw, (str, bool)) else None
    suffix = fl.as_str("suffix") or None
    deref = fl.typed_order("logical", "physical")
    return LnFlags(
        symbolic=fl.as_bool("symbolic"),
        force=fl.as_bool("force"),
        no_dereference=fl.as_bool("no_dereference"),
        verbose=fl.as_bool("verbose"),
        relative=fl.as_bool("relative"),
        logical=bool(deref) and deref[-1] == "logical",
        directory=fl.as_bool("directory") or fl.as_bool("F"),
        no_target=fl.as_bool("no_target_directory"),
        backup=backup_control("ln", backup_raw, suffix),
        suffix=suffix if suffix is not None else DEFAULT_BACKUP_SUFFIX,
    )


def option_refusal(parsed: ParsedArgs) -> tuple[str, int] | None:
    """The GNU option error the parser reported, if any.

    Args:
        parsed (ParsedArgs): the spec parse of the line.
    """
    if (
        parsed.option_error_kinds
        and parsed.option_error_kinds[0] == "ambiguous"
        and parsed.ambiguous_options
    ):
        token, candidates = parsed.ambiguous_options[0]
        msg, code = ambiguous_option_error("ln", token, candidates)
        return decode_text(msg), code
    if parsed.invalid_options:
        if parsed.option_error_kinds[:1] == ["unexpected_value"]:
            msg, code = unexpected_value_error("ln", parsed.invalid_options[0])
        else:
            msg, code = unknown_option_error("ln", parsed.invalid_options[0])
        return decode_text(msg), code
    if parsed.ambiguous_options:
        token, candidates = parsed.ambiguous_options[0]
        msg, code = ambiguous_option_error("ln", token, candidates)
        return decode_text(msg), code
    if parsed.needs_value_options:
        msg, code = missing_value_error("ln", parsed.needs_value_options[0])
        return decode_text(msg), code
    return None


def operand_words(
    args: list[str | PathSpec],
) -> tuple[list[str | PathSpec], str | None]:
    """The operands as classified, and ``-t``'s value as typed.

    The spec parse resolves every path against the cwd, which is what a
    link is made at, but a message spells what the user typed
    (``'e/f.txt'``), and only the classified words still carry that. The
    parse already validated the options, so this walk only has to know
    which of ln's spellings consume a word.

    Args:
        args (list[str | PathSpec]): args after the command name.
    """
    operands: list[str | PathSpec] = []
    target_typed: str | None = None
    parsing = True
    i = 0
    while i < len(args):
        tok = word_text(args[i])
        if parsing and tok == "--":
            parsing = False
        elif parsing and tok.startswith("--") and len(tok) > 2:
            name, eq, value = tok.partition("=")
            if _TARGET_DIR_LONG.startswith(name):
                if eq:
                    target_typed = value
                elif i + 1 < len(args):
                    i += 1
                    target_typed = word_text(args[i])
            elif (
                _SUFFIX_LONG.startswith(name) and not eq and i + 1 < len(args)
            ):
                i += 1
        elif parsing and tok.startswith("-") and len(tok) > 1:
            for j, letter in enumerate(tok[1:], start=1):
                if letter not in _VALUED_SHORTS:
                    continue
                value = tok[j + 1 :]
                if not value and i + 1 < len(args):
                    i += 1
                    value = word_text(args[i])
                if letter == "t":
                    target_typed = value
                break
        else:
            operands.append(args[i])
        i += 1
    return operands, target_typed


def operand_abs(links: NamespaceLinks, arg: str | PathSpec, cwd: str) -> str:
    """An operand as the path the kernel reaches, its final name kept.

    Command dispatch walks the links above the name of every operand it
    classifies; the relative words of ln, readlink and ``[`` arrive
    unclassified, so they are walked here, and every namespace read sees
    the name the dispatcher will. A hidden path stays as typed, and a loop is
    left for the dispatcher to report when the link is made.

    Args:
        links (NamespaceLinks): the session's link table
            (``Namespace.session_links``).
        arg (str | PathSpec): the operand.
        cwd (str): session working directory.
    """
    virtual = abs_path(arg, cwd)
    if isinstance(arg, PathSpec):
        return virtual
    try:
        return posixpath.normpath(
            links.follow_parent(dotted_spelling(arg, cwd) or virtual)
        )
    except CycleError:
        return virtual


def _walk_verdict(
    links: NamespaceLinks,
    word: str | PathSpec,
    cwd: str,
    follow_last: bool = False,
) -> FsCondition | None:
    """The condition the kernel walk answers for an operand before any op.

    An empty name resolves nowhere, and a link loop stops the walk in
    front of the final name; ``follow_last`` asks for that name too, for
    an operand that has to be a directory. None when the walk gets
    there, and for a hidden path, which the dispatcher answers like any other
    absent one. ln's relative words arrive unclassified, so the verdict
    cannot be read off a PathSpec.

    Args:
        links (NamespaceLinks): the session's link table
            (``Namespace.session_links``).
        word (str | PathSpec): the operand.
        cwd (str): session working directory.
        follow_last (bool): whether the final name is followed as well.
    """
    if word_text(word) == "":
        return FsCondition.ENOENT
    trimmed = abs_path(word, cwd).rstrip("/") or "/"
    try:
        if follow_last:
            links.follow(trimmed)
        else:
            links.follow_parent(trimmed)
    except CycleError:
        return FsCondition.ELOOP
    return None


async def _listed_by_parent(dispatch: DispatchFn, virtual: str) -> bool:
    """Whether a path's own name is in its parent's listing.

    The dispatcher's proof of a directory, repeated here because a stat row
    settles nothing: an API tree synthesizes its directories (a postgres
    schema lists ``tables/`` and ``views/`` for a schema nobody created,
    a grouping mount stats every path under a live collection as one),
    and linking *into* an invented directory would bury the name the
    user typed. Compared on the final segment, because backends disagree
    on entry shape.

    Args:
        dispatch (DispatchFn): op dispatcher.
        virtual (str): absolute virtual path of the candidate directory.
    """
    parent, _, name = virtual.rstrip("/").rpartition("/")
    if not name:
        return False
    try:
        listing = await path_readdir(dispatch, parent or "/")
    except PermissionError as exc:
        # A parent it may not list says nothing against the stat's row.
        logger.debug("ln: listing %s refused: %s", parent or "/", exc)
        return True
    return any(
        str(entry).rstrip("/").rsplit("/", 1)[-1] == name for entry in listing
    )


async def _dir_at(
    links: NamespaceReader,
    dispatch: DispatchFn,
    virtual: str,
    no_dereference: bool,
) -> tuple[str, FileStat | None]:
    """What a destination operand names once links are resolved.

    GNU dereferences a destination that is a link to a directory and
    links inside that directory; ``-n`` keeps the link itself as the
    name. A real directory is the directory either way, and a directory
    row counts only when the dispatcher would (a mount root, or a name its
    parent lists).

    Args:
        links (NamespaceReader): the link table as the session sees it.
        dispatch (DispatchFn): op dispatcher.
        virtual (str): absolute virtual path of the operand.
        no_dereference (bool): ``-n``.
    """
    if links.is_link(virtual):
        if no_dereference:
            return virtual, None
        try:
            virtual = links.follow(virtual)
        except CycleError:
            return virtual, None
    stat = await path_stat(dispatch, virtual)
    if (
        stat is not None
        and stat.type == FileType.DIRECTORY
        and not links.is_mount(virtual)
        and not await _listed_by_parent(dispatch, virtual)
    ):
        return virtual, None
    return virtual, stat


def _refused(
    flags: LnFlags, typed: str, target_typed: str, why: FsCondition
) -> str:
    """ln's line for a link its name's parent chain would not take.

    GNU words the step that failed. Under ``-f`` or ``-b`` it lstats the
    name before anything else, and an error there other than absence is
    ``failed to access``; the rest fail at link(2) or symlink(2), where a
    hard link names its target alongside and a symlink never does.

    Args:
        flags (LnFlags): the parsed flags.
        typed (str): the link name as GNU spells it.
        target_typed (str): the TARGET as typed.
        why (FsCondition): the condition.
    """
    backs = flags.backup not in (None, "none")
    words = posix_phrase(why)
    if (flags.force or backs) and why is not FsCondition.ENOENT:
        return f"ln: failed to access '{typed}': {words}\n"
    kind = "symbolic link" if flags.symbolic else "hard link"
    arrow = "" if flags.symbolic else f" => '{target_typed}'"
    return f"ln: failed to create {kind} '{typed}'{arrow}: {words}\n"


def _into(source: str | PathSpec, dir_abs: str, dir_typed: str) -> LinkPlan:
    """The link a TARGET gets inside a directory: GNU names it after the
    target's basename, spelled under the directory as typed.

    Args:
        source (str | PathSpec): the TARGET operand.
        dir_abs (str): absolute virtual path of the directory.
        dir_typed (str): the directory operand as typed.
    """
    base = posixpath.basename(word_text(source).rstrip("/"))
    link_abs = posixpath.join(dir_abs, base)
    if base in (".", ".."):
        # `.` and `..` name the directory or its parent, which already
        # stands there: GNU's symlink(2) answers EEXIST (coreutils 9.7).
        link_abs = posixpath.normpath(link_abs)
    return LinkPlan(source, link_abs, f"{dir_typed.rstrip('/')}/{base}")


async def plan_links(
    links: NamespaceReader,
    dispatch: DispatchFn,
    cwd: str,
    operands: list[str | PathSpec],
    target_dir: str | None,
    target_typed: str | None,
    flags: LnFlags,
) -> tuple[list[LinkPlan], str | None]:
    """Turn ln's operands into the links to make, GNU's four forms.

    ``ln -t DIR TARGET...`` and ``ln TARGET... DIR`` link every target
    into the directory; ``ln TARGET`` links into the cwd; ``ln TARGET
    LINK`` names the link, unless LINK is a directory and ``-T`` did not
    forbid descending into it.

    Args:
        links (NamespaceReader): the link table as the session sees it.
        dispatch (DispatchFn): op dispatcher.
        cwd (str): session working directory.
        operands (list[str | PathSpec]): the positional operands.
        target_dir (str | None): ``-t``'s value, cwd-resolved.
        target_typed (str | None): ``-t``'s value as typed.
        flags (LnFlags): the parsed flags.

    Returns:
        tuple: the plans, or an empty list with the refusal to print.
    """
    hint = usage_hint("ln") + "\n"
    if target_dir is not None:
        typed = target_typed if target_typed is not None else target_dir
        why = _walk_verdict(links, typed, cwd, follow_last=True)
        if why is not None:
            return [], f"ln: failed to access '{typed}': {posix_phrase(why)}\n"
        try:
            unwalked = await dot_refusal(
                partial(dispatch_stat, dispatch),
                PathSpec.from_str_path(typed, cwd=cwd),
                links.follow,
            )
            if unwalked is not None:
                return [], (
                    f"ln: failed to access '{typed}': "
                    f"{fs_strerror(unwalked)}\n"
                )
            resolved, stat = await _dir_at(
                links,
                dispatch,
                operand_abs(links, target_dir, cwd),
                flags.no_dereference,
            )
        except PermissionError as exc:
            return [], f"ln: failed to access '{typed}': {fs_strerror(exc)}\n"
        if stat is None:
            return [], (
                f"ln: failed to access '{typed}': "
                f"{posix_phrase(await miss_condition(dispatch, resolved))}\n"
            )
        if stat.type != FileType.DIRECTORY:
            return [], f"ln: target '{typed}' is not a directory\n"
        return [_into(op, resolved, typed) for op in operands], None
    if len(operands) == 1:
        if flags.no_target:
            return [], (
                f"ln: missing destination file operand after "
                f"'{word_text(operands[0])}'\n{hint}"
            )
        return [_into(operands[0], cwd, ".")], None
    if flags.no_target:
        if len(operands) > 2:
            return [], (
                f"ln: extra operand '{word_text(operands[2])}'\n{hint}"
            )
        return [
            LinkPlan(
                operands[0],
                operand_abs(links, operands[1], cwd),
                word_text(operands[1]),
            )
        ], None
    last = operands[-1]
    last_abs = operand_abs(links, last, cwd)
    # The empty name reads as the working directory in `last_abs`, and it
    # is no directory to link into.
    try:
        resolved, stat = (
            (last_abs, None)
            if word_text(last) == ""
            else await _dir_at(links, dispatch, last_abs, flags.no_dereference)
        )
    except PermissionError as exc:
        # GNU reads a name it cannot stat as no directory, so one TARGET
        # links at it and meets the refusal there; a hard link's source
        # is reached first.
        if len(operands) > 2:
            return [], f"ln: target '{word_text(last)}': {fs_strerror(exc)}\n"
        if flags.symbolic:
            why = classify(exc) or FsCondition.EACCES
            return [], _refused(
                flags, word_text(last), word_text(operands[0]), why
            )
        return [LinkPlan(operands[0], last_abs, word_text(last))], None
    is_dir = stat is not None and stat.type == FileType.DIRECTORY
    if len(operands) == 2 and not is_dir:
        return [LinkPlan(operands[0], last_abs, word_text(last))], None
    if not is_dir:
        if stat is None:
            # A link standing at the name that leads nowhere, dangling or
            # looping, is ENOENT to GNU; a loop above it is ELOOP.
            why = (
                FsCondition.ENOENT
                if word_text(last) == "" or links.is_link(last_abs)
                else await miss_condition(dispatch, resolved)
            )
            return [], f"ln: target '{word_text(last)}': {posix_phrase(why)}\n"
        return [], f"ln: target '{word_text(last)}': Not a directory\n"
    return [_into(op, resolved, word_text(last)) for op in operands[:-1]], None


def _crosses(links: NamespaceReader, source: str, name: str) -> bool:
    """Whether a hard link's two names sit on different mounts, which
    link(2) refuses with EXDEV. A name the session cannot see is left to
    the refusal its own lookup meets.

    Args:
        links (NamespaceReader): the link table and mounts as the session
            sees them.
        source (str): absolute virtual path linked to, as ln reaches it.
        name (str): absolute virtual path of the new name.
    """
    here = links.mount_of(source)
    there = links.mount_of(name)
    return here is not None and there is not None and here != there


async def _source_path(
    links: NamespaceReader,
    dispatch: DispatchFn,
    src_abs: str,
    typed: str,
    link_typed: str,
    flags: LnFlags,
) -> tuple[PathSpec | None, str | None]:
    """The file a hard link copies, past the links leading to it, or
    the refusal in ln's words.

    Args:
        links (NamespaceReader): the link table as the session sees it.
        dispatch (DispatchFn): op dispatcher.
        src_abs (str): absolute virtual path of the TARGET.
        typed (str): the TARGET as typed.
        link_typed (str): the link name as typed, for ``-d``'s refusal.
        flags (LnFlags): the parsed flags.
    """
    if links.is_link(src_abs):
        try:
            src_abs = links.follow(src_abs)
        except CycleError:
            return None, (
                f"ln: failed to access '{typed}': "
                "Too many levels of symbolic links\n"
            )
    try:
        stat = await path_stat(dispatch, src_abs)
    except PermissionError as exc:
        return None, f"ln: failed to access '{typed}': {fs_strerror(exc)}\n"
    if stat is None:
        return None, (
            f"ln: failed to access '{typed}': "
            f"{posix_phrase(await miss_condition(dispatch, src_abs))}\n"
        )
    if stat.type == FileType.DIRECTORY:
        if flags.directory:
            return None, (
                f"ln: failed to create hard link '{link_typed}' "
                f"=> '{typed}': Operation not permitted\n"
            )
        return None, f"ln: {typed}: hard link not allowed for directory\n"
    return PathSpec.from_str_path(src_abs), None


async def _staged_source(
    dispatch: DispatchFn, source: PathSpec, typed: str
) -> tuple[ByteSource | None, str | None]:
    """The bytes a hard link copies, held in a spool that spills past
    memory, or the refusal in ln's words, read before the first change
    at the link name so a read that fails leaves it as it was.

    A source whose stat passes but whose read fails (a policy deny, a
    backend that answers stat but not read) is refused the way GNU
    refuses a source it cannot reach at all, ``failed to access``, so
    the remaining operands still link.

    Args:
        dispatch (DispatchFn): op dispatcher.
        source (PathSpec): the file the link copies.
        typed (str): the TARGET as typed.
    """
    try:
        data, _ = await dispatch("read", source, stream=True)
        return (await spooled(data)) or b"", None
    except FS_ERRORS as exc:
        return None, f"ln: failed to access '{typed}': {fs_strerror(exc)}\n"


async def make_link(
    links: NamespaceReader,
    dispatch: DispatchFn,
    cwd: str,
    plan: LinkPlan,
    flags: LnFlags,
    errors: list[str],
    out: list[str],
) -> None:
    """Make one link, appending GNU's line to ``errors`` or ``out``.

    A stat of the name that is refused is GNU's lstat under ``-f`` or
    ``-b`` and the call that makes the link otherwise.

    Args:
        links (NamespaceReader): the link table as the session sees it.
        dispatch (DispatchFn): op dispatcher.
        cwd (str): session working directory.
        plan (LinkPlan): the link to make.
        flags (LnFlags): the parsed flags.
        errors (list[str]): stderr lines, appended in place.
        out (list[str]): ``-v`` lines, appended in place.
    """
    opened: list[ByteSource | None] = []
    try:
        await _attempt_link(
            links, dispatch, cwd, plan, flags, errors, out, opened
        )
    except PermissionError as exc:
        why = classify(exc) or FsCondition.EACCES
        errors.append(
            _refused(flags, plan.link_typed, word_text(plan.source), why)
        )
    finally:
        await discard_streams(*opened)


async def _walk_refusal(
    links: NamespaceReader,
    dispatch: DispatchFn,
    cwd: str,
    plan: LinkPlan,
    flags: LnFlags,
) -> str | None:
    """The line refusing a link its paths cannot reach, None for one they
    can.

    Args:
        links (NamespaceReader): the link table as the session sees it.
        dispatch (DispatchFn): op dispatcher.
        cwd (str): session working directory.
        plan (LinkPlan): the link to make.
        flags (LnFlags): the parsed flags.
    """
    typed = plan.link_typed
    target_typed = word_text(plan.source)
    # A `.` or `..` resolves against the directory in front of it, which
    # has to be there. A symlink's target is stored as typed and never
    # walked; a hard link's is the file it names.
    walker = partial(dispatch_stat, dispatch)
    # What the walk answers before any op, in GNU's order: symlink(2)
    # refuses an empty target ahead of the name, and then GNU names the
    # target alongside; a hard link's source is reached first; the name
    # last, as the call that makes it would meet it.
    if flags.symbolic and target_typed == "":
        return (
            f"ln: failed to create symbolic link '{typed}' -> '': "
            f"{posix_phrase(FsCondition.ENOENT)}\n"
        )
    if not flags.symbolic:
        why = _walk_verdict(links, plan.source, cwd, flags.logical)
        if why is not None:
            return (
                f"ln: failed to access '{target_typed}': {posix_phrase(why)}\n"
            )
    why = _walk_verdict(links, typed, cwd)
    if why is not None:
        return _refused(flags, typed, target_typed, why)
    if not flags.symbolic:
        try:
            unwalked = await dot_refusal(
                walker,
                PathSpec.from_str_path(plan.source, cwd=cwd),
                links.follow,
            )
        except PermissionError as exc:
            unwalked = exc
        if unwalked is not None:
            return (
                f"ln: failed to access '{target_typed}': "
                f"{fs_strerror(unwalked)}\n"
            )
    # -f and -b look at the name before making it, so a plain file
    # behind its slash is ENOTDIR there and EEXIST only to symlink(2).
    replaces = flags.force or flags.backup not in (None, "none")
    unwalked = await dot_refusal(
        walker,
        PathSpec.from_str_path(typed, cwd=cwd),
        links.follow,
        creates=not replaces,
    )
    if unwalked is not None:
        why = classify(unwalked) or FsCondition.ENOENT
        return _refused(flags, typed, target_typed, why)
    return None


async def _slash_refusal(
    links: NamespaceReader,
    dispatch: DispatchFn,
    plan: LinkPlan,
    flags: LnFlags,
    kind: str,
) -> str | None:
    """The line refusing a link name typed with a trailing slash, None
    when nothing here settles it.

    Args:
        links (NamespaceReader): the link table as the session sees it.
        dispatch (DispatchFn): op dispatcher.
        plan (LinkPlan): the link to make.
        flags (LnFlags): the parsed flags.
        kind (str): what the diagnostic calls the link.
    """
    typed = plan.link_typed
    target_typed = word_text(plan.source)
    backs = flags.backup not in (None, "none")
    # A link name typed with a slash asks for a directory the link
    # can never be, and GNU settles it before -f or -b touch
    # anything there: those two lstat the name first, and `reg/`
    # over a file (or a link to one) is ENOTDIR, `failed to access`,
    # with the file kept and nothing renamed aside. Without them
    # symlink(2) and link(2) answer `missing/` with ENOENT and
    # anything standing behind the slash with EEXIST, so GNU creates
    # nothing where the normalized name would have made a link
    # called `missing`. A directory there took the link inside it in
    # plan_links, so only a non-directory and the absent name are
    # settled here, and a plain file without a flag falls to the
    # dispatcher's "File exists" below.
    linked = links.is_link(plan.link_abs)
    behind = (
        await link_target_stat(links, dispatch, plan.link_abs)
        if linked
        else await path_stat(dispatch, plan.link_abs)
    )
    if (
        behind is not None
        and behind.type is not FileType.DIRECTORY
        and (flags.force or backs)
    ):
        return _refused(flags, typed, target_typed, FsCondition.ENOTDIR)
    if not linked and behind is None:
        missed = await miss_condition(dispatch, plan.link_abs)
        return _refused(flags, typed, target_typed, missed)
    if linked and (behind is None or behind.type is not FileType.DIRECTORY):
        return f"ln: failed to create {kind} '{typed}': File exists\n"
    return None


async def _name_refusal(
    links: NamespaceReader,
    dispatch: DispatchFn,
    cwd: str,
    plan: LinkPlan,
    flags: LnFlags,
    copies: bool,
) -> tuple[str | None, bool]:
    """The line refusing the link name as it stands, None when nothing
    refuses it, and whether a file stands there; asked before the source
    is staged and again after, as the name may have changed meanwhile.

    GNU's same-name check comes before any backup or removal, waived when
    a backup keeps the original (``ln -sfb a a``) and for a name typed as
    ``.`` or ``..``, which removes nothing. The dispatcher refuses an
    occupied name for a symlink; a byte copy would overwrite one, and a
    backup has to see it first, so those two probe. A backup or -f's
    removal never replaces a directory: GNU refuses it (``ln -bT a d`` is
    ``cannot overwrite directory``) where a backup would rename the whole
    tree to ``d~``. A symlink standing there is what -T names, and that
    one is backed up or removed. Without either a taken name is refused.

    Args:
        links (NamespaceReader): the link table as the session sees it.
        dispatch (DispatchFn): op dispatcher.
        cwd (str): session working directory.
        plan (LinkPlan): the link to make.
        flags (LnFlags): the parsed flags.
        copies (bool): the link is a byte copy.
    """
    typed = plan.link_typed
    backs = flags.backup not in (None, "none")
    linked = links.is_link(plan.link_abs)
    if (
        flags.force
        and not backs
        and not typed.endswith(("/.", "/.."))
        and operand_abs(links, plan.source, cwd) == plan.link_abs
        and (linked or await path_stat(dispatch, plan.link_abs) is not None)
    ):
        same = (
            f"ln: '{word_text(plan.source)}' and '{typed}' are the same file\n"
        )
        return same, True
    found = (
        await path_stat(dispatch, plan.link_abs)
        if (copies or backs or flags.force) and not linked
        else None
    )
    occupied = (copies or backs) and (found is not None or linked)
    if (backs or flags.force) and found is not None:
        if found.type is FileType.DIRECTORY:
            return f"ln: {typed}: cannot overwrite directory\n", occupied
    if occupied and not backs and not flags.force:
        kind = "symbolic link" if flags.symbolic else "hard link"
        return f"ln: failed to create {kind} '{typed}': File exists\n", True
    return None, occupied


async def _create_link(
    dispatch: DispatchFn,
    link_spec: PathSpec,
    link_target: str | None,
    data: ByteSource | None,
    flags: LnFlags,
    typed: str,
    target_typed: str,
) -> str | None:
    """Make the link, and answer the line refusing it, None when made.

    Args:
        dispatch (DispatchFn): op dispatcher.
        link_spec (PathSpec): the link's name.
        link_target (str | None): the symlink's target, None for a copy.
        data (ByteSource | None): a copy's bytes.
        flags (LnFlags): the parsed flags.
        typed (str): the name as typed.
        target_typed (str): the target as typed.
    """
    kind = "symbolic link" if flags.symbolic else "hard link"
    try:
        if link_target is not None:
            await dispatch("symlink", link_spec, target=link_target)
        else:
            await dispatch("write", link_spec, data=data)
    except (FileNotFoundError, NotADirectoryError, DotWalkLoop) as exc:
        # The dispatcher refuses a name its parent cannot hold (symlink(2)'s
        # ENOENT, ENOTDIR and ELOOP), and a store's write refuses the
        # same way.
        why = classify(exc) or FsCondition.ENOENT
        return _refused(flags, typed, target_typed, why)
    except FileExistsError:
        # The dispatcher owns the existence rule (it is the only layer that
        # can see both the node table and the backend); ln owns the
        # wording.
        return f"ln: failed to create {kind} '{typed}': File exists\n"
    except (FileNotFoundError, NotADirectoryError) as exc:
        # A parent the name cannot sit under. GNU names a hard link's
        # target alongside for these errnos, a symlink's never.
        arrow = "" if flags.symbolic else f" => '{target_typed}'"
        return (
            f"ln: failed to create {kind} '{typed}'{arrow}: "
            f"{fs_strerror(exc)}\n"
        )
    except PermissionError as exc:
        # A read-only region or a policy deny, which ln voices as its
        # own per-operand line, as GNU does for EROFS.
        return f"ln: failed to create {kind} '{typed}': {fs_strerror(exc)}\n"
    return None


async def _attempt_link(
    links: NamespaceReader,
    dispatch: DispatchFn,
    cwd: str,
    plan: LinkPlan,
    flags: LnFlags,
    errors: list[str],
    out: list[str],
    opened: list[ByteSource | None],
) -> None:
    """``make_link`` up to a refused stat of the name.

    A symlink stores the target as typed (or relative under ``-r``). A
    hard link of a symlink is the link itself, so it becomes a second
    symlink with the same target, unless ``-L`` asks for the target's
    bytes; a hard link of a file is a byte copy through the dispatcher.
    Under ``-f`` a destination that is the source's own name is refused
    as GNU's ``are the same file`` before any backup or removal, since
    removing it would remove the source; GNU waives that when a backup
    keeps the original, so ``ln -sfb a a`` still goes through.

    Args:
        links (NamespaceReader): the link table as the session sees it.
        dispatch (DispatchFn): op dispatcher.
        cwd (str): session working directory.
        plan (LinkPlan): the link to make.
        flags (LnFlags): the parsed flags.
        errors (list[str]): stderr lines, appended in place.
        out (list[str]): ``-v`` lines, appended in place.
        opened (list[ByteSource | None]): the copy's source once it is open,
            for the caller to close however this returns.
    """
    kind = "symbolic link" if flags.symbolic else "hard link"
    typed = plan.link_typed
    target_typed = word_text(plan.source)
    link_target: str | None = None
    source: PathSpec | None = None
    data: ByteSource | None = None
    crossing = False
    refusal = await _walk_refusal(links, dispatch, cwd, plan, flags)
    if refusal is not None:
        errors.append(refusal)
        return
    if flags.symbolic:
        link_target = target_typed
        if flags.relative:
            # --relative: rewrite the target relative to the link's own
            # directory so the link stays valid addressed from anywhere.
            # GNU canonicalizes existing symlink components of both ends
            # first, so an aliased directory resolves to its real path
            # (the link survives the alias being moved/removed); a loop
            # falls back to the lexical answer.
            link_dir = posixpath.dirname(plan.link_abs) or "/"
            target_abs = abs_path(plan.source, cwd)
            try:
                target_abs = links.follow(target_abs)
                link_dir = links.follow(link_dir)
            except CycleError:
                pass
            link_target = posixpath.relpath(target_abs, link_dir)
    else:
        src_abs = operand_abs(links, plan.source, cwd)
        if links.is_link(src_abs) and not flags.logical:
            link_target = links.readlink(src_abs)
        else:
            source, refusal = await _source_path(
                links, dispatch, src_abs, target_typed, typed, flags
            )
            if refusal is not None:
                errors.append(refusal)
                return
        reached = source.virtual if source is not None else src_abs
        crossing = _crosses(links, reached, plan.link_abs)

    async def staged() -> bool:
        """Stage a copy's bytes once the name passed every check that
        refuses it, before the first change there (a backup, -f's
        removal, the write)."""
        nonlocal data
        if source is None or data is not None:
            return True
        data, refusal = await _staged_source(dispatch, source, target_typed)
        if refusal is not None:
            errors.append(refusal)
            return False
        opened.append(data)
        changed, _ = await _name_refusal(
            links, dispatch, cwd, plan, flags, True
        )
        if changed is not None:
            errors.append(changed)
        return changed is None

    if links.is_mount(plan.link_abs):
        errors.append(f"ln: failed to create {kind} '{typed}': File exists\n")
        return
    link_spec = PathSpec.from_str_path(plan.link_abs)
    backs = flags.backup not in (None, "none")
    if typed.endswith("/"):
        refusal = await _slash_refusal(links, dispatch, plan, flags, kind)
        if refusal is not None:
            errors.append(refusal)
            return
    backup_note = ""
    refusal, occupied = await _name_refusal(
        links, dispatch, cwd, plan, flags, source is not None or crossing
    )
    if refusal is not None:
        errors.append(refusal)
        return
    if crossing:
        # link(2) meets the name's parent and an occupied name before the
        # other filesystem, and -f and -b get as far as the link, which
        # leaves the name as it was (coreutils 9.7 over a tmpfs).
        why = await absent_dest_error(
            partial(dispatch_stat, dispatch), link_spec
        )
        errors.append(
            _refused(flags, typed, target_typed, why)
            if why is not None
            else f"ln: failed to create {kind} '{typed}' => "
            f"'{target_typed}': {posix_phrase(FsCondition.EXDEV)}\n"
        )
        return
    if occupied and backs:
        backup = await backup_target(
            lambda p: path_readdir(dispatch, p.virtual),
            link_spec,
            flags.backup or "existing",
            flags.suffix,
        )
        if backup is not None:
            if not await staged():
                return
            try:
                await dispatch("rename", link_spec, dst=backup)
            except OSError as exc:
                errors.append(
                    f"ln: cannot backup '{typed}': {fs_strerror(exc)}\n"
                )
                return
            backup_note = f"'{typed}{backup.virtual[len(plan.link_abs) :]}' ~ "
            occupied = False
    elif flags.force:
        # GNU -f is "remove the destination, then link", which is why it
        # replaces a regular file and not only a link. The dispatcher refuses
        # an occupied name (symlink(2)'s EEXIST), so the removal is what
        # makes the flag work rather than a formality; a destination
        # that is not there is what -f is for, so its miss is the
        # expected case and not an error. unlink(2) refuses a directory
        # (EISDIR); a backend that would remove one is never asked.
        if not await staged():
            return
        try:
            await dispatch("unlink", link_spec)
        except (FileNotFoundError, NotADirectoryError):
            pass
        except IsADirectoryError:
            errors.append(f"ln: {typed}: cannot overwrite directory\n")
            return
        except DotWalkLoop:
            errors.append(
                _refused(flags, typed, target_typed, FsCondition.ELOOP)
            )
            return
        except PermissionError as exc:
            # GNU's lstat passed; making the link over it is refused.
            arrow = "" if flags.symbolic else f" => '{target_typed}'"
            errors.append(
                f"ln: failed to create {kind} '{typed}'{arrow}: "
                f"{fs_strerror(exc)}\n"
            )
            return
        occupied = False
    if occupied:
        errors.append(f"ln: failed to create {kind} '{typed}': File exists\n")
        return
    if link_target is None:
        # A byte copy lands through the backend's write, which on a
        # keyed store makes the key whatever stands above it. ln is not
        # mkdir -p, so the parent chain of the name (absent by now) is
        # judged first, as cp judges its destination's; the dispatcher judges
        # a symlink's itself.
        why = await absent_dest_error(
            partial(dispatch_stat, dispatch), link_spec
        )
        if why is not None:
            errors.append(_refused(flags, typed, target_typed, why))
            return
    if not await staged():
        return
    refusal = await _create_link(
        dispatch, link_spec, link_target, data, flags, typed, target_typed
    )
    if refusal is not None:
        errors.append(refusal)
        return
    if flags.verbose:
        # A symlink reports the target it stored (relative under -r); a
        # hard link reports its source as typed.
        shown = link_target if flags.symbolic and link_target else target_typed
        arrow = "->" if flags.symbolic else "=>"
        out.append(f"{backup_note}'{typed}' {arrow} '{shown}'\n")


async def handle_ln(
    namespace: Namespace,
    dispatch: DispatchFn,
    session: SessionState,
    args: list[str | PathSpec],
    elsewhere: (
        Callable[[list[LinkPlan], LnFlags], Awaitable[Result | None]] | None
    ) = None,
) -> Result:
    """ln [OPTION]... TARGET... : GNU ln over the namespace and the dispatcher.

    ``-s`` makes a namespace symbolic link. Without it mirage has no hard
    link to offer, so the "link" is a byte copy through the dispatcher, with
    one faithful exception: a hard link of a symlink is the link itself
    (GNU's default, ``-P``), so it becomes a second symlink with the same
    target, and ``-L`` copies the target's bytes instead.

    The operand grammar is GNU's: ``-t DIR``, a trailing directory
    operand, a single operand (into the cwd) and ``-T``; a destination
    that is a link to a directory is dereferenced unless ``-n``. ``-b``,
    ``--backup=CONTROL`` and ``-S`` move an occupant aside before the
    link is made; ``-f`` removes it. ``-d``/``-F`` only change the
    wording of the refusal a directory source gets, since nobody is root
    here. Every write is a dispatch op, so session grants and admission
    policies fire at the dispatcher; this handler keeps the operand semantics
    and renders refusals in ln's own words.

    Args:
        namespace (Namespace): addressing authority holding the link table.
        dispatch (DispatchFn): op dispatcher.
        session (SessionState): session whose cwd resolves relative operands.
        args (list[str | PathSpec]): args after the command name.
        elsewhere (Callable | None): runs the whole ln where its planned
            links land instead, answering None to leave it here.
    """
    asked = standard_answer("ln", args)
    if asked is not None:
        return asked
    parsed = parse_command(
        SPECS["ln"], [word_text(a) for a in args], session.cwd, "ln"
    )
    refusal = option_refusal(parsed)
    if refusal is not None:
        return fail("ln", refusal[0], refusal[1])
    fl = FlagView(parse_to_kwargs(parsed), spec=SPECS["ln"])
    try:
        flags = parse_flags(fl)
    except UsageError as exc:
        return fail("ln", f"{exc}\n", exc.exit_code)
    operands, target_typed = operand_words(args)
    if not operands:
        return fail("ln", f"ln: missing file operand\n{usage_hint('ln')}\n")
    # GNU's order: the operand count first, then -r, then the -T/-t clash.
    if flags.relative and not flags.symbolic:
        return fail("ln", "ln: cannot do --relative without --symbolic\n")
    raw_dir = fl.raw("target_directory")
    target_dir = (
        raw_dir.virtual
        if isinstance(raw_dir, PathSpec)
        else (raw_dir if isinstance(raw_dir, str) else None)
    )
    if target_dir is not None and flags.no_target:
        return fail(
            "ln",
            "ln: cannot combine --target-directory and "
            "--no-target-directory\n",
        )
    links = namespace.session_links(session)
    plans, refused = await plan_links(
        links,
        dispatch,
        session.cwd,
        operands,
        target_dir,
        target_typed,
        flags,
    )
    if refused is not None:
        return fail("ln", refused)
    if elsewhere is not None:
        ran = await elsewhere(plans, flags)
        if ran is not None:
            return ran
    errors: list[str] = []
    out: list[str] = []
    for plan in plans:
        await make_link(links, dispatch, session.cwd, plan, flags, errors, out)
    return result(
        "ln",
        out=encode_text("".join(out)) or None,
        exit_code=1 if errors else 0,
        stderr="".join(errors) or None,
    )
