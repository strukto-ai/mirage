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

from collections.abc import Callable
from dataclasses import replace
from functools import partial

from mirage.commands.builtin.utils.links import link_view
from mirage.commands.builtin.utils.paths import dispatch_stat, dot_refusal
from mirage.errors.constants import FS_ERRORS
from mirage.errors.fs import fs_strerror
from mirage.io import IOResult
from mirage.io.types import ByteSource
from mirage.runtime.types import DispatchFn
from mirage.shell.bytes import encode_text
from mirage.shell.voice import shell_voice
from mirage.types import FileStat, FileType, PathSpec, word_text
from mirage.utils.errors import CycleError
from mirage.utils.path import dotted_spelling, posix_normpath, resolve_path
from mirage.workspace.executor.builtins.dirs.dirs import (
    join_raw,
    resolve_target,
    split_mode_options,
)
from mirage.workspace.executor.builtins.scope import scope_path
from mirage.workspace.executor.builtins.shared import builtin_usage
from mirage.workspace.executor.builtins.types import BuiltinCall, Result
from mirage.workspace.expand.classify import classify_bare_path
from mirage.workspace.files import Files
from mirage.workspace.mount.namespace import Namespace
from mirage.workspace.session import SessionState
from mirage.workspace.session.shell_dirs import (
    change_dir,
    home_dir,
    logical_cwd,
)
from mirage.workspace.types import ExecutionNode


def _cdpath_searchable(target: str) -> bool:
    """Return whether ``target`` triggers a ``$CDPATH`` search.

    Args:
        target: The as-typed ``cd`` operand.

    Returns:
        True when ``target`` is relative and does not begin with ``./``
        or ``../`` (mirroring GNU bash's ``cd`` search rule).
    """
    if target.startswith(("/", "./", "../")):
        return False
    return target not in (".", "..")


def _cd_candidates(
    raw: str,
    cdpath_target: str | None,
    session: SessionState,
    cwd: str,
) -> list[tuple[str, bool, str | None]]:
    """Build the ordered list of directories ``cd`` should try.

    Args:
        raw: The resolved operand path string.
        cdpath_target: The as-typed operand when a ``$CDPATH`` search
            applies, else ``None``.
        session: The shell session (provides env).
        cwd: The directory a relative operand joins to -- the logical cwd
            under ``-L``, the physical one under ``-P``.

    Returns:
        ``(resolved_path, announce, dotted)`` in trial order; ``announce``
        marks a non-empty ``$CDPATH`` hit whose absolute path GNU prints,
        and ``dotted`` is the spelling whose ``.`` and ``..`` bash checks
        (``dotted_spelling``), taken against the candidate's own base.
    """
    fallback = (join_raw(raw, cwd), False, dotted_spelling(raw, cwd))
    cdpath = session.env.get("CDPATH")
    if (
        not cdpath
        or not cdpath_target
        or not _cdpath_searchable(cdpath_target)
    ):
        return [fallback]
    out: list[tuple[str, bool, str | None]] = []
    for entry in cdpath.split(":"):
        base = resolve_path(entry, cwd) if entry else cwd
        out.append(
            (
                join_raw(cdpath_target, base),
                entry != "",
                dotted_spelling(cdpath_target, base),
            )
        )
    out.append(fallback)
    return out


async def _linked_stat(
    dispatch: DispatchFn, follow: Callable[[str], str] | None, path: PathSpec
) -> FileStat:
    """Stat a name the way ``cd`` resolves one, through its links.

    The walk that proves a name in front of ``..`` a directory has to
    see the links the operand itself is resolved through.

    Args:
        dispatch (DispatchFn): op dispatcher.
        follow (Callable[[str], str] | None): the session's link
            resolution, None while the namespace holds no link.
        path (PathSpec): the name to stat.
    """
    target = (
        resolve_target(path.virtual, follow, True)
        if follow is not None
        else path.virtual
    )
    return await dispatch_stat(dispatch, PathSpec.from_str_path(target))


