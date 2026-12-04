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

from collections.abc import Callable

from mirage.shell.bytes import encode_text
from mirage.types import FileStat, PathSpec
from mirage.utils.dates import iso_timestamp
from mirage.utils.path import CycleError
from mirage.utils.quote import quote_arg
from mirage.view.types import StatPath
from mirage.workspace.dispatcher.reader import NamespaceReader
from mirage.workspace.expand.classify.path import classify_bare_path
from mirage.workspace.mount import MountRegistry
from mirage.workspace.mount.namespace import Namespace
from mirage.workspace.mount.namespace.overlay import merge_overlay_stat


def missing_reference_line(ref: str, utf8: bool = False) -> bytes:
    """GNU's line for a ``-newer`` reference that does not exist.

    Args:
        ref (str): the reference as typed.
        utf8 (bool): the line runs under a UTF-8 locale.
    """
    return encode_text(
        f"find: {quote_arg(ref, utf8)}: No such file or directory\n"
    )


def loop_reference_line(ref: str, utf8: bool = False) -> bytes:
    """GNU's line for a ``-newer`` reference that is a symlink loop,
    under a policy that follows it.

    Args:
        ref (str): the reference as typed.
        utf8 (bool): the line runs under a UTF-8 locale.
    """
    return encode_text(
        f"find: {quote_arg(ref, utf8)}: Too many levels of symbolic links\n"
    )


async def reference_stat(
    virtual: str,
    stat_path: StatPath,
    namespace: Namespace | None,
    follow: bool,
) -> FileStat | None:
    """The stat a ``-newer`` reference compares by, or None when absent.

    GNU reads the reference with the link policy the leading option
    set: ``-P`` (the default) takes a symlink's own mtime, ``-H`` and
    ``-L`` take its target's. A link lives in the namespace, so its own
    row comes from there and never touches a backend, which is also
    what makes a loop under ``-P`` an ordinary reference. Under a
    following policy the target is resolved through the namespace,
    which raises on a loop, and a dangling one falls back to the link's
    own row, as GNU's stat-then-lstat does.

    Args:
        virtual (str): the reference's absolute virtual path.
        stat_path (StatPath): the dispatcher's stat probe.
        namespace (Namespace | None): the name plane, whose node table
            holds the links and whose attr overlay may hold the mtime.
        follow (bool): whether the leading option follows links.

    Raises:
        CycleError: the reference is a loop and ``follow`` is set.
    """
    if namespace is None:
        return await stat_path(virtual)
    links = namespace.session_links()
    own = links.link_stat_at(virtual)
    if own is None:
        stat = await stat_path(virtual)
        if stat is None:
            return None
        return merge_overlay_stat(namespace.meta_for(virtual), stat)
    if not follow:
        return own
    target = links.follow(virtual)
    stat = await stat_path(target)
    if stat is None:
        return own
    return merge_overlay_stat(namespace.meta_for(target), stat)


def entry_paths(
    links: NamespaceReader, follow: bool
) -> Callable[[str], tuple[str, ...]]:
    """The paths an entry is, as ``-samefile`` compares it with where
    its reference leads: the entry with every link above its name
    followed, and under a walk that follows links (``-L``, ``-follow``)
    where the name leads too. The first stays in, since a link that
    leads nowhere is itself, as GNU's stat falls back to it.

    Args:
        links (NamespaceReader): the session's links.
        follow (bool): whether the walk follows the links it meets.
    """

    def paths(virtual: str) -> tuple[str, ...]:
        own = links.follow_parent(virtual)
        return (links.follow(virtual), own) if follow else (own,)

    return paths


