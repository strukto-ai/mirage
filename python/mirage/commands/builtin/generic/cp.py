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
import errno
import logging
from collections import deque
from collections.abc import (
    AsyncIterator,
    Awaitable,
    Callable,
    Iterable,
    Sequence,
)
from dataclasses import dataclass, field, replace
from functools import partial
from itertools import takewhile
from typing import Any, overload

from mirage.commands.builtin.utils.backup import backup_control, backup_target
from mirage.commands.builtin.utils.constants import DEFAULT_BACKUP_SUFFIX
from mirage.commands.builtin.utils.copy import (
    STAT_REFUSALS,
    backend_key_default,
    copy_targets,
    is_directory,
    path_exists,
    typed_name,
)
from mirage.commands.builtin.utils.links import (
    name_location,
    stdin_link,
    typed_link,
)
from mirage.commands.builtin.utils.paths import (
    absent_dest_error,
    descendant_path,
    entry_kind,
    followed_target,
    nearest_ancestor,
    spelled_from,
)
from mirage.commands.builtin.utils.stream import (
    attached_stat,
    is_stdin,
    resolve_source,
    stdin_by_name,
)
from mirage.commands.builtin.utils.tree import before_full_walk
from mirage.commands.config import Context
from mirage.commands.errors import UsageError
from mirage.commands.spec import SPECS
from mirage.commands.spec.flag_view import FlagView
from mirage.commands.spec.types import FlagValue
from mirage.commands.spec.usage import (
    extra_operand_error,
    usage_hint,
    word_refusal_error,
)
from mirage.commands.spec.word_choice import WordMatch, match_word
from mirage.concurrency.limiter import ConcurrencyLimiter
from mirage.context import DEFAULT_UMASK, session_umask
from mirage.context.session_context import copying, reset_caller
from mirage.errors.classify import classify
from mirage.errors.constants import FS_ERRORS
from mirage.errors.fs import (
    enoent,
    error_virtual_path,
    fs_strerror,
    is_aborting,
    strerror_of,
)
from mirage.errors.posix import posix_phrase
from mirage.errors.types import (
    DotWalkLoop,
    DotWalkMissing,
    FsCondition,
    NoMountError,
    OperationNotSupportedError,
    WalkDeclinedError,
)
from mirage.io.async_line_iterator import AsyncLineIterator
from mirage.io.spool import ByteSpool
from mirage.io.stream import close_quietly, prime_stream
from mirage.io.types import ByteSource, IOResult
from mirage.runtime.types import DispatchFn
from mirage.shell.bytes import encode_text
from mirage.types import (
    LINK_TARGET_KEY,
    CopyDeref,
    CopyStrategy,
    FileStat,
    FileType,
    LineFacts,
    NativeCopy,
    NativeMove,
    PathSpec,
    PrimitiveCopy,
    PrimitiveMove,
    ReaddirFn,
    ReadStreamFn,
    StatFn,
)
from mirage.utils.dates import iso_timestamp
from mirage.utils.mode import DEFAULT_DIR_MODE, DEFAULT_FILE_MODE
from mirage.utils.path import CycleError, parent, resolve_path
from mirage.utils.quote import shell_quote_always
from mirage.view.namespace_view import followed_stat
from mirage.view.types import LinkView, MountRoot
from mirage.workspace.planner.constants import WALK_ROWS
from mirage.workspace.planner.walk import SiblingReads

_logger = logging.getLogger(__name__)

UPDATE_MODES = ("all", "none", "none-fail", "older")
# What --sparse and --reflink take, in the order cp lists each.
SPARSE_MODES = ("never", "auto", "always")
REFLINK_MODES = ("auto", "always", "never")
_CONTEXT_IGNORED = (
    "cp: warning: ignoring --context; it requires an SELinux-enabled kernel"
)
# What --preserve and --no-preserve name, in the order cp lists them.
PRESERVE_ATTRS = (
    "mode",
    "timestamps",
    "ownership",
    "links",
    "context",
    "xattr",
    "all",
)
# What -p and a bare --preserve keep; -a keeps every one.
_DEFAULT_KEEP = frozenset({"mode", "ownership", "timestamps"})
_ALL_KEEP = frozenset(PRESERVE_ATTRS) - {"all"}
_NO_SELINUX = (
    "cp: cannot preserve security context without an SELinux-enabled kernel"
)
# What cp's option loop checks as it takes each option, in the order typed.
_LOOP_CHECKED = (
    "update",
    "sparse",
    "reflink",
    "context",
    "preserve",
    "no_preserve",
    "target_directory",
)
SPECIAL_FILE_NOUNS = {
    FileType.FIFO: "fifo",
    FileType.CHAR_DEVICE: "special file",
    FileType.BLOCK_DEVICE: "special file",
    FileType.SOCKET: "special file",
}


@dataclass(frozen=True, slots=True)
class CpFlags:
    """The cp flag bag, parsed once.

    The fields from ``preserve`` on are:

    Args:
        preserve (frozenset[str]): the attributes ``-p``, ``-a``,
            ``--preserve`` and ``--no-preserve`` keep, in the order typed.
        default_mode (bool): a ``--no-preserve`` took the mode away: a
            new copy is made with the default mode under the umask, not
            its source's.
        parents (bool): ``--parents``; each source lands under the
            destination at the name it was typed as.
        link (str | None): ``hard`` for ``-l``, ``symbolic`` for ``-s``.
        remove_destination (bool): ``--remove-destination``; a file at
            the destination is removed before the copy, a link standing
            there replaced rather than written through.
        attributes_only (bool): ``--attributes-only``; no bytes move.
        force (bool): ``-f``; under ``-s``, a file at the destination
            is replaced by the link.
        sparse (str): ``--sparse``'s word. No mount keeps holes, so it
            only changes what ``--debug`` reports.
        reflink (str): ``--reflink``'s word. No mount clones a file, so
            ``always`` refuses every file it would copy.
        warnings (tuple[str, ...]): what the options earned before any
            file was looked at, in the order typed.
    """

    recursive: bool = False
    no_clobber: bool = False
    interactive: bool = False
    verbose: bool = False
    debug: bool = False
    update: str | None = None
    backup: str | None = None
    suffix: str = DEFAULT_BACKUP_SUFFIX
    target_dir: PathSpec | None = None
    no_target_dir: bool = False
    dereference: CopyDeref = CopyDeref.ALWAYS
    preserve: frozenset[str] = frozenset()
    default_mode: bool = False
    parents: bool = False
    link: str | None = None
    remove_destination: bool = False
    attributes_only: bool = False
    force: bool = False
    sparse: str = "auto"
    reflink: str = "auto"
    warnings: tuple[str, ...] = ()


@dataclass(frozen=True, slots=True)
class TransferLinks:
    """Namespace symlink facts and dispatcher primitives for cp and mv.

    Links live above every backend, so a tree copy recreates each by name.

    Attributes:
        links (LinkView): the namespace's symlink facts.
        dispatch (DispatchFn): the dispatcher, through which a link is made.
        cwd (str): the directory a typed operand resolves against.
        relay (PrimitiveCopy): the dispatcher's own transfer primitives, which
            copy what a followed link leads to on whatever mount it lives.
        relay_stat (StatFn): the dispatcher's stat, for the same walk.
        owns (Callable[[str], bool] | None): whether the mount the copy
            runs on serves a path; None where every path is its own.
        content (PrimitiveCopy | None): what copies the bytes the relay
            would, under ``--attributes-only`` none; None for the relay.
            A backup always goes through the relay.
    """

    links: LinkView
    dispatch: DispatchFn
    cwd: str
    relay: PrimitiveCopy
    relay_stat: StatFn
    owns: Callable[[str], bool] | None = None
    content: PrimitiveCopy | None = None


# Each option of cp's link policy, and what it asks for; the last typed
# wins (coreutils 9.7: `-L -P` copies the link, `-P -L` what it names).
_DEREF_OPTIONS = {
    "dereference": CopyDeref.ALWAYS,
    "no_dereference": CopyDeref.NEVER,
    "H": CopyDeref.COMMAND_LINE,
    "d": CopyDeref.NEVER,
    "archive": CopyDeref.NEVER,
}


@dataclass(frozen=True, slots=True)
class TransferPolicy:
    """Per-entry overwrite policy shared by cp and mv.

    Args:
        cmd_name (str): Command name for error prefixes.
        no_clobber (bool): ``-n``; skip existing targets silently.
        update (str | None): ``--update`` mode (``all``/``none``/
            ``none-fail``/``older``), or None.
        backup (str | None): Canonical backup control, or None.
        suffix (str): Simple-backup suffix.
        ask (Callable | None): ``-i``'s question for one target, None
            when the command does not ask.
        rename (Callable | None): renames a file aside on its own mount
            for its backup, as GNU's cp does, so the backup keeps its
            times and mode and the copy makes a new file; None copies
            it.
    """

    cmd_name: str
    no_clobber: bool = False
    update: str | None = None
    backup: str | None = None
    suffix: str = DEFAULT_BACKUP_SUFFIX
    ask: Callable[[PathSpec], Awaitable[bool]] | None = None
    rename: Callable[[PathSpec, PathSpec], Awaitable[None]] | None = None


@dataclass(slots=True)
class Keeper:
    """What a copy carries from its source, set through the dispatcher
    from the source's stat: what ``-p``, ``-a`` and ``--preserve`` keep
    and, where no mode is kept, the mode a new copy is made with.

    A file's attributes are set once its copy is made. A directory's
    wait for the end of the line and go the deepest first, so the copies
    made into it do not move its times again, set on the way out of the
    directory. A field the source does not report (a folder an object
    store keeps no time for answers an empty one) is left as the copy
    has it, and one the destination refuses is logged and the copy
    kept.

    Without a kept mode, a file or directory the copy makes takes the
    source's permission bits under the umask, as ``open`` and ``mkdir``
    make it, and one that stood there keeps its own. Only a mode that
    differs from what a new one shows costs a call.

    Args:
        keep (frozenset[str]): ``mode``, ``ownership``, ``timestamps``
            and ``xattr``, those asked for.
        stat (StatFn): the sources' stat.
        dispatch (DispatchFn): sets the attributes.
        umask (int | None): the creation mask a new copy's mode is
            under; None leaves every new copy as its store makes it.
        default_mode (bool): a new copy is owed the default mode under
            the umask, not its source's (``--no-preserve=mode``).
        dirs (list[tuple[PathSpec, PathSpec]]): each directory made or
            merged into and its source, in the order met.
        fresh (dict[str, int]): the mode each new copy is owed, by its
            path.
    """

    keep: frozenset[str]
    stat: StatFn
    dispatch: DispatchFn
    umask: int | None = None
    default_mode: bool = False
    dirs: list[tuple[PathSpec, PathSpec]] = field(default_factory=list)
    fresh: dict[str, int] = field(default_factory=dict)

    @property
    def per_entry(self) -> bool:
        """Whether a copy must go entry by entry: for what this keeps, or
        for a umask other than the default, which a store's one-call tree
        copy, made under its own, would not apply."""
        return bool(self.keep) or (
            self.umask is not None and self.umask != DEFAULT_UMASK
        )

    async def prepare(
        self, src: PathSpec, dst: PathSpec, made: bool = False
    ) -> None:
        """Note the mode a copy about to be made is owed: its source's
        under the umask, where that is not what a new one shows and
        nothing stands at the destination yet.

        Args:
            src (PathSpec): the source.
            dst (PathSpec): where its copy goes.
            made (bool): the copy is a directory known to be new.
        """
        if self.umask is None or "mode" in self.keep:
            return
        try:
            info = await self.stat(src)
            is_dir = info.type == FileType.DIRECTORY
            if self.default_mode:
                bits = 0o777 if is_dir else 0o666
            elif info.mode is None:
                return
            else:
                bits = info.mode
            mode = bits & 0o777 & ~self.umask
            shown = DEFAULT_DIR_MODE if is_dir else DEFAULT_FILE_MODE
            if mode == shown or (
                not made and await path_exists(self.stat, dst)
            ):
                return
        except FS_ERRORS as exc:
            _logger.debug("cp: mode of %s not read: %s", src.virtual, exc)
            return
        self.fresh[dst.virtual] = mode

    async def made_dir(self, src: PathSpec, dst: PathSpec) -> None:
        """Note a directory the copy made, whose attributes are set on
        the way out of it.

        Args:
            src (PathSpec): the source directory.
            dst (PathSpec): the directory made.
        """
        await self.prepare(src, dst, made=True)
        self.dirs.append((src, dst))

    async def copied(self, src: PathSpec, dst: PathSpec) -> None:
        """Set a copy's kept attributes from its source, or the mode a
        new one is owed.

        Args:
            src (PathSpec): the source.
            dst (PathSpec): its copy.
        """
        owed = self.fresh.pop(dst.virtual, None)
        if not self.keep and owed is None:
            return
        try:
            if owed is not None:
                await self.dispatch("setattr", dst, mode=owed)
            if not self.keep:
                return
            info = await self.stat(src)
            fields: dict[str, Any] = {}
            if "mode" in self.keep and info.mode is not None:
                fields["mode"] = info.mode & 0o7777
            if "ownership" in self.keep:
                fields.update(uid=info.uid, gid=info.gid)
            if "timestamps" in self.keep:
                fields.update(mtime=info.modified, atime=info.atime)
            kept = {k: v for k, v in fields.items() if v not in (None, "")}
            if kept:
                await self.dispatch("setattr", dst, **kept)
            if "xattr" in self.keep:
                names, _ = await self.dispatch("listxattr", src)
                for name in names:
                    value, _ = await self.dispatch("getxattr", src, name=name)
                    await self.dispatch(
                        "setxattr", dst, name=name, value=value
                    )
        except FS_ERRORS as exc:
            _logger.debug(
                "cp: attributes of %s not kept on %s: %s",
                src.virtual,
                dst.virtual,
                exc,
            )

    async def finish(self) -> None:
        """Set the directories' attributes, the deepest first, a folder
        several sources merge into from the last of them."""
        done: set[str] = set()
        for src, dst in reversed(self.dirs):
            if dst.virtual in done:
                continue
            done.add(dst.virtual)
            await self.copied(src, dst)


async def _nothing(path: PathSpec) -> AsyncIterator[bytes]:
    """No bytes, for a copy ``--attributes-only`` makes without reading.

    Args:
        path (PathSpec): the source, never read.
    """
    empty: tuple[bytes, ...] = ()
    for chunk in empty:
        yield chunk


async def _made_empty(
    stat: StatFn, dispatch: DispatchFn, dst: PathSpec
) -> bool:
    """Make an empty file where none stands, and say whether it did;
    one that stands keeps its bytes, as ``--attributes-only`` leaves them.

    Args:
        stat (StatFn): stats the destination.
        dispatch (DispatchFn): writes the empty file.
        dst (PathSpec): the destination.
    """
    if await path_exists(stat, dst):
        return False
    await dispatch("write", dst, data=b"")
    return True


async def _empty_copy(
    stat: StatFn,
    dispatch: DispatchFn,
    src: PathSpec,
    dst: PathSpec,
) -> None:
    """A copy under ``--attributes-only``, which makes an empty file
    where none stands; its mode is the keeper's, as any new copy's is.

    Args:
        stat (StatFn): stats the destination.
        dispatch (DispatchFn): writes the empty file.
        src (PathSpec): the source, never read.
        dst (PathSpec): the destination.
    """
    await _made_empty(stat, dispatch, dst)


async def _empty_write(
    stat: StatFn,
    dispatch: DispatchFn,
    dst: PathSpec,
    data: ByteSource | None = None,
) -> None:
    """A primitive write under ``--attributes-only``.

    Args:
        stat (StatFn): stats the destination.
        dispatch (DispatchFn): writes the empty file.
        dst (PathSpec): the destination.
        data (ByteSource | None): the source's bytes, none here.
    """
    await _made_empty(stat, dispatch, dst)


@overload
def attributes_only(
    strategy: PrimitiveCopy, stat: StatFn, dispatch: DispatchFn
) -> PrimitiveCopy: ...


@overload
def attributes_only(
    strategy: CopyStrategy, stat: StatFn, dispatch: DispatchFn
) -> CopyStrategy: ...


def attributes_only(
    strategy: CopyStrategy, stat: StatFn, dispatch: DispatchFn
) -> CopyStrategy:
    """The copy ``--attributes-only`` makes: no bytes are read or moved,
    a destination file that is not there is made empty with the mode a
    new copy gets, and directories are made as any copy makes them. A
    primitive copy makes each file through its store-to-store ``copy``,
    which goes first, so its read and write stay empty.

    Args:
        strategy (CopyStrategy): the copy it stands in for.
        stat (StatFn): stats a source or a destination.
        dispatch (DispatchFn): writes an empty file.
    """
    copy = partial(_empty_copy, stat, dispatch)
    if isinstance(strategy, PrimitiveCopy):
        return replace(
            strategy,
            read=_nothing,
            write=partial(_empty_write, stat, dispatch),
            copy=copy,
        )
    return replace(strategy, copy=copy, dir_copy=None)


def prompter(
    cmd_name: str,
    stdin: ByteSource | None,
    errors: list[str],
    accepted: list[str],
) -> Callable[[PathSpec], Awaitable[bool]]:
    """GNU's ``-i``: ask on stderr before replacing a target and read one
    line of stdin as the answer. Only a line starting with ``y`` or ``Y``
    is yes (rpmatch in the C locale); the end of input is no.

    Args:
        cmd_name (str): ``cp`` or ``mv``.
        stdin (ByteSource | None): the command's standard input.
        errors (list[str]): the stderr record the question joins.
        accepted (list[str]): the targets answered yes, which are no
            failure.
    """
    replies = AsyncLineIterator(stdin) if stdin is not None else None

    async def ask(target: PathSpec) -> bool:
        errors.append(
            f"{cmd_name}: overwrite {shell_quote_always(target.raw_path)}? "
        )
        reply = await replies.readline() if replies is not None else None
        if reply is None or reply[:1] not in (b"y", b"Y"):
            return False
        accepted.append(target.virtual)
        return True

    return ask


def stderr_of(errors: list[str]) -> bytes | None:
    """The collected messages as stderr: one per line, except that a
    question leaves the cursor after it, as a terminal prompt does.

    Args:
        errors (list[str]): the messages, in order.
    """
    if not errors:
        return None
    return encode_text(
        "".join(
            line if line.endswith("? ") else f"{line}\n" for line in errors
        )
    )


def update_gates(mode: str | None) -> bool:
    """Whether an ``--update`` mode can skip or fail an individual entry.

    ``all`` copies unconditionally, so it needs no per-entry decision and
    must not cost a target probe or forfeit a whole-tree ``dir_copy``.

    Args:
        mode (str | None): Update mode from ``update_mode``.
    """
    return mode is not None and mode != "all"


def backup_displaces(control: str | None) -> bool:
    """Whether a backup control actually moves an existing target aside.

    ``none`` is a no-op control, so it needs no per-entry decision.

    Args:
        control (str | None): Canonical control from ``backup_control``.
    """
    return control is not None and control != "none"


