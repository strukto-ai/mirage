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

from mirage.commands.builtin.utils.links import mounts_of
from mirage.commands.builtin.utils.paths import absent_dest_error
from mirage.commands.quote import quote_text
from mirage.commands.registry import command
from mirage.commands.spec import SPECS
from mirage.commands.spec.usage import (
    extra_operand_error,
    missing_operand_error,
)
from mirage.commands.types import Context
from mirage.core.api.base import BackendClient
from mirage.errors.constants import FS_ERRORS
from mirage.errors.fs import fs_strerror
from mirage.errors.posix import posix_phrase
from mirage.errors.types import FsCondition, NoMountError
from mirage.io.types import ByteSource, IOResult
from mirage.shell.bytes import encode_text
from mirage.types import FileType, PathSpec

logger = logging.getLogger(__name__)


def _refused(source: PathSpec, target: PathSpec, why: str) -> IOResult:
    line = (
        f"link: cannot create link '{quote_text(target.raw_path)}' "
        f"to '{quote_text(source.raw_path)}': {why}\n"
    )
    return IOResult(exit_code=1, stderr=encode_text(line))


@command("link", vfs=None, spec=SPECS["link"], write=True)
async def link(
    client: BackendClient,
    paths: list[PathSpec],
    texts: list[str],
    ctx: Context,
) -> tuple[ByteSource | None, IOResult]:
    """A hard link is a byte copy here, as ``ln``'s is, through the
    session's files, and like a real one it cannot leave its source's
    mount: link(2) answers EXDEV after the name's parent and EEXIST, and
    before a directory's EPERM. Pinned against coreutils 9.7.
    """
    if not paths:
        raise missing_operand_error("link", None)
    if len(paths) == 1:
        raise missing_operand_error("link", paths[0].raw_path)
    if len(paths) > 2:
        raise extra_operand_error("link", paths[2].raw_path)
    source, target = paths
    if ctx.vfs is None:
        return None, IOResult(exit_code=1)
    try:
        row = await ctx.vfs.stat(source)
    except FS_ERRORS as exc:
        return None, _refused(source, target, fs_strerror(exc) or str(exc))
    try:
        await ctx.vfs.stat(target, nofollow=True)
    except (FileNotFoundError, NotADirectoryError, NoMountError) as exc:
        logger.debug("link: %s is free: %s", target.virtual, exc)
    else:
        return None, _refused(source, target, "File exists")
    mounts = mounts_of(ctx)
    if mounts is not None and mounts.root_of(source.virtual) != mounts.root_of(
        target.virtual
    ):
        why = await absent_dest_error(ctx.vfs.stat, target)
        return None, _refused(
            source, target, posix_phrase(why or FsCondition.EXDEV)
        )
    if row.type == FileType.DIRECTORY:
        return None, _refused(source, target, "Operation not permitted")
    try:
        await ctx.vfs.write(target, await ctx.vfs.read(source, stream=True))
    except FS_ERRORS as exc:
        return None, _refused(source, target, fs_strerror(exc) or str(exc))
    return None, IOResult()
