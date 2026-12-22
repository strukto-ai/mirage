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
import logging
from collections.abc import Sequence
from typing import Any

from mirage.commands.builtin.generic.crossmount.constants import (
    DISPATCH_BUILDERS,
)
from mirage.commands.builtin.generic.crossmount.du import run_du
from mirage.commands.builtin.generic.crossmount.find import run_find
from mirage.commands.builtin.generic.crossmount.route import handle_cross_mount
from mirage.commands.builtin.generic.crossmount.scopes import links_cross_mount
from mirage.commands.builtin.generic.crossmount.types import (
    CrossResult,
    OperandOrigin,
    RunSingle,
)
from mirage.commands.builtin.generic_bind.dispatch import run_dispatch
from mirage.commands.errors import UsageError
from mirage.commands.spec.types import FlagValue
from mirage.commands.spec.usage import read_fail_exit_code
from mirage.context import session_visibility
from mirage.errors.render import format_fs_error
from mirage.errors.types import CommandTimeoutError
from mirage.io import IOResult
from mirage.io.types import ByteSource
from mirage.rs.find import FindExpr
from mirage.runtime.types import DispatchFn
from mirage.shell.bytes import encode_text
from mirage.types import PathSpec, Producer
from mirage.utils.hidden import path_visible
from mirage.view.types import FollowOperands, SessionView
from mirage.workspace.executor.command.handler import framed, mount_voice
from mirage.workspace.files import Files, reader_of
from mirage.workspace.lookup import line_facts
from mirage.workspace.mount import (
    MountCommandUnsupported,
    MountEntry,
    MountRegistry,
)
from mirage.workspace.types import ExecutionNode

logger = logging.getLogger(__name__)

_TRAVERSAL_CMDS = frozenset({"find", "du"})

# The walks the fan-out composes over nested mounts: find and du from each
# mount's rows, ls and the searches from each mount's own part. tree walks
# them through the dispatcher's listings.
_COMPOSED = _TRAVERSAL_CMDS | {"ls", "dir", "vdir", "grep", "rg"}


def _visible_owner(
    registry: MountRegistry, files: Files | None, virtual: str
) -> MountEntry | None:
    """The mount that owns a path the session sees, None for any other."""
    if files is None:
        return None
    reader = reader_of(files)
    owner = reader.mount_of(virtual) if reader.visible(virtual) else None
    if owner is None:
        return None
    return registry.try_mount_for_prefix(owner, include_hidden=True)


def requires_file_scopes(
    registry: MountRegistry, files: Files | None, name: str, virtual: str
) -> bool:
    """Whether a directory's visible owner can route by filetype."""
    owner = _visible_owner(registry, files, virtual)
    return owner is not None and owner.requires_file_scopes(name)


def runs_own_handler(
    registry: MountRegistry, files: Files | None, name: str, virtual: str
) -> bool:
    """Whether a path's visible owner answers with a user command."""
    owner = _visible_owner(registry, files, virtual)
    return owner is not None and owner.runs_own_handler(name)


async def _own_part(
    run_single: RunSingle,
    registry: MountRegistry,
    dispatch: DispatchFn,
    cwd: str,
    vfs: Files | None,
    follow: FollowOperands | None,
    cmd_name: str,
    paths: list[PathSpec],
    texts: list[str],
    flag_kwargs: dict[str, FlagValue],
    **options: Any,
) -> CrossResult:
    """One mount's part of a find or du, on the command that mount serves.

    A mount that registers no find or du of its own still answers its
    part through the generic walk over the dispatcher, since both read
    only the metadata every mount serves.

    Args:
        run_single (RunSingle): The executor's single-mount runner.
        registry (MountRegistry): Registry holding the mount table.
        dispatch (DispatchFn): Workspace operation dispatcher.
        cwd (str): Session working directory.
        vfs (Files | None): Name-plane facts.
        follow (FollowOperands | None): The line's operand resolution,
            which the walk's globs take.
        cmd_name (str): find or du.
        paths (list[PathSpec]): The part's start point.
        texts (list[str]): Positional text operands.
        flag_kwargs (dict[str, FlagValue]): Parsed flags.
        **options (Any): Forwarded to ``run_single``.
    """
    try:
        await registry.resolve_mount(cmd_name, paths, cwd)
    except MountCommandUnsupported:
        return await run_dispatch(
            DISPATCH_BUILDERS[cmd_name],
            paths,
            texts,
            flag_kwargs,
            dispatch,
            cwd,
            vfs,
            options.get("stdin"),
            follow=follow,
            diff=registry.diff,
            ids=registry.ids,
            find=options.get("find"),
        )
    return await run_single(cmd_name, paths, texts, flag_kwargs, **options)


