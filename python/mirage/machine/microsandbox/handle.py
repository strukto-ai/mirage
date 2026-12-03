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
import logging
from contextvars import ContextVar
from typing import Any

from mirage.execution.machine.types import (
    FindingState,
    MachineFinding,
    SleepState,
)
from mirage.io.types import ByteSource
from mirage.machine.constants import EXEC_PRELUDE, not_running_hint
from mirage.machine.errors import MachineUnreachableError
from mirage.machine.microsandbox.config import MicrosandboxConfig
from mirage.machine.microsandbox.constants import (
    INSPECT_TIMEOUT_SECONDS,
    MICROSANDBOX_HINT,
    PAUSED_DETAIL,
    PAUSED_STATE,
    RUNNING_STATE,
    SANDBOX_GONE,
    own_session,
)
from mirage.machine.program import (
    exec_args,
    open_program_pipe,
    reported_state,
)
from mirage.machine.transport import ProgramMachine
from mirage.machine.types import MachinePipe
from mirage.runtime.types import OutputFn, RunResult

logger = logging.getLogger(__name__)

# Set while the doctor runs its line: that line's probe leaves a guest paused
# since the doctor read it running as it is, while a run alongside, in a
# context of its own, still resumes it.
_DOCTORING: ContextVar[bool] = ContextVar(
    "microsandbox_doctoring", default=False
)


