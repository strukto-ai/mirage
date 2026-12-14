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

import json
from dataclasses import asdict
from typing import Any

from mirage.machine.constants import PROCESS
from mirage.machine.sync.constants import CONTROL_VERSION, JOINED_CHILD
from mirage.machine.sync.types import GuestInstall, SupervisedRun, SyncLaunch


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
        body["patch"] = {"base": base, "archive": asdict(archive)}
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
        *(JOINED_CHILD if run.joined else ()),
        *argv,
    )