def _should_fan_out(
    cmd_name: str,
    paths: list[PathSpec],
    words: Sequence[str | PathSpec],
    cwd: str,
    registry: MountRegistry,
    vfs: Files | None = None,
) -> bool:
    """Whether the command walks across a nested mount or follows a link to one."""
    # Use the raw mount table: hidden descendants still shadow backend keys.
    # Refused operands name nothing. Every other operand can own nested
    # mounts, regardless of where it appears in the command line.
    if cmd_name not in _COMPOSED:
        return False
    facts = line_facts(cmd_name, words, cwd)
    return facts.walks and any(
        p.walk_error is None
        and (
            registry.descendant_mounts(p.virtual)
            or facts.walks_links
            and links_cross_mount(p.virtual, vfs)
        )
        for p in paths
    )


async def _fan_out_traversal(
    cmd_name: str,
    paths: list[PathSpec],
    texts: list[str],
    flag_kwargs: dict[str, FlagValue],
    registry: MountRegistry,
    primary_mount: MountEntry,
    cwd: str,
    cmd_str: str,
    stdin: ByteSource | None,
    vfs: Files | None = None,
    session_view: SessionView | None = None,
    dispatch: DispatchFn | None = None,
    native: RunSingle | None = None,
    follow: FollowOperands | None = None,
    find: FindExpr | None = None,
    operand_origin: OperandOrigin | None = None,
) -> tuple[ByteSource | None, IOResult, ExecutionNode]:
    """Compose a traversal over the mounts inside its operands.

    Each mount's own command answers for its part: find and du from
    every mount's structured rows and measurements, a search from its
    owned scopes. No output is inspected to recover paths or repair
    depth and totals.

    Args:
        cmd_name (str): find, du, ls or a recursive grep/rg.
        paths (list[PathSpec]): Operands in command-line order.
        texts (list[str]): Positional text operands.
        flag_kwargs (dict[str, FlagValue]): Parsed flags.
        registry (MountRegistry): Registry holding the mount table.
        primary_mount (MountEntry): The mount serving the operands.
        cwd (str): Session working directory.
        cmd_str (str): The command as typed, for the execution record.
        stdin (ByteSource | None): Standard input for the command.
        vfs (Files | None): Name-plane facts.
        session_view (SessionView | None): The session view.
        dispatch (DispatchFn | None): Workspace operation dispatcher.
        native (RunSingle | None): Single-mount runner each mount's part
            of the walk runs on.
        follow (FollowOperands | None): The line's operand resolution,
            which a walk through the dispatcher's globs take.
        find (FindExpr | None): find's parsed expression.
    """
    if dispatch is None or native is None:
        raise ValueError("traversal requires dispatcher and native execution")
    part = functools.partial(
        _own_part, native, registry, dispatch, cwd, vfs, follow
    )
    try:
        if cmd_name == "find":
            stdout, io = await run_find(
                paths,
                texts,
                flag_kwargs,
                find,
                dispatch,
                part,
                cwd,
                vfs,
                stdin,
                follow=follow,
            )
        elif cmd_name == "du":
            stdout, io = await run_du(
                paths,
                texts,
                flag_kwargs,
                dispatch,
                part,
                cwd,
                vfs,
                stdin,
                nested=True,
                follow=follow,
                env=None if session_view is None else session_view.snapshot(),
            )
        else:
            stdout, io = await handle_cross_mount(
                cmd_name,
                paths,
                texts,
                flag_kwargs,
                dispatch,
                native,
                stdin=stdin,
                vfs=vfs,
                session_view=session_view,
                diff=registry.diff,
                ids=registry.ids,
                cwd=cwd,
                follow=follow,
                requires_file_scopes=functools.partial(
                    requires_file_scopes, registry, vfs, cmd_name
                ),
                runs_own_handler=functools.partial(
                    runs_own_handler, registry, vfs, cmd_name
                ),
                operand_origin=operand_origin,
            )
    except UsageError as exc:
        stdout, io = (
            None,
            IOResult(exit_code=exc.exit_code, stderr=encode_text(f"{exc}\n")),
        )
    except CommandTimeoutError:
        raise
    except Exception as exc:
        # A backend failure anywhere in the walk (a 5xx from a nested
        # mount) is this command's result, in its voice, as the
        # single-mount entry point reports it; the rest of the line still runs.
        logger.debug("%s traversal failed", cmd_name, exc_info=True)
        stdout, io = (
            None,
            IOResult(
                exit_code=read_fail_exit_code(cmd_name, exc),
                stderr=format_fs_error(cmd_name, exc, paths),
            ),
        )
    if stdout is not None and not isinstance(stdout, bytes):
        # A walk that streams meets a failing mount as it is read; that
        # failure is this command's result too.
        stdout = framed(stdout, io, mount_voice(cmd_name, paths))
    # Only the mounts the walk can reach bound its output: a hidden one
    # never contributes a row, so its stricter limit must not apply.
    prefixes = {primary_mount.prefix}
    vis = session_visibility()
    for path in paths:
        if path.walk_error is None:
            prefixes.update(
                m.prefix
                for m in registry.descendant_mounts(path.virtual)
                if path_visible(vis, "/" + m.prefix.strip("/"))
            )
    io.producer = Producer(command=cmd_name, prefixes=tuple(sorted(prefixes)))
    return (
        stdout,
        io,
        ExecutionNode(
            command=cmd_str,
            exit_code=io.exit_code,
            stderr=await io.materialize_stderr(),
        ),
    )