def _session_follow(
    namespace: Namespace, dispatch: DispatchFn, session: SessionState
) -> Callable[[str], str] | None:
    """The links ``cd`` resolves through, as the session sees them; None
    while the namespace holds none.

    Args:
        namespace (Namespace): the link table.
        dispatch (DispatchFn): op dispatcher.
        session (SessionState): the session changing directory.
    """
    if not namespace.session_links(session).symlink_targets():
        return None
    links = link_view(
        Files(
            dispatch,
            namespace.readers(lambda _session: session.visibility),
            clock=namespace.clock,
        )
    )
    return links.resolve if links is not None else None


async def handle_cd(
    dispatch: DispatchFn,
    is_mount_root: Callable[[str], bool],
    path: str | PathSpec,
    session: SessionState,
    print_path: bool = False,
    cdpath_target: str | None = None,
    follow: Callable[[str], str] | None = None,
    physical: bool = False,
) -> tuple[ByteSource | None, IOResult, ExecutionNode]:
    raw = scope_path(path)
    # bash's refusals quote an operand that does not show as it is.
    named = session.vars.shell.shown(word_text(path))
    # `-L` joins a relative operand to the name the shell is *spelling*,
    # `-P` to the one it resolves to: from a logical /data/lk whose target
    # is /data/deep/real, bash sends `cd -L ..` to /data and `cd -P ..` to
    # /data/deep.
    base = session.cwd if physical else logical_cwd(session)
    candidates = _cd_candidates(word_text(path), cdpath_target, session, base)
    error: str | None = None
    for candidate, announce, dotted in candidates:
        # bash simplifies `..` textually under `-L`, but only once each
        # name in front of one is proved a directory, the check its own
        # canonicalization makes; `cd nope/..` does not reach the cwd.
        if dotted is not None:
            walk = PathSpec.from_str_path(resolve_path(dotted, "/"))
            try:
                refusal = await dot_refusal(
                    partial(_linked_stat, dispatch, follow),
                    replace(walk, dotted=dotted),
                )
            except CycleError:
                error = (
                    f"{shell_voice()}cd: {named}: "
                    "Too many levels of symbolic links\n"
                )
                continue
            if refusal is not None:
                error = f"{shell_voice()}cd: {named}: {fs_strerror(refusal)}\n"
                continue
        # The logical name is the candidate with `..` simplified textually
        # and links left alone; the physical one follows them. `-P`
        # collapses the pair, which is why `cd -P .` re-spells the cwd.
        spelled = posix_normpath(candidate)
        logical = spelled
        if follow is not None:
            try:
                resolved = resolve_target(candidate, follow, physical)
            except CycleError:
                error = (
                    f"{shell_voice()}cd: {named}: "
                    "Too many levels of symbolic links\n"
                )
                continue
        else:
            resolved = logical
        if physical:
            logical = resolved
        if resolved == "/":
            return _cd_success(
                session, "/", logical, spelled, raw, print_path or announce
            )
        scope = PathSpec.from_str_path(resolved)
        s = None
        not_found = False
        try:
            s, _ = await dispatch("stat", scope)
        except FileNotFoundError:
            not_found = True
        except FS_ERRORS as exc:
            error = f"{shell_voice()}cd: {named}: {fs_strerror(exc)}\n"
            continue
        except ValueError as exc:
            error = f"{shell_voice()}cd: {named}: {exc}\n"
            continue
        if s is None or not_found:
            if is_mount_root(resolved):
                return _cd_success(
                    session,
                    resolved,
                    logical,
                    spelled,
                    raw,
                    print_path or announce,
                )
            error = f"{shell_voice()}cd: {named}: No such file or directory\n"
            continue
        if s.type != FileType.DIRECTORY:
            error = f"{shell_voice()}cd: {named}: Not a directory\n"
            continue
        return _cd_success(
            session, resolved, logical, spelled, raw, print_path or announce
        )
    err = encode_text(
        error or f"{shell_voice()}cd: {named}: No such file or directory\n"
    )
    return (
        None,
        IOResult(exit_code=1, stderr=err),
        ExecutionNode(command=f"cd {raw}", exit_code=1, stderr=err),
    )


