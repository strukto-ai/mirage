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

import functools
from collections.abc import Callable, Iterable
from contextlib import aclosing

from mirage.commands.builtin.generic.crossmount.types import CrossResult
from mirage.commands.builtin.generic.crossmount.utils import (
    file_stream_op,
    flat_scopes,
    stat_op,
)
from mirage.commands.builtin.generic.tar.tar import parse_flags, tar
from mirage.commands.builtin.generic_bind.archive_io import (
    relay_is_dir_of,
    relay_walk_of,
)
from mirage.commands.builtin.utils.links import (
    link_location,
    link_view,
    mount_view,
    owed_names,
)
from mirage.commands.spec.types import FlagValue
from mirage.context import session_umask
from mirage.io.types import ByteSource, IOResult
from mirage.runtime.types import DispatchFn
from mirage.types import PathSpec, SetAttrFields
from mirage.utils.timezone import zone_from_env
from mirage.workspace.files import Files
from mirage.workspace.planner.walk import dispatched_read_tree


async def run_tar(
    scopes: list[PathSpec],
    text_args: list[str],
    flag_kwargs: dict[str, FlagValue],
    dispatch: DispatchFn,
    vfs: Files | None,
    cwd: str,
    stdin: ByteSource | None = None,
    env: dict[str, str] | None = None,
    reads: Callable[[Iterable[PathSpec]], None] | None = None,
) -> CrossResult:
    """Run a tar whose archive, operands and -C destination span mounts.

    Pure wiring: the shared generic runs on dispatch-relayed calls, so
    the archive is read from or written to its mount, every extracted
    path lands on whichever mount owns it, and each -c operand is walked
    on the mount that owns it. The create scan still stops at a mount
    nested under an operand, exactly as it does on one mount.

    Args:
        scopes (list[PathSpec]): Path operands in command-line order.
        text_args (list[str]): The -t/-x member selectors, as typed.
        flag_kwargs (dict): Flags parsed against the shared tar spec,
            with path-valued flags retaining their PathSpec metadata.
        dispatch (DispatchFn): Workspace operation dispatcher.
        vfs (Files | None): The symlinks and mount boundaries the
            create scan merges into each walk.
        cwd (str): The session's working directory, which relative names
            and an extraction without -C resolve against.
        stdin (ByteSource | None): The archive input when ``-f -`` is used.
        env (dict[str, str] | None): The session's environment, whose
            ``TZ`` ``--mtime`` is read in.
        reads (Callable[[Iterable[PathSpec]], None] | None): told the
            files the command is about to read, in order.
    """
    parsed = parse_flags(flag_kwargs)
    if isinstance(parsed, IOResult):
        return None, parsed

    async def set_attrs(path: PathSpec, fields: SetAttrFields) -> None:
        if vfs is not None:
            await vfs.setattr(path, **fields)

    links = link_view(vfs)
    tree = (
        None
        if vfs is None
        else dispatched_read_tree(
            dispatch,
            mount_view(vfs),
            None if links is None else functools.partial(link_location, links),
            crossing=True,
        )
    )
    operands = scopes if parsed.sources and parsed.archive else []
    walk = relay_walk_of(
        dispatch,
        functools.partial(owed_names, vfs),
        "tar",
        tree,
        mount_view(vfs),
    )
    async with aclosing(walk.reads):
        return await tar(
            flat_scopes(operands),
            list(text_args),
            parsed,
            stream=file_stream_op(dispatch),
            stat=stat_op(dispatch),
            walk=walk,
            is_dir=relay_is_dir_of(dispatch),
            dispatch=dispatch,
            cwd=PathSpec.from_str_path(cwd),
            stdin=stdin,
            links=links,
            mounts=mount_view(vfs),
            relay=True,
            set_attrs=set_attrs if vfs is not None else None,
            zone=zone_from_env(env),
            umask=session_umask(),
            reads=reads,
        )
