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
from collections.abc import AsyncIterator
from dataclasses import dataclass, field, replace
from functools import partial
from typing import Any, overload

from mirage.commands.builtin.utils.copy import path_exists
from mirage.context import DEFAULT_UMASK
from mirage.errors.constants import FS_ERRORS
from mirage.io.types import ByteSource
from mirage.runtime.types import DispatchFn
from mirage.types import (
    CopyStrategy,
    FileType,
    PathSpec,
    PrimitiveCopy,
    StatFn,
)
from mirage.utils.constants import DEFAULT_DIR_MODE, DEFAULT_FILE_MODE

logger = logging.getLogger(__name__)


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
            logger.debug("cp: mode of %s not read: %s", src.virtual, exc)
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
            logger.debug(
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
