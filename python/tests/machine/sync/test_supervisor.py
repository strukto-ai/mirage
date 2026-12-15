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
from dataclasses import replace

from mirage.machine.constants import PROCESS
from mirage.machine.sync.constants import JOINED_CHILD
from mirage.machine.sync.supervisor import guest_args, supervisor_argv
from mirage.machine.sync.types import (
    GuestInstall,
    GuestTransfer,
    ScratchPolicy,
    SupervisedRun,
    SyncExecRequest,
    SyncLaunch,
)

INSTALL = GuestInstall(fuse="/opt/mirage-fuse", home="/root/.mirage/sync")
REQUEST = SyncExecRequest(
    root="work",
    incarnation="i1",
    run="r1",
    generation=3,
    epoch=2,
    head=7,
    scratch=ScratchPolicy(exclude=("node_modules",), include=()),
)
RUN = SupervisedRun(nonce="n1", cwd="/work", tag="t1", group="", umask=None)
ARCHIVE = GuestTransfer("x1", 1, 10, "a" * 64)


def launch_of(
    request: SyncExecRequest = REQUEST, install: GuestInstall = INSTALL
) -> SyncLaunch:
    return SyncLaunch(install, request, 5.0, asyncio.Event())


def request_of(argv: tuple[str, ...]) -> dict:
    return json.loads(argv[argv.index("--request") + 1])


def test_runs_the_program_under_sync_exec_with_its_request():
    argv = supervisor_argv(launch_of(), RUN, ("make", "all"))
    assert argv[:5] == (
        "/opt/mirage-fuse",
        "sync",
        "exec",
        "--home",
        "/root/.mirage/sync",
    )
    assert argv[argv.index("--") + 1 :] == ("make", "all")
    assert request_of(argv) == {
        "v": 1,
        "root": "work",
        "incarnation": "i1",
        "run": "r1",
        "generation": 3,
        "epoch": 2,
        "head": 7,
        "nonce": "n1",
        "cwd": "/work",
        "scratch": {"exclude": ["node_modules"], "include": []},
        "env": {PROCESS: "t1"},
    }


def test_sends_what_the_run_settles_before_its_program():
    request = replace(
        REQUEST,
        ack=("r0", "b" * 64, 6),
        discard=("q0", "c" * 64),
        patch=(6, ARCHIVE),
        freeze_ms=250,
    )
    run = SupervisedRun(
        nonce="n1", cwd="/work", tag="t1", group="/cg/t1/n1", umask=0o22
    )
    body = request_of(supervisor_argv(launch_of(request), run, ("true",)))
    assert {
        key: body[key]
        for key in (
            "ack",
            "discard_attempt",
            "patch",
            "freeze_ms",
            "group",
            "umask",
        )
    } == {
        "ack": {"attempt": "r0", "sha256": "b" * 64, "revision": 6},
        "discard_attempt": {"attempt": "q0", "sha256": "c" * 64},
        "patch": {
            "base": 6,
            "archive": {
                "id": "x1",
                "parts": 1,
                "size": 10,
                "sha256": "a" * 64,
            },
        },
        "freeze_ms": 250,
        "group": "/cg/t1/n1",
        "umask": "0022",
    }


def test_joins_the_program_s_stderr_to_its_stdout_when_asked():
    run = SupervisedRun(
        nonce="n1", cwd="/", tag="t1", group="", umask=None, joined=True
    )
    argv = supervisor_argv(launch_of(), run, ("ls",))
    assert argv[argv.index("--") + 1 :] == (*JOINED_CHILD, "ls")


def test_names_the_guest_s_cgroups_only_where_they_move():
    assert guest_args(INSTALL) == ["--home", "/root/.mirage/sync"]
    assert guest_args(
        GuestInstall(
            fuse="f", home="h", cgroup_home="/cg/home", cgroup_root="/cg"
        )
    ) == ["--home", "h", "--cgroup-home", "/cg/home", "--cgroup-root", "/cg"]
