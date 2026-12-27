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

from dataclasses import dataclass
from enum import StrEnum

from mirage.types import PathSpec


class FsCondition(StrEnum):
    """A filesystem condition mirage can report, named once.

    Every boundary that has to say a condition in a number (POSIX for
    the kernel adapters, preview1 for a WASI guest, CPython errnos for
    a monty guest) keeps only a table from these names to its own
    numbers, and nothing else. The POSIX table is the shared base and
    lives here; each runtime dialect lives beside its boundary
    (``errors/wasi.py``, ``runtime/python/monty/errors.py``).
    Every table stays total over this enum, and each table's own test
    fails a half-added member.

    One member is mirage's own condition rather than a POSIX spelling:
    ``NO_XATTR`` is "attribute not set", which POSIX names ENOATTR on
    macOS and ENODATA on Linux. ``EBADF`` is the shell's own: no mount
    raises it, only a standard input that is closed or write-only.
    ``STALE_WRITE`` is a lost conditional write: it carries the host's
    ESTALE number but its own phrase and its own class, so a kernel
    ESTALE from a disk or NFS mount keeps "Stale file handle".
    ``EDQUOT`` is a write past its mount's capacity; its phrase is fixed
    as Linux spells it, where macOS's strerror says "Disc".
    """

    EBADF = "ebadf"
    ENOENT = "enoent"
    ENOTDIR = "enotdir"
    EISDIR = "eisdir"
    EEXIST = "eexist"
    EACCES = "eacces"
    EPERM = "eperm"
    ENOTEMPTY = "enotempty"
    EXDEV = "exdev"
    ENOTSUP = "enotsup"
    ELOOP = "eloop"
    EINVAL = "einval"
    EIO = "eio"
    EBUSY = "ebusy"
    EROFS = "erofs"
    EFBIG = "efbig"
    EDQUOT = "edquot"
    EPIPE = "epipe"
    ENXIO = "enxio"
    NO_XATTR = "no_xattr"
    STALE_WRITE = "stale_write"


@dataclass(frozen=True, slots=True)
class PosixErrno:
    """One condition's POSIX rendering: host errno plus strerror text.

    Args:
        errno (int): the host's number for the condition (platform
            resolved, e.g. ENOTEMPTY is 66 on macOS and 39 on Linux).
        phrase (str): the strerror text command boundaries render.
    """

    errno: int
    phrase: str


class OperationNotSupportedError(OSError):
    """A mount was asked for an op its backend does not register.

    Raised at the op-resolution boundary (``Mount.call``) so a
    capability gap surfaces as a recoverable filesystem error
    (ENOTSUP, "Operation not supported") instead of an internal
    AttributeError: the backend behaves like a filesystem that does not
    allow the operation.
    """


class WalkDeclinedError(OperationNotSupportedError):
    """A one-call walk the dispatcher declined for the caller's view.

    A hide, the command's path rule or a coded ``pre_vfs`` policy reaches
    below the path, so the caller walks it entry by entry and each call is
    judged on its own. A backend's own refusal stays the parent class.
    """


class GlobLimitError(Exception):
    """A glob that matches more paths than its mount's
    ``walk_limit``. The line is refused rather than run on part of
    what it names, as exec(2) refuses an argument list too long.

    Args:
        word (str): the glob as typed.
        limit (int): the mount's ``walk_limit``.
    """

    def __init__(self, word: str, limit: int) -> None:
        super().__init__(
            f"{word}: matches more than {limit} files (walk_limit); "
            "narrow the path"
        )


class SearchIndexError(Exception):
    """A search index that refused, failed or broke its promise. The search
    of that folder ends there, and the command goes on to the next.
    """


class WalkLimitError(Exception):
    """A walk past its mount's ``walk_limit``. The message is the line
    the command prints where it stopped; grep and rg raise it to stop
    reading a directory, keep what they printed and exit 2.

    Args:
        directory (PathSpec): the operand, or the mount root below it,
            where the walk stopped.
        limit (int): maximum files allowed for this walk.
        indexed (bool): the mount's separate candidate limit was reached.
        already_reported (bool): an earlier scope reported this same stop.
    """

    def __init__(
        self,
        directory: PathSpec,
        limit: int,
        *,
        indexed: bool = False,
        already_reported: bool = False,
    ) -> None:
        bound = "search_limit" if indexed else "walk_limit"
        super().__init__(
            f"{directory.raw_path or '.'}: stopped after {limit} files "
            f"({bound}); narrow the path"
        )
        self.directory = directory
        self.already_reported = already_reported


class ReadOnlyError(PermissionError):
    """A write into a region whose mode stops below ``w``.

    Raised by the mode gate (``Mount.call``) with ``errno.EROFS``
    stamped and the op's path as ``filename``, so a command chokepoint
    renders ``<cmd>: <path>: Read-only file system`` and a kernel
    adapter reports EROFS: the below-mode voice, distinct from both the
    hide voice (ENOENT) and the policy voice (EACCES). A
    ``PermissionError`` subclass because every catch site that tolerates
    a refused write already names that class; the classifiers read the
    errno, so the voice stays EROFS everywhere.
    """