def update_mode(cmd_name: str, fl: FlagView) -> str | None:
    """Resolve ``-u``/``--update[=UPDATE]`` to a GNU update mode.

    Args:
        cmd_name (str): Command name for the invalid-argument error.
        fl (FlagView): Parsed flag view holding ``update``.
    """
    value = fl.raw("update")
    if value in (None, False):
        return None
    if value is True:
        return "older"
    word = str(value)
    match = match_word(word, UPDATE_MODES)
    if isinstance(match, WordMatch):
        return match.word
    raise word_refusal_error(
        cmd_name, "--update", word, UPDATE_MODES, 1, match.kind
    )


def _typed_modes(
    occurrences: Sequence[tuple[str, FlagValue]],
) -> tuple[str | None, str, str, list[str]]:
    """What cp's option loop checks, read in the order typed: the update
    mode, the sparse and reflink words, and the warning each
    ``--context=CTX`` earns on the way.

    cp refuses a word as it reads it, so the first one typed is the one
    reported, after the warnings typed before it: an ``--update``,
    ``--sparse`` or ``--reflink`` word, an attribute ``--preserve`` or
    ``--no-preserve`` names, or a second ``-t``. A bare ``--reflink`` is
    ``always``; ``-Z`` and a bare ``--context`` ask for the default
    context, which changes nothing without SELinux.

    Args:
        occurrences (Sequence[tuple[str, FlagValue]]): the options in
            ``_LOOP_CHECKED``, in the order typed.

    Raises:
        UsageError: the first option cp refuses, after the warnings.
    """
    update: str | None = None
    words = {"sparse": "auto", "reflink": "auto"}
    choices = {"sparse": SPARSE_MODES, "reflink": REFLINK_MODES}
    warnings: list[str] = []
    targets = 0
    for name, value in occurrences:
        if value is None or value is False:
            continue
        try:
            if name == "context":
                if isinstance(value, str):
                    warnings.append(_CONTEXT_IGNORED)
            elif name == "target_directory":
                targets += 1
                if targets > 1:
                    raise UsageError(
                        "cp: multiple target directories specified", 1
                    )
            elif name in ("preserve", "no_preserve"):
                if value is not True:
                    _attr_words(f"--{name.replace('_', '-')}", str(value))
            elif value is True:
                if name == "update":
                    update = "older"
                else:
                    words[name] = "always"
            else:
                allowed = UPDATE_MODES if name == "update" else choices[name]
                match = match_word(str(value), allowed)
                if not isinstance(match, WordMatch):
                    raise word_refusal_error(
                        "cp", f"--{name}", str(value), allowed, 1, match.kind
                    )
                if name == "update":
                    update = match.word
                else:
                    words[name] = match.word
        except UsageError as refused:
            raise _after(warnings, refused) from refused
    return update, words["sparse"], words["reflink"], warnings


async def loop_refusal(
    ctx: Context, refusals: Sequence[tuple[int, str]]
) -> tuple[bytes, int] | None:
    """What cp refuses or warns of among the options typed before a
    refused word.

    GNU cp checks each word as its getopt loop takes it and warns of an
    ignored ``--context`` there, and the loop stops at the first word
    getopt refuses, so `cp --reflink=bogus --nope a b` refuses the word,
    and `cp --context=x --nope a b` warns before getopt's line. What cp
    checks once the loop is done (``--backup``'s word, an SELinux
    context to preserve) is never reached.

    Args:
        ctx (Context): the line's context, its flags as the loop reads
            them.
        refusals (Sequence[tuple[int, str]]): the parser's refusals, each
            as how many tape entries it read before it and the line getopt
            printed for it; cp's loop stops at the first.

    Returns:
        tuple[bytes, int] | None: cp's stderr and exit status, or None
            when nothing before the word is refused or warned of.
    """
    read, line = refusals[0]
    fl = FlagView(ctx.flags, spec=SPECS["cp"])
    try:
        _, _, _, warnings = _typed_modes(
            fl.occurrences_before(read, *_LOOP_CHECKED)
        )
    except UsageError as refused:
        return encode_text(f"{refused}\n"), refused.exit_code
    if not warnings:
        return None
    return encode_text(
        "\n".join([*warnings, line, usage_hint("cp")]) + "\n"
    ), 1


def backup_raw(fl: FlagView) -> str | bool | None:
    """The raw ``-b``/``--backup`` value, absent shapes reading as None.

    The parser lands both spellings on the canonical ``backup`` dest, so
    the key already carries GNU's last-occurrence-wins value.

    Args:
        fl (FlagView): Parsed flag view holding ``backup``.
    """
    value = fl.raw("backup")
    if isinstance(value, (str, bool)):
        return value
    return None


def suffix_flag(fl: FlagView) -> str | None:
    """The ``--suffix`` value, an empty one reading as absent.

    GNU 9.7 ``cp --backup --suffix= f g`` writes the default ``g~``, not
    a backup whose name is the original's.

    Args:
        fl (FlagView): Parsed flag view holding ``suffix``.
    """
    return fl.as_str("suffix") or None


def target_flags(cmd_name: str, fl: FlagView) -> tuple[PathSpec | None, bool]:
    """Resolve ``-t``/``--target-directory`` and ``-T``, rejecting both.

    Args:
        cmd_name (str): Command name for the conflict error.
        fl (FlagView): Parsed flag view.
    """
    raw = fl.raw("target_directory")
    target_dir = raw if isinstance(raw, PathSpec) else None
    no_target = fl.as_bool("no_target_directory")
    if target_dir is not None and no_target:
        raise UsageError(
            f"{cmd_name}: cannot combine --target-directory (-t) and "
            "--no-target-directory (-T)",
            1,
        )
    return target_dir, no_target


def _attr_words(option: str, text: str) -> tuple[frozenset[str], bool]:
    """The attributes one ``--preserve`` or ``--no-preserve`` value
    names, comma-separated, each word or a prefix of one; and whether it
    names ``context`` itself, which ``all`` does not.

    Args:
        option (str): ``--preserve`` or ``--no-preserve``, for the refusal.
        text (str): the value as typed.
    """
    named: set[str] = set()
    context = False
    for word in text.split(","):
        match = match_word(word, PRESERVE_ATTRS)
        if not isinstance(match, WordMatch):
            raise word_refusal_error(
                "cp", option, word, PRESERVE_ATTRS, 1, match.kind
            )
        if match.word == "all":
            named |= _ALL_KEEP
        else:
            named.add(match.word)
            context = context or match.word == "context"
    return frozenset(named), context


def preserved(fl: FlagView) -> frozenset[str]:
    """What ``-p``, ``-a``, ``--preserve`` and ``--no-preserve`` keep, read
    in the order typed, a later one adding to or taking from what the
    earlier ones kept. A security context named outright is refused, as
    it is without SELinux, unless a later option drops it; one
    ``-a`` or ``all`` keeps is left out quietly. Hard links (``links``)
    have nothing to keep here.

    Args:
        fl (FlagView): Flag view constructed with the cp spec.
    """
    kept: set[str] = set()
    required = False
    for name, value in fl.occurrences(
        "p", "archive", "preserve", "no_preserve"
    ):
        if value is False or value is None:
            continue
        if name == "archive":
            kept |= _ALL_KEEP
        elif name == "p" or value is True:
            kept |= _DEFAULT_KEEP
        elif name == "preserve":
            named, context = _attr_words("--preserve", str(value))
            kept |= named
            required = required or context
        else:
            named, _ = _attr_words("--no-preserve", str(value))
            kept -= named
            required = required and "context" not in named
    if required:
        raise UsageError(_NO_SELINUX, 1)
    return frozenset(kept)


def mode_dropped(fl: FlagView) -> bool:
    """Whether a ``--no-preserve`` named the mode, so a new copy takes
    the default mode under the umask rather than its source's (GNU).

    Args:
        fl (FlagView): Flag view constructed with the cp spec.
    """
    return any(
        "mode" in _attr_words("--no-preserve", str(value))[0]
        for _, value in fl.occurrences("no_preserve")
        if isinstance(value, str)
    )


def parse_flags(fl: FlagView) -> CpFlags:
    """Parse the cp flag bag once into a frozen struct.

    ``-f`` is an accepted no-op, ``-i`` asks before each overwrite,
    and ``--strip-trailing-slashes`` is a no-op because PathSpec already
    normalizes trailing slashes. ``-l`` makes a hard link, which here is
    a copy, as ``ln`` makes one; it cannot be typed with ``-s``.

    Args:
        fl (FlagView): Flag view constructed with the cp spec.
    """
    update, sparse, reflink, warnings = _typed_modes(
        fl.occurrences(*_LOOP_CHECKED)
    )
    try:
        return _checked_flags(fl, update, sparse, reflink, tuple(warnings))
    except UsageError as refused:
        raise _after(warnings, refused) from refused


def _after(warnings: Sequence[str], refused: UsageError) -> UsageError:
    """A refusal with the warnings the options earned ahead of it.

    Args:
        warnings (Sequence[str]): what the options earned as read.
        refused (UsageError): what cp refuses the line for.
    """
    if not warnings:
        return refused
    return UsageError("\n".join([*warnings, str(refused)]), refused.exit_code)


def _checked_flags(
    fl: FlagView,
    update: str | None,
    sparse: str,
    reflink: str,
    warnings: tuple[str, ...],
) -> CpFlags:
    """The flags once every word is read: what cp refuses of the options
    together, in its order, then the struct.

    Args:
        fl (FlagView): Flag view constructed with the cp spec.
        update (str | None): the update mode.
        sparse (str): ``--sparse``'s word.
        reflink (str): ``--reflink``'s word.
        warnings (tuple[str, ...]): what the options earned as read.
    """
    if fl.as_bool("link") and fl.as_bool("symbolic_link"):
        raise UsageError(
            "cp: cannot make both hard and symbolic links\n"
            f"{usage_hint('cp')}",
            1,
        )
    suffix = suffix_flag(fl)
    # A backup type cp cannot read is refused after the options that
    # cannot go together, so its refusal waits for those.
    bad_backup: UsageError | None = None
    control: str | None = None
    try:
        control = backup_control("cp", backup_raw(fl), suffix)
    except UsageError as refused:
        bad_backup = refused
    # -i and -n set one answer, so the later of the two wins.
    asking = fl.typed_order("interactive", "no_clobber")
    no_clobber = bool(asking) and asking[-1] == "no_clobber"
    if (
        control is not None
        and control != "none"
        and (no_clobber or update == "none-fail")
    ):
        raise UsageError(
            "cp: --backup is mutually exclusive with -n or "
            f"--update=none-fail\n{usage_hint('cp')}",
            1,
        )
    if reflink == "always" and sparse != "auto":
        raise UsageError(
            "cp: --reflink can be used only with --sparse=auto\n"
            f"{usage_hint('cp')}",
            1,
        )
    if bad_backup is not None:
        raise bad_backup
    target_dir, no_target = target_flags("cp", fl)
    recursive = fl.as_bool("recursive") or fl.as_bool("archive")
    typed = fl.typed_order(*_DEREF_OPTIONS)
    # With no link option a recursive copy copies links as links and any
    # other copy follows them (GNU cp 9.7 with none of -H, -L, -P, -d).
    dereference = (
        _DEREF_OPTIONS[typed[-1]]
        if typed
        else CopyDeref.NEVER
        if recursive
        else CopyDeref.ALWAYS
    )
    return CpFlags(
        recursive=recursive,
        no_clobber=no_clobber,
        interactive=bool(asking) and asking[-1] == "interactive",
        verbose=fl.as_bool("verbose") or fl.as_bool("debug"),
        debug=fl.as_bool("debug"),
        update=update,
        backup=control,
        suffix=suffix if suffix is not None else DEFAULT_BACKUP_SUFFIX,
        target_dir=target_dir,
        no_target_dir=no_target,
        dereference=dereference,
        preserve=preserved(fl),
        default_mode="mode" not in preserved(fl) and mode_dropped(fl),
        parents=fl.as_bool("parents"),
        link=(
            "symbolic"
            if fl.as_bool("symbolic_link")
            else "hard"
            if fl.as_bool("link")
            else None
        ),
        remove_destination=fl.as_bool("remove_destination"),
        attributes_only=fl.as_bool("attributes_only"),
        force=fl.as_bool("force"),
        sparse=sparse,
        reflink=reflink,
        warnings=warnings,
    )


async def _entry_at(dispatch: DispatchFn, spec: PathSpec) -> FileStat | None:
    """What stands at a path, asked through the dispatcher; None where nothing
    does, which is where a new link goes.

    Args:
        dispatch (DispatchFn): the dispatcher.
        spec (PathSpec): the path.
    """
    try:
        there, _ = await dispatch("stat", spec)
    except (FileNotFoundError, NotADirectoryError, DotWalkLoop):
        return None
    return there if isinstance(there, FileStat) else None


async def link_stat(copies: TransferLinks, path: PathSpec) -> FileStat:
    """Stat an entry itself for overwrite and backup decisions.

    Args:
        copies (TransferLinks): Namespace facts and transfer calls.
        path (PathSpec): Entry being transferred or replaced.
    """
    return copies.links.stat_at(path.virtual) or await copies.relay_stat(path)


async def rename_link(
    copies: TransferLinks, src: PathSpec, target: PathSpec
) -> None:
    """Rename through the namespace, including its admission checks.

    Args:
        copies (TransferLinks): Namespace facts and transfer calls.
        src (PathSpec): Entry being renamed.
        target (PathSpec): Destination entry.
    """
    await copies.dispatch("rename", src, dst=target)


async def dest_stat(
    stat: StatFn, copies: TransferLinks | None, path: PathSpec
) -> FileStat:
    """stat(2) of a destination, over a table whose stat is lstat(2).

    cp opens its destination the way open(2) does, through a link at the
    name: a link to a directory is that directory, one to a file is the
    file it writes through, and one that leads nowhere is no destination
    at all (cp then refuses to write through it).

    Args:
        stat (StatFn): the table's stat, a link's own row for a link.
        copies (TransferLinks | None): Namespace facts, None outside a
            workspace, where no link stands anywhere.
        path (PathSpec): the destination.
    """
    links = copies.links if copies is not None else None
    row = await followed_stat(stat, links, path)
    if row.type == FileType.SYMLINK:
        raise enoent(path)
    return row


def link_name(copies: TransferLinks, target: PathSpec) -> PathSpec | None:
    """The destination as the link standing at its name, None where none
    does.

    The router follows a destination to what its link leads to, which is
    what a plain copy writes, through the link. GNU's backup renames the
    destination itself, a link included, and the copy then lands at the
    name, so a backup is made of this and the copy goes here: through
    the mount's own copy, which keeps the source's mode, or through the
    dispatcher where the name sits on another mount (``owns``).

    Args:
        copies (TransferLinks): Namespace facts and transfer calls.
        target (PathSpec): the destination, as the router left it.
    """
    where = name_location(copies.links, target, copies.cwd)
    if where is None or copies.links.stat_at(where) is None:
        return None
    if where == target.virtual:
        return target
    return PathSpec(
        virtual=where,
        directory=where[: where.rfind("/") + 1] or "/",
        vfs_path=where.strip("/"),
        raw_path=target.raw_path,
    )


def link_mover(
    copies: TransferLinks | None, path: PathSpec
) -> NativeMove | None:
    """What backs up a link standing at a tree entry's destination: a
    rename of the link itself, as GNU's backup moves the name aside
    (coreutils 9.7); None where no link stands there.

    Args:
        copies (TransferLinks | None): Namespace facts and transfer calls.
        path (PathSpec): the entry's destination, as the walk spells it.
    """
    if copies is None or copies.links.stat_at(path.virtual) is None:
        return None
    return NativeMove(rename=partial(rename_link, copies))


async def link_in_the_way(
    copies: TransferLinks | None,
    entry: PathSpec,
    entry_dst: PathSpec,
    meets_name: bool,
    lines: list[str] | None,
) -> str | None:
    """GNU's refusal of a tree entry whose destination holds a link the
    copy would write through: one leading back to the entry is the same
    file, and one leading nowhere is not written through, ``-v`` naming
    the copy first; None where the copy goes ahead (coreutils 9.7).

    A copy that meets the name rather than writing through it, a ``-l``
    link, a backup or ``--remove-destination``, deals with the link
    itself and is never refused here.

    Args:
        copies (TransferLinks | None): Namespace facts and transfer calls.
        entry (PathSpec): the file being copied.
        entry_dst (PathSpec): its destination, as the walk spells it.
        meets_name (bool): whether the copy deals with the name itself.
        lines (list[str] | None): verbose output.
    """
    if (
        meets_name
        or copies is None
        or copies.links.stat_at(entry_dst.virtual) is None
    ):
        return None
    if copies.links.resolve(entry_dst.virtual) == copies.links.resolve(
        entry.virtual
    ):
        return same_file_error("cp", entry, entry_dst)
    try:
        led = await copies.links.target_stat(entry_dst.virtual)
    except FS_ERRORS as exc:
        # A target it may not stat leads somewhere: the copy's own gates
        # meet the refusal and name it.
        _logger.debug(
            "cp: link at %s not followed: %s", entry_dst.virtual, exc
        )
        return None
    if led is not None:
        return None
    if lines is not None:
        lines.append(transfer_line(entry, entry_dst, None))
    return f"cp: not writing through dangling symlink '{entry_dst.raw_path}'"


async def make_link(
    copies: TransferLinks,
    src: PathSpec,
    target: PathSpec,
    text: str,
    policy: TransferPolicy,
    errors: list[str],
    lines: list[str] | None,
    refuse_link: Callable[[PathSpec, PathSpec], Awaitable[bool]] | None = None,
) -> bool:
    """Copy a symlink through the shared overwrite and backup policy.

    Args:
        copies (TransferLinks): Namespace facts and transfer calls.
        src (PathSpec): The link being copied.
        target (PathSpec): Its destination entry, without dereferencing.
        text (str): Link target verbatim.
        policy (TransferPolicy): Per-entry overwrite policy.
        errors (list[str]): Per-entry errors.
        lines (list[str] | None): Optional verbose output.
        refuse_link (Callable | None): refuses a ``-l`` link of the
            symlink itself that would leave its mount, once the
            overwrite gates let it through.

    Returns:
        bool: Whether the link was created; False on a skip or error.
    """
    stat = partial(link_stat, copies)
    target_link = copies.links.stat_at(target.virtual)
    there = target_link or await _entry_at(copies.dispatch, target)
    if there is not None and there.type == FileType.DIRECTORY:
        # A backup moves no directory aside, so the link's own create
        # meets it (coreutils 9.7).
        errors.append(
            f"{policy.cmd_name}: cannot create symbolic link "
            f"'{target.raw_path}': {posix_phrase(FsCondition.EEXIST)}"
            if backup_displaces(policy.backup)
            else type_mismatch_error(policy.cmd_name, src, target, False)
        )
        return False
    if not await overwrite_gate(policy, stat, src, target, errors):
        return False
    if refuse_link is not None and await refuse_link(src, target):
        return False
    backup, ok = await make_backup(
        policy,
        (
            NativeMove(rename=partial(rename_link, copies))
            if target_link is not None
            else copies.relay
        ),
        stat,
        copies.relay.readdir,
        target,
        errors,
        copies,
        src,
    )
    if not ok:
        return False
    if lines is not None:
        lines.append(transfer_line(src, target, backup, policy.cmd_name))
    try:
        if await path_exists(stat, target):
            await copies.dispatch("unlink", target)
        await copies.dispatch("symlink", target, target=text)
    except FS_ERRORS as exc:
        errors.append(
            f"{policy.cmd_name}: cannot create symbolic link "
            f"'{target.raw_path}': {fs_strerror(exc)}"
        )
        return False
    return True


