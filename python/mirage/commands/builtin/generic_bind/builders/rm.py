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


from mirage.commands.builtin.generic.cp import walk
from mirage.commands.builtin.generic.rm_cmd import (
    gone_entries,
    remove_tree,
    rm_without_operands,
)
from mirage.commands.builtin.generic_bind.adapter import GenericCommand
from mirage.commands.builtin.generic_bind.files import command_files
from mirage.commands.builtin.utils.links import (
    dispatch_of,
    links_of,
    mounts_of,
)
from mirage.commands.builtin.utils.operands import mount_points, operands_io
from mirage.commands.builtin.utils.output import (
    format_optional_records,
    format_records,
)
from mirage.commands.builtin.utils.slash_links import (
    is_slashed_link,
    rm_link_refusal,
)
from mirage.commands.builtin.utils.tree import before_full_walk
from mirage.commands.builtin.utils.verbose import removal_lines
from mirage.commands.config import Context
from mirage.commands.spec import SPECS
from mirage.commands.spec.flag_view import FlagView
from mirage.core.api.base import BackendClient
from mirage.errors.classify import classify
from mirage.errors.constants import FS_ERRORS
from mirage.errors.fs import (
    fs_strerror,
    inner_suffix,
    strerror_of,
    with_inner,
)
from mirage.errors.posix import posix_phrase
from mirage.errors.render import operand_spelling
from mirage.errors.types import FsCondition, WalkDeclinedError
from mirage.io.types import ByteSource, IOResult
from mirage.types import FileType, Follow, LineFacts, PathSpec


async def rm(
    client: BackendClient,
    paths: list[PathSpec],
    texts: list[str],
    ctx: Context,
) -> tuple[ByteSource | None, IOResult]:
    files = command_files(ctx, paths)
    fl = FlagView(ctx.flags, spec=SPECS["rm"])
    f = fl.as_bool("force")
    v = fl.as_bool("verbose")
    d = fl.as_bool("dir")
    if not paths:
        return rm_without_operands(f)
    paths = await files.resolve_glob(paths)
    recursive = fl.as_bool("recursive")
    verbose_parts: list[str] = []
    errors: list[str] = []
    links = links_of(ctx)
    stat = files.stat
    readdir = files.readdir
    for p in paths:
        if is_slashed_link(p, links):
            refusal = await rm_link_refusal(
                p, links, recursive=recursive, force=f
            )
            if refusal is not None:
                errors.append(refusal)
            continue
        try:
            s = await stat(p)
        except FS_ERRORS as exc:
            # ENOTDIR is a component that is a plain file: the operand sits
            # under one, or carried a trailing slash that named one
            # (`rm reg/`). -f ignores it and ENOENT alone, as GNU rm 9.7
            # does; any other failure is reported, -f or not. GNU rm reports
            # the operand and keeps removing the rest.
            if f and isinstance(exc, (FileNotFoundError, NotADirectoryError)):
                continue
            errors.append(
                f"rm: cannot remove '{p.raw_path}': {strerror_of(exc)}"
            )
            continue
        entry_lines: list[str] = []
        try:
            if s.type == FileType.DIRECTORY:
                if recursive:
                    # The mount is asked before anything goes, as for
                    # cp -r: a removal cut short would leave a tree that
                    # looks untouched.
                    await before_full_walk(dispatch_of(ctx), p, "rm")
                    # -v names each entry before the tree goes in one
                    # call; a tree it cannot list whole goes entry by
                    # entry, as does one on a mount without rm_r, one
                    # the dispatcher declines for the caller's view, and
                    # one holding a mount, whose covered keys one call
                    # would take with it.
                    mounts = mounts_of(ctx)
                    nested = mount_points(mounts, p.virtual)
                    unlisted: list[str] = []
                    listed = (
                        [
                            (entry, kind == FileType.DIRECTORY)
                            for entry, kind in await walk(
                                readdir, stat, p, "rm", unlisted
                            )
                        ]
                        if v
                        else []
                    )
                    declined = (
                        bool(unlisted)
                        or mounts is not None
                        and bool(mounts.descendants(p.virtual))
                        or not files.answers("rm_r")
                    )
                    partial = False
                    if not declined:
                        try:
                            await files.rm_r(p)
                        except WalkDeclinedError:
                            declined = True
                        except OSError as exc:
                            if fs_strerror(exc) is None:
                                raise
                            # One call that failed part-way took what it
                            # could, which -v still names. An entry inside
                            # that is refused or busy goes on entry by
                            # entry, so each one it could not take is named
                            # and the rest still go; a refusal at the
                            # operand is that operand's failure.
                            if not inner_suffix(p, exc) or classify(
                                exc
                            ) not in (
                                FsCondition.EACCES,
                                FsCondition.EPERM,
                                FsCondition.EBUSY,
                            ):
                                verbose_parts.extend(
                                    removal_lines(
                                        await gone_entries(listed, stat), p
                                    )
                                )
                                raise
                            declined = partial = True
                    failures: list[tuple[PathSpec, OSError]] = []
                    if declined:
                        removed, failures = await remove_tree(
                            p,
                            readdir=readdir,
                            stat=stat,
                            unlink=files.unlink,
                            rmdir=files.rmdir,
                            mounts=mounts,
                            force=f,
                        )
                        listed = (
                            await gone_entries(listed, stat)
                            if partial
                            else removed
                        )
                        errors.extend(
                            f"rm: cannot remove '{entry.raw_path}': "
                            f"{strerror_of(exc)}"
                            for entry, exc in failures
                        )
                    entry_lines = removal_lines(listed, p) if v else []
                    # A removal never crosses into a mount below, so it
                    # says so as GNU's --one-file-system does.
                    errors.extend(
                        f"rm: skipping '{operand_spelling(root, p)}', "
                        "since it's on a different device"
                        for root in nested
                    )
                    if failures:
                        verbose_parts.extend(entry_lines)
                        continue
                elif d:
                    if await readdir(p):
                        errors.append(
                            f"rm: cannot remove '{p.raw_path}': "
                            f"{posix_phrase(FsCondition.ENOTEMPTY)}"
                        )
                        continue
                    await files.rmdir(p)
                    entry_lines = [f"removed directory '{p.raw_path}'"]
                else:
                    errors.append(
                        f"rm: cannot remove '{p.raw_path}': "
                        f"{posix_phrase(FsCondition.EISDIR)}"
                    )
                    continue
            else:
                await files.unlink(p)
                entry_lines = [f"removed '{p.raw_path}'"]
        except OSError as exc:
            if fs_strerror(exc) is None:
                raise
            # The line names the entry below the operand that could not
            # be removed (the guard blames a read-only region by its
            # anchor), and the operand as typed for a refusal that names
            # no path below it (a store's refused key), and the rest
            # still go.
            errors.append(
                "rm: cannot remove "
                f"'{with_inner(p.raw_path, inner_suffix(p, exc))}': "
                f"{strerror_of(exc)}"
            )
            continue
        if v:
            verbose_parts.extend(entry_lines)
    output = format_optional_records(verbose_parts) if v else None
    return output, operands_io(format_records(errors))


BUILDER = GenericCommand(
    "rm", rm, write=True, facts=LineFacts(follows=Follow.NONE, subtree=True)
)