async def resolve_same_files(
    refs: list[str],
    registry: MountRegistry,
    cwd: str,
    stat_path: StatPath,
    namespace: Namespace | None = None,
    follow: bool = False,
    utf8: bool = False,
) -> tuple[list[str], tuple[int, bytes] | None]:
    """Where each ``-samefile FILE`` reference leads.

    No backend numbers its files, so one file is one path: the reference
    with every link above its name followed, and the name too under
    ``-H`` or ``-L`` unless it leads nowhere, as GNU's stat falls back
    to the link. A reference that does not exist is GNU's error, exit 1,
    and no walk runs; so is a symlink loop under a policy that follows.

    Args:
        refs (list[str]): the reference operands, in expression order.
        registry (MountRegistry): mount registry, for classification.
        cwd (str): the session's working directory.
        stat_path (StatPath): the dispatcher's stat probe.
        namespace (Namespace | None): the name plane, whose node table
            holds the links.
        follow (bool): whether the leading ``-H``/``-L`` follows a
            reference that is a symlink.
        utf8 (bool): the line runs under a UTF-8 locale.

    Returns:
        The paths and None, or an empty list and, for the first reference
        that does not exist, its place among them and the error line.
    """
    links = namespace.session_links() if namespace is not None else None
    paths: list[str] = []
    for place, ref in enumerate(refs):
        if not ref:
            return [], (place, missing_reference_line(ref, utf8))
        scope = classify_bare_path(ref, registry, cwd)
        virtual = scope.virtual if isinstance(scope, PathSpec) else ref
        try:
            stat = await reference_stat(virtual, stat_path, namespace, follow)
            if stat is None:
                return [], (place, missing_reference_line(ref, utf8))
            if links is None:
                paths.append(virtual)
                continue
            led = links.follow(virtual) if follow else None
            if led is None or await stat_path(led) is None:
                led = links.follow_parent(virtual)
            paths.append(led)
        except CycleError:
            return [], (place, loop_reference_line(ref, utf8))
    return paths, None


async def resolve_newer_refs(
    refs: list[str],
    registry: MountRegistry,
    cwd: str,
    stat_path: StatPath,
    namespace: Namespace | None = None,
    follow: bool = False,
    utf8: bool = False,
) -> tuple[list[float], bytes | None]:
    """Each ``-newer FILE`` reference's modification time.

    A backend's find op can stat nothing outside its own mount, while the
    reference may live on any mount and carry a namespace-overlay mtime (a
    ``touch -d`` on a backend that stores none). So the executor resolves
    each reference through the dispatcher once, before it binds the parsed
    expression, and the tree holds a timestamp that needs no further I/O.
    A reference that does not exist is GNU's error, exit 1, and no walk
    runs; so is a symlink loop under ``-H`` or ``-L``, in GNU's other
    words.

    Args:
        refs (list[str]): the reference operands, in expression order.
        registry (MountRegistry): mount registry, for classification.
        cwd (str): the session's working directory.
        stat_path (StatPath): the dispatcher's stat probe.
        namespace (Namespace | None): the name plane, whose node table
            holds the links and whose attr overlay may hold the
            reference's mtime.
        follow (bool): whether the leading ``-H``/``-L`` follows a
            reference that is a symlink; ``-P``, the default, reads the
            link itself.
        utf8 (bool): the line runs under a UTF-8 locale.

    Returns:
        The times in epoch seconds and None, or an empty list and the
        error line for the first reference that does not exist.
    """
    times: list[float] = []
    for ref in refs:
        if not ref:
            return [], missing_reference_line(ref, utf8)
        scope = classify_bare_path(ref, registry, cwd)
        virtual = scope.virtual if isinstance(scope, PathSpec) else ref
        try:
            stat = await reference_stat(virtual, stat_path, namespace, follow)
        except CycleError:
            return [], loop_reference_line(ref, utf8)
        if stat is None:
            return [], missing_reference_line(ref, utf8)
        # A reference with no reported mtime is never "older" than
        # anything: the epoch bound admits every dated entry, which is
        # the most a backend without times can honestly say.
        times.append(iso_timestamp(stat.modified) or 0.0)
    return times, None