async def copy_tree_links(
    copies: TransferLinks,
    deref: CopyDeref,
    src: PathSpec,
    target: PathSpec,
    errors: list[str],
    lines: list[str] | None,
    policy: TransferPolicy,
    seen: tuple[str, ...] = (),
    blocked: Sequence[str] = (),
    refuse_link: Callable[[PathSpec, PathSpec], Awaitable[bool]] | None = None,
    keeper: Keeper | None = None,
    clone: Callable[[PathSpec, PathSpec], Awaitable[None]] | None = None,
) -> None:
    """Recreate the links below a copied directory, which its copy could
    not see.

    Without ``-L`` each lands as a link with its target verbatim, dangling
    and looping ones included. Under ``-L`` each is what it leads to: a
    file's bytes, a directory's whole tree (the links below it included),
    and ``cannot stat`` for one that leads nowhere or loops (coreutils
    9.7). A link that leads back into a tree being copied is refused as
    GNU names it, ``cannot copy cyclic symbolic link``, rather than
    copied until the name is too long, which is where GNU stops.

    Args:
        copies (TransferLinks): the namespace's links and the dispatcher.
        deref (CopyDeref): the line's link policy.
        src (PathSpec): the copied directory.
        target (PathSpec): where it was copied to.
        errors (list[str]): per-entry diagnostics.
        lines (list[str] | None): ``-v``'s lines, None without ``-v``.
        policy (TransferPolicy): Per-entry overwrite and backup policy.
        seen (tuple[str, ...]): the directories being copied above this
            one, which a followed link must not lead back into.
        blocked (Sequence[str]): source directories whose trees the copy
            left out, so their links are left out too.
        refuse_link (Callable | None): refuses a ``-l`` link, of a link
            or of what it leads to, that would leave its mount.
        keeper (Keeper | None): sets what each copy of a followed link
            carries from what it leads to.
        clone (Callable | None): refuses a followed file
            ``--reflink=always`` wants cloned (``refuse_clone``).
    """
    base = src.virtual.rstrip("/") or "/"
    dst_base = target.virtual.rstrip("/")
    # Under --attributes-only a backup renames the destination aside, so
    # the copy then makes a new empty file, as the line's own copy does.
    aside = (
        NativeMove(rename=partial(rename_link, copies))
        if copies.content is not None
        else None
    )
    shown_src = src.raw_path.rstrip("/") or src.raw_path
    shown_dst = target.raw_path.rstrip("/") or target.raw_path
    below = sorted(copies.links.subtree(base), key=lambda row: row[0])
    for virtual, row in below:
        if any(within(virtual, root) for root in blocked):
            continue
        rel = virtual[len(base.rstrip("/")) + 1 :]
        landing = f"{dst_base}/{rel}"
        shown = f"{shown_src}/{rel}"
        if deref is not CopyDeref.ALWAYS:
            text = str(row.extra.get(LINK_TARGET_KEY) or "")
            await make_link(
                copies,
                replace(PathSpec.from_str_path(virtual), raw_path=shown),
                replace(
                    PathSpec.from_str_path(landing),
                    raw_path=f"{shown_dst}/{rel}",
                ),
                text,
                policy,
                errors,
                lines,
                refuse_link,
            )
            continue
        try:
            resolved = copies.links.resolve(virtual)
        except CycleError:
            errors.append(
                f"cp: cannot stat '{shown}': {posix_phrase(FsCondition.ELOOP)}"
            )
            continue
        leads = await copies.links.target_stat(virtual)
        if leads is None:
            errors.append(
                f"cp: cannot stat '{shown}': "
                f"{posix_phrase(FsCondition.ENOENT)}"
            )
            continue
        placed = replace(
            PathSpec.from_str_path(landing), raw_path=f"{shown_dst}/{rel}"
        )
        if leads.type != FileType.DIRECTORY:
            entry = replace(PathSpec.from_str_path(resolved), raw_path=shown)
            await copy_entries(
                "cp",
                copies.content or copies.relay,
                copies.relay_stat,
                entry,
                placed,
                [(entry, leads.type)],
                errors,
                policy=policy,
                lines=lines,
                copies=copies,
                aside=aside,
                refuse_link=refuse_link,
                keeper=keeper,
                clone=clone,
            )
            continue
        inside = resolved.rstrip("/") or "/"
        followed = replace(PathSpec.from_str_path(inside), raw_path=shown)
        # A directory that leads to its own destination is one file,
        # unless the copy deals with each name below it instead: -n and
        # --update=none[-fail] skip them, and -l finds each its own link
        # (coreutils 9.7).
        if inside == landing.rstrip("/") and not (
            policy.no_clobber
            or policy.update in ("none", "none-fail")
            or refuse_link is not None
        ):
            errors.append(same_file_error("cp", followed, placed))
            continue
        # A link into a directory it stands below, or into one being
        # copied above this tree, leads back into the copy.
        if virtual.startswith(inside.rstrip("/") + "/") or any(
            inside == d or d.startswith(inside.rstrip("/") + "/")
            for d in (*seen, base)
        ):
            errors.append(f"cp: cannot copy cyclic symbolic link '{shown}'")
            continue
        # A link standing at the directory's name is no directory to copy
        # into: a backup moves it aside, and nothing else gets past it.
        if (
            link_name(copies, placed) is not None
            and await _clear_for_directory(
                policy,
                copies,
                copies.relay_stat,
                followed,
                placed,
                errors,
                lines,
            )
            is None
        ):
            continue
        entries = await walk(
            copies.relay.readdir,
            copies.relay_stat,
            followed,
            "cp",
            errors,
            copies.links,
        )
        roots: list[str] = []
        await copy_entries(
            "cp",
            copies.content or copies.relay,
            copies.relay_stat,
            followed,
            placed,
            entries,
            errors,
            policy=policy,
            lines=lines,
            copies=copies,
            blocked=roots,
            aside=aside,
            refuse_link=refuse_link,
            keeper=keeper,
            clone=clone,
        )
        await copy_tree_links(
            copies,
            deref,
            followed,
            placed,
            errors,
            lines,
            policy,
            (*seen, base),
            roots,
            refuse_link,
            keeper,
            clone,
        )


def split_operands(
    cmd_name: str,
    paths: list[PathSpec],
    target_dir: PathSpec | None,
    no_target_dir: bool,
) -> tuple[list[PathSpec], PathSpec]:
    """Split operands into sources and destination, GNU arity errors.

    With ``-t`` every operand is a source and the target directory is
    the destination. ``-T`` requires exactly two operands.

    Args:
        cmd_name (str): Command name for the usage errors.
        paths (list[PathSpec]): Positional path operands.
        target_dir (PathSpec | None): ``--target-directory`` value.
        no_target_dir (bool): ``-T``.
    """
    hint = usage_hint(cmd_name)
    if not paths:
        raise UsageError(f"{cmd_name}: missing file operand\n{hint}", 1)
    if target_dir is not None:
        return list(paths), target_dir
    if len(paths) == 1:
        raise UsageError(
            f"{cmd_name}: missing destination file operand after "
            f"'{paths[0].raw_path}'\n{hint}",
            1,
        )
    if no_target_dir and len(paths) > 2:
        raise extra_operand_error(cmd_name, paths[2].raw_path)
    return list(paths[:-1]), paths[-1]


async def target_dir_error(
    cmd_name: str, stat: StatFn, target: PathSpec
) -> str | None:
    """The error line when a ``-t`` operand is missing or not a directory.

    Args:
        cmd_name (str): Command name for the error prefix.
        stat (StatFn): Stats a path; raises when missing.
        target (PathSpec): The ``--target-directory`` operand.
    """
    try:
        info = await stat(target)
    except NotADirectoryError:
        condition = FsCondition.ENOTDIR
    except DotWalkLoop:
        condition = FsCondition.ELOOP
    except PermissionError:
        condition = FsCondition.EACCES
    except (FileNotFoundError, NoMountError):
        condition = FsCondition.ENOENT
    else:
        if info.type == FileType.DIRECTORY:
            return None
        condition = FsCondition.ENOTDIR
    return (
        f"{cmd_name}: target directory '{target.raw_path}': "
        f"{posix_phrase(condition)}"
    )


async def dest_kind(
    stat: StatFn, target: PathSpec
) -> tuple[bool, bool, FsCondition | None]:
    """Probe a destination for ``(exists, is_dir, condition)``.

    ``cp`` and ``mv`` are not ``mkdir -p``: neither creates the
    destination's parent, so a missing or non-directory component is a
    per-operand failure, and GNU surfaces the two at different phases.
    A non-directory fails the destination stat itself: ``reg/x`` at any
    depth, and ``reg/`` typed with a slash over a plain file, are both
    ``cannot stat 'DST': Not a directory``. A merely absent parent fails
    the create or the rename (``cannot create regular file`` for cp,
    ``cannot move`` for mv), so the condition comes back bare and each
    caller words it in its own voice. None means the destination exists
    or its parent is a usable directory.

    The backends answer ENOENT for a path under a plain file just as
    they do for a genuinely absent one (only a slashed operand makes the
    stat itself say ENOTDIR), so the chain is walked upward until
    something exists (:func:`absent_dest_error`); the common case
    (the parent is there) costs a single stat.

    Args:
        stat (StatFn): Stats a path; raises when missing.
        target (PathSpec): The destination operand.

    Returns:
        tuple[bool, bool, FsCondition | None]: Whether it exists, whether
        it is a directory, and the condition when it can be neither found
        nor created there.
    """
    try:
        info = await stat(target)
    except NotADirectoryError:
        return False, False, FsCondition.ENOTDIR
    except DotWalkLoop:
        return False, False, FsCondition.ELOOP
    except DotWalkMissing:
        # Its `..` passes a name that is not there: the chain of the path
        # it simplifies to says nothing about this one.
        return False, False, FsCondition.ENOENT
    except PermissionError:
        return False, False, FsCondition.EACCES
    except (FileNotFoundError, NoMountError) as exc:
        _logger.debug("no destination at %s: %s", target.virtual, exc)
    else:
        return True, info.type == FileType.DIRECTORY, None
    try:
        return False, False, await absent_dest_error(stat, target)
    except PermissionError:
        return False, False, FsCondition.EACCES


def slash_refuses_file(
    target: PathSpec, target_exists: bool, src_is_dir: bool
) -> bool:
    """Whether a slash-terminated destination refuses a non-directory.

    POSIX resolves ``missing/`` as ``missing/.``, so the name may only
    ever be a directory: rename(2) and open(2) refuse to put a file
    there with ENOTDIR where a bare ``missing`` would take it. GNU 9.7
    words it at the create (``mv: cannot move 'f' to 'missing/': Not a
    directory``, ``cp: cannot create regular file 'missing/': Not a
    directory``); a directory source passes, since the slash asked for
    exactly what it is. An existing destination never reaches this:
    a directory receives the move inside it, and a non-directory has
    already failed the stat.

    Args:
        target (PathSpec): The destination as typed.
        target_exists (bool): Whether the destination exists.
        src_is_dir (bool): Whether the source is a directory.
    """
    return (
        not target_exists and target.raw_path.endswith("/") and not src_is_dir
    )


async def source_kind(
    stat: StatFn, path: PathSpec
) -> tuple[FileType | None, FsCondition | None]:
    """Probe a source operand for ``(kind, condition)``.

    A source keeps the errno the kernel reports: ``cp /plain/child /dst`` is
    ``cannot stat 'X': Not a directory``, not "No such file or directory",
    and so is ``cp reg/ /dst``, where the stat itself says ENOTDIR
    because the operand carries a slash. The backends cannot otherwise
    supply that distinction, because ``stat`` answers ENOENT for a path
    under a plain file just as it does for a genuinely absent one (only
    ``readdir`` splits the two). So the chain is walked the way
    :func:`dest_kind` walks a destination's: the first component that
    does exist decides, and a plain file there means ENOTDIR. Walking
    happens only on the failure path.

    Args:
        stat (StatFn): Stats a path; raises when missing.
        path (PathSpec): The probed source operand.

    Returns:
        tuple[FileType | None, FsCondition | None]: Its kind, or None and
        the condition when it does not exist.
    """
    try:
        info = await stat(path)
    except NotADirectoryError:
        return None, FsCondition.ENOTDIR
    except DotWalkLoop:
        return None, FsCondition.ELOOP
    except PermissionError:
        return None, FsCondition.EACCES
    except (FileNotFoundError, NoMountError) as exc:
        _logger.debug("no source at %s: %s", path.virtual, exc)
    else:
        return info.type, None
    try:
        _, is_dir = await nearest_ancestor(stat, path)
    except PermissionError:
        return None, FsCondition.EACCES
    return None, FsCondition.ENOENT if is_dir else FsCondition.ENOTDIR


def _special_file_error(
    cmd_name: str, kind: FileType | None, dst: PathSpec
) -> str | None:
    """GNU's line for a special file that a recursive copy cannot make.

    Under ``-R`` GNU recreates a FIFO or a device instead of reading it.
    No mount can store one, so the create fails as ``mknod`` would, with
    ENOTSUP, and the source is never read: a live pipe keeps its bytes.

    Args:
        cmd_name (str): the command the line names.
        kind (FileType | None): the source entry's kind.
        dst (PathSpec): where the copy was to land.

    Returns:
        str | None: the stderr line, None for a kind copied as bytes.
    """
    noun = SPECIAL_FILE_NOUNS.get(kind) if kind is not None else None
    if noun is None:
        return None
    return (
        f"{cmd_name}: cannot create {noun} '{dst.raw_path}': "
        f"{posix_phrase(FsCondition.ENOTSUP)}"
    )


def overwrite_type_error(
    cmd_name: str,
    src: PathSpec,
    src_is_dir: bool,
    target: PathSpec,
    target_exists: bool,
    target_is_dir: bool,
) -> str | None:
    """GNU dir/non-dir overwrite mismatch line, or None when compatible.

    Args:
        cmd_name (str): Command name for the error prefix.
        src (PathSpec): Source operand.
        src_is_dir (bool): Whether the source is a directory.
        target (PathSpec): Destination path.
        target_exists (bool): Whether the destination exists.
        target_is_dir (bool): Whether the destination is a directory.
    """
    if not target_exists or src_is_dir == target_is_dir:
        return None
    return type_mismatch_error(cmd_name, src, target, src_is_dir)


def type_mismatch_error(
    cmd_name: str, src: PathSpec, target: PathSpec, src_is_dir: bool
) -> str:
    """GNU's line for a directory and a non-directory meeting at one name.

    Args:
        cmd_name (str): Command name for the error prefix.
        src (PathSpec): Source operand.
        target (PathSpec): Destination path, of the other kind.
        src_is_dir (bool): Whether the source is the directory.
    """
    if src_is_dir:
        return (
            f"{cmd_name}: cannot overwrite non-directory "
            f"'{target.raw_path}' with directory '{src.raw_path}'"
        )
    return (
        f"{cmd_name}: cannot overwrite directory "
        f"'{target.raw_path}' with non-directory '{src.raw_path}'"
    )


def same_file_error(cmd_name: str, src: PathSpec, target: PathSpec) -> str:
    """GNU's line for a source that is its own destination.

    Args:
        cmd_name (str): Command name for the error prefix.
        src (PathSpec): Source operand.
        target (PathSpec): Destination path naming the same file.
    """
    return (
        f"{cmd_name}: '{src.raw_path}' and '{target.raw_path}' "
        "are the same file"
    )


def just_created_error(cmd_name: str, src: PathSpec, target: PathSpec) -> str:
    """GNU's line for a destination this line already wrote.

    Args:
        cmd_name (str): Command name for the error prefix.
        src (PathSpec): The later source landing on it.
        target (PathSpec): Destination path an earlier source created.
    """
    return (
        f"{cmd_name}: will not overwrite just-created "
        f"'{target.raw_path}' with '{src.raw_path}'"
    )


async def _holds_directory(stat: StatFn, path: PathSpec) -> bool:
    """Whether a directory stands where a file is about to be copied.

    A probe the backend refuses answers False, so the create that follows
    reports the refusal in its own words, as it did before the probe.

    Args:
        stat (StatFn): Stats a path; raises when missing.
        path (PathSpec): The file's destination.
    """
    try:
        return await is_directory(stat, path)
    except FS_ERRORS as exc:
        _logger.debug(
            "cp: destination probe of %s failed: %s", path.virtual, exc
        )
        return False


def _onto_directory(
    cmd_name: str, src: PathSpec, target: PathSpec, backup: str | None
) -> str:
    """GNU's line for a file a directory stands in the way of.

    It is met once the overwrite gates let the file through (``-n`` and
    ``-u`` skip it, ``-i`` asks first). Under a backup cp tries the
    create, which the directory refuses; otherwise it refuses the
    overwrite itself (coreutils 9.7).

    Args:
        cmd_name (str): the command the line names.
        src (PathSpec): the file being copied.
        target (PathSpec): the directory standing there.
        backup (str | None): the canonical backup control.
    """
    if backup_displaces(backup):
        return (
            f"{cmd_name}: cannot create regular file '{target.raw_path}': "
            f"{posix_phrase(FsCondition.EISDIR)}"
        )
    return type_mismatch_error(cmd_name, src, target, False)


async def _clear_for_directory(
    policy: TransferPolicy,
    copies: TransferLinks | None,
    stat: StatFn,
    src: PathSpec,
    target: PathSpec,
    errors: list[str],
    lines: list[str] | None,
) -> PathSpec | None:
    """Free a non-directory's name for a directory copied onto it.

    GNU refuses the overwrite unless a backup moves the entry aside, and
    then renames it to its backup name. A source typed as ``.`` or ``..``
    is never backed up, so the entry is removed instead, which ``-v``
    reports. No gate or ``-i`` question applies to a directory source
    (coreutils 9.7). Outside a workspace nothing can rename the entry,
    so the overwrite is refused as it is without a backup. A link at the
    name is the entry moved or removed, not what it leads to, and the
    tree then lands at its name (``link_name``).

    Args:
        policy (TransferPolicy): The command's overwrite policy.
        copies (TransferLinks | None): The dispatcher that renames or
            removes the entry; None outside a workspace.
        stat (StatFn): Stats a path; raises when missing.
        src (PathSpec): The directory being copied.
        target (PathSpec): The non-directory holding its name.
        errors (list[str]): Collected stderr lines, appended in place.
        lines (list[str] | None): Verbose sink for the removal.

    Returns:
        PathSpec | None: The name freed for the directory, None when it
        stays taken.
    """
    if copies is None or not backup_displaces(policy.backup):
        errors.append(type_mismatch_error(policy.cmd_name, src, target, True))
        return None
    target = link_name(copies, target) or target
    if typed_name(src) in (".", ".."):
        try:
            await copies.dispatch("unlink", target)
        except FS_ERRORS as exc:
            errors.append(
                f"{policy.cmd_name}: cannot remove '{target.raw_path}': "
                f"{fs_strerror(exc)}"
            )
            return None
        if lines is not None:
            lines.append(f"removed '{target.raw_path}'")
        return target
    _, ok = await make_backup(
        policy,
        NativeMove(rename=partial(rename_link, copies)),
        stat,
        None,
        target,
        errors,
        copies,
        src,
    )
    return target if ok else None


