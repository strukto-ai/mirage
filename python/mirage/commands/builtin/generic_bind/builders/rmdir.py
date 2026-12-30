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
from dataclasses import replace

from mirage.commands.builtin.generic_bind.adapter import GenericCommand
from mirage.commands.builtin.generic_bind.files import command_files
from mirage.commands.builtin.utils.links import (
    link_location,
    links_of,
    mount_root,
    mounts_of,
)
from mirage.commands.builtin.utils.operands import operands_io
from mirage.commands.builtin.utils.output import (
    format_optional_records,
    format_records,
)
from mirage.commands.spec import SPECS
from mirage.commands.spec.flag_view import FlagView
from mirage.commands.spec.usage import missing_operand_error
from mirage.commands.types import Context
from mirage.core.api.base import BackendClient
from mirage.errors.constants import FS_ERRORS
from mirage.errors.fs import fs_strerror
from mirage.errors.posix import posix_phrase
from mirage.errors.types import FsCondition
from mirage.io.types import ByteSource, IOResult
from mirage.types import FileType, Follow, LineFacts, PathSpec
from mirage.utils.errors import CycleError
from mirage.utils.path import resolve_path
from mirage.view.types import LinkView

logger = logging.getLogger(__name__)


def followed_parent(virtual: str, links: LinkView | None) -> str:
    """``virtual`` with its parent resolved through the namespace's links.

    rmdir(2) follows every component but the last, which stays as named,
    so a link there is refused rather than followed.

    Args:
        virtual (str): the absolute path, without a trailing slash.
        links (LinkView | None): the namespace's symlink facts.
    """
    if links is None:
        return virtual
    try:
        return link_location(links, virtual)
    except CycleError as exc:
        logger.debug("rmdir: following %s failed: %s", virtual, exc)
        return virtual


def ancestors(
    path: PathSpec, cwd: str, root: str, links: LinkView | None = None
) -> list[tuple[PathSpec | None, str]]:
    """The directories ``-p`` removes after ``path``, as GNU cuts them from
    the operand as typed, each with its spelling. None stands for the mount
    root, which is a mount point and is never removed. Each is reached
    through the links in its parent, as GNU's rmdir(2) is: ``rmdir -p
    link/nested/leaf`` removes the directory ``link/nested`` names.

    Args:
        path (PathSpec): the removed operand.
        cwd (str): the directory a relative operand resolves against.
        root (str): the prefix of the mount the command runs on, without
            its trailing slash (``mount_root``).
        links (LinkView | None): the namespace's symlink facts.
    """
    typed = path.raw_path.rstrip("/") or "/"
    chain: list[tuple[PathSpec | None, str]] = []
    while "/" in typed:
        cut = typed.rindex("/")
        while cut > 0 and typed[cut] == "/":
            cut -= 1
        typed = typed[: cut + 1]
        literal = resolve_path(typed, cwd).rstrip("/")
        if not literal.startswith(f"{root}/"):
            chain.append((None, typed))
            break
        # A parent linked onto another mount is out of this mount's reach,
        # so the name is tried here as typed.
        followed = followed_parent(literal, links)
        virtual = followed if followed.startswith(f"{root}/") else literal
        below = PathSpec.from_str_path(virtual)
        chain.append((replace(below, raw_path=typed), typed))
    return chain