def _cd_success(
    session: SessionState,
    resolved: str,
    logical: str,
    spelled: str,
    raw: str,
    print_path: bool,
) -> tuple[ByteSource | None, IOResult, ExecutionNode]:
    """Land the session on ``resolved`` and print what GNU prints.

    Args:
        session (SessionState): the session to move.
        resolved (str): the physical directory to land on.
        logical (str): the name to remember as the cwd's spelling --
            ``resolved`` under ``-P``, which collapses the pair.
        spelled (str): the path as selected, ``..`` simplified but links
            intact. What GNU announces, and NOT the same as ``logical``
            under ``-P``: ``cd -P -`` prints /tmp/lk and then lands on
            /tmp/deep/real, and a ``-P`` ``$CDPATH`` hit prints
            /opt/c/lnk while landing on /opt/c/t.
        raw (str): the operand as typed, for the history node.
        print_path (bool): whether GNU announces this move at all.
    """
    change_dir(session, resolved, logical)
    out = encode_text(spelled + "\n") if print_path else None
    return out, IOResult(), ExecutionNode(command=f"cd {raw}", exit_code=0)


async def cd_builtin(call: BuiltinCall) -> Result:
    """The ``cd`` arm: split ``-L``/``-P``, pick the target, then move.

    ``set -P`` (``set -o physical``) is the session-wide version of the
    per-command flag, and GNU applies it to both ``cd`` and ``pwd``.

    Args:
        call (BuiltinCall): the invocation.
    """
    session = call.context.session
    dispatch = call.dispatch
    registry = call.registry
    shell_physical = bool(session.shell_options.get("physical"))
    cd_operands, bad_opt, physical = split_mode_options(
        list(call.argv.operands), default=shell_physical
    )
    follow = _session_follow(call.namespace, dispatch, session)
    # A mount root whose stat answers ENOENT is still a place to land,
    # but only one the session sees: a hidden root answers ENOENT too.
    is_mount = call.namespace.session_links(session).is_mount
    if bad_opt is not None:
        err = encode_text(
            f"{shell_voice()}cd: -{bad_opt}: invalid option\n{builtin_usage('cd')}"
        )
        return (
            None,
            IOResult(exit_code=2, stderr=err),
            ExecutionNode(command="cd", exit_code=2, stderr=err),
        )
    if len(cd_operands) > 1:
        err = encode_text(f"{shell_voice()}cd: too many arguments\n")
        return (
            None,
            IOResult(exit_code=1, stderr=err),
            ExecutionNode(command="cd", exit_code=1, stderr=err),
        )
    if not cd_operands:
        home = home_dir(session)
        if home is None:
            err = encode_text(f"{shell_voice()}cd: HOME not set\n")
            return (
                None,
                IOResult(exit_code=1, stderr=err),
                ExecutionNode(command="cd", exit_code=1, stderr=err),
            )
        return await handle_cd(
            dispatch,
            is_mount,
            home,
            session,
            follow=follow,
            physical=physical,
        )
    raw = cd_operands[0]
    raw_str = raw.virtual if isinstance(raw, PathSpec) else str(raw)
    if raw_str == "-":
        old = session.env.get("OLDPWD")
        if not old:
            err = encode_text(f"{shell_voice()}cd: OLDPWD not set\n")
            return (
                None,
                IOResult(exit_code=1, stderr=err),
                ExecutionNode(command="cd -", exit_code=1, stderr=err),
            )
        return await handle_cd(
            dispatch,
            is_mount,
            old,
            session,
            print_path=True,
            follow=follow,
            physical=physical,
        )
    path: str | PathSpec
    if isinstance(raw, PathSpec):
        path = raw
        cdpath_target = raw.raw_path
    elif raw_str.startswith("/"):
        path = raw_str
        cdpath_target = raw_str
    else:
        path = classify_bare_path(raw_str, registry, session.cwd)
        cdpath_target = raw_str
    return await handle_cd(
        dispatch,
        is_mount,
        path,
        session,
        cdpath_target=cdpath_target,
        follow=follow,
        physical=physical,
    )