async def overwrite_gate(
    policy: TransferPolicy,
    stat: StatFn,
    src: PathSpec,
    target: PathSpec,
    errors: list[str],
    copies: TransferLinks | None = None,
) -> bool:
    """Decide whether an existing target may be replaced.

    ``-n`` and ``--update=none`` skip silently; ``--update=none-fail``
    records GNU's ``not replacing`` error; ``--update=older`` replaces
    only when the source is strictly newer. A source or target with no
    usable mtime always replaces (freshness cannot be proven). ``-i``
    asks last, once the target survived the update checks.

    A copy that writes through a link at the target's name compares
    the source with what the link leads to; one whose backup moves the
    link aside compares with the link itself (GNU cp 9.7).

    Args:
        policy (TransferPolicy): Overwrite policy for this command.
        stat (StatFn): Stats a path; raises when missing.
        src (PathSpec): Source entry.
        target (PathSpec): Destination entry.
        errors (list[str]): Collected stderr lines, appended in place.
        copies (TransferLinks | None): Namespace facts for a copy that
            writes through a link at the target's name; None for one
            that renames onto it or copies a link as a link.

    Returns:
        bool: True when the transfer should proceed.
    """
    if (
        not policy.no_clobber
        and not update_gates(policy.update)
        and policy.ask is None
    ):
        # No gating flag: skip the target probe entirely so API-backed
        # mounts pay no extra stat per entry.
        return True

    def after_stat_error(path: PathSpec, exc: Exception) -> bool:
        if is_aborting(exc):
            raise exc
        if isinstance(
            exc, (FileNotFoundError, NotADirectoryError, NoMountError)
        ):
            return True
        errors.append(
            f"{policy.cmd_name}: cannot stat '{path.raw_path}': {strerror_of(exc)}"
        )
        return False

    try:
        target_info = await stat(target)
    except Exception as exc:
        return after_stat_error(target, exc)
    if policy.no_clobber or policy.update == "none":
        return False
    if policy.update == "none-fail":
        errors.append(f"{policy.cmd_name}: not replacing '{target.raw_path}'")
        return False
    if policy.update == "older":
        try:
            src_info = await stat(src)
        except Exception as exc:
            return after_stat_error(src, exc)
        if copies is not None and policy.backup is None:
            try:
                target_info = await dest_stat(stat, copies, target)
            except Exception as exc:
                return after_stat_error(target, exc)
        src_ts = iso_timestamp(src_info.modified)
        target_ts = iso_timestamp(target_info.modified)
        if (
            src_ts is not None
            and target_ts is not None
            and src_ts <= target_ts
        ):
            return False
    if policy.ask is not None:
        return await policy.ask(target)
    return True


async def _duplicate_for_backup(
    strategy: CopyStrategy | PrimitiveMove | NativeMove,
    stat: StatFn,
    target: PathSpec,
    backup: PathSpec,
    errors: list[str],
    cmd_name: str,
    rename: Callable[[PathSpec, PathSpec], Awaitable[None]] | None = None,
) -> bool:
    """Materialize the backup: mv renames the target away, and so does cp
    for a file where its mount can rename; otherwise cp copies it.

    A directory target needs a tree transfer, not a byte copy: the
    primitive (cross-mount) strategies walk it entry by entry and a native
    copy defers to ``dir_copy``, while a native rename already carries a
    whole subtree.

    Args:
        strategy: Transfer strategy owning the needed primitives.
        stat (StatFn): Stats a path; raises when missing.
        target (PathSpec): The destination being replaced.
        backup (PathSpec): The backup destination.
        errors (list[str]): Collected stderr lines, appended in place.
        cmd_name (str): Command name for error prefixes.
        rename (Callable | None): renames a file aside on its own mount
            (``TransferPolicy.rename``).

    Returns:
        bool: True when the backup landed in full.
    """
    if isinstance(strategy, NativeMove):
        await strategy.rename(target, backup)
        return True
    target_is_dir = await is_directory(stat, target)
    if rename is not None and not target_is_dir:
        try:
            await rename(target, backup)
            return True
        except OSError as exc:
            if classify(exc) not in (FsCondition.ENOTSUP, FsCondition.EXDEV):
                raise
            _logger.debug("backup of %s copied: %s", target.virtual, exc)
    if isinstance(strategy, (PrimitiveCopy, PrimitiveMove)):
        if not target_is_dir:
            data = await prime_stream(strategy.read(target))
            try:
                await strategy.write(backup, data=data)
            finally:
                await close_quietly(data)
            return True
        entries = await walk(strategy.readdir, stat, target)
        copied_all = await copy_entries(
            cmd_name, strategy, stat, target, backup, entries, errors
        )
        return copied_all
    if not target_is_dir:
        await strategy.copy(target, backup)
        return True
    if strategy.dir_copy is None:
        errors.append(
            f"{cmd_name}: cannot backup '{target.raw_path}': "
            f"{posix_phrase(FsCondition.ENOTSUP)}"
        )
        return False
    await strategy.dir_copy(target, backup)
    return True


async def _restore_backup_link(
    copies: TransferLinks,
    backup: PathSpec,
    link: FileStat,
    cmd_name: str,
    errors: list[str],
) -> None:
    """Restore a displaced backup link, removing any partial copy first.

    Args:
        copies (TransferLinks): Namespace facts and transfer calls.
        backup (PathSpec): Backup entry to restore.
        link (FileStat): The original link's row.
        cmd_name (str): Command name for error prefixes.
        errors (list[str]): Collected errors, including restoration failures.
    """
    try:
        if await path_exists(partial(link_stat, copies), backup):
            await copies.dispatch("unlink", backup)
        await copies.dispatch(
            "symlink",
            backup,
            target=str(link.extra.get(LINK_TARGET_KEY) or ""),
        )
    except FS_ERRORS as exc:
        errors.append(
            f"{cmd_name}: cannot restore backup "
            f"'{backup.raw_path}': {fs_strerror(exc)}"
        )


async def make_backup(
    policy: TransferPolicy,
    strategy: CopyStrategy | PrimitiveMove | NativeMove,
    stat: StatFn,
    readdir: ReaddirFn | None,
    target: PathSpec,
    errors: list[str],
    copies: TransferLinks | None = None,
    src: PathSpec | None = None,
) -> tuple[PathSpec | None, bool]:
    """Back up an existing target before it is overwritten.

    Args:
        policy (TransferPolicy): Overwrite policy carrying the control.
        strategy: Transfer strategy owning the needed primitives.
        stat (StatFn): Stats a path; raises when missing.
        readdir (ReaddirFn | None): Directory lister for the version scan.
        target (PathSpec): The destination being replaced.
        errors (list[str]): Collected stderr lines, appended in place.
        copies (TransferLinks | None): Namespace facts and transfer calls.
        src (PathSpec | None): The source, which a backup named like it
            would destroy, so that transfer is refused.

    Returns:
        tuple[PathSpec | None, bool]: The backup path (None when no
        backup was needed) and whether the transfer may proceed.
    """
    if policy.backup is None:
        return None, True
    # A link standing at the name is backed up too, one leading nowhere
    # included, which a stat that follows links misses.
    if not await path_exists(stat, target) and (
        copies is None or copies.links.stat_at(target.virtual) is None
    ):
        return None, True
    try:
        # A failed version scan must not degrade to ".~1~"/the simple
        # suffix: that would overwrite existing backup history.
        backup = await backup_target(
            copies.relay.readdir if copies is not None else readdir,
            target,
            policy.backup,
            policy.suffix,
        )
    except FS_ERRORS as exc:
        errors.append(
            f"{policy.cmd_name}: cannot backup "
            f"'{target.raw_path}': {fs_strerror(exc)}"
        )
        return None, False
    if backup is None:
        return None, True
    if src is not None and backend_key_default(backup) == backend_key_default(
        src
    ):
        verb = "moved" if policy.cmd_name == "mv" else "copied"
        errors.append(
            f"{policy.cmd_name}: backing up '{target.raw_path}' might destroy "
            f"source;  '{src.raw_path}' not {verb}"
        )
        return None, False
    backup_link = (
        copies.links.stat_at(backup.virtual)
        if copies is not None and not isinstance(strategy, NativeMove)
        else None
    )
    removed_link = False
    made = False
    try:
        if copies is not None and backup_link is not None:
            await copies.dispatch("unlink", backup)
            removed_link = True
        made = await _duplicate_for_backup(
            strategy,
            stat,
            target,
            backup,
            errors,
            policy.cmd_name,
            policy.rename,
        )
    except FS_ERRORS as exc:
        errors.append(
            f"{policy.cmd_name}: cannot backup "
            f"'{target.raw_path}': {fs_strerror(exc)}"
        )
        return None, False
    finally:
        if (
            removed_link
            and not made
            and copies is not None
            and backup_link is not None
        ):
            await _restore_backup_link(
                copies, backup, backup_link, policy.cmd_name, errors
            )
    if not made:
        return None, False
    return backup, True


def transfer_line(
    src: PathSpec,
    target: PathSpec,
    backup: PathSpec | None,
    cmd_name: str = "cp",
) -> str:
    """The verbose line for one copied entry, with GNU's backup note.

    GNU prints it before the create, so a create that fails still shows
    it; mv words a copy across mounts ``copied``.

    Args:
        src (PathSpec): Source entry.
        target (PathSpec): Destination entry.
        backup (PathSpec | None): Backup made for this overwrite.
        cmd_name (str): the command copying it (``cp``/``mv``).
    """
    line = f"'{src.raw_path}' -> '{target.raw_path}'"
    if backup is not None:
        line += f" (backup: '{backup.raw_path}')"
    return f"copied {line}" if cmd_name == "mv" else line


async def _debug_line(
    flags: CpFlags,
    copier: CopyStrategy,
    stat: Callable[[PathSpec], Awaitable[FileStat]],
    src: PathSpec,
) -> list[str]:
    """What ``--debug`` says of one file it copied, pinned on the reference
    image's files: nothing for a copy that moved no bytes, ``unsupported``
    for bytes read and written here, as across filesystems, and ``yes`` or,
    for an empty file, ``unknown`` for a copy the backend made. A
    ``--sparse`` or ``--reflink`` word other than ``auto`` says how the
    copy was to be made instead, and ``--reflink=always`` that nothing is
    known of a clone that was refused.

    Args:
        flags (CpFlags): the options.
        copier (CopyStrategy): how the file was copied.
        stat (Callable[[PathSpec], Awaitable[FileStat]]): stats the source.
        src (PathSpec): the file copied.
    """
    if not flags.debug or flags.attributes_only or flags.link is not None:
        return []
    if flags.reflink == "always":
        return [
            "copy offload: unknown, reflink: unsupported, "
            "sparse detection: unknown"
        ]
    if flags.sparse == "always":
        cloned = "no" if flags.reflink == "never" else "unsupported"
        return [
            f"copy offload: avoided, reflink: {cloned}, "
            "sparse detection: zeros"
        ]
    if flags.sparse == "never" or flags.reflink == "never":
        return ["copy offload: avoided, reflink: no, sparse detection: no"]
    offload = "unsupported"
    if not isinstance(copier, PrimitiveCopy):
        offload = "yes"
        try:
            if (await stat(src)).size == 0:
                offload = "unknown"
        except FS_ERRORS as exc:
            _logger.debug("no size for %s: %s", src.virtual, exc)
    return [
        f"copy offload: {offload}, reflink: unsupported, sparse detection: no"
    ]


def _repeated_source(
    earlier: PathSpec | None,
    src: PathSpec,
    target: PathSpec,
    src_is_dir: bool,
    flags: CpFlags,
    key_of: Callable[[PathSpec], str],
) -> tuple[str, bool] | None:
    """GNU's verdict on a source this cp already began to copy.

    Copied again to the same place, it is a warning and is skipped. A
    directory meeting a second place would be a hard link to a
    directory, which cp refuses unless -L or -H followed it there; a
    file is copied again (coreutils 9.7). A file under a backup that
    moves the first copy aside goes on to the just-created rule.

    Args:
        earlier (PathSpec | None): where its first copy went, None if
            it has none.
        src (PathSpec): the source operand.
        target (PathSpec): where it would land this time.
        src_is_dir (bool): whether the source is a directory.
        flags (CpFlags): parsed cp flags.
        key_of (Callable[[PathSpec], str]): the backend key of a path.

    Returns:
        tuple[str, bool] | None: the stderr line and whether it is only
        a warning, or None to copy it.
    """
    if earlier is None:
        return None
    if key_of(earlier) == key_of(target):
        if not src_is_dir and backup_displaces(flags.backup):
            return None
        noun = "directory" if src_is_dir else "file"
        return (
            f"cp: warning: source {noun} '{src.raw_path}' "
            "specified more than once",
            True,
        )
    if src_is_dir and flags.dereference is CopyDeref.NEVER:
        return (
            f"cp: will not create hard link '{target.raw_path}' "
            f"to directory '{earlier.raw_path}'",
            False,
        )
    return None


async def _tree_lines(
    strategy: NativeCopy,
    stat: StatFn,
    src: PathSpec,
    target: PathSpec,
    src_base: str,
    dst_base: str,
    flags: CpFlags,
) -> list[str]:
    """GNU ``-v`` lines for a tree about to be copied natively, parents first.

    GNU ``cp -rv`` reports every file and every directory it creates,
    including the source root itself; a directory already at the
    destination is merged into without a line. Read before the copy, so
    the destination still shows which directories exist. Deliberate
    divergence: GNU's sibling order follows readdir, which no backend can
    reproduce, so entries are sorted lexicographically instead. That keeps
    every parent ahead of its children (GNU's only load-bearing ordering
    guarantee) and is stable across backends.

    Args:
        strategy (NativeCopy): Native copy capability.
        stat (StatFn): Stats a destination directory.
        src (PathSpec): Source root.
        target (PathSpec): Destination root.
        src_base (str): Source root's virtual path, no trailing slash.
        dst_base (str): Destination root's virtual path, no trailing slash.
        flags (CpFlags): the options, for what ``--debug`` adds to a file.
    """
    dirs = {src_base, *await strategy.find(src, type="d")}
    files = await strategy.find(src, type="f")
    lines: list[str] = []
    for entry_mount in sorted({*dirs, *files}):
        entry = spelled_from(PathSpec.from_str_path(entry_mount), src)
        entry_dst = spelled_from(
            PathSpec.from_str_path(dst_base + entry_mount[len(src_base) :]),
            target,
        )
        if entry_mount in dirs and await is_directory(stat, entry_dst):
            continue
        lines.append(f"'{entry.raw_path}' -> '{entry_dst.raw_path}'")
        if entry_mount not in dirs:
            lines += await _debug_line(flags, strategy, stat, entry)
    return lines


def within(path: str, root: str) -> bool:
    """Whether ``path`` is ``root`` or below it.

    Args:
        path (str): the path to place.
        root (str): the subtree's root.
    """
    base = root.rstrip("/")
    return path.rstrip("/") == base or path.startswith(f"{base}/")


def _apart_sources(
    pairs: Sequence[tuple[PathSpec, PathSpec]],
    links: LinkView | None,
    key_of: Callable[[PathSpec], str],
) -> tuple[list[PathSpec], list[PathSpec]]:
    """The sources no copy on the line can change: none is, or is inside, a
    path a copy makes, by its name, by what links lead to or by the store
    that holds it, nor spelled through one (``dotted``). Then those among
    them whose tree no copy can change either: none holds such a path, and
    no link below one leads a copy elsewhere. One named twice counts once.

    Args:
        pairs (Sequence[tuple[PathSpec, PathSpec]]): each source and its
            target.
        links (LinkView | None): the namespace's links.
        key_of (Callable[[PathSpec], str]): an operand's storage identity.
    """

    def named(path: PathSpec) -> set[str]:
        virtual = path.virtual
        try:
            real = virtual if links is None else links.resolve(virtual)
        except CycleError:
            real = virtual
        return {name.rstrip("/") for name in (virtual, real, key_of(path))}

    made = {name for _, target in pairs for name in named(target)}
    holding = set(made)
    for name in made:
        while name:
            name = name.rpartition("/")[0]
            holding.add(name)
    elsewhere = links is not None and any(
        links.subtree(target.virtual) for _, target in pairs
    )

    def apart(path: PathSpec) -> bool:
        for name in named(path):
            # The root, which every path is inside, is the empty name.
            while name not in made:
                if not name:
                    break
                name = name.rpartition("/")[0]
            else:
                return False
        return True

    kept = [
        src
        for src, _ in pairs
        if src.walk_error is None and src.dotted is None and apart(src)
    ]
    whole = {
        src.virtual: src
        for src in reversed(kept)
        if not elsewhere and not named(src) & holding
    }
    return kept, [src for src in kept if whole.get(src.virtual) is src]


async def _copy_entry(
    strategy: NativeCopy,
    copies: TransferLinks | None,
    src: PathSpec,
    dst: PathSpec,
) -> None:
    """Copy one entry natively, or by bytes where a link leads elsewhere.

    The dispatcher follows a link standing at the destination name, so a
    native copy whose link leads onto another mount answers EXDEV; that
    entry goes through the relay's read and write instead, which follow
    the link wherever it lands. Every other entry keeps the backend's
    copy (a Drive document stays a document).

    Args:
        strategy (NativeCopy): the mount's native copy.
        copies (TransferLinks | None): the relay; None outside a
            workspace, where no link can stand.
        src (PathSpec): the entry to copy.
        dst (PathSpec): where it goes.
    """
    try:
        await strategy.copy(src, dst)
    except OSError as exc:
        if copies is None or (
            exc.errno != errno.EXDEV and not isinstance(exc, WalkDeclinedError)
        ):
            raise
        token = copying()
        try:
            data = await prime_stream(copies.relay.read(src))
            try:
                await copies.relay.write(dst, data=data)
            finally:
                await close_quietly(data)
        finally:
            reset_caller(token)


def copy_failed(
    cmd_name: str, src: PathSpec, dst: PathSpec, exc: OSError
) -> str:
    """GNU's line for a file copy that failed: the source's open when
    the error names the source, else the destination's create.

    Args:
        cmd_name (str): ``cp`` or ``mv``, for the error line.
        src (PathSpec): the file being copied.
        dst (PathSpec): where it was going.
        exc (OSError): the failure.
    """
    if getattr(exc, "filename", None) == src.virtual:
        return (
            f"{cmd_name}: cannot open '{src.raw_path}' "
            f"for reading: {fs_strerror(exc)}"
        )
    return (
        f"{cmd_name}: cannot create regular file "
        f"'{dst.raw_path}': {fs_strerror(exc)}"
    )


def clone_failed(src: PathSpec, dst: PathSpec, why: FsCondition) -> str:
    """cp's line for a file ``--reflink=always`` could not clone.

    Args:
        src (PathSpec): the file being copied.
        dst (PathSpec): where it was going.
        why (FsCondition): what refused the clone.
    """
    return (
        f"cp: failed to clone '{dst.raw_path}' from '{src.raw_path}': "
        f"{posix_phrase(why)}"
    )


