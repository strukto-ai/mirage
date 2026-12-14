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
import json
from dataclasses import dataclass
from typing import Any

from mirage.machine.constants import PROCESS
from mirage.machine.sync.frame import SyncFrame
from mirage.machine.sync.guest_helper import CONTROL_VERSION, GuestTransfer
from mirage.machine.sync.types import ScratchPolicy
from mirage.runtime.types import RunResult


@dataclass(frozen=True, slots=True)
class GuestInstall:
    """Where one machine's guest is: a ``mirage-fuse`` that speaks sync,
    and its home. ``cgroup_home`` and ``cgroup_root`` name the run
    cgroups' home and the cgroup filesystem's root where they are not the
    machine's defaults."""

    fuse: str
    home: str
    cgroup_home: str | None = None
    cgroup_root: str | None = None


@dataclass(frozen=True, slots=True, kw_only=True)
class SyncExecRequest:
    """The host's half of one supervised run's request: its lease and
    boundary. ``ack`` acknowledges the last seal as published as
    ``(attempt, sha256, revision)``; ``discard`` drops the last seal,
    which was not published, as ``(attempt, sha256)``; ``patch`` is the
    host's changes since a base, uploaded, to apply before the program
    runs."""

    root: str
    incarnation: str
    run: str
    generation: int
    epoch: int
    head: int
    scratch: ScratchPolicy
    ack: tuple[str, str, int] | None = None
    discard: tuple[str, str] | None = None
    patch: tuple[int, GuestTransfer] | None = None
    freeze_ms: int | None = None


@dataclass(frozen=True, slots=True)
class SyncLaunch:
    """One supervised run: where the guest is, and the host's request.
    ``grace_seconds`` is how long the supervisor's exec is kept after the
    caller lets go, by cancelling (``abandoned`` is set) or a closed pipe,
    so it can still report the run's frame."""

    install: GuestInstall
    request: SyncExecRequest
    grace_seconds: float
    abandoned: asyncio.Event


@dataclass(frozen=True, slots=True)
class SyncedRun:
    """A supervised run's result, and the sync frame it wrote; None when
    none came whole."""

    result: RunResult
    frame: SyncFrame | None
    # Whether the program cannot have started: nothing reached the machine,
    # or the exec ended before the pid mark the guest writes ahead of the
    # program. A lost connection leaves it False.
    never_started: bool
    # Why the caller let go before the run ended, its cancel or the closed
    # pipe; None when it waited. The run's frame still settles the boundary.
    cut: BaseException | None = None


@dataclass(frozen=True, slots=True)
class SupervisedRun:
    """The run's own facts, which the handle settles as it starts the
    run: its own word, where the program starts, its tag (set in the
    program's environment alone), the cgroup the program joins (empty
    where runs join none), and the session's umask (None for the
    machine's own). ``joined`` joins the program's stderr to its stdout,
    for a caller that reads both as one stream (``2>&1``); the
    supervisor's own stderr keeps the frame."""

    nonce: str
    cwd: str
    tag: str
    group: str
    umask: int | None
    joined: bool = False


# Runs the program after it with its stderr joined to its stdout.
_JOINED_CHILD = ("/bin/sh", "-c", 'exec 2>&1; exec "$@"', "sh")


def guest_args(install: GuestInstall) -> list[str]:
    """The ``mirage-fuse sync`` options that say where the guest keeps
    its state and finds the run cgroups.

    Args:
        install (GuestInstall): where the guest is.
    """
    args = ["--home", install.home]
    if install.cgroup_home is not None:
        args += ["--cgroup-home", install.cgroup_home]
    if install.cgroup_root is not None:
        args += ["--cgroup-root", install.cgroup_root]
    return args


def supervisor_argv(
    launch: SyncLaunch, run: SupervisedRun, argv: tuple[str, ...]
) -> tuple[str, ...]:
    """The argv that runs ``argv`` as one supervised run: ``mirage-fuse
    sync exec`` owns the run from ``pre`` to its exit mark. The handle
    runs it from ``/``, so a ``cwd`` the host patch creates still works;
    the program starts in ``run.cwd``. The run's tag goes to the
    program's environment alone, so a stop by tag never reaches the
    supervisor.

    Args:
        launch (SyncLaunch): where the guest is, and the host's request.
        run (SupervisedRun): the run's own facts.
        argv (tuple[str, ...]): the program and its arguments.
    """
    request = launch.request
    body: dict[str, Any] = {
        "v": CONTROL_VERSION,
        "root": request.root,
        "incarnation": request.incarnation,
        "run": request.run,
        "generation": request.generation,
        "epoch": request.epoch,
        "head": request.head,
        "nonce": run.nonce,
        "cwd": run.cwd,
        "scratch": {
            "exclude": list(request.scratch.exclude),
            "include": list(request.scratch.include),
        },
        "env": {PROCESS: run.tag},
    }
    if request.ack is not None:
        attempt, sha256, revision = request.ack
        body["ack"] = {
            "attempt": attempt,
            "sha256": sha256,
            "revision": revision,
        }
    if request.discard is not None:
        attempt, sha256 = request.discard
        body["discard_attempt"] = {"attempt": attempt, "sha256": sha256}
    if request.patch is not None:
        base, archive = request.patch
        body["patch"] = {"base": base, "archive": archive.wire()}
    if request.freeze_ms is not None:
        body["freeze_ms"] = request.freeze_ms
    if run.group:
        body["group"] = run.group
    if run.umask is not None:
        body["umask"] = f"{run.umask:04o}"
    return (
        launch.install.fuse,
        "sync",
        "exec",
        *guest_args(launch.install),
        "--request",
        json.dumps(body),
        "--",
        *(_JOINED_CHILD if run.joined else ()),
        *argv,
    )
