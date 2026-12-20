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

import asyncio

from mirage.accessor.machine import MachineAccessor
from mirage.context.session_context import current_caller
from mirage.core.machine.constants import KINDS
from mirage.core.machine.fingerprint import token_of
from mirage.core.machine.types import Holder
from mirage.core.machine.utils import (
    leaf,
    machine_path,
    mount_prefix,
    virtual_path,
)
from mirage.core.posix.constants import FIND_LOOP
from mirage.core.posix.errors import refusal
from mirage.core.posix.fs.stat import parse_entries, tree_command
from mirage.core.posix.types import PosixEntry
from mirage.errors.constants import MISS_ERRORS
from mirage.errors.fs import fs_error
from mirage.errors.posix import POSIX
from mirage.errors.types import FsCondition
from mirage.types import FileStat, FileType, PathSpec
from mirage.utils.dates import ms_to_rfc3339, wall_ns
from mirage.utils.filetype import content_type_for_path
from mirage.utils.hidden import hidden_under, path_visible
from mirage.utils.path import norm
from mirage.utils.quote import single_quote


def entry_stat(name: str, entry: PosixEntry, machine: str) -> FileStat:
    """A machine's entry as ``stat`` renders it: its kind, mode, times
    and owners as the machine has them.

    Args:
        name (str): the entry's name.
        entry (PosixEntry): what find printed for it.
    """
    kind = KINDS.get(entry.kind, FileType.FILE)
    modified = ms_to_rfc3339(entry.mtime_ms)
    regular = kind is FileType.FILE
    return FileStat(
        name=name,
        size=entry.size if regular else None,
        modified=modified,
        fingerprint=token_of(entry, machine),
        type=kind,
        content=content_type_for_path(name) if regular else None,
        mode=entry.mode,
        uid=entry.uid,
        gid=entry.gid,
        atime=ms_to_rfc3339(entry.atime_ms),
        nlink=entry.nlink,
        blocks=entry.blocks,
    )


def holder_stat(name: str, one: Holder) -> FileStat:
    """A machine's copy of a name as ``stat`` renders it, from the entry
    the machine was asked for.

    Args:
        name (str): the entry's name.
        one (Holder): the machine and the entry it reported.
    """
    assert one.entry is not None
    return entry_stat(name, one.entry, one.machine)


_GNU_LOOP_PREFIX = f"{FIND_LOOP} '"
_GNU_LOOP_MID = "' is part of the same file system loop as '"
_GNU_LOOP_SUFFIX = "'."
_ELOOP_PREFIX = "find: '"
_ELOOP_SUFFIX = f"': {POSIX[FsCondition.ELOOP].phrase}"


def _loop_child(line: str) -> str:
    """The path named by a ``find`` filesystem-loop complaint, or ``""``.

    Args:
        line (str): one diagnostic line from ``find``.
    """
    if line.startswith(_GNU_LOOP_PREFIX) and line.endswith(_GNU_LOOP_SUFFIX):
        body = line[len(_GNU_LOOP_PREFIX) : -len(_GNU_LOOP_SUFFIX)]
        child, sep, ancestor = body.rpartition(_GNU_LOOP_MID)
        if sep and child and ancestor:
            return child
    if line.startswith(_ELOOP_PREFIX) and line.endswith(_ELOOP_SUFFIX):
        return line[len(_ELOOP_PREFIX) : -len(_ELOOP_SUFFIX)]
    return ""