async def source_opens(
    copies: TransferLinks, src: PathSpec, errors: list[str]
) -> bool:
    """Whether a file opens for reading, as cp opens its source before
    it touches the destination; one that does not is that file's
    failure, in cp's words.

    Args:
        copies (TransferLinks): the dispatcher's read.
        src (PathSpec): the file.
        errors (list[str]): collects the error line.
    """
    if is_stdin(src, dash=False):
        return True
    try:
        data = await prime_stream(copies.relay.read(src))
    except FS_ERRORS as exc:
        errors.append(
            f"cp: cannot open '{src.raw_path}' for reading: {fs_strerror(exc)}"
        )
        return False
    await close_quietly(data)
    return True


async def refuse_clone(
    device_of: Callable[[str], str] | None,
    policy: TransferPolicy,
    stat: StatFn,
    readdir: ReaddirFn | None,
    dispatch: DispatchFn | None,
    unlink: Callable[[PathSpec], Awaitable[None]] | None,
    remove_refused: Callable[[PathSpec], Awaitable[None]] | None,
    copies: TransferLinks | None,
    errors: list[str],
    lines: list[str] | None,
    src: PathSpec,
    target: PathSpec,
) -> None:
    """Refuse a file ``--reflink=always`` wants cloned, leaving what cp
    leaves once the clone fails (coreutils 9.7).

    A backup cp made is put back, so what stood at the destination
    stays, and ``-v`` names both moves. Under ``--remove-destination``
    it is removed, a link standing there itself, and nothing takes its
    place. cp then opens the source, and one that does not open is the
    failure it names, with the destination as those steps left it.
    Otherwise a file standing there is left empty, as cp's open
    leaves it; one the mount will not open is that file's failure, which
    ``-f`` removes instead. No mount clones a file, and one on another
    mount, a followed link's included, is EXDEV.

    Args:
        device_of (Callable[[str], str] | None): the mount a path lives
            on; None where one mount holds every path.
        policy (TransferPolicy): the overwrite policy carrying the backup
            control.
        stat (StatFn): stats the destination.
        readdir (ReaddirFn | None): lists a directory for the backup's
            version scan.
        dispatch (DispatchFn | None): empties the file standing there;
            None outside a workspace, where it stays as it is.
        unlink (Callable[[PathSpec], Awaitable[None]] | None): removes
            the destination under ``--remove-destination``.
        remove_refused (Callable[[PathSpec], Awaitable[None]] | None):
            under ``-f``, removes a file the mount will not open.
        copies (TransferLinks | None): the namespace's links.
        errors (list[str]): collects the error lines.
        lines (list[str] | None): verbose output; None keeps it silent.
        src (PathSpec): the file being copied.
        target (PathSpec): where it was going.
    """
    stands = await path_exists(stat, target) or (
        copies is not None and copies.links.stat_at(target.virtual) is not None
    )
    backup = None
    if policy.backup is not None and stands:
        try:
            backup = await backup_target(
                copies.relay.readdir if copies is not None else readdir,
                target,
                policy.backup,
                policy.suffix,
            )
        except FS_ERRORS as exc:
            errors.append(
                f"cp: cannot backup '{target.raw_path}': {fs_strerror(exc)}"
            )
            return
    if backup is not None:
        if lines is not None:
            lines.append(transfer_line(src, target, backup))
            lines.append(
                f"'{backup.raw_path}' -> '{target.raw_path}' (unbackup)"
            )
    else:
        if unlink is not None and not await removed_first(
            unlink, stat, target, errors, lines
        ):
            return
        if lines is not None:
            lines.append(transfer_line(src, target, None))
    if copies is not None and not await source_opens(copies, src, errors):
        return
    if backup is None and unlink is None and dispatch is not None and stands:
        try:
            await dispatch("write", target, data=b"")
        except FS_ERRORS as exc:
            said = [copy_failed("cp", src, target, exc)]
            if not await _removed_for_retry(
                remove_refused, target, exc, "cp", errors, said
            ):
                return
    owns = copies.owns if copies is not None else None
    crosses = (
        device_of(src.virtual) != device_of(target.virtual)
        if device_of is not None
        else owns is not None and owns(src.virtual) != owns(target.virtual)
    )
    errors.append(
        clone_failed(
            src, target, FsCondition.EXDEV if crosses else FsCondition.ENOTSUP
        )
    )


def parented_targets(
    sources: list[PathSpec], dst: PathSpec
) -> list[tuple[PathSpec, PathSpec]]:
    """``--parents``: each source lands under the destination at the
    name it was typed as, ``cp --parents a/b/f d`` at ``d/a/b/f``.

    Args:
        sources (list[PathSpec]): the sources.
        dst (PathSpec): the destination directory.
    """
    return [
        (
            src,
            replace(
                PathSpec.from_str_path(
                    resolve_path(
                        dst.virtual.rstrip("/") + "/" + src.raw_path, "/"
                    )
                ),
                raw_path=dst.raw_path.rstrip("/") + "/" + src.raw_path,
            ),
        )
        for src in sources
    ]


async def made_parents(
    strategy: CopyStrategy,
    stat: StatFn,
    src: PathSpec,
    dst: PathSpec,
    cwd: str,
    errors: list[str],
    lines: list[str] | None,
    keeper: Keeper | None,
) -> bool:
    """Make the directories ``--parents`` puts a source under, each named
    as the source was typed; False when one could not be made.

    Args:
        strategy (CopyStrategy): the copy, whose ``mkdir`` makes them; a
            backend without one has its directories implied.
        stat (StatFn): stats each one.
        src (PathSpec): the source.
        dst (PathSpec): the destination directory.
        cwd (str): the working directory each typed prefix resolves
            against.
        errors (list[str]): collects the error line.
        lines (list[str] | None): verbose output, which names each one.
        keeper (Keeper | None): notes each one made, whose attributes
            ``-p`` takes from the source's own.
    """
    words = src.raw_path.split("/")[:-1]
    for depth in range(1, len(words) + 1):
        typed = "/".join(words[:depth])
        if typed.strip("/.") == "":
            continue
        named = dst.raw_path.rstrip("/") + "/" + typed
        made = replace(
            PathSpec.from_str_path(
                resolve_path(dst.virtual.rstrip("/") + "/" + typed, "/")
            ),
            raw_path=named,
        )
        exists, is_dir = await entry_kind(stat, made)
        if is_dir:
            continue
        if strategy.mkdir is None:
            continue
        if exists:
            errors.append(f"cp: '{named}' exists but is not a directory")
            return False
        try:
            await strategy.mkdir(made)
        except FS_ERRORS as exc:
            errors.append(
                f"cp: cannot make directory '{named}': {fs_strerror(exc)}"
            )
            return False
        if lines is not None:
            lines.append(f"{typed} -> {named}")
        if keeper is not None:
            source = replace(
                PathSpec.from_str_path(resolve_path(typed, cwd)),
                raw_path=typed,
            )
            await keeper.made_dir(source, made)
    return True


def relative_link_error(src: PathSpec, target: PathSpec) -> str | None:
    """The refusal of ``-s`` with a relative source, which it can only
    link from the working directory.

    Args:
        src (PathSpec): the source, as typed.
        target (PathSpec): where the link goes.
    """
    if src.raw_path.startswith("/"):
        return None
    folder = target.raw_path.rpartition("/")[0]
    if folder in ("", "."):
        return None
    return (
        f"cp: {target.raw_path}: can make relative symbolic links only in "
        "current directory"
    )


async def symlinked(
    dispatch: DispatchFn,
    stat: StatFn,
    src: PathSpec,
    target: PathSpec,
    flags: CpFlags,
    policy: TransferPolicy,
    copies: TransferLinks | None,
    errors: list[str],
    lines: list[str] | None,
) -> None:
    """``-s``: link a source rather than copy it, the link reading the
    source as typed. The link goes at the destination's own name, a link
    standing there included, once the overwrite gates, a backup and
    ``--remove-destination`` have run; a file still at the name stays,
    with ``File exists``, unless ``-f`` replaces it. ``-v`` names the
    link before it is made, so a refused one is named too, and a
    relative source is refused only into a directory that exists: into
    a missing one the link itself fails (coreutils 9.7).

    Args:
        dispatch (DispatchFn): makes the link.
        stat (StatFn): stats the destination.
        src (PathSpec): the source.
        target (PathSpec): where the link goes.
        flags (CpFlags): the parsed flags.
        policy (TransferPolicy): the overwrite gates and backup.
        copies (TransferLinks | None): finds a link standing at the name.
        errors (list[str]): collects the error line.
        lines (list[str] | None): verbose output.
    """
    refusal = relative_link_error(src, target)
    if refusal is not None and await is_directory(
        stat, PathSpec.from_str_path(target.directory)
    ):
        if lines is not None:
            lines.append(transfer_line(src, target, None))
        errors.append(refusal)
        return
    name = (None if copies is None else link_name(copies, target)) or target
    if not await overwrite_gate(policy, stat, src, name, errors):
        return
    if await is_directory(stat, name):
        errors.append(_onto_directory("cp", src, name, flags.backup))
        return
    backup, ok = await make_backup(
        policy,
        NativeMove(rename=partial(renamed, dispatch)),
        stat,
        None,
        name,
        errors,
        copies,
        src,
    )
    if not ok:
        return
    if flags.remove_destination and not await removed_first(
        partial(unlinked, dispatch), stat, name, errors, lines
    ):
        return
    if lines is not None:
        lines.append(transfer_line(src, target, backup))
    try:
        if await path_exists(stat, name):
            if not flags.force:
                raise FileExistsError(
                    errno.EEXIST, "File exists", name.virtual
                )
            await dispatch("unlink", name)
        await dispatch("symlink", name, target=src.raw_path)
    except FS_ERRORS as exc:
        errors.append(
            f"cp: cannot create symbolic link '{target.raw_path}' to "
            f"'{src.raw_path}': {fs_strerror(exc)}"
        )


async def symlinked_tree(
    dispatch: DispatchFn,
    stat: StatFn,
    readdir: ReaddirFn,
    src: PathSpec,
    target: PathSpec,
    flags: CpFlags,
    policy: TransferPolicy,
    copies: TransferLinks | None,
    errors: list[str],
    lines: list[str] | None,
) -> None:
    """``-s -r``: make a source tree's directories and link each file in
    it, each entry spelled under the source as typed, so a relative
    source is refused file by file, as a single file is. A destination
    inside the source is left out of the walk.

    Args:
        dispatch (DispatchFn): makes the directories and links.
        stat (StatFn): stats each entry.
        readdir (ReaddirFn): lists each directory.
        src (PathSpec): the source directory.
        target (PathSpec): where its copy goes.
        flags (CpFlags): the parsed flags.
        policy (TransferPolicy): the overwrite gates and backup.
        copies (TransferLinks | None): finds a link standing at a name.
        errors (list[str]): collects the error lines.
        lines (list[str] | None): verbose output.
    """
    stack = [(src, target)]
    while stack:
        here, there = stack.pop()
        try:
            if not await path_exists(stat, there):
                await dispatch("mkdir", there)
                if lines is not None:
                    lines.append(transfer_line(here, there, None))
            names = sorted(await readdir(here))
        except FS_ERRORS as exc:
            errors.append(
                f"cp: cannot create directory '{there.raw_path}': "
                f"{fs_strerror(exc)}"
            )
            continue
        for name in reversed(names):
            entry = spelled_from(PathSpec.from_str_path(name), here)
            if within(entry.virtual, target.virtual):
                continue
            leaf = name.rstrip("/").rpartition("/")[2]
            landing = replace(
                PathSpec.from_str_path(there.virtual.rstrip("/") + "/" + leaf),
                raw_path=there.raw_path.rstrip("/") + "/" + leaf,
            )
            try:
                kind, condition = await source_kind(stat, entry)
            except Exception as exc:
                if is_aborting(exc):
                    raise
                errors.append(
                    f"cp: cannot stat '{entry.raw_path}': {strerror_of(exc)}"
                )
                continue
            if condition is not None and condition != FsCondition.ENOENT:
                errors.append(
                    f"cp: cannot stat '{entry.raw_path}': {posix_phrase(condition)}"
                )
                continue
            if kind == FileType.DIRECTORY:
                stack.append((entry, landing))
            else:
                await symlinked(
                    dispatch,
                    stat,
                    entry,
                    landing,
                    flags,
                    policy,
                    copies,
                    errors,
                    lines,
                )


async def unlinked(dispatch: DispatchFn, path: PathSpec) -> None:
    """Unlink one path through the dispatcher, a link itself.

    Args:
        dispatch (DispatchFn): the dispatcher.
        path (PathSpec): the path.
    """
    await dispatch("unlink", path)


async def forced(
    dispatch: DispatchFn, lines: list[str] | None, path: PathSpec
) -> None:
    """Remove, under ``-f``, a file the copy may not open, which ``-v``
    names as cp does.

    Args:
        dispatch (DispatchFn): the dispatcher.
        lines (list[str] | None): verbose output; None keeps it silent.
        path (PathSpec): the file.
    """
    await dispatch("unlink", path)
    if lines is not None:
        lines.append(f"removed '{path.raw_path}'")


async def renamed(dispatch: DispatchFn, src: PathSpec, dst: PathSpec) -> None:
    """Rename one path through the dispatcher, a link itself.

    Args:
        dispatch (DispatchFn): the dispatcher.
        src (PathSpec): the path renamed.
        dst (PathSpec): its new name.
    """
    await dispatch("rename", src, dst=dst)


async def removed_first(
    unlink: Callable[[PathSpec], Awaitable[None]],
    stat: StatFn,
    dst: PathSpec,
    errors: list[str],
    lines: list[str] | None,
) -> bool:
    """``--remove-destination``: remove a file at the destination before
    the copy, a link standing there itself rather than what it leads to;
    False when it could not be removed.

    Args:
        unlink (Callable[[PathSpec], Awaitable[None]]): removes a path.
        stat (StatFn): stats the destination.
        dst (PathSpec): the destination.
        errors (list[str]): collects the error line.
        lines (list[str] | None): verbose output, which names the removal.
    """
    if not await path_exists(stat, dst):
        return True
    try:
        await unlink(dst)
    except FS_ERRORS as exc:
        errors.append(
            f"cp: cannot remove '{dst.raw_path}': {fs_strerror(exc)}"
        )
        return False
    if lines is not None:
        lines.append(f"removed '{dst.raw_path}'")
    return True


async def hard_link_refused(
    flags: CpFlags,
    device_of: Callable[[str], str] | None,
    stat: StatFn,
    unlink: Callable[[PathSpec], Awaitable[None]] | None,
    free: Callable[[PathSpec], Awaitable[None]] | None,
    errors: list[str],
    lines: list[str] | None,
    src: PathSpec,
    dst: PathSpec,
) -> bool:
    """Refuse a ``-l`` copy that link(2) would refuse; False for one
    that goes ahead.

    A link that would leave its source's mount is EXDEV. GNU's order,
    pinned on coreutils 9.7 over a tmpfs: ``-n`` and ``--update`` have
    skipped already, ``--remove-destination`` removes the name first,
    an occupied name is ``File exists`` unless ``-f``, ``-i`` or ``-b``
    got past it (none of them touches it), and ``-v`` names the copy
    before the refusal.

    On one mount a taken name, a link standing there included, is
    ``File exists``, unless ``-i``, ``-b`` or ``--remove-destination``
    deal with it, or ``-f``, which removes it first, a link itself
    rather than what it leads to (coreutils 9.7). Mirage keeps no hard
    links, so a name an earlier ``-l`` copy made is taken too, where GNU
    finds the source's own inode there and says nothing.

    Args:
        flags (CpFlags): the parsed flags.
        device_of (Callable[[str], str] | None): the mount a path lives
            on; None where one mount holds every path.
        stat (StatFn): stats the destination, a link's own row for a
            link.
        unlink (Callable | None): ``--remove-destination``'s removal.
        free (Callable | None): what removes a taken name under ``-f``.
        errors (list[str]): collects the error line.
        lines (list[str] | None): verbose output.
        src (PathSpec): the file.
        dst (PathSpec): where its link would go.
    """
    if flags.link != "hard":
        return False
    if device_of is None or device_of(src.virtual) == device_of(dst.virtual):
        if (
            unlink is not None
            or flags.interactive
            or backup_displaces(flags.backup)
            or not await path_exists(stat, dst)
        ):
            return False
        if flags.force and free is not None:
            return not await removed_first(free, stat, dst, errors, None)
        if lines is not None:
            lines.append(transfer_line(src, dst, None))
        errors.append(
            f"cp: cannot create hard link '{dst.raw_path}' to "
            f"'{src.raw_path}': {posix_phrase(FsCondition.EEXIST)}"
        )
        return True
    why = FsCondition.EXDEV
    if unlink is not None:
        if not await removed_first(unlink, stat, dst, errors, lines):
            return True
    elif (
        not (
            flags.force or flags.interactive or backup_displaces(flags.backup)
        )
        and (await entry_kind(stat, dst))[0]
    ):
        why = FsCondition.EEXIST
    if lines is not None:
        lines.append(transfer_line(src, dst, None))
    errors.append(
        f"cp: cannot create hard link '{dst.raw_path}' to "
        f"'{src.raw_path}': {posix_phrase(why)}"
    )
    return True


async def transfer_file(
    strategy: PrimitiveCopy | PrimitiveMove,
    src: PathSpec,
    dst: PathSpec,
    cmd_name: str,
    errors: list[str],
    remove_refused: Callable[[PathSpec], Awaitable[None]] | None = None,
) -> bool:
    """Copy one file between the strategy's mounts, reporting a failure
    in GNU's words; False when it failed.

    Under ``-f`` a file at ``dst`` the copy may not open is removed and
    the copy tried once more, as GNU does; a file it cannot remove is
    named so, and with nothing there the refusal stands.

    Args:
        strategy (PrimitiveCopy | PrimitiveMove): the transfer
            primitives.
        src (PathSpec): the file.
        dst (PathSpec): where it goes.
        cmd_name (str): ``cp`` or ``mv``, for the error lines.
        errors (list[str]): collects the error lines.
        remove_refused (Callable[[PathSpec], Awaitable[None]] | None):
            under ``-f``, what removes a file standing at ``dst``.
    """
    held: ByteSpool | None = None
    live: AsyncIterator[bytes] | None = None
    if remove_refused is not None and is_stdin(src, dash=False):
        # Standard input reads once, so the second try is given again
        # what the first took of it and reads on from there.
        held, live = ByteSpool(), strategy.read(src)
        strategy = replace(strategy, read=partial(_held, held, live))
    said: list[str] = []
    try:
        landed, refused = await _transfer_once(
            strategy, src, dst, cmd_name, said
        )
        if landed:
            return True
        if not await _removed_for_retry(
            remove_refused, dst, refused, cmd_name, errors, said
        ):
            return False
        return await transfer_file(strategy, src, dst, cmd_name, errors)
    finally:
        if held is not None:
            await close_quietly(live)
            await held.close()


async def _held(
    spool: ByteSpool, live: AsyncIterator[bytes], path: PathSpec
) -> AsyncIterator[bytes]:
    """What an earlier read took of ``live``, then ``live`` from where
    that read left it. Each piece is kept in ``spool`` as it is handed
    on, so the source is read as it arrives, and once: a read that stops
    leaves ``live`` open for the next.

    Args:
        spool (ByteSpool): what earlier reads took.
        live (AsyncIterator[bytes]): the source's one reader.
        path (PathSpec): the source.
    """
    async for chunk in spool.stream():
        yield chunk
    async for chunk in live:
        await spool.append(chunk)
        yield chunk


