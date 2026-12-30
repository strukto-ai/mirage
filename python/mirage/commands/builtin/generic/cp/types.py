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

from collections.abc import Awaitable, Callable
from dataclasses import dataclass

from mirage.commands.builtin.utils.constants import DEFAULT_BACKUP_SUFFIX
from mirage.runtime.types import DispatchFn
from mirage.types import CopyDeref, PathSpec, PrimitiveCopy, StatFn
from mirage.view.types import LinkView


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
