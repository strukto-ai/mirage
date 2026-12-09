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

import logging
import os
from functools import cached_property
from typing import Any, cast

from mirage.io.types import ByteSource
from mirage.machine.floo.config import FlooConfig
from mirage.machine.floo.sdk import FlooSdk
from mirage.machine.handle import MachineHandle
from mirage.runtime.types import OutputFn, RunResult

logger = logging.getLogger(__name__)

# The Floo app Mirage starts a sandbox on when the config names none.
DEFAULT_APP = "mirage"


class FlooMachine(MachineHandle):
    """A Floo sandbox, reached through the floo-sandbox SDK.

    With a ``sandbox_id`` Mirage only connects to that sandbox; with
    none it starts one on ``app`` (created if missing) at the first
    run that needs it. ``api_key`` falls back to FLOO_KEY; the SDK
    reads FLOO_API_KEY itself, so a configured key is bridged to that
    name before the first SDK call. A Floo sandbox's files live in its
    workspace and a micro-VM attaches only while a command runs, so
    there is no machine to pause or stop: close() drops the handle's
    reference and never terminates the sandbox, which is the user's
    (or, for one Mirage started, lives until its timeout). The SDK's
    exec takes no stdin through this handle, so a run given input is
    refused (126) before it starts (``takes_input``); stdout and
    stderr come back separately, each read whole once the command
    ends. It takes no ``mount_type``: put the files the programs need
    in the sandbox yourself.

    Args:
        name (str): the machine's name, its key under ``machines:``.
        config (FlooConfig | dict[str, Any] | None): how to reach the sandbox.
    """

    provider = "floo"
    starts_on_connect = True
    takes_input = False
    config_cls = FlooConfig
    config: FlooConfig

    @cached_property
    def _sdk(self) -> FlooSdk:
        return cast(FlooSdk, self._load_sdk("floo_sandbox", FlooSdk))

    _sandbox: Any = None
    _sandbox_id: str | None = None

    @property
    def instance(self) -> str:
        """The sandbox's id at Floo."""
        return self._sandbox_id or self.config.sandbox_id or ""

    def _bridge_key(self) -> None:
        api_key = self.config.api_key or os.environ.get("FLOO_KEY")
        if api_key is not None:
            os.environ.setdefault("FLOO_API_KEY", api_key)

    async def connect(self) -> None:
        self._bridge_key()
        if self.config.sandbox_id is not None:
            self._sandbox = await self._sdk.Sandbox.from_id.aio(
                self.config.sandbox_id
            )
            self._sandbox_id = self.config.sandbox_id
        else:
            app = await self._sdk.App.lookup.aio(
                self.config.app or DEFAULT_APP, create_if_missing=True
            )
            options: dict[str, Any] = {}
            if self.config.timeout is not None:
                options["timeout"] = int(self.config.timeout)
            self._sandbox = await self._sdk.Sandbox.create.aio(
                app=app, **options
            )
            self._sandbox_id = str(self._sandbox.object_id)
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
        if stdin is not None and stdin != b"":
            return await self.input_refused(errors)
        process = await self._sandbox.exec.aio(
            *argv, workdir=cwd or None, env=env or None
        )
        exit_code = await process.wait.aio()
        if answer := await process.stdout.read.aio():
            await output(str(answer).encode())
        if answer := await process.stderr.read.aio():
            await errors(str(answer).encode())
        return RunResult(exit_code=int(exit_code))

    async def close(self) -> None:
        """Drop the handle's reference; the sandbox itself is not
        terminated."""
        try:
            await super().close()
        finally:
            self._sandbox = None