async def _removed_for_retry(
    remove_refused: Callable[[PathSpec], Awaitable[None]] | None,
    dst: PathSpec,
    refused: OSError | None,
    cmd_name: str,
    errors: list[str],
    said: list[str],
) -> bool:
    """Whether ``-f`` removed a file at ``dst`` the copy was refused, so
    the copy goes again; otherwise the failure is reported: the copy's
    own lines, or GNU's ``cannot remove`` when the file stays.

    Args:
        remove_refused (Callable | None): under ``-f``, removes the file
            standing at ``dst``.
        dst (PathSpec): where the copy was going.
        refused (OSError | None): the destination's refusal, None when
            the copy failed for another reason.
        cmd_name (str): ``cp`` or ``mv``, for the error lines.
        errors (list[str]): collects the error lines.
        said (list[str]): the copy's own failure lines.
    """
    why = None if refused is None else classify(refused)
    if (
        remove_refused is None
        or why is None
        or why not in (FsCondition.EACCES, FsCondition.EPERM)
    ):
        errors.extend(said)
        return False
    try:
        await remove_refused(dst)
    except FileNotFoundError:
        errors.extend(said)
        return False
    except FS_ERRORS as exc:
        errors.append(
            f"{cmd_name}: cannot remove '{dst.raw_path}': {fs_strerror(exc)}"
        )
        return False
    return True


async def _transfer_once(
    strategy: PrimitiveCopy | PrimitiveMove,
    src: PathSpec,
    dst: PathSpec,
    cmd_name: str,
    errors: list[str],
) -> tuple[bool, OSError | None]:
    """One try at copying a file between the strategy's mounts: whether
    it landed, and the refusal of the destination when that is why not.

    A store-to-store copy goes first where the strategy has one: the
    destination's store copies from the source's without the bytes
    passing through mirage. EXDEV from it says the stores cannot, as
    ENOTSUP does from a store with no copy of its own, and a declined
    walk says a hide or rule wants the copy made by parts;
    either way the bytes move through a read and a write, the file
    materialized in between.

    Args:
        strategy (PrimitiveCopy | PrimitiveMove): the transfer
            primitives.
        src (PathSpec): the file.
        dst (PathSpec): where it goes.
        cmd_name (str): ``cp`` or ``mv``, for the error lines.
        errors (list[str]): collects the error lines.
    """
    if strategy.copy is not None:
        try:
            await strategy.copy(src, dst)
            return True, None
        except OSError as exc:
            if isinstance(exc, WalkDeclinedError):
                _logger.debug("copy %s declined: %s", src.virtual, exc)
            elif classify(exc) not in (FsCondition.EXDEV, FsCondition.ENOTSUP):
                if not isinstance(exc, FS_ERRORS):
                    raise
                errors.append(copy_failed(cmd_name, src, dst, exc))
                theirs = getattr(exc, "filename", None) == src.virtual
                return False, None if theirs else exc
    read_failed = False

    def failed(exc: Exception) -> None:
        nonlocal read_failed
        read_failed = True

    token = copying()
    try:
        try:
            data = await prime_stream(strategy.read(src), failed)
        except FS_ERRORS as exc:
            errors.append(
                f"{cmd_name}: cannot open '{src.raw_path}' "
                f"for reading: {fs_strerror(exc)}"
            )
            return False, None
        try:
            await strategy.write(dst, data=data)
        except FS_ERRORS as exc:
            errors.append(
                f"{cmd_name}: error reading '{src.raw_path}': "
                f"{fs_strerror(exc)}"
                if read_failed
                else copy_failed(cmd_name, src, dst, exc)
            )
            return False, None if read_failed else exc
        finally:
            await close_quietly(data)
        return True, None
    finally:
        reset_caller(token)


async def _mirror_dirs(
    strategy: NativeCopy,
    stat: StatFn,
    src: PathSpec,
    target: PathSpec,
    src_base: str,
    dst_base: str,
    errors: list[str],
    policy: TransferPolicy,
    copies: TransferLinks | None,
    into_itself: bool,
    lines: list[str] | None = None,
    unreadable: list[str] | None = None,
    keeper: Keeper | None = None,
) -> tuple[list[str], set[str] | None]:
    """Recreate a source tree's directories under the destination root.

    Only needed on the per-entry policy path, where a whole-tree
    ``dir_copy`` cannot be used: without this, a directory holding no
    files would never appear at the destination, and an entirely empty
    tree would copy to nothing. A backend exposing no ``mkdir``
    (directories are implied by keys) is a no-op. Parents sort before
    children so a nested tree lands in order.

    A directory that cannot be made, or whose name a non-directory
    holds that no backup moves aside, is GNU's line and its tree is left
    out; its siblings still copy, as GNU's walk goes on (coreutils 9.7).

    Args:
        strategy (NativeCopy): Native copy capability.
        stat (StatFn): Stats a path; raises when missing.
        src (PathSpec): Source root.
        target (PathSpec): Destination root.
        src_base (str): Source root's virtual path, no trailing slash.
        dst_base (str): Destination root's virtual path, no trailing slash.
        errors (list[str]): Collected stderr lines, appended in place.
        policy (TransferPolicy): The copy's overwrite policy, whose
            backup moves a non-directory out of a directory's way.
        copies (TransferLinks | None): The dispatcher that moves it.
        into_itself (bool): Whether the destination lies inside the
            source; its subtree is then left out, as the file pass does.
        lines (list[str] | None): Verbose sink for the directories this
            creates, which GNU also reports; one already at the
            destination is merged into silently. None keeps them silent.
        unreadable (list[str] | None): Collects the source directories
            the walk may not open, which are still made at the
            destination; None lets the refusal propagate.
        keeper (Keeper | None): notes each directory made, whose
            attributes ``-p`` sets at the end.

    Returns:
        tuple[list[str], set[str] | None]: the source directories whose
        trees the file pass leaves out, and the destination directories
        this made, whose entries cannot be taken yet (None where the
        backend has no directories).
    """
    if strategy.mkdir is None:
        return [], None
    mounts = [
        found
        for found in [
            src_base,
            *await strategy.find(src, type="d", unreadable=unreadable),
        ]
        if not (into_itself and within(found, dst_base))
    ]
    blocked: list[str] = []
    made: set[str] = set()
    # Shortest first so a parent is created before its children. The name is
    # the tiebreak because `sorted` is stable and set iteration over strings
    # is PYTHONHASHSEED-dependent, so sibling directories of equal length
    # would otherwise come out in a different order run to run.
    for entry_mount in sorted(set(mounts), key=lambda p: (len(p), p)):
        if any(within(entry_mount, root) for root in blocked):
            continue
        dst_mount = dst_base + entry_mount[len(src_base) :]
        entry_dst = spelled_from(PathSpec.from_str_path(dst_mount), target)
        entry = spelled_from(PathSpec.from_str_path(entry_mount), src)
        try:
            # A directory meets a link at its name as the link itself,
            # where a file writes through it (GNU's lstat for a directory
            # source, coreutils 9.7).
            exists, is_dir = await entry_kind(stat, entry_dst)
            if is_dir:
                if keeper is not None:
                    keeper.dirs.append((entry, entry_dst))
                continue
            free = (
                not exists
                or await _clear_for_directory(
                    policy, copies, stat, entry, entry_dst, errors, lines
                )
                is not None
            )
            if free:
                await strategy.mkdir(entry_dst)
        except FS_ERRORS as exc:
            errors.append(
                f"cp: cannot create directory "
                f"'{entry_dst.raw_path}': {fs_strerror(exc)}"
            )
        else:
            if free:
                made.add(dst_mount)
                if keeper is not None:
                    await keeper.made_dir(entry, entry_dst)
                if lines is not None:
                    lines.append(
                        f"'{entry.raw_path}' -> '{entry_dst.raw_path}'"
                    )
                continue
        blocked.append(entry_mount)
    return blocked, made


async def walk(
    readdir: ReaddirFn,
    stat: StatFn,
    root: PathSpec,
    cmd_name: str = "cp",
    errors: list[str] | None = None,
    links: LinkView | None = None,
    concurrent_reads: Callable[[str], int] | None = None,
    kind: FileType | None = None,
) -> list[tuple[PathSpec, FileType]]:
    """List a tree as ``(path, kind)`` pairs, parents before children.

    The kind is captured here, while the tree is intact, so a caller that
    deletes as it goes (mv) never re-stats a path whose virtual parent dir
    has since vanished (e.g. on S3), and a copy knows a FIFO from a file
    without opening it. Used only by the primitive (no native
    ``copy``) path; backends that inject ``copy``/``find`` never reach it.

    A folder a backend lists with a trailing slash (box, dropbox,
    gdrive) is walked without it. A directory the session may not open,
    or an entry it may not stat (a rule refused it below the operand), is
    GNU's ``cannot access`` / ``cannot stat`` line when ``errors`` is
    given and the walk goes on without its contents; with no channel the
    refusal propagates rather than leave a silent gap.

    Args:
        readdir (Callable): Lists a directory's full child paths.
        stat (Callable): Stats a path; ``.type`` is the entry's kind.
        root (PathSpec): Root of the tree.
        cmd_name (str): the command the diagnostics name.
        errors (list[str] | None): where a per-entry refusal is reported.
        links (LinkView | None): Namespace links handled separately, which
            this byte traversal skips instead of opening as regular files.
        concurrent_reads (Callable[[str], int] | None): how many folders
            the mount serving a path lists at once; None lists one.
        kind (FileType | None): what the caller found the root to be; None
            stats it here.
    """
    if kind is None:
        kind = (await stat(root)).type
    if kind != FileType.DIRECTORY:
        return [(root, kind)]
    entries = [(root, FileType.DIRECTORY)]
    queue = deque([root])
    width = concurrent_reads or (lambda _: 1)
    listed: deque[asyncio.Future[list[str]]] = deque()
    try:
        while queue:
            if not listed:
                batch: list[PathSpec] = []
                for directory in queue:
                    # Each folder's own mount says how many it may go out with.
                    if len(batch) >= width(directory.virtual):
                        break
                    batch.append(directory)
                listed.extend(map(asyncio.ensure_future, map(readdir, batch)))
            directory = queue.popleft()
            try:
                children = await listed.popleft()
            except PermissionError as exc:
                if errors is None:
                    raise
                errors.append(
                    f"{cmd_name}: cannot access '{directory.raw_path}': "
                    f"{fs_strerror(exc)}"
                )
                continue
            for child_virtual in children:
                child = descendant_path(root, child_virtual.rstrip("/"))
                if (
                    links is not None
                    and links.stat_at(child.virtual) is not None
                ):
                    continue
                try:
                    child_info = await stat(child)
                except PermissionError as exc:
                    if errors is None:
                        raise
                    errors.append(
                        f"{cmd_name}: cannot stat '{child.raw_path}': "
                        f"{fs_strerror(exc)}"
                    )
                    continue
                entries.append((child, child_info.type))
                if child_info.type == FileType.DIRECTORY:
                    queue.append(child)
    finally:
        # A walk that ends on one leaves the later ones unread.
        for unread in listed:
            unread.cancel()
        await asyncio.gather(*listed, return_exceptions=True)
    return entries


@dataclass(slots=True)
class SourceTrees:
    """The trees a copy goes through file by file, each walked as the copy
    comes to it, beside the next of those no copy on the line can change. One
    is walked ahead, then twice as many each time, up to how many listings
    their mount reads at once, and one again past a tree of ``WALK_ROWS``
    entries, so few are held at a time.

    A source that fails ahead of its turn is asked again on it, where the
    failure is the copy's to report.

    Args:
        walker (Callable[[], tuple[ReaddirFn, StatFn]]): the listing and the
            stat of one walk, a pair for each.
        look (StatFn): stats a source, following it.
        guard (Callable[[PathSpec], Awaitable[None]]): lets a source's mount
            refuse its tree.
        links (LinkView | None): the namespace's links, which a walk skips.
        ahead (list[PathSpec]): the sources that may be walked ahead, in
            line order.
        concurrent_reads (Callable[[str], int] | None): how many listings
            the mount serving a path reads at once; None walks none ahead.
        root_of (MountRoot | None): the mount serving a path; None where
            one serves every source.
    """

    walker: Callable[[], tuple[ReaddirFn, StatFn]]
    look: StatFn
    guard: Callable[[PathSpec], Awaitable[None]]
    links: LinkView | None
    ahead: list[PathSpec]
    concurrent_reads: Callable[[str], int] | None
    root_of: MountRoot | None
    _kinds: dict[int, tuple[FileType | None, FsCondition | None]] = field(
        default_factory=dict, init=False, repr=False
    )
    _walked: dict[int, tuple[list[tuple[PathSpec, FileType]], list[str]]] = (
        field(default_factory=dict, init=False, repr=False)
    )
    _named: set[int] = field(default_factory=set, init=False, repr=False)
    _room: int = field(default=1, init=False, repr=False)
    _at: dict[int, int] = field(init=False, repr=False)

    def __post_init__(self) -> None:
        self._at = {id(src): at for at, src in enumerate(self.ahead)}

    async def kind(
        self, src: PathSpec
    ) -> tuple[FileType | None, FsCondition | None]:
        """What a source is (``source_kind``), or why it is nothing.

        Args:
            src (PathSpec): the source.
        """
        known = self._kinds.pop(id(src), None)
        return known or await source_kind(self.look, src)

    async def admit(self, src: PathSpec, kind: FileType | None) -> None:
        """Let a source's mount refuse its tree before the copy touches the
        destination. One no copy on the line can change is walked at once,
        beside the next of them, which a refusal stops.

        Args:
            src (PathSpec): the source.
            kind (FileType | None): what it was found to be.
        """
        if id(src) in self._walked:
            return
        batch = self._after(src)
        if not batch:
            await self.guard(src)
            return
        limiter = ConcurrencyLimiter(
            1
            if self.concurrent_reads is None
            else self.concurrent_reads(src.virtual)
        )
        early = [
            asyncio.ensure_future(self._early(each, limiter)) for each in batch
        ]
        try:
            await self._walk_admitted(src, kind, limiter)
            await asyncio.gather(*early)
        finally:
            for each in early:
                each.cancel()
            await asyncio.gather(*early, return_exceptions=True)
        large = any(
            len(self._walked[id(each)][0]) >= WALK_ROWS
            for each in (src, *batch)
            if id(each) in self._walked
        )
        self._room = 1 if large else 2 * self._room

    async def entries(
        self, src: PathSpec, kind: FileType | None, errors: list[str]
    ) -> tuple[list[tuple[PathSpec, FileType]], list[PathSpec] | None]:
        """An admitted source's tree (``walk``), and the files of the trees
        walked ahead with it, in the order the copy reads them; None for one
        whose own files an earlier source's answer named.

        Args:
            src (PathSpec): the source.
            kind (FileType | None): what it was found to be.
            errors (list[str]): where a refused entry is reported.
        """
        held = self._walked.pop(id(src), None)
        if held is None:
            tree = await self._walk(src, kind, errors)
        else:
            tree = held[0]
            errors.extend(held[1])
        if id(src) in self._named:
            return tree, None
        after = sorted(
            self._walked.keys() - self._named, key=self._at.__getitem__
        )
        self._named.update(after)
        return tree, [
            path for each in after for path in files_of(self._walked[each][0])
        ]

    def _after(self, src: PathSpec) -> list[PathSpec]:
        """The sources walked ahead with this one, all on its mount.

        Args:
            src (PathSpec): the source.
        """
        at = self._at.get(id(src))
        if at is None or self.concurrent_reads is None:
            return []
        most = min(self._room, self.concurrent_reads(src.virtual) - 1)
        batch = self.ahead[at + 1 : at + 1 + most]
        if self.root_of is None:
            return batch
        root_of, root = self.root_of, self.root_of(src.virtual)
        return list(
            takewhile(lambda each: root_of(each.virtual) == root, batch)
        )

    async def _walk(
        self,
        src: PathSpec,
        kind: FileType | None,
        errors: list[str],
        limiter: ConcurrencyLimiter | None = None,
    ) -> list[tuple[PathSpec, FileType]]:
        """One source's tree.

        Args:
            src (PathSpec): the source.
            kind (FileType | None): what it was found to be.
            errors (list[str]): where a refused entry is reported.
            limiter (ConcurrencyLimiter | None): what the walks running
                together list under.
        """
        readdir, stat = self.walker()

        async def listed(path: PathSpec, **kwargs: Any) -> list[str]:
            if limiter is None:
                return await readdir(path, **kwargs)
            async with limiter.acquire():
                return await readdir(path, **kwargs)

        return await walk(
            listed,
            stat,
            src,
            "cp",
            errors,
            self.links,
            self.concurrent_reads,
            kind,
        )

    async def _walk_admitted(
        self,
        src: PathSpec,
        kind: FileType | None,
        limiter: ConcurrencyLimiter,
    ) -> None:
        """Hold a source's tree, once its mount has let it be walked.

        Args:
            src (PathSpec): the source.
            kind (FileType | None): what it was found to be.
            limiter (ConcurrencyLimiter): what the walks list under.
        """
        await self.guard(src)
        errors: list[str] = []
        tree = await self._walk(src, kind, errors, limiter)
        self._walked[id(src)] = tree, errors

    async def _early(self, src: PathSpec, limiter: ConcurrencyLimiter) -> None:
        """Walk a source ahead of its turn, where it is a tree.

        Args:
            src (PathSpec): the source.
            limiter (ConcurrencyLimiter): what the walks list under.
        """
        try:
            found = await self.kind(src)
            self._kinds[id(src)] = found
            if found[0] is FileType.DIRECTORY:
                await self._walk_admitted(src, found[0], limiter)
        except Exception as exc:
            _logger.debug("%s is not walked ahead: %s", src.virtual, exc)


def files_of(entries: list[tuple[PathSpec, FileType]]) -> list[PathSpec]:
    """The files among a walked tree's entries, in the order they are copied.

    Args:
        entries (list[tuple[PathSpec, FileType]]): ``walk`` output.
    """
    return [path for path, kind in entries if kind != FileType.DIRECTORY]