class MicrosandboxMachine(ProgramMachine):
    """Run programs in an existing Microsandbox guest through `msb`.

    The user starts the sandbox and serves its workspace at the same
    paths inside the guest. Mirage forwards commands, stdin, environment,
    and cwd. It pauses the sandbox only when the workspace pauses and its
    config says ``on_pause: pause`` or the call names it, and the next
    connect resumes it.

    Args:
        name (str): the machine's name, its key under ``machines:``.
        config (MicrosandboxConfig | dict[str, Any] | None): the sandbox to reach.
    """

    provider = "microsandbox"
    pauses = True
    starts_on_connect = True
    config_cls = MicrosandboxConfig
    config: MicrosandboxConfig
    program = "msb"
    install_hint = MICROSANDBOX_HINT

    @property
    def instance(self) -> str:
        """The guest msb runs it in."""
        return self.config.sandbox

    def exec_words(self) -> tuple[tuple[str, ...], tuple[str, ...]]:
        return ("exec", self.config.sandbox, "--quiet"), ("--",)

    _closing = False

    def __init__(
        self,
        name: str,
        config: MicrosandboxConfig | dict[str, Any] | None = None,
    ) -> None:
        super().__init__(name, config)
        # Every exec probes outside the connect latch; close waits for these.
        self._probes: set[asyncio.Task[None]] = set()
        # Bumped by each close: a probe it could not wait for marks nothing.
        self._generation = 0

    async def close(self) -> None:
        """Close as any machine does, once the probes under way have
        settled, so a resume they started is paused after; the cleanup's
        probes never resume a sandbox paused meanwhile."""
        self._closing = True
        try:
            # A probe on another loop (``with ws:``, closing on the sync
            # bridge) cannot be awaited here, and its loop is blocked anyway.
            loop = asyncio.get_running_loop()
            await asyncio.gather(
                *(p for p in self._probes if p.get_loop() is loop),
                return_exceptions=True,
            )
            self._generation += 1
            await super().close()
        finally:
            self._closing = False

    async def _ensure_connected(self) -> None:
        """Skip the connect-once latch: every exec probes the guest."""

    async def connect(self) -> None:
        """Require a running sandbox before executing any commands,
        resuming a paused one unless the workspace is closing."""
        probe = asyncio.ensure_future(self._probe())
        self._probes.add(probe)
        probe.add_done_callback(self._probes.discard)
        await probe

    async def _reach(self) -> None:
        """``connect`` ahead of an exec: a guest that cannot be asked, or
        is not running, ran nothing (``MachineUnreachableError``)."""
        try:
            await self.connect()
        except Exception as exc:
            raise MachineUnreachableError(str(self.machine), exc) from exc

    async def _state(self) -> str:
        """The guest's state, as ``msb status`` reports it; asking never
        resumes it."""
        try:
            async with asyncio.timeout(INSPECT_TIMEOUT_SECONDS):
                status = await self._program_answer(
                    ["status", self.config.sandbox, "--format", "json"]
                )
        except TimeoutError as error:
            raise RuntimeError(
                f"msb status timed out after {INSPECT_TIMEOUT_SECONDS} seconds"
            ) from error
        return reported_state(status, "msb status", ("status",))

    async def sleep_state(self) -> SleepState:
        """A paused guest is asleep, since the next exec's probe resumes
        it, and a running one awake; any other, or one msb cannot report,
        is unknown, so a call reaches it and says why."""
        try:
            state = await self._state()
        except Exception:
            logger.debug("%s: state unread", self.machine, exc_info=True)
            return SleepState.UNKNOWN
        if state == PAUSED_STATE:
            return SleepState.ASLEEP
        if state == RUNNING_STATE:
            return SleepState.AWAKE
        return SleepState.UNKNOWN

    async def doctor(self) -> list[MachineFinding]:
        """``doctor`` by the guest's state, which asking never changes:
        a running guest is checked as any machine is; a paused one is left
        alone, since reaching it would resume it; any other is not
        running, and says how to start it. The line's own probe refuses
        to resume a guest paused after its state was read."""
        sandbox = self.config.sandbox
        try:
            state = await self._state()
        except Exception as exc:
            logger.debug(
                "%s: doctor: status unread", self.machine, exc_info=True
            )
            return [
                MachineFinding(
                    self.machine,
                    "reachable",
                    FindingState.FAILED,
                    str(exc) or type(exc).__name__,
                )
            ]
        if state == PAUSED_STATE:
            return [
                MachineFinding(
                    self.machine,
                    "reachable",
                    FindingState.NOT_CHECKED,
                    PAUSED_DETAIL,
                )
            ]
        if state != RUNNING_STATE:
            return [
                MachineFinding(
                    self.machine,
                    "reachable",
                    FindingState.FAILED,
                    not_running_hint(
                        "sandbox",
                        sandbox,
                        state,
                        {},
                        "start it with msb start",
                    ),
                )
            ]
        doctoring = _DOCTORING.set(True)
        try:
            return await self._doctor_line()
        finally:
            _DOCTORING.reset(doctoring)

    async def _probe(self) -> None:
        generation = self._generation
        sandbox = self.config.sandbox
        state = await self._state()
        if state == PAUSED_STATE and _DOCTORING.get():
            raise RuntimeError(f"sandbox {sandbox} is {PAUSED_DETAIL}")
        if state == PAUSED_STATE and not self._closing:
            await self._change_state(["resume", sandbox, "--quiet"])
        elif state != RUNNING_STATE:
            raise RuntimeError(
                not_running_hint(
                    "sandbox", sandbox, state, {}, "start it with msb start"
                )
            )
        if generation == self._generation:
            self._reached = True

    def config_asks_to_pause(self) -> bool:
        """Whether the config says ``on_pause: pause``."""
        return self.config.on_pause == "pause"

    async def _pause_machine(self) -> None:
        """Suspend the sandbox, keeping its memory on the host; the next
        connect resumes it."""
        await self._change_state(
            ["pause", self.config.sandbox, "--quiet"], SANDBOX_GONE
        )

    async def _exec_argv(
        self,
        argv: tuple[str, ...],
        stdin: ByteSource | None,
        env: dict[str, str],
        cwd: str,
        output: OutputFn,
        errors: OutputFn,
    ) -> RunResult:
        # Released msb can still auto-start a guest stopped after this probe.
        await self._reach()
        # Piped stdin skips --stream: msb fails more runs that close it early.
        # No stdin says --no-stdin, else msb's EOF to a finished guest fails it.
        words, tail = self.exec_words()
        head = (
            words if stdin is not None else (*words, "--stream", "--no-stdin")
        )
        return await self._exec_program(
            exec_args(
                head,
                tail,
                env,
                None,
                ("/bin/sh", "-c", EXEC_PRELUDE, "sh", cwd, *own_session(argv)),
            ),
            stdin,
            output,
            errors,
        )

    async def open_pipe(self, command: str) -> MachinePipe:
        """Hold a byte-preserving msb stream open for guest sshfs."""
        await self._reach()
        head, tail = self.exec_words()
        return await open_program_pipe(
            self.program,
            exec_args(
                (*head, "--stream"),
                tail,
                {},
                None,
                ("/bin/sh", "-c", command),
            ),
        )
