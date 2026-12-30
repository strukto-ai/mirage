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
from collections.abc import Awaitable, Callable

from mirage.commands.builtin.generic.cp.constants import SPECIAL_FILE_NOUNS
from mirage.commands.builtin.generic.cp.types import CpFlags
from mirage.commands.builtin.utils.copy import is_directory
from mirage.commands.builtin.utils.paths import spelled_from
from mirage.errors.constants import FS_ERRORS
from mirage.errors.fs import fs_strerror
from mirage.errors.posix import posix_phrase
from mirage.errors.types import FsCondition
from mirage.shell.bytes import encode_text
from mirage.types import (
    CopyStrategy,
    FileStat,
    FileType,
    NativeCopy,
    PathSpec,
    PrimitiveCopy,
    StatFn,
)

logger = logging.getLogger(__name__)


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


def special_file_error(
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


def into_itself_error(src: PathSpec, target: PathSpec) -> str:
    """GNU's line for a directory copied below itself, printed though
    everything but the new copy went across.

    Args:
        src (PathSpec): The directory.
        target (PathSpec): Where it went.
    """
    return (
        f"cp: cannot copy a directory, '{src.raw_path}', "
        f"into itself, '{target.raw_path}'"
    )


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


async def debug_line(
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
            logger.debug("no size for %s: %s", src.virtual, exc)
    return [
        f"copy offload: {offload}, reflink: unsupported, sparse detection: no"
    ]


async def tree_lines(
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
            lines += await debug_line(flags, strategy, stat, entry)
    return lines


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
