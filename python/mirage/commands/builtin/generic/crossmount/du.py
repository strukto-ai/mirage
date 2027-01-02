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

from dataclasses import dataclass, field, replace

from mirage.commands.builtin.constants import OPERAND_CONCURRENCY
from mirage.commands.builtin.generic.crossmount.constants import (
    DISPATCH_BUILDERS,
)
from mirage.commands.builtin.generic.crossmount.scopes import (
    mount_starts,
    reached,
)
from mirage.commands.builtin.generic.crossmount.types import (
    CrossResult,
    RunSingle,
)
from mirage.commands.builtin.generic.crossmount.utils import file_stream_op
from mirage.commands.builtin.generic.du import (
    du,
    excluded_start,
    leaves_of,
    read_flags,
)
from mirage.commands.builtin.generic_bind.dispatch import run_dispatch
from mirage.commands.builtin.utils.links import mount_view
from mirage.commands.builtin.utils.paths import virtual_key
from mirage.commands.builtin.utils.stream import stdin_stream
from mirage.commands.spec import SPECS
from mirage.commands.spec.flag_view import FlagView
from mirage.commands.spec.types import FlagValue
from mirage.commands.types import Context
from mirage.concurrency.limiter import bounded_map
from mirage.io import IOResult
from mirage.io.types import ByteSource, PathRecord, materialize
from mirage.runtime.types import DispatchFn
from mirage.types import PathSpec
from mirage.view.types import FollowOperands
from mirage.workspace.files import Files

# The flags that shape only the rendering: every mount measures without
# them, and the line renders once.
RENDERING = frozenset({"summarize", "max_depth"})
# What --inodes takes back, which each mount's du would warn of again.
INEFFECTIVE = frozenset({"apparent_size", "bytes"})


@dataclass(slots=True)
class _Measured:
    """What one operand's walks met.

    Args:
        path (PathSpec): the operand.
        rows (list[PathRecord]): the files and directories below it.
        shown (bool): whether the operand has a row.
        folder (bool): whether it is a folder, whose own blocks count with
            nothing left below it.
    """

    path: PathSpec
    rows: list[PathRecord] = field(default_factory=list)
    shown: bool = False
    folder: bool = False

    def directories(self) -> list[str]:
        """Each directory among them, the operand's own first."""
        own = [self.path.virtual] if self.folder else []
        return own + [r.path.virtual for r in self.rows if r.size is None]


def _count_once(operands: list[_Measured]) -> None:
    """Leave out what an earlier operand counted: what it found below a later
    one, or that operand whole, which then has no row.

    Args:
        operands (list[_Measured]): the line's operands, in its order.
    """
    counted: set[str] = set()
    for operand in operands:
        if not operand.shown:
            continue
        name = operand.path.virtual.rstrip("/")
        operand.shown = name not in counted
        operand.rows = [
            row
            for row in operand.rows
            if row.path.virtual.rstrip("/") not in counted
        ]
        counted.add(name)
        counted.update(r.path.virtual.rstrip("/") for r in operand.rows)