async def run_with_fanout(
    run_single: RunSingle,
    registry: MountRegistry,
    cwd: str,
    vfs: Files | None,
    session_view: SessionView | None,
    cmd_name: str,
    paths: list[PathSpec],
    texts: list[str],
    flag_kwargs: dict[str, FlagValue],
    *,
    stdin: ByteSource | None = None,
    resolve_hint: PathSpec | None = None,
    dispatch: DispatchFn | None = None,
    follow: FollowOperands | None = None,
    find: FindExpr | None = None,
    words: Sequence[str | PathSpec],
    walk_root: str | None = None,
) -> tuple[ByteSource | None, IOResult]:
    """One operand's native run, fanned out over the mounts nested in it.

    A line whose operands span mounts runs once per operand on the
    operand's owning mount, and that runner is single-mount by
    construction: it never descends into a mount nested *under* the
    operand. So ``du /base /other`` reported the parent backend's keys
    shadowed by a mount at ``/base/inner`` and none of that mount's own,
    while ``du /base`` on the same tree got both right. Wrapping the
    per-operand runner is what makes the two agree, and it is a
    pass-through for everything the traversal fan-out does not claim.

    Args:
        run_single (RunSingle): the executor's single-mount runner.
        registry (MountRegistry): registry holding the mount table.
        cwd (str): session working directory.
        vfs (Files | None): the name plane's facts, offered
            whole to the sub-runs.
        session_view (SessionView | None): The session profile rendered by ls.
        dispatch (DispatchFn | None): Operations for a unified rg walk.
        cmd_name (str): command name.
        paths (list[PathSpec]): this operand, as a one-element list.
        texts (list[str]): positional text operands.
        flag_kwargs (dict): parsed flags.
        stdin (ByteSource | None): standard input for the command.
        resolve_hint (PathSpec | None): mount-resolution path for a run
            with no operand of its own (the stream strategy's single
            native run over the merged bytes).
        follow (FollowOperands | None): the line's operand resolution,
            which a walk through the dispatcher's globs take.
        find (FindExpr | None): find's parsed expression.
        words (Sequence[str | PathSpec]): the line's words, name first,
            whose facts say whether it walks.
        walk_root (str | None): the operand whose walk a run split out
            of a cross-mount search carries on.
    """
    if not _should_fan_out(cmd_name, paths, words, cwd, registry, vfs):
        if cmd_name in _TRAVERSAL_CMDS and dispatch is not None:
            return await _own_part(
                run_single,
                registry,
                dispatch,
                cwd,
                vfs,
                follow,
                cmd_name,
                paths,
                texts,
                flag_kwargs,
                stdin=stdin,
                resolve_hint=resolve_hint,
                find=find,
            )
        return await run_single(
            cmd_name,
            paths,
            texts,
            flag_kwargs,
            stdin=stdin,
            resolve_hint=resolve_hint,
            walk_root=walk_root,
        )
    try:
        mount = await registry.resolve_mount(cmd_name, paths, cwd)
    except MountCommandUnsupported:
        # The single-mount runner owns the wording for a command this
        # mount does not serve, so let it report rather than re-raising.
        mount = None
    if mount is None:
        return await run_single(
            cmd_name,
            paths,
            texts,
            flag_kwargs,
            stdin=stdin,
            resolve_hint=resolve_hint,
            walk_root=walk_root,
        )
    stdout, io, _ = await _fan_out_traversal(
        cmd_name,
        paths,
        texts,
        flag_kwargs,
        registry,
        mount,
        cwd,
        cmd_name,
        stdin,
        vfs=vfs,
        session_view=session_view,
        dispatch=dispatch,
        native=run_single,
        follow=follow,
        find=find,
    )
    return stdout, io