async def entries(
    accessor: MachineAccessor,
    machine: str,
    path: PathSpec,
    depth: int | None,
) -> list[PosixEntry]:
    """What find on a machine prints for a path and what is below it,
    the path's own entry first.

    Args:
        accessor (MachineAccessor): the mount's machines.
        machine (str): the machine's name.
        path (PathSpec): the path.
        depth (int | None): 0 for the path alone, 1 for its children,
            None for everything below.
    """
    asked_ns = wall_ns()
    scope = machine_path(accessor, path)
    command = tree_command(scope, depth)
    streams = accessor.streams(machine)
    if not streams:
        # Send records directly to stdout, then append a NUL and the diagnostics.
        command = (
            f"exec 3>&1; err=$({command} 2>&1 >&3); status=$?; "
            r'printf "\0%s" "$err"; exit "$status"'
        )
    status, out, err = await accessor.run(machine, command)
    if not streams:
        out, _, err = (out or err).rpartition(b"\0")
    found = parse_entries(out, asked_ns)
    if status != 0 or err:
        complaints = err.decode(errors="replace").strip()
        directory = bool(found and not found[0].rel and found[0].kind == "d")
        skip_loops = depth != 0 and directory and status in (0, 1)
        prefix = scope.rstrip("/") + "/"
        missed: OSError | None = None
        for line in complaints.split("\n"):
            line = line.rstrip("\r")
            if not line.strip():
                continue
            child = _loop_child(line) if skip_loops else ""
            if len(child) > len(prefix) and child.startswith(prefix):
                continue
            error = refusal(path, line.encode())
            if not isinstance(error, MISS_ERRORS):
                raise error
            if missed is None:
                missed = error
        if missed is not None and not directory:
            raise missed
        if missed is not None or not skip_loops or not complaints:
            raise fs_error(path, FsCondition.EIO)
    if not found or found[0].rel:
        raise refusal(path, b"")
    return found


async def stat_entry(
    accessor: MachineAccessor, machine: str, path: PathSpec
) -> PosixEntry:
    """A path's entry on one machine.

    Args:
        accessor (MachineAccessor): the mount's machines.
        machine (str): the machine's name.
        path (PathSpec): the path.
    """
    return (await entries(accessor, machine, path, 0))[0]


async def stat(
    accessor: MachineAccessor, machine: str, path: PathSpec
) -> FileStat:
    entry = await stat_entry(accessor, machine, path)
    return entry_stat(leaf(path), entry, machine)


def has_hides(path: PathSpec) -> bool:
    """Whether the running session hides anything in the mount ``path``
    is on, where a machine's own links may lead to a hidden name.

    Args:
        path (PathSpec): a path on the mount.
    """
    return hidden_under(current_caller().visibility, mount_prefix(path))


async def hidden_machines(
    accessor: MachineAccessor, path: PathSpec
) -> list[str]:
    """The machines on which ``path`` resolves, through the machine's own
    links, to a name the running session hides: ``/tmp/public`` linked to
    a hidden ``/tmp/secret`` reads the secret on the machine, where Mirage
    checks only its own link table. Each machine answers for itself, so
    another machine's visible files at the path stay; none is asked for a
    session that hides nothing in the mount.

    Args:
        accessor (MachineAccessor): the mount's machines.
        path (PathSpec): the path an op names.
    """
    if not has_hides(path):
        return []
    names = accessor.names()
    hidden = await asyncio.gather(
        *(is_hidden_on(accessor, machine, path) for machine in names)
    )
    return [machine for machine, yes in zip(names, hidden) if yes]


async def _real_path(
    accessor: MachineAccessor, machine: str, target: str
) -> str | None:
    """Where a path leads on a machine through the machine's own links
    (``readlink -f``): the deepest folder above it that exists, resolved,
    with the names below it that do not exist yet; None where not even
    ``/`` resolves.

    Args:
        accessor (MachineAccessor): the mount's machines.
        machine (str): the machine asked.
        target (str): the path on the machine.
    """
    missing = ""
    while True:
        status, out, _ = await accessor.run(
            machine, f"readlink -f -- {single_quote(target)}"
        )
        if status == 0:
            found = out.decode(errors="surrogateescape").rstrip("\n")
            return found.rstrip("/") + missing if missing else found
        if target in ("", "/"):
            return None
        target, _, name = target.rpartition("/")
        missing = f"/{name}{missing}"
        target = target or "/"


async def is_hidden_on(
    accessor: MachineAccessor, machine: str, path: PathSpec
) -> bool:
    """Whether ``path`` resolves on one machine, through that machine's
    own links, to a name the running session hides (``hidden_machines``);
    no for a session that hides nothing in the mount, which asks nothing.
    A name whose folders do not all exist yet is judged where the deepest
    one that does leads (``_real_path``), since making the rest follows
    the same links.

    Args:
        accessor (MachineAccessor): the mount's machines.
        machine (str): the machine asked.
        path (PathSpec): the path an op names.
    """
    if not has_hides(path):
        return False
    vis = current_caller().visibility
    real = await _real_path(accessor, machine, machine_path(accessor, path))
    if real is None:
        return False
    seen = virtual_path(accessor, path, real)
    return (
        seen is not None
        and seen != norm(path.virtual)
        and not path_visible(vis, seen)
    )
