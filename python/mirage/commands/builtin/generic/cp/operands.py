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
from dataclasses import replace

from mirage.commands.builtin.utils.paths import (
    absent_dest_error,
    nearest_ancestor,
)
from mirage.commands.errors import UsageError
from mirage.commands.spec.usage import extra_operand_error, usage_hint
from mirage.errors.posix import posix_phrase
from mirage.errors.types import (
    DotWalkLoop,
    DotWalkMissing,
    FsCondition,
    NoMountError,
)
from mirage.types import FileType, PathSpec, StatFn
from mirage.utils.path import resolve_path

logger = logging.getLogger(__name__)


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
        logger.debug("no destination at %s: %s", target.virtual, exc)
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
        logger.debug("no source at %s: %s", path.virtual, exc)
    else:
        return info.type, None
    try:
        _, is_dir = await nearest_ancestor(stat, path)
    except PermissionError:
        return None, FsCondition.EACCES
    return None, FsCondition.ENOENT if is_dir else FsCondition.ENOTDIR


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
