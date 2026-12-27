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

import re
import shlex
from collections.abc import Mapping, Sequence
from dataclasses import dataclass, replace

from mirage.core.posix.constants import FIND
from mirage.core.posix.fs.stat import tree_command
from mirage.io.types import ByteSource, materialize
from mirage.machine.constants import (
    CGROUP_LINE,
    CGROUP_MARK,
    CHECK_LINE,
    CHECK_MARK,
    DOCTOR_LINE,
    RUN_PROGRAM_AT,
    RUN_WRAPPER_JOINED,
    is_run,
)
from mirage.machine.handle import MachineHandle
from mirage.runtime.types import OutputFn, RunAnswer, RunResult
from tests.fixtures.machine import failed, ok
from tests.fixtures.machine_files import FakeFiles

LOOKUP = re.compile(r"(command -v|which|type) ([\w.-]+)")


@dataclass(frozen=True, slots=True)
class WakeCounts:
    """What reached the machine since the counters were reset."""

    connects: int = 0
    execs: int = 0
    idle_resets: int = 0


def loop_complaint(folder: str, link: str) -> bytes:
    """The diagnostic GNU find prints when it skips a link to its parent.

    Args:
        folder (str): the directory listed.
        link (str): the name of the link in it.
    """
    return (
        f"find: File system loop detected; '{folder}/{link}' is part of "
        f"the same file system loop as '{folder}'.\n"
    ).encode()


class SpyMachine(MachineHandle):
    """A transport for testing a machine that starts or resumes on connect.

    Args:
        name (str): the machine's name.
        files (Mapping[str, bytes]): the machine's executable fake files.
        programs (Mapping[str, str]): names and paths on the machine's PATH.
        loops (Mapping[str, str] | None): a link to itself by directory.
        captures (Sequence[str]): commands routed to the machine.
        instance_id (str): the initial sandbox instance.
    """

    provider = "spy"
    starts_on_connect = True
    pauses = True

    def __init__(
        self,
        name: str,
        files: Mapping[str, bytes],
        programs: Mapping[str, str],
        *,
        loops: Mapping[str, str] | None = None,
        captures: Sequence[str] = ("@external",),
        instance_id: str = "sbx-1",
    ) -> None:
        super().__init__(name, {"captures": tuple(captures)})
        self.files = FakeFiles(dict(files), tuple(programs))
        self.program_paths = dict(programs)
        self.loops = dict(loops or {})
        self._instance_id = instance_id
        self.asleep = False
        self.zero()

    @property
    def instance(self) -> str:
        return self._instance_id

    async def connect(self) -> None:
        self.connects += 1
        self._reached = True

    async def _exec_argv(
        self,
        argv: tuple[str, ...],
        stdin: ByteSource | None,
        env: dict[str, str],
        cwd: str,
        output: OutputFn,
        errors: OutputFn,
    ) -> RunResult:
        self.execs += 1
        wrapped = is_run(argv)
        joined = wrapped and argv[2] == RUN_WRAPPER_JOINED
        run = argv[RUN_PROGRAM_AT:] if wrapped else argv
        line = run[2] if run[:2] == ("/bin/sh", "-c") else shlex.join(run)
        data = await materialize(stdin) if stdin is not None else None
        done = self._reply(line, data)
        if done.stdout:
            await output(done.stdout)
        if done.stderr:
            await (output if joined else errors)(done.stderr)
        return RunResult(done.exit_code)

    def _reply(self, line: str, data: bytes | None) -> RunAnswer:
        if line == CGROUP_LINE:
            return ok(f"{CGROUP_MARK}\n".encode())
        if line == CHECK_LINE:
            return ok(f"{CHECK_MARK}\n".encode())
        if line == DOCTOR_LINE:
            return ok(b"D system Linux\nD cgroup rw\nD sudo root\n")
        if "for p in /proc/[0-9]*" in line:
            return ok()

        lookup = line
        if line.startswith("if [ -x /bin/bash ]; then exec /bin/bash -c "):
            lookup = shlex.split(line.rsplit("; fi; exec /bin/sh -c ", 1)[1])[
                0
            ]
        match = LOOKUP.fullmatch(lookup)
        if match is not None:
            command, name = match.groups()
            path = self.program_paths.get(name)
            if path is None:
                return failed(b"")
            result = f"{name} is {path}" if command == "type" else path
            return ok(f"{result}\n".encode())

        done = self.files.answer(line, data)
        if not line.startswith(f"{FIND} "):
            return done
        done = replace(
            done, stdout=re.sub(rb"(^|\x00)f 644 ", rb"\1f 755 ", done.stdout)
        )
        for folder, link in self.loops.items():
            target = f"{folder}/{link}"
            if line == tree_command(target, 0):
                message = (
                    f"find: '{target}': Too many levels of symbolic links\n"
                )
                return failed(message.encode())
            if line in (tree_command(folder, 1), tree_command(folder, None)):
                return replace(
                    done, stderr=loop_complaint(folder, link), exit_code=1
                )
        return done

    def _stale(self) -> bool:
        return self.asleep

    def _slept(self) -> None:
        self.idle_resets += 1
        self.asleep = False
        super()._slept()

    def pause_idle(self) -> None:
        """Make the current sandbox go idle and pause."""
        self.asleep = True

    def recreate(self, instance_id: str) -> None:
        """Replace the sandbox and disconnect its old transport.

        Args:
            instance_id (str): the replacement sandbox instance.
        """
        self._instance_id = instance_id
        self.asleep = False
        super()._slept()

    def counts(self) -> WakeCounts:
        """Snapshot what reached the machine since ``zero``."""
        return WakeCounts(self.connects, self.execs, self.idle_resets)

    @property
    def ran_lines(self) -> list[str]:
        return self.files.ran

    def zero(self) -> None:
        """Reset the counters."""
        self.connects = 0
        self.execs = 0
        self.idle_resets = 0
        self.files.ran.clear()
