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

from dataclasses import replace

from mirage.context import Caller, named_open
from mirage.errors.fs import enoent
from mirage.io.types import OpenedStat
from mirage.shell.constants import (
    DESCRIPTOR_FOLDER_LINK,
    DESCRIPTOR_FOLDER_TARGET,
    DESCRIPTOR_PATHS,
    FD_STDIN,
)
from mirage.shell.descriptors import FileDescription, opened_stats
from mirage.types import FileStat, PathSpec
from mirage.utils.path import owner_prefix


def opened_path(path: PathSpec, caller: Caller) -> PathSpec:
    """Where a descriptor's name leads (``/dev/stdout``): the file the
    running command has open there, or its stream's entry in ``/dev``. Any
    other path is itself.

    Args:
        path (PathSpec): the path an op names.
        caller (Caller): who makes the op.

    Raises:
        FileNotFoundError: the command's stdout or stderr is closed.
    """
    opened = named_open(path.virtual, caller)
    if opened is None:
        if (
            caller.enclosing is not None
            and DESCRIPTOR_PATHS.get(path.virtual, FD_STDIN) != FD_STDIN
        ):
            raise enoent(path)
        return path
    if not isinstance(opened, PathSpec):
        opened = PathSpec.from_str_path(
            path.virtual.replace(
                DESCRIPTOR_FOLDER_TARGET, DESCRIPTOR_FOLDER_LINK, 1
            )
        )
    return replace(opened, raw_path=path.raw_path)


def written_files(caller: Caller) -> list[FileDescription]:
    """The files the redirects and the shells around a call write
    (``Caller.streamed``), each once.

    Args:
        caller (Caller): the caller.
    """
    found: dict[int, FileDescription] = {}
    for files in caller.streamed:
        for file in files.descriptions():
            found[id(file)] = file
    return list(found.values())


def opened(caller: Caller) -> list[OpenedStat]:
    """The stats of the files the caller's redirects and its session's
    ``exec`` opened to read.

    Args:
        caller (Caller): who makes the op.
    """
    held = list(caller.reading)
    if caller.session is not None:
        held.extend(
            opened_stats(
                slot.source for slot in caller.session.descriptors.values()
            )
        )
    return held


async def losing_name(
    reading: list[OpenedStat], src: str, to: str | None
) -> list[tuple[OpenedStat, FileStat | None]]:
    """The opened files an op is about to take the name from, each with
    the stat it has while the name still leads to it: one the op
    removes, itself or through a directory above, and one another file
    is renamed over.

    Args:
        reading (list[OpenedStat]): the caller's opened files.
        src (str): what the op renames or removes.
        to (str | None): where a rename puts it, None for a removal.
    """
    taken = []
    for stat in reading:
        at = stat.where.virtual
        removed = to is None and owner_prefix((src,), at) is not None
        replaced = (
            to is not None
            and owner_prefix((src,), at) is None
            and owner_prefix((to,), at) is not None
        )
        if removed or replaced:
            taken.append((stat, await stat()))
    return taken


def carry_opened(
    reading: list[OpenedStat],
    taken: list[tuple[OpenedStat, FileStat | None]],
    src: str,
    to: str | None,
) -> None:
    """Once the op ran: each opened file it took the name from keeps the
    stat it had, and each a rename moved, itself or through a directory
    above, is asked at its new name, as a descriptor holds its file
    wherever the name goes.
    shortcut: only the line's own ops are seen, as ``_carry`` sees them.

    Args:
        reading (list[OpenedStat]): the caller's opened files.
        taken (list[tuple[OpenedStat, FileStat | None]]): the files
            that lost their name, each with the stat it had.
        src (str): what the op renamed or removed.
        to (str | None): where a rename put it, None for a removal.
    """
    for stat, found in taken:
        stat.keep(found)
    if to is None:
        return
    for stat in reading:
        at = stat.where.virtual
        if owner_prefix((src,), at) is not None:
            stat.where = PathSpec.from_str_path(to + at[len(src) :])