async def rmdir(
    client: BackendClient,
    paths: list[PathSpec],
    texts: list[str],
    ctx: Context,
) -> tuple[ByteSource | None, IOResult]:
    files = command_files(ctx, paths)
    fl = FlagView(ctx.flags, spec=SPECS["rmdir"])
    v = fl.as_bool("verbose")
    ignore = fl.as_bool("ignore_fail_on_non_empty")
    if not paths:
        raise missing_operand_error("rmdir", None)
    rmdir_fn = files.rmdir
    stat = files.stat
    readdir = files.readdir
    paths = await files.resolve_glob(paths)
    links = links_of(ctx)
    mounts = mounts_of(ctx)
    verbose_parts: list[str] = []
    errors: list[str] = []

    async def remove(p: PathSpec) -> str | None:
        # rmdir(2) refuses a final `.` with EINVAL, where the simplified
        # path would remove the directory itself, and a final `..` as not
        # empty, once what is in front of the dot resolved.
        last = p.raw_path.rstrip("/").rsplit("/", 1)[-1]
        if last in (".", ".."):
            try:
                await stat(p)
            except FS_ERRORS as exc:
                return fs_strerror(exc)
            return posix_phrase(
                FsCondition.EINVAL if last == "." else FsCondition.ENOTEMPTY
            )
        # rmdir(2) never follows, so a link operand never reaches the
        # directory it points at. GNU words the two spellings apart: a
        # bare link is the plain ENOTDIR, while one typed with a
        # trailing slash gets rmdir's own "Symbolic link not followed",
        # since the slash asked for a directory the call refuses to
        # resolve. No backend can see a link, so the name plane answers.
        if links is not None and links.stat_at(p.virtual) is not None:
            if p.raw_path.endswith("/"):
                return "Symbolic link not followed"
            return posix_phrase(FsCondition.ENOTDIR)
        try:
            s = await stat(p)
        except FS_ERRORS as exc:
            return fs_strerror(exc)
        if s.type != FileType.DIRECTORY:
            return posix_phrase(FsCondition.ENOTDIR)
        # A mount point is busy whatever it holds, as rmdir(2) says it.
        if mounts is not None and mounts.is_root(p.virtual):
            return posix_phrase(FsCondition.EBUSY)
        if await readdir(p):
            return posix_phrase(FsCondition.ENOTEMPTY)
        try:
            await rmdir_fn(p)
        except OSError as exc:
            # The listing above showed the session an empty directory,
            # but the slot may still refuse not-empty: the hidden-
            # remnant guard re-raises the backend's refusal when its
            # cascade cannot finish (a mode-protected remnant, a
            # visible entry appearing mid-walk). A read-only region
            # refuses here too. GNU's voice, not the raw errno repr.
            reason = (
                posix_phrase(FsCondition.ENOTEMPTY)
                if exc.errno in (errno.ENOTEMPTY, errno.EEXIST)
                else fs_strerror(exc)
            )
            if reason is None:
                raise
            return reason
        return None

    for p in paths:
        if v:
            verbose_parts.append(f"rmdir: removing directory, '{p.raw_path}'")
        reason = await remove(p)
        if reason is not None:
            if not (ignore and reason == posix_phrase(FsCondition.ENOTEMPTY)):
                errors.append(
                    f"rmdir: failed to remove '{p.raw_path}': {reason}"
                )
            continue
        if not fl.as_bool("parents"):
            continue
        for ancestor, typed in ancestors(
            p, ctx.cwd.virtual, mount_root(ctx), links
        ):
            if v:
                verbose_parts.append(f"rmdir: removing directory, '{typed}'")
            # The walk up meets the mount root, which rmdir(2) answers
            # with EBUSY. An ancestor already gone held the entry just
            # removed, so it was a keyed store's implicit prefix that
            # vanished with its last key: it counts as removed.
            reason = (
                posix_phrase(FsCondition.EBUSY)
                if ancestor is None
                else await remove(ancestor)
            )
            if (
                reason == posix_phrase(FsCondition.ENOENT)
                and ancestor is not None
            ) or reason is None:
                continue
            if not (ignore and reason == posix_phrase(FsCondition.ENOTEMPTY)):
                what = (
                    ""
                    if reason == posix_phrase(FsCondition.ENOTDIR)
                    else "directory "
                )
                errors.append(
                    f"rmdir: failed to remove {what}'{typed}': {reason}"
                )
            break
    output = format_optional_records(verbose_parts) if v else None
    return output, operands_io(format_records(errors))


BUILDER: GenericCommand = GenericCommand(
    "rmdir",
    rmdir,
    write=True,
    facts=LineFacts(follows=Follow.NONE, subtree=True),
)
