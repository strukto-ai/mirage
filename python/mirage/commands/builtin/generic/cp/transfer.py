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

import errno
import logging
from collections.abc import AsyncIterator, Awaitable, Callable
from dataclasses import replace
from functools import partial
from typing import Any

from mirage.commands.builtin.generic.cp.messages import (
    clone_failed,
    copy_failed,
    transfer_line,
)
from mirage.commands.builtin.generic.cp.overwrite import removed_first
from mirage.commands.builtin.generic.cp.types import (
    TransferLinks,
    TransferPolicy,
)
from mirage.commands.builtin.utils.backup import backup_target
from mirage.commands.builtin.utils.copy import path_exists
from mirage.commands.builtin.utils.stream import (
    is_stdin,
    resolve_source,
    stdin_by_name,
)
from mirage.context.session_context import copying, reset_caller
from mirage.errors.classify import classify
from mirage.errors.constants import FS_ERRORS
from mirage.errors.fs import fs_strerror
from mirage.errors.types import FsCondition, WalkDeclinedError
from mirage.io.spool import ByteSpool
from mirage.io.stream import close_quietly, prime_stream
from mirage.io.types import ByteSource
from mirage.runtime.types import DispatchFn
from mirage.types import (
    NativeCopy,
    PathSpec,
    PrimitiveCopy,
    PrimitiveMove,
    ReaddirFn,
    ReadStreamFn,
    StatFn,
)

logger = logging.getLogger(__name__)


async def copy_entry(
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
        if not await removed_for_retry(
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


async def removed_for_retry(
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
                logger.debug("copy %s declined: %s", src.virtual, exc)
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
            if not await removed_for_retry(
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


def attached_read(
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