async def copy_entries(
    cmd_name: str,
    strategy: PrimitiveCopy | PrimitiveMove,
    stat: StatFn,
    src: PathSpec,
    target: PathSpec,
    entries: list[tuple[PathSpec, FileType]],
    errors: list[str],
    *,
    policy: TransferPolicy | None = None,
    lines: list[str] | None = None,
    copies: TransferLinks | None = None,
    root_backup: PathSpec | None = None,
    blocked: list[str] | None = None,
    keeper: Keeper | None = None,
    remove_first: Callable[[PathSpec], Awaitable[None]] | None = None,
    aside: NativeMove | None = None,
    copied_lines: Sequence[str] = (),
    refuse_link: Callable[[PathSpec, PathSpec], Awaitable[bool]] | None = None,
    remove_refused: Callable[[PathSpec], Awaitable[None]] | None = None,
    clone: Callable[[PathSpec, PathSpec], Awaitable[None]] | None = None,
) -> bool:
    """Copy a walked source tree entry by entry with GNU per-entry errors.

    The shared primitive-transfer loop of cp and mv. A directory that
    cannot be made, or whose name a non-directory holds that no backup
    moves aside, leaves its own tree out; a failed read or write is
    reported; either way the remaining entries still copy, like GNU
    cp/mv on a cross-device transfer. Every error line carries
    ``fs_strerror``, so a backend missing the needed op
    (``OperationNotSupportedError``) reports ``Operation not supported``
    instead of aborting the command. A FIFO
    or device is GNU's failed recreate (``_special_file_error``), never
    read.
    ``-n``/``--update``/``--backup`` apply per file entry, like GNU
    during a recursive merge.

    Args:
        cmd_name (str): Command name for the error prefix (``cp``/``mv``).
        strategy (PrimitiveCopy | PrimitiveMove): Transfer primitives for
            both mounts.
        stat (StatFn): Stats a path; raises when missing.
        src (PathSpec): Source operand the entries were walked from.
        target (PathSpec): Destination root for the copied tree.
        entries (list[tuple[PathSpec, FileType]]): ``walk`` output,
            parents first.
        errors (list[str]): Collected stderr lines, appended in place.
        policy (TransferPolicy | None): Per-entry overwrite policy; None
            overwrites unconditionally.
        lines (list[str] | None): Verbose sink, a file's line written
            before its create; None keeps the copy silent.
        copies (TransferLinks | None): Namespace links to preserve verbatim.
        root_backup (PathSpec | None): the backup the caller made of the
            target, which the source's own line notes.
        blocked (list[str] | None): filled with the source directories
            whose trees were left out, for a caller that copies their
            links next.
        keeper (Keeper | None): sets each copy's kept attributes.
        remove_first (Callable[[PathSpec], Awaitable[None]] | None):
            under ``--remove-destination``, what removes a file standing
            at an entry's destination first.
        copied_lines (Sequence[str]): what follows each copied file's
            verbose line, ``--debug``'s report.
        refuse_link (Callable | None): refuses a file whose ``-l`` link would
            leave its mount, True when it did (``hard_link_refused``).
        remove_refused (Callable[[PathSpec], Awaitable[None]] | None):
            under ``-f``, what removes a file at an entry's destination
            the copy may not open (``transfer_file``).
        clone (Callable[[PathSpec, PathSpec], Awaitable[None]] | None):
            under ``--reflink=always``, what refuses each file in place
            of copying it (``refuse_clone``).

    Returns:
        bool: Whether every entry landed.
    """
    copied_all = True
    blocked = [] if blocked is None else blocked
    made: set[str] = set()
    for entry, kind in entries:
        if any(within(entry.virtual, root) for root in blocked):
            continue
        entry_dst = descendant_path(
            target,
            target.virtual.rstrip("/")
            + entry.virtual[len(src.virtual.rstrip("/")) :],
        )
        if kind == FileType.DIRECTORY:
            try:
                exists, is_dir = await entry_kind(stat, entry_dst)
                if is_dir:
                    if keeper is not None:
                        keeper.dirs.append((entry, entry_dst))
                    continue
                free = (
                    not exists
                    or await _clear_for_directory(
                        policy or TransferPolicy(cmd_name=cmd_name),
                        copies,
                        stat,
                        entry,
                        entry_dst,
                        errors,
                        lines,
                    )
                    is not None
                )
                if free:
                    await strategy.mkdir(entry_dst)
            except FS_ERRORS as exc:
                errors.append(
                    f"{cmd_name}: cannot create directory "
                    f"'{entry_dst.raw_path}': {fs_strerror(exc)}"
                )
            else:
                if free:
                    made.add(entry_dst.virtual)
                    if keeper is not None:
                        await keeper.made_dir(entry, entry_dst)
                    if lines is not None:
                        lines.append(
                            f"created directory '{entry_dst.raw_path}'"
                            if cmd_name == "mv"
                            else f"'{entry.raw_path}' -> "
                            f"'{entry_dst.raw_path}'"
                        )
                    continue
            copied_all = False
            blocked.append(entry.virtual)
            continue
        link = (
            copies.links.stat_at(entry.virtual) if copies is not None else None
        )
        if copies is not None and link is not None:
            error_count = len(errors)
            await make_link(
                copies,
                entry,
                entry_dst,
                str(link.extra.get(LINK_TARGET_KEY) or ""),
                policy or TransferPolicy(cmd_name=cmd_name),
                errors,
                lines,
                refuse_link,
            )
            if len(errors) > error_count:
                copied_all = False
            continue
        if cmd_name == "cp" and entry.virtual == entry_dst.virtual:
            # A followed link that leads to its own destination is one
            # file: -n and --update=none[-fail] deal with the name first,
            # a file is its own hard link already, and nothing else may
            # touch it (coreutils 9.7).
            error_count = len(errors)
            if policy is not None and (
                policy.no_clobber or policy.update in ("none", "none-fail")
            ):
                await overwrite_gate(policy, stat, entry, entry_dst, errors)
            elif refuse_link is None:
                errors.append(same_file_error("cp", entry, entry_dst))
            if len(errors) > error_count:
                copied_all = False
            continue
        frees = remove_first is not None or (
            policy is not None and backup_displaces(policy.backup)
        )
        standing = (
            await link_in_the_way(
                copies,
                entry,
                entry_dst,
                refuse_link is not None or frees,
                lines,
            )
            if cmd_name == "cp"
            else None
        )
        if standing is not None:
            errors.append(standing)
            copied_all = False
            continue
        error_count = len(errors)
        if policy is not None and not await overwrite_gate(
            policy,
            stat,
            entry,
            entry_dst,
            errors,
            copies if isinstance(strategy, PrimitiveCopy) else None,
        ):
            if len(errors) > error_count:
                copied_all = False
            continue
        if (
            entry is not src
            and parent(entry_dst.virtual) not in made
            and await _holds_directory(stat, entry_dst)
        ):
            backup_control = policy.backup if policy is not None else None
            errors.append(
                _onto_directory(cmd_name, entry, entry_dst, backup_control)
            )
            copied_all = False
            continue
        refusal = _special_file_error(cmd_name, kind, entry_dst)
        if refusal is not None:
            if lines is not None:
                lines.append(transfer_line(entry, entry_dst, None, cmd_name))
            errors.append(refusal)
            copied_all = False
            continue
        if refuse_link is not None and await refuse_link(entry, entry_dst):
            copied_all = False
            continue
        if clone is not None:
            await clone(entry, entry_dst)
            copied_all = False
            continue
        backup = root_backup if entry is src else None
        if policy is not None:
            backup, ok = await make_backup(
                policy,
                (link_mover(copies, entry_dst) if cmd_name == "cp" else None)
                or aside
                or strategy,
                stat,
                strategy.readdir,
                entry_dst,
                errors,
                copies,
                entry,
            )
            if not ok:
                copied_all = False
                continue
        if remove_first is not None and not await removed_first(
            remove_first, stat, entry_dst, errors, lines
        ):
            copied_all = False
            continue
        if lines is not None:
            lines.append(transfer_line(entry, entry_dst, backup, cmd_name))
        if keeper is not None:
            await keeper.prepare(entry, entry_dst)
        if not await transfer_file(
            strategy, entry, entry_dst, cmd_name, errors, remove_refused
        ):
            copied_all = False
            continue
        if lines is not None:
            lines.extend(copied_lines)
        if keeper is not None:
            await keeper.copied(entry, entry_dst)
    return copied_all


def _attached_read(
    read: ReadStreamFn,
    stdin: ByteSource | None,
    path: PathSpec,
    **kwargs: Any,
) -> AsyncIterator[bytes]:
    """A source's bytes, standard input's for one naming it, as open(2)
    of its link opens what the descriptor has open.

    Args:
        read (ReadStreamFn): the backend reader.
        stdin (ByteSource | None): standard input.
        path (PathSpec): the source.
        **kwargs: forwarded to ``read``.
    """
    if not is_stdin(path, dash=False):
        return read(path, **kwargs)
    named = stdin_by_name(stdin, path)
    return named if named is not None else resolve_source(stdin)