async def run_du(
    paths: list[PathSpec],
    texts: list[str],
    flags: dict[str, FlagValue],
    dispatch: DispatchFn,
    run_single: RunSingle,
    cwd: str,
    vfs: Files | None = None,
    stdin: ByteSource | None = None,
    nested: bool = False,
    follow: FollowOperands | None = None,
    env: dict[str, str] | None = None,
) -> CrossResult:
    """Render du over operands spanning mounts from each mount's own du.

    Every start point is measured by the du its mount registered, a few
    at a time, and the measurements (``IOResult.records``) render as
    one tree: a directory's row counts the mounts inside it, and ``-c``
    totals the line. No mount's output text is read back. A mount whose
    du fails adds its diagnostic and status, and the mounts below it
    count only where the walk could still reach them (``reached``); one
    that succeeds without a measurement (a du not built on
    ``du_generic``) leaves the line to the one dispatcher walk. The
    ``-X`` files are read here, once, and every mount is handed their
    patterns as ``--exclude``, so a list read from stdin reaches them all,
    and a mount below a path they leave out is never measured.

    Args:
        paths (list[PathSpec]): Operands in command-line order.
        texts (list[str]): Text operands, unused by du.
        flags (dict[str, FlagValue]): The parsed flags.
        dispatch (DispatchFn): Workspace operations, for the one walk.
        run_single (RunSingle): Runs one start point on its mount.
        cwd (str): The session's working directory.
        vfs (Files | None): Mount ownership and link facts.
        stdin (ByteSource | None): The command's input.
        nested (bool): ``run_single`` answers only its own mount's part,
            so the mounts below each operand are measured here unless
            ``-x`` keeps the walk on one filesystem; otherwise each
            operand's run composes its own.
        follow (FollowOperands | None): The line's operand resolution,
            which the one walk's globs take.
        env (dict[str, str] | None): The command's environment, which
            ``TIME_STYLE`` is read from.
    """
    rendering = await read_flags(
        Context(flags=flags, env=env),
        stdin_stream(file_stream_op(dispatch), stdin),
    )
    if isinstance(rendering, IOResult):
        return None, rendering
    view = FlagView(flags, spec=SPECS["du"])
    bounded = view.as_bool("one_file_system")
    resolved = {k: v for k, v in flags.items() if k != "exclude_from"}
    if rendering.excludes:
        resolved["exclude"] = list(rendering.excludes)
    unused = RENDERING | INEFFECTIVE if rendering.inodes else RENDERING
    measuring = {k: v for k, v in resolved.items() if k not in unused}
    # Each start is then one mount's own part, and keeps only what that
    # mount owns: a part walked through the dispatcher reaches the mounts
    # below it too, which measure themselves.
    mounts = mount_view(vfs) if nested and not bounded else None
    plan = [
        (index, start)
        for index, path in enumerate(paths)
        for start in (mount_starts(path, vfs) if mounts else [path])
        if start is path or not excluded_start(rendering.excludes, path, start)
    ]

    async def measure(step: tuple[int, PathSpec]) -> IOResult:
        out, io = await run_single("du", [step[1]], texts, measuring)
        await materialize(out)
        return io

    ios = await bounded_map(plan, measure, OPERAND_CONCURRENCY)
    # A run that failed measured nothing and says why; one that succeeded
    # without a measurement is a du this line cannot compose.
    if any(io.records is None and io.exit_code == 0 for io in ios):
        return await run_dispatch(
            DISPATCH_BUILDERS["du"],
            paths,
            texts,
            resolved,
            dispatch,
            cwd,
            vfs,
            stdin,
            follow=follow,
            env=env,
        )
    kept = await reached(
        paths, plan, [io.exit_code != 0 for io in ios], dispatch
    )
    done = [(step, io) for step, io, keep in zip(plan, ios, kept) if keep]
    operands = [_Measured(path) for path in paths]
    merged = IOResult()
    for (index, start), io in done:
        operand = operands[index]
        owner = mounts.root_of(start.virtual) if mounts else None
        owned = [
            r
            for r in io.records or []
            if mounts is None or mounts.root_of(r.path.virtual) == owner
        ]
        # A file walks to itself.
        folder = all(
            leaf.rstrip("/") != start.virtual.rstrip("/")
            for leaf, _ in leaves_of(owned)
        )
        if start is operand.path:
            operand.shown = bool(io.records)
            operand.folder = folder
        elif folder:
            # A mount root holding nothing still gets its row, unless
            # the mount is one file (/.bash_history).
            operand.rows.append(PathRecord(start, index))
        # A run's record of its own start is left out: the line renders
        # the operand's row from the operand, and a mount root's as above.
        operand.rows.extend(
            replace(r, run=index)
            for r in owned
            if r.size is not None
            or r.path.virtual.rstrip("/") != start.virtual.rstrip("/")
        )
        merged = await merged.merge(io)
    if not view.as_bool("count_links"):
        _count_once(operands)
    targets: list[PathSpec] = []
    measured: dict[PathSpec, _Measured] = {}
    records: list[PathRecord] = []
    for index, operand in enumerate(operands):
        if operand.shown:
            target = virtual_key(operand.path)
            targets.append(target)
            measured[target] = operand
            records += [PathRecord(target, index), *operand.rows]

    async def entries(path: PathSpec) -> tuple[list[tuple[str, int]], int]:
        counted = leaves_of(measured[path].rows)
        return counted, sum(size for _, size in counted)

    async def size(path: PathSpec) -> int:
        return (await entries(path))[1]

    stamped = {
        r.path.virtual: r.modified
        for _, io in done
        for r in io.records or []
        if r.modified is not None
    }
    out = await du(
        targets,
        compute_size=size,
        compute_entries=entries,
        flags=rendering,
        directories=lambda path: measured[path].directories(),
        times=lambda: stamped,
    )
    merged.stderr = out.stderr + await materialize(merged.stderr)
    merged.exit_code = max([out.exit_code, *(io.exit_code for _, io in done)])
    merged.records = records
    return out.stdout, merged