class NoMountError(ValueError):
    """A path no mount owns: the registry's miss, and nothing else.

    A ValueError subclass so every existing catch keeps working, but
    typed so ``mirage.errors.classify`` can name the miss ENOENT
    without swallowing the bare ValueErrors backends raise for
    refusals that are not absence (an oversized read, a rename into
    the source's own subtree). Mirrors the TS ``noMount`` stamp.
    """


class FileTooLargeError(OSError):
    """EFBIG: a read the backend refuses to render whole.

    A records file past its mount's record cap (Airtable's
    ``max_read_records``) raises this rather than paging a large table at
    a few requests a second. Stamped like the other per-operand errors, so
    a command chokepoint renders ``<cmd>: <path>: File too large`` and
    moves on to its next operand. Mirrors the TS ``efbig``.
    """


class QuotaExceededError(OSError):
    """EDQUOT: a write past its mount's capacity, "Disk quota exceeded".

    Stamped like the other per-operand errors, so a command renders
    ``<cmd>: <path>: Disk quota exceeded`` and moves on. Mirrors the TS
    ``edquot``.
    """


class OperandError(OSError):
    """EBUSY, ENOTEMPTY, EXDEV or ENXIO: a refusal of one operand that
    neither CPython nor mirage has a class of its own for.

    Stamped like the other per-operand errors, so a command renders
    ``<cmd>: <path>: Device or resource busy`` and moves on; the errno
    tells the four apart.
    """


class InvalidNameError(OSError):
    """EINVAL: a new name the store cannot hold, such as one that is not
    UTF-8 where names are text.

    Stamped like the other per-operand errors, so a command renders
    ``<cmd>: <path>: Invalid argument`` and moves on, where any other
    EINVAL carries its own words. Mirrors the TS ``InvalidNameError``.
    """


class StoreError(OSError):
    """A store's own failure (an SDK's error, an HTTP status) at one path.

    Raised where one run reads several mounts, so the run reports a store
    that failed as it does a missing file and goes on with the others. It
    has no errno: a command prints the store's words alone. Mirrors the TS
    ``StoreError``.

    Args:
        path (str): the virtual path the store was asked about.
        words (str): what the store said.
    """

    strerror: str

    def __init__(self, path: str, words: str) -> None:
        super().__init__(None, words, path)

    def __str__(self) -> str:
        return self.strerror


class MoveError(Exception):
    """A failed source removal after a confirmed copy.

    Args:
        error (Exception): the original source failure.
        recovery_reason (str): why the copy could not be reverted.
        recovered (bool): whether the copied destination was reverted.
        recovery_error (Exception | None): a secondary cleanup failure.
    """

    def __init__(
        self,
        error: Exception,
        recovery_reason: str,
        recovered: bool = False,
        recovery_error: Exception | None = None,
    ) -> None:
        super().__init__(str(error))
        self.error = error
        self.recovery_reason = recovery_reason
        self.recovered = recovered
        self.recovery_error = recovery_error


class StaleWriteError(OSError):
    """A conditional write the backend refused: the file changed since it
    was read.

    Raised when a ``write: conditional`` mount's precondition (the
    version mirage last saw) no longer holds. Stamped like the
    other per-operand errors, so a command renders ``<cmd>: <path>:
    changed since it was read; read it again before writing`` and moves
    on. A direct OSError subclass, never PermissionError or
    FileNotFoundError, so no read-failure exit code applies to it.
    ``landed`` marks a move whose copy landed and whose source's delete
    lost, which ``mv`` reports as a failed removal. Mirrors the TS
    ``staleWrite``.
    """

    landed: bool = False
    recovered: bool | None = None
    recovery_error: str | None = None
    recovery_reason: str | None = None


class BadDescriptorError(OSError):
    """EBADF: a read from a descriptor that is closed or open for
    writing only, which is what ``cat 0<&1`` and ``cat <&-`` attempt.

    Attributes:
        unopened (bool): no descriptor was open at all (``<&-``), so the
            fstat a command takes of it before reading failed first.
    """

    unopened: bool = False


class DotWalkError(OSError):
    """A path the kernel walk does not resolve: its own ``.`` and ``..``
    (``dot_refusal``), or an operand whose ``walk_error`` the walk
    answered before the command ran (``walk_refusal``).

    Final, which is why it is a type of its own: a keyed store's plain
    miss can still be an implicit directory, and the layers that ask
    (the read commands' directory probes) re-read ENOENT that way, but
    a name in front of a dot that is missing or a plain file is not a
    directory under any reading, and neither is the empty name or a
    link loop. Raised as one of the subclasses, so every catch site
    keyed on ENOENT or ENOTDIR still sees its own.
    """


class DotWalkMissing(DotWalkError, FileNotFoundError):
    """ENOENT: a name in front of a dot is not there, or the name is
    empty."""


class DotWalkNotDir(DotWalkError, NotADirectoryError):
    """ENOTDIR: a name in front of a dot is a plain file."""


class DotWalkLoop(DotWalkError):
    """ELOOP: a symbolic link loop stands in the path's walk."""


class CommandTimeoutError(Exception):
    """A command or op overran its timeout budget (exit 124).

    Args:
        command (str): the command or op name for the message.
        seconds (float): the budget that was overrun.
    """

    def __init__(self, command: str, seconds: float) -> None:
        super().__init__(f"{command}: timed out after {seconds:g}s")
        self.command = command
        self.seconds = seconds