async def cp_generic(
    paths: list[PathSpec],
    *,
    stat: StatFn,
    strategy: CopyStrategy,
    flags: CpFlags,
    backend_key: Callable[[PathSpec], str] | None = None,
    readdir: ReaddirFn | None = None,
    link_at: Callable[[PathSpec], FileStat | None] | None = None,
    copies: TransferLinks | None = None,
    stdin: ByteSource | None = None,
    dispatch: DispatchFn | None = None,
    umask: int | None = None,
    cwd: str = "/",
    device_of: Callable[[str], str] | None = None,
    duplicates: Callable[[PathSpec, PathSpec], bool] | None = None,
    reads: Callable[[Iterable[PathSpec]], None] | None = None,
    concurrent_reads: Callable[[str], int] | None = None,
    root_of: MountRoot | None = None,
    walker: Callable[[], tuple[ReaddirFn, StatFn]] | None = None,
    answers: Callable[[str, str], bool] | None = None,
) -> tuple[ByteSource | None, IOResult]:
    """Copy sources to a destination, fanning out into a directory.

    ``NativeCopy`` uses backend ``copy``/``find`` operations for an efficient
    same-store copy. ``PrimitiveCopy`` handles cross-mount copies by walking
    via ``readdir``/``stat`` and applying ``mkdir`` or
    ``write(read(...))`` to each entry. ``--update``/``--backup``
    force the per-entry native loop (a whole-tree ``dir_copy`` cannot
    honor per-file decisions).

    Args:
        paths (list[PathSpec]): Source operands, plus the destination
            unless ``flags.target_dir`` carries it.
        stat (Callable): Stats a path; raises when missing.
        strategy (CopyStrategy): Complete native or primitive copy capability.
        flags (CpFlags): Parsed cp flags.
        backend_key (Callable | None): Maps a path to its backend storage key
            for the same-file and into-own-subtree guards; defaults to the
            normalized virtual path.
        readdir (ReaddirFn | None): Directory lister for backup version
            scans; the primitive strategy's own lister is used when None.
        link_at (Callable | None): The link standing at the name a
            destination was typed as, its own row, None where none stands
            (the router has followed the operand by the time cp runs);
            None outside a workspace.
        copies (TransferLinks | None): The namespace's links and the dispatcher
            that makes them, so a link is copied as a link where the
            policy says to; None outside a workspace, where no link can
            stand.
        stdin (ByteSource | None): where ``-i`` reads its answers.
        dispatch (DispatchFn | None): the command's dispatcher, which
            lets a source's mount refuse a tree copied file by file;
            None outside a workspace.
        umask (int | None): the session's creation mask, which a new
            copy's mode is under; the current session's when None.
        cwd (str): the working directory a typed ``--parents`` prefix
            resolves against.
        device_of (Callable[[str], str] | None): the mount a path lives
            on, which a ``-l`` link cannot leave; None where one mount
            holds every path.
        duplicates (Callable | None): whether a source's mount copies it to
            its target by itself, so nothing reads it; None where every
            source may be read.
        reads (Callable[[Iterable[PathSpec]], None] | None): told the
            files a copy that skips none is about to read, in order.
        concurrent_reads (Callable[[str], int] | None): how many folders
            the mount serving a path lists at once, and how many sources
            it is asked for together.
        root_of (MountRoot | None): the mount serving a path; None where
            one serves every source.
        walker (Callable[[], tuple[ReaddirFn, StatFn]] | None): the listing
            and the stat one walk of a source's tree takes (``subtree_walk``);
            None walks with the strategy's own.
        answers (Callable[[str, str], bool] | None): whether a mount has
            its own walk guard. Without that information a dispatched
            walk waits for its turn.

    Returns:
        tuple[ByteSource | None, IOResult]: Verbose output, with
        per-source coreutils errors on stderr and exit code 1
        when any source failed.
    """
    key_of = backend_key if backend_key is not None else backend_key_default
    try:
        sources, dst = split_operands(
            "cp", paths, flags.target_dir, flags.no_target_dir
        )
    except UsageError as refused:
        raise _after(flags.warnings, refused) from refused
    if (
        isinstance(strategy, PrimitiveCopy)
        and flags.dereference is not CopyDeref.NEVER
        and any(is_stdin(src, dash=False) for src in sources)
    ):
        # A source naming standard input copies what the descriptor has
        # open, its bytes read off the descriptor, never store to store.
        stat = partial(attached_stat, stat, stdin)
        strategy = replace(
            strategy,
            read=partial(_attached_read, strategy.read, stdin),
            copy=None,
        )
    following = partial(dest_stat, stat, copies)
    if flags.target_dir is not None:
        err = await target_dir_error("cp", following, dst)
        if err is not None:
            return None, IOResult(
                stderr=stderr_of([*flags.warnings, err]), exit_code=1
            )
        dst_is_dir = True
        dst_exists = True
        dst_err = None
    elif flags.no_target_dir:
        dst_is_dir = False
        dst_exists = True
        dst_err = None
    else:
        dst_exists, dst_is_dir, dst_err = await dest_kind(following, dst)
    if flags.parents and not dst_is_dir:
        return None, IOResult(
            stderr=stderr_of(
                [
                    *flags.warnings,
                    "cp: with --parents, the destination must be a directory",
                    usage_hint("cp"),
                ]
            ),
            exit_code=1,
        )
    if readdir is None and isinstance(strategy, PrimitiveCopy):
        readdir = strategy.readdir
    if (
        not isinstance(strategy, PrimitiveCopy)
        or flags.no_clobber
        or flags.interactive
        or update_gates(flags.update)
        or flags.link
        or flags.attributes_only
        or flags.reflink == "always"
    ):
        reads = None
    kept = flags.preserve & {"mode", "ownership", "timestamps", "xattr"}
    keeper = (
        Keeper(
            kept,
            stat,
            dispatch,
            session_umask() if umask is None else umask,
            flags.default_mode,
        )
        if dispatch is not None
        else None
    )
    cloning = (
        flags.reflink == "always"
        and not flags.attributes_only
        and flags.link is None
    )
    if flags.attributes_only and dispatch is not None:
        strategy = attributes_only(strategy, stat, dispatch)
        if copies is not None:
            # What the relay copies where a link leads off the copy's
            # mount moves no bytes either; a backup still copies them.
            copies = replace(
                copies,
                content=attributes_only(
                    copies.relay, copies.relay_stat, dispatch
                ),
            )
    # A backup under --attributes-only renames the destination aside, so
    # the copy then makes a new empty file: copying it
    # would go through the strategy, which moves no bytes.
    aside = (
        NativeMove(rename=partial(rename_link, copies))
        if flags.attributes_only and copies is not None
        else None
    )
    unlink = (
        partial(unlinked, dispatch)
        if flags.remove_destination and dispatch is not None
        else None
    )
    errors: list[str] = list(flags.warnings)
    accepted: list[str] = []
    policy = TransferPolicy(
        cmd_name="cp",
        no_clobber=flags.no_clobber,
        update=flags.update,
        backup=flags.backup,
        suffix=flags.suffix,
        ask=(
            prompter("cp", stdin, errors, accepted)
            if flags.interactive
            else None
        ),
        rename=partial(renamed, dispatch) if dispatch is not None else None,
    )
    per_entry_native = (
        flags.no_clobber
        or flags.interactive
        or update_gates(flags.update)
        or backup_displaces(flags.backup)
        or (keeper is not None and keeper.per_entry)
        or unlink is not None
        or cloning
    )
    lines: list[str] = []
    remove_refused = (
        partial(forced, dispatch, lines if flags.verbose else None)
        if flags.force and dispatch is not None
        else None
    )
    refuse_link = (
        partial(
            hard_link_refused,
            flags,
            device_of,
            stat,
            unlink,
            partial(unlinked, dispatch) if dispatch is not None else None,
            errors,
            lines if flags.verbose else None,
        )
        if flags.link == "hard"
        else None
    )
    clone = (
        partial(
            refuse_clone,
            device_of,
            policy,
            stat,
            readdir,
            dispatch,
            unlink,
            remove_refused,
            copies,
            errors,
            lines if flags.verbose else None,
        )
        if cloning
        else None
    )
    warned = len(flags.warnings)
    # Where each source's first copy went, by source and by link name.
    first_copy: dict[str, PathSpec] = {}
    first_link: dict[str, PathSpec] = {}
    created: set[str] = set()
    guards_created = not (
        flags.no_clobber
        or update_gates(flags.update)
        or flags.backup == "numbered"
    )
    try:
        pairs = (
            parented_targets(sources, dst)
            if flags.parents
            else copy_targets(
                sources, dst, dst_is_dir, dst_exists, dst_err, dotdot="."
            )
        )
    except FS_ERRORS as refused:
        if not flags.warnings:
            raise
        # What the options earned comes before the target's refusal.
        said = f"cp: {error_virtual_path(refused)}: {fs_strerror(refused)}"
        return None, IOResult(
            stderr=stderr_of([*flags.warnings, said]), exit_code=1
        )
    if reads is not None and not flags.recursive:
        reads(
            src
            for src, target in pairs
            if key_of(src) != key_of(target)
            and not (duplicates is not None and duplicates(src, target))
        )
    # A copy made earlier on the line may land on a later source, so that
    # one is asked for in its turn. A backup and --parents make names besides
    # the targets, so under them every source is.
    links = copies.links if copies is not None else None
    together, whole = (
        ([], [])
        if flags.parents or backup_displaces(flags.backup)
        else _apart_sources(pairs, links, key_of)
    )
    look = partial(
        dest_stat,
        SiblingReads(concurrent_reads).stats(stat, together, root_of=root_of),
        copies,
    )

    def own_walk() -> tuple[ReaddirFn, StatFn]:
        assert isinstance(strategy, PrimitiveCopy)
        return strategy.readdir, stat

    # A mount's own guard can refuse a tree. Ask it in operand order
    # before starting any later walk. On other mounts the dispatcher's
    # walk-limit checks themselves list the trees, and can run together.
    ahead = (
        [
            src
            for src in whole
            if dispatch is None
            or (
                answers is not None
                and not answers(src.virtual, "before_full_walk")
            )
        ]
        if flags.recursive and isinstance(strategy, PrimitiveCopy)
        else []
    )
    trees = SourceTrees(
        walker or own_walk,
        look,
        lambda src: before_full_walk(dispatch, src, "cp"),
        links,
        ahead,
        concurrent_reads,
        root_of,
    )
    for src, target in pairs:
        # /dev/stdin is Linux's link to the descriptor, which no store
        # holds, so the policy copies it as it does a namespace link.
        link = (
            (
                typed_link(copies.links, src, copies.cwd)
                or stdin_link(src, stdin)
            )
            if copies is not None and flags.dereference is CopyDeref.NEVER
            else None
        )
        if copies is not None and link is not None:
            # The router followed the operand, but the policy copies the
            # link itself, whatever it leads to (coreutils 9.7). Onto a
            # destination that is no directory the link replaces the name
            # as typed, never what a link standing there leads to.
            named = resolve_path(src.raw_path or src.virtual, copies.cwd)
            landing = (
                target.virtual
                if target is not dst
                else resolve_path(dst.raw_path or dst.virtual, copies.cwd)
            )
            if named == landing:
                errors.append(same_file_error("cp", src, target))
                continue
            repeat = _repeated_source(
                first_link.get(named), src, target, False, flags, key_of
            )
            if repeat is not None:
                errors.append(repeat[0])
                warned += repeat[1]
                continue
            first_link.setdefault(named, target)
            if guards_created and key_of(target) in created:
                if policy.ask is not None and not await policy.ask(target):
                    continue
                errors.append(just_created_error("cp", src, target))
                continue
            if await make_link(
                copies,
                replace(PathSpec.from_str_path(named), raw_path=src.raw_path),
                replace(
                    PathSpec.from_str_path(landing), raw_path=target.raw_path
                ),
                str(link.extra.get(LINK_TARGET_KEY) or ""),
                policy,
                errors,
                lines if flags.verbose else None,
                refuse_link,
            ):
                created.add(key_of(target))
            continue
        src_kind, src_err = await trees.kind(src)
        if src_err is not None:
            errors.append(
                f"cp: cannot stat '{src.raw_path}': {posix_phrase(src_err)}"
            )
            continue
        src_is_dir = src_kind == FileType.DIRECTORY
        if src_is_dir and not flags.recursive:
            errors.append(
                f"cp: -r not specified; omitting directory '{src.raw_path}'"
            )
            continue
        if flags.parents:
            if not await made_parents(
                strategy,
                stat,
                src,
                dst,
                cwd,
                errors,
                lines if flags.verbose else None,
                keeper,
            ):
                continue
        if (
            flags.no_target_dir
            and not src_is_dir
            and target.walk_error is not None
            and target.raw_path == ""
        ):
            # Under -T, GNU stats an empty destination as the directory it
            # is typed in, which a file cannot overwrite (coreutils 9.7).
            # A directory source it merges into the working directory;
            # mirage refuses that at the create, since reading the empty
            # name as the working directory is what `walk_error` is for.
            errors.append(type_mismatch_error("cp", src, target, False))
            continue
        if flags.link is not None and copies is not None and not src_is_dir:
            # A link or a hard link is made at the name, so a link standing
            # there is a taken name rather than what it leads to.
            target = link_name(copies, target) or target
        # The router followed the destination operand, but a name
        # appended inside a directory can itself link back to the source.
        same_file = key_of(src) == key_of(target) or (
            target is not dst
            and not src_is_dir
            and flags.link is None
            and copies is not None
            and copies.links.stat_at(target.virtual) is not None
            and followed_target(target, copies.links.resolve) == src.virtual
        )
        if same_file and not (
            copies is not None
            and (backup_displaces(flags.backup) or unlink is not None)
            and link_name(copies, target) is not None
        ):
            # A file is already its own hard link (coreutils 9.7: `cp -l
            # f f` says nothing). A link to the source standing at the
            # name is no such file where a backup moves it aside or
            # --remove-destination removes it: the copy then lands there.
            # -n and --update=none skip the name before it is compared,
            # and --update=none-fail refuses it.
            if flags.no_clobber or flags.update in ("none", "none-fail"):
                await overwrite_gate(policy, stat, src, target, errors)
            elif (
                flags.force
                and flags.backup is not None
                and backup_displaces(flags.backup)
                and flags.link is None
                and src_kind == FileType.FILE
                and src.raw_path == target.raw_path
                and target is dst
            ):
                # The manual's special case: with --force and --backup, a
                # regular file named as its own destination is backed up,
                # a copy, since the file stays where it is. Only the name
                # typed twice is: one reached through a directory is the
                # same file. --reflink=always wants that copy cloned too.
                if clone is None:
                    backup, ok = await make_backup(
                        replace(policy, rename=None),
                        strategy,
                        stat,
                        readdir,
                        src,
                        errors,
                        copies,
                    )
                    if ok and backup is not None and flags.verbose:
                        lines.append(transfer_line(src, backup, None))
                    continue
                try:
                    backup_at = await backup_target(
                        copies.relay.readdir
                        if copies is not None
                        else readdir,
                        src,
                        flags.backup,
                        flags.suffix,
                    )
                except FS_ERRORS as exc:
                    errors.append(
                        f"cp: cannot backup '{src.raw_path}': "
                        f"{fs_strerror(exc)}"
                    )
                    continue
                if backup_at is not None:
                    await refuse_clone(
                        device_of,
                        replace(policy, backup=None),
                        stat,
                        readdir,
                        dispatch,
                        None,
                        remove_refused,
                        copies,
                        errors,
                        lines if flags.verbose else None,
                        src,
                        backup_at,
                    )
            elif flags.link != "hard" or src_is_dir:
                errors.append(same_file_error("cp", src, target))
            continue
        # GNU copies a directory into its own subtree too: everything but
        # the new copy itself, before it says it could not (cp -r d d).
        into_itself = flags.recursive and key_of(target).startswith(
            key_of(src) + "/"
        )
        if flags.link == "symbolic" and dispatch is not None:
            if src_is_dir and readdir is not None:
                await symlinked_tree(
                    dispatch,
                    stat,
                    readdir,
                    src,
                    target,
                    flags,
                    policy,
                    copies,
                    errors,
                    lines if flags.verbose else None,
                )
                if into_itself:
                    errors.append(
                        f"cp: cannot copy a directory, '{src.raw_path}', "
                        f"into itself, '{target.raw_path}'"
                    )
                continue
            if not src_is_dir:
                await symlinked(
                    dispatch,
                    stat,
                    src,
                    target,
                    flags,
                    policy,
                    copies,
                    errors,
                    lines if flags.verbose else None,
                )
                continue
        if not flags.no_target_dir and target.virtual == dst.virtual:
            target_exists, target_is_dir, target_err = (
                dst_exists,
                dst_is_dir,
                dst_err,
            )
        else:
            target_exists, target_is_dir, target_err = await dest_kind(
                following, target
            )
        if target_err is not None and target_err in STAT_REFUSALS:
            errors.append(
                f"cp: cannot stat '{target.raw_path}': "
                f"{posix_phrase(target_err)}"
            )
            continue
        # The create fails on the absent parent before the slash matters,
        # so a chain verdict keeps its ENOENT (`cp f deep/missing/`).
        if slash_refuses_file(target, target_exists, src_is_dir):
            target_err = target_err or FsCondition.ENOTDIR
        if target_err is not None:
            noun = "directory" if src_is_dir else "regular file"
            # GNU announces a file before the create this refuses; a
            # directory's line waits for its mkdir.
            if flags.verbose and not src_is_dir:
                lines.append(transfer_line(src, target, None))
            errors.append(
                f"cp: cannot create {noun} '{target.raw_path}': "
                f"{posix_phrase(target_err)}"
            )
            continue
        # A directory onto a non-directory is refused before any gate,
        # unless a backup moves the entry aside (below); a file a directory
        # stands in the way of waits for the gates (further below).
        mismatch = (
            overwrite_type_error(
                "cp", src, src_is_dir, target, target_exists, target_is_dir
            )
            if src_is_dir
            and (copies is None or not backup_displaces(flags.backup))
            else None
        )
        if mismatch is not None:
            errors.append(mismatch)
            continue
        displaced = (
            link_name(copies, target)
            if copies is not None
            and not src_is_dir
            and (backup_displaces(flags.backup) or unlink is not None)
            and not target_exists
            else None
        )
        if displaced is not None:
            # A backup moves, and --remove-destination removes, a dangling
            # link itself, and the copy then lands at its name.
            target = displaced
        elif (
            not target_exists
            and flags.link != "hard"
            and link_at is not None
            and link_at(target) is not None
        ):
            # A dangling link: the stat followed it to nothing, but the
            # name is taken. The reference will not create the file it
            # points at (POSIX would), and the link is a non-directory
            # to a tree. A hard link meets the taken name instead.
            if src_is_dir:
                errors.append(type_mismatch_error("cp", src, target, True))
                continue
            if flags.verbose:
                lines.append(transfer_line(src, target, None))
            errors.append(
                f"cp: not writing through dangling symlink '{target.raw_path}'"
            )
            continue
        repeat = _repeated_source(
            first_copy.get(key_of(src)), src, target, src_is_dir, flags, key_of
        )
        if repeat is not None:
            errors.append(repeat[0])
            warned += repeat[1]
            continue
        first_copy.setdefault(key_of(src), target)
        if into_itself:
            errors.append(
                f"cp: cannot copy a directory, '{src.raw_path}', "
                f"into itself, '{target.raw_path}'"
            )
        if flags.recursive and src_is_dir:
            if guards_created and key_of(target) in created:
                # As a file would be, but a directory is asked nothing.
                errors.append(just_created_error("cp", src, target))
                continue
            # A whole-tree copy reads nothing here; any other copy goes
            # file by file, so the source's mount is asked before the
            # destination is touched.
            whole_tree = (
                not isinstance(strategy, PrimitiveCopy)
                and strategy.dir_copy is not None
                and not per_entry_native
                and not into_itself
                and not target_exists
            )
            if not whole_tree:
                await trees.admit(src, src_kind)
            if target_exists and not target_is_dir:
                freed = await _clear_for_directory(
                    policy,
                    copies,
                    stat,
                    src,
                    target,
                    errors,
                    lines if flags.verbose else None,
                )
                if freed is None:
                    continue
                target = freed
            src_base = src.virtual.rstrip("/")
            dst_base = target.virtual.rstrip("/")
            if isinstance(strategy, PrimitiveCopy):
                entries, next_files = await trees.entries(
                    src, src_kind, errors
                )
                if into_itself:
                    entries = [
                        (path, kind)
                        for path, kind in entries
                        if not within(path.virtual, target.virtual)
                    ]
                if reads is not None and next_files is not None:
                    reads([*files_of(entries), *next_files])
                left_out: list[str] = []
                await copy_entries(
                    "cp",
                    strategy,
                    stat,
                    src,
                    target,
                    entries,
                    errors,
                    policy=policy,
                    lines=lines if flags.verbose else None,
                    copies=copies,
                    blocked=left_out,
                    keeper=keeper,
                    aside=aside,
                    remove_first=unlink,
                    copied_lines=await _debug_line(flags, strategy, stat, src),
                    refuse_link=refuse_link,
                    remove_refused=remove_refused,
                    clone=clone,
                )
                if copies is not None:
                    await copy_tree_links(
                        copies,
                        flags.dereference,
                        src,
                        target,
                        errors,
                        lines if flags.verbose else None,
                        policy,
                        blocked=left_out,
                        refuse_link=refuse_link,
                        keeper=keeper,
                        clone=clone,
                    )
                continue
            # A whole-tree copy cannot honor a merge's per-entry rules (a
            # Drive copy adds a second entry of the same name, a Box one
            # refuses the tree), so only a fresh destination takes it.
            if whole_tree and strategy.dir_copy is not None:
                tree = (
                    await _tree_lines(
                        strategy, stat, src, target, src_base, dst_base, flags
                    )
                    if flags.verbose
                    else []
                )
                copied = True
                try:
                    await strategy.dir_copy(src, target)
                except OperationNotSupportedError:
                    copied = False
                except OSError as exc:
                    reason = fs_strerror(exc)
                    if reason is None:
                        raise
                    errors.append(
                        f"cp: cannot open directory '{src.raw_path}': {reason}"
                        if getattr(exc, "filename", None) == src.virtual
                        else "cp: cannot create directory "
                        f"'{target.raw_path}': {reason}"
                    )
                    continue
                if copied:
                    lines.extend(tree)
                    if copies is not None:
                        await copy_tree_links(
                            copies,
                            flags.dereference,
                            src,
                            target,
                            errors,
                            lines if flags.verbose else None,
                            policy,
                            refuse_link=refuse_link,
                            keeper=keeper,
                        )
                    continue
            # Per-entry policy forfeits dir_copy, as does a tree copy the
            # dispatcher declines or the backend cannot make in one call,
            # so the tree's directories are recreated here: a files-only
            # pass would drop every directory that holds no files (GNU
            # keeps them).
            if whole_tree:
                await before_full_walk(dispatch, src, "cp")
            # A directory the walk may not open is GNU's line; it is made at
            # the destination and the rest of the tree still copies.
            unreadable: list[str] = []
            blocked, made = await _mirror_dirs(
                strategy,
                stat,
                src,
                target,
                src_base,
                dst_base,
                errors,
                policy,
                copies,
                into_itself,
                lines if flags.verbose else None,
                unreadable,
                keeper,
            )
            files = await strategy.find(src, type="f", unreadable=unreadable)
            errors.extend(
                "cp: cannot access "
                f"'{spelled_from(PathSpec.from_str_path(root), src).raw_path}': "
                f"{posix_phrase(FsCondition.EACCES)}"
                for root in dict.fromkeys(unreadable)
            )
            for entry_mount in files:
                if into_itself and within(entry_mount, dst_base):
                    continue
                if any(within(entry_mount, root) for root in blocked):
                    continue
                dst_mount = dst_base + entry_mount[len(src_base) :]
                entry = spelled_from(PathSpec.from_str_path(entry_mount), src)
                entry_dst = spelled_from(
                    PathSpec.from_str_path(dst_mount), target
                )
                standing = await link_in_the_way(
                    copies,
                    entry,
                    entry_dst,
                    refuse_link is not None
                    or unlink is not None
                    or backup_displaces(flags.backup),
                    lines if flags.verbose else None,
                )
                if standing is not None:
                    errors.append(standing)
                    continue
                if not await overwrite_gate(
                    policy, stat, entry, entry_dst, errors, copies
                ):
                    continue
                if (
                    made is not None
                    and parent(dst_mount) not in made
                    and await _holds_directory(stat, entry_dst)
                ):
                    errors.append(
                        _onto_directory("cp", entry, entry_dst, flags.backup)
                    )
                    continue
                if refuse_link is not None and await refuse_link(
                    entry, entry_dst
                ):
                    continue
                if clone is not None:
                    await clone(entry, entry_dst)
                    continue
                backup, ok = await make_backup(
                    policy,
                    link_mover(copies, entry_dst) or aside or strategy,
                    stat,
                    readdir,
                    entry_dst,
                    errors,
                    copies,
                    entry,
                )
                if not ok:
                    continue
                if unlink is not None and not await removed_first(
                    unlink,
                    stat,
                    entry_dst,
                    errors,
                    lines if flags.verbose else None,
                ):
                    continue
                if flags.verbose:
                    lines.append(transfer_line(entry, entry_dst, backup))
                if keeper is not None:
                    await keeper.prepare(entry, entry_dst)
                try:
                    await _copy_entry(strategy, copies, entry, entry_dst)
                except FS_ERRORS as exc:
                    errors.append(copy_failed("cp", entry, entry_dst, exc))
                    continue
                lines += await _debug_line(flags, strategy, stat, entry)
                if keeper is not None:
                    await keeper.copied(entry, entry_dst)
            if copies is not None:
                await copy_tree_links(
                    copies,
                    flags.dereference,
                    src,
                    target,
                    errors,
                    lines if flags.verbose else None,
                    policy,
                    blocked=[
                        PathSpec.from_str_path(root).virtual
                        for root in blocked
                    ],
                    refuse_link=refuse_link,
                    keeper=keeper,
                    clone=clone,
                )
            continue
        if guards_created and key_of(target) in created:
            # -i asks first: GNU only meets the just-created rule once
            # the answer says to replace.
            if policy.ask is not None and not await policy.ask(target):
                continue
            errors.append(just_created_error("cp", src, target))
            continue
        if not await overwrite_gate(policy, stat, src, target, errors, copies):
            continue
        if target_is_dir:
            errors.append(_onto_directory("cp", src, target, flags.backup))
            continue
        refusal = (
            _special_file_error("cp", src_kind, target)
            if flags.recursive
            else None
        )
        if refusal is not None:
            if flags.verbose:
                lines.append(transfer_line(src, target, None))
            errors.append(refusal)
            continue
        copier: CopyStrategy = strategy
        mover: CopyStrategy | NativeMove = aside or strategy
        source_name = None
        # A backup moves, and --remove-destination removes, a link
        # standing at the name rather than what it leads to.
        if copies is not None and (
            policy.backup is not None or unlink is not None
        ):
            linked = link_name(copies, target)
            if linked is not None:
                target = linked
                if (
                    same_file
                    and flags.link is None
                    and (
                        clone is None
                        or name_location(copies.links, src, copies.cwd)
                        == target.virtual
                    )
                ):
                    source_name = PathSpec.from_str_path(
                        src.raw_path, cwd=copies.cwd
                    )
                mover = NativeMove(rename=partial(rename_link, copies))
                if copies.owns is not None and not copies.owns(target.virtual):
                    copier = copies.content or copies.relay
        if refuse_link is not None and await refuse_link(src, target):
            continue
        if clone is not None and source_name is None:
            await clone(src, target)
            lines += await _debug_line(flags, copier, stat, src)
            continue
        backup, ok = await make_backup(
            policy, mover, stat, readdir, target, errors, copies, src
        )
        if not ok:
            continue
        if unlink is not None and not await removed_first(
            unlink, stat, target, errors, lines if flags.verbose else None
        ):
            continue
        if flags.verbose:
            lines.append(transfer_line(src, target, backup))
        # Moving the link can also remove the name cp opens for reading.
        # Recheck that spelling, including a chain through the moved link.
        if (
            source_name is not None
            and copies is not None
            and followed_target(source_name, copies.links.resolve)
            == target.virtual
        ):
            errors.append(
                f"cp: cannot open '{src.raw_path}' for reading: "
                f"{posix_phrase(FsCondition.ENOENT)}"
            )
            if backup is not None:
                try:
                    await rename_link(copies, backup, target)
                except FS_ERRORS as exc:
                    errors.append(
                        f"cp: cannot restore backup '{backup.raw_path}': "
                        f"{fs_strerror(exc)}"
                    )
                    continue
                if flags.verbose:
                    lines.append(
                        f"'{backup.raw_path}' -> '{target.raw_path}' (unbackup)"
                    )
            continue
        if keeper is not None:
            await keeper.prepare(src, target)
        if isinstance(copier, PrimitiveCopy):
            if not await transfer_file(
                copier, src, target, "cp", errors, remove_refused
            ):
                continue
        else:
            try:
                await _copy_entry(copier, copies, src, target)
            except FS_ERRORS as exc:
                theirs = getattr(exc, "filename", None) == src.virtual
                if not await _removed_for_retry(
                    remove_refused,
                    target,
                    None if theirs else exc,
                    "cp",
                    errors,
                    [copy_failed("cp", src, target, exc)],
                ):
                    continue
                try:
                    await _copy_entry(copier, copies, src, target)
                except FS_ERRORS as again:
                    errors.append(copy_failed("cp", src, target, again))
                    continue
        lines += await _debug_line(flags, copier, stat, src)
        if keeper is not None:
            await keeper.copied(src, target)
        created.add(key_of(target))
    if keeper is not None:
        await keeper.finish()
    output = "\n".join(lines) + "\n" if lines else None
    return encode_text(output) if output else None, IOResult(
        stderr=stderr_of(errors),
        exit_code=1 if len(errors) > warned + len(accepted) else 0,
    )


def facts(fl: FlagView, operands: Sequence[str | PathSpec]) -> LineFacts:
    """A cp line reads below its sources when it copies recursively
    (``-r``, ``-R``, ``-a``), and copies into the directory ``-t`` names
    if it names one.

    Args:
        fl (FlagView): spec-validated view over the raw flag kwargs.
        operands (Sequence[str | PathSpec]): the line's operands.
    """
    return LineFacts(
        reads_subtree=any(
            fl.as_bool(dest) for dest in ("recursive", "archive")
        ),
        move_target=fl.as_str("target_directory"),
    )
