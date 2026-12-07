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
import re
import uuid
from collections.abc import Callable, Sequence
from dataclasses import dataclass
from typing import Literal, Protocol, overload

import httpx

from mirage.machine.constants import SYNC_HOME, SYNC_PART_BYTES, SYNC_TRANSFERS
from mirage.machine.e2b.constants import BUSY_TIMEOUT_SECONDS
from mirage.machine.sync.guest_helper import (
    HELPER_BYTES,
    HELPER_NAME,
    GuestChannelLost,
    GuestReach,
    GuestSyncTransport,
)
from mirage.utils.quote import single_quote

logger = logging.getLogger(__name__)

FRAME_BYTES = 65_536
START_TIMEOUT_SECONDS = 15
# Allow the helper's maximum 30-second freeze request to finish after EOF.
GRACE_SECONDS = 35
CLEANUP_TIMEOUT_SECONDS = 5
EXIT_POLL_SECONDS = 0.25
SERVE_FAILURES = 2
_Mode = Literal["serve", "once"]


class _SandboxInfo(Protocol):
    @property
    def sandbox_id(self) -> str: ...

    @property
    def state(self) -> str: ...


class _CommandResult(Protocol):
    @property
    def stdout(self) -> str | None: ...


class _ProcessInfo(Protocol):
    @property
    def pid(self) -> int: ...


class _CommandProcess(_ProcessInfo, Protocol):
    @property
    def exit_code(self) -> int | None: ...

    async def send_stdin(
        self, line: str, /, *, request_timeout: float
    ) -> None: ...
    async def close_stdin(self, *, request_timeout: float) -> None: ...
    async def wait(self) -> _CommandResult: ...
    async def disconnect(self) -> None: ...


class _Commands(Protocol):
    @overload
    async def run(
        self, command: str, /, *, request_timeout: float
    ) -> _CommandResult: ...

    @overload
    async def run(
        self,
        command: str,
        /,
        *,
        background: Literal[True],
        stdin: Literal[True],
        timeout: float,
        request_timeout: float,
        retain_output: Literal[False],
        on_stdout: Callable[[str], None],
    ) -> _CommandProcess: ...

    async def list(
        self, *, request_timeout: float
    ) -> Sequence[_ProcessInfo]: ...
    async def kill(self, pid: int, /, *, request_timeout: float) -> bool: ...


class _FileEntry(Protocol):
    @property
    def path(self) -> str: ...


class _Files(Protocol):
    async def exists(self, path: str, /) -> bool: ...
    async def write(self, path: str, data: bytes, /) -> _FileEntry: ...
    async def rename(self, source: str, destination: str, /) -> _FileEntry: ...
    async def make_dir(self, path: str, /) -> bool: ...
    async def remove(self, path: str, /) -> None: ...


class _Sandbox(Protocol):
    @property
    def sandbox_id(self) -> str: ...

    @property
    def commands(self) -> _Commands: ...

    @property
    def files(self) -> _Files: ...

    def download_url(self, path: str, /) -> str: ...


class E2BSyncProvider(Protocol):
    """Bind these exact-ID SDK operations with the owner's credentials and timeouts."""

    async def connect(self, sandbox_id: str, /) -> _Sandbox: ...
    async def get_info(self, sandbox_id: str, /) -> _SandboxInfo: ...
    async def pause(self, sandbox_id: str, /) -> bool: ...
    async def kill(self, sandbox_id: str, /) -> bool: ...

    @property
    def sandbox_not_found(self) -> type[Exception]: ...


class _ControlFrames:
    def __init__(self) -> None:
        self._pending: asyncio.Future[str] | None = None
        self._buffer = ""
        self._failure: GuestChannelLost | None = None

    def wait(self) -> asyncio.Future[str]:
        if self._failure is not None:
            raise self._failure
        self._pending = asyncio.get_running_loop().create_future()
        return self._pending

    def feed(self, data: str) -> None:
        if self._failure is not None or not data:
            return
        self._buffer += data
        end = self._buffer.find("\n")
        pending = self._pending
        if (
            pending is None
            or len(self._buffer) > FRAME_BYTES
            or len(self._buffer.encode()) > FRAME_BYTES
            or (end != -1 and end != len(self._buffer) - 1)
        ):
            error = GuestChannelLost("Invalid output from the sync helper")
            self.fail(error)
            return
        if end == -1 or pending.done():
            return
        pending.set_result(self._buffer)
        self._pending = None
        self._buffer = ""

    def fail(self, error: GuestChannelLost) -> None:
        if self._failure is None:
            self._failure = error
        if self._pending is not None and not self._pending.done():
            self._pending.set_exception(self._failure)
        self._pending = None
        self._buffer = ""


@dataclass(frozen=True)
class _ControlChannel:
    commands: _Commands
    process: _CommandProcess
    frames: _ControlFrames
    watch: asyncio.Task[bool]


def _part_path(transfer_id: str, part: int) -> str:
    if (
        re.fullmatch(r"[A-Za-z0-9_-]{1,64}", transfer_id) is None
        or type(part) is not int
        or not 0 <= part <= 2**53 - 1
    ):
        raise ValueError("Invalid sync transfer part")
    return f"{SYNC_TRANSFERS}/{transfer_id}/{part}"


class E2BSyncTransport(GuestSyncTransport):
    """Sync the recorded E2B sandbox through the helper's command stdin/stdout stream.

    Archive parts go through envd's file API. Python streams downloads over
    HTTP/1.1 because the SDK's HTTP/2 reader can reject large parts with
    ``too_many_data_frames``. The SDK signs the download URL for secured sandboxes.

    Args:
        sandbox_id (str): The workspace's recorded sandbox ID.
        provider (E2BSyncProvider): Exact-ID SDK operations bound by the owner.
    """

    def __init__(self, sandbox_id: str, provider: E2BSyncProvider) -> None:
        self._sandbox_id = sandbox_id
        self._provider = provider
        self._lock = asyncio.Lock()
        self._sandbox: _Sandbox | None = None
        self._home: str | None = None
        self._channel: _ControlChannel | None = None
        self._retiring: _ControlChannel | None = None
        self._serve_failures = 0

    async def reach(self) -> GuestReach:
        async with self._lock:
            try:
                async with asyncio.timeout(START_TIMEOUT_SECONDS):
                    info = await self._provider.get_info(self._sandbox_id)
                if info.sandbox_id != self._sandbox_id or info.state not in (
                    "running",
                    "paused",
                ):
                    raise RuntimeError(
                        "Unexpected response for the recorded sync sandbox"
                    )
                if info.state == "paused":
                    self._sandbox = None
                async with asyncio.timeout(START_TIMEOUT_SECONDS):
                    await self._connection()
                if info.state == "paused" and self._channel is not None:
                    await self._disconnect()
                return GuestReach(state="running")
            except self._provider.sandbox_not_found:
                logger.debug(
                    "Sync sandbox %s is gone", self._sandbox_id, exc_info=True
                )
                self._sandbox = None
                channel, self._channel = self._channel, None
                self._retiring = None
                if channel is not None:
                    channel.frames.fail(
                        GuestChannelLost("Sync sandbox is gone")
                    )
                    await self._disconnect_process(channel)
                return GuestReach(state="destroyed")

    async def exchange(self, line: str) -> str:
        if (
            not line.endswith("\n")
            or line.count("\n") != 1
            or len(line.encode()) > FRAME_BYTES
        ):
            raise ValueError("Invalid input frame for the sync helper")
        async with self._lock:
            mode: _Mode = (
                "once" if self._serve_failures >= SERVE_FAILURES else "serve"
            )
            try:
                async with asyncio.timeout(START_TIMEOUT_SECONDS):
                    channel = self._channel or await self._open_channel(mode)
                reply = channel.frames.wait()
                sending = asyncio.create_task(
                    channel.process.send_stdin(
                        line, request_timeout=BUSY_TIMEOUT_SECONDS
                    )
                )
                try:
                    async with asyncio.timeout(BUSY_TIMEOUT_SECONDS):
                        received, _ = await asyncio.gather(reply, sending)
                finally:
                    if not sending.done():
                        sending.cancel()
                        try:
                            await sending
                        except asyncio.CancelledError:
                            pass
                if mode == "once":
                    await self._disconnect()
                    if self._retiring is not None:
                        raise GuestChannelLost(
                            "Sync helper termination is uncertain"
                        )
                else:
                    self._serve_failures = 0
                return received
            except asyncio.CancelledError:
                await self._disconnect()
                raise
            except Exception as exc:
                if mode == "serve":
                    self._serve_failures += 1
                await self._disconnect()
                if isinstance(exc, GuestChannelLost):
                    raise
                if isinstance(exc, TimeoutError):
                    raise GuestChannelLost(
                        "Sync helper control channel timed out"
                    ) from exc
                raise GuestChannelLost(
                    "Sync helper control channel failed"
                ) from exc

    async def upload(self, transfer_id: str, part: int, data: bytes) -> None:
        path = _part_path(transfer_id, part)
        if not 0 < len(data) <= SYNC_PART_BYTES:
            raise ValueError("Invalid sync transfer part size")
        async with self._lock:
            try:
                await self._require_termination()
                sandbox = await self._connection()
                home = await self._sync_home(sandbox)
                await sandbox.files.make_dir(
                    f"{home}/{SYNC_TRANSFERS}/{transfer_id}"
                )
                staged = f"{home}/{SYNC_TRANSFERS}/.stage/{uuid.uuid4()}"
                await self._publish_file(
                    sandbox.files, staged, f"{home}/{path}", data
                )
            except Exception:
                self._sandbox = None
                raise

    async def download(self, transfer_id: str, part: int) -> bytes:
        path = _part_path(transfer_id, part)
        async with self._lock:
            try:
                await self._require_termination()
                sandbox = await self._connection()
                home = await self._sync_home(sandbox)
                url = sandbox.download_url(f"{home}/{path}")
                async with (
                    httpx.AsyncClient(
                        http2=False, timeout=START_TIMEOUT_SECONDS
                    ) as client,
                    client.stream(
                        "GET", url, headers={"Accept-Encoding": "identity"}
                    ) as response,
                ):
                    if not response.is_success:
                        raise RuntimeError(
                            f"E2B part download returned HTTP {response.status_code}"
                        )
                    data = bytearray()
                    async for chunk in response.aiter_raw():
                        if len(data) + len(chunk) > SYNC_PART_BYTES:
                            raise ValueError("Invalid sync transfer part size")
                        data.extend(chunk)
                    return bytes(data)
            except Exception:
                self._sandbox = None
                raise

    async def pause(self) -> None:
        async with self._lock:
            await self._disconnect()
            await self._require_termination()
            try:
                async with asyncio.timeout(START_TIMEOUT_SECONDS):
                    await self._provider.pause(self._sandbox_id)
            except self._provider.sandbox_not_found:
                logger.debug(
                    "Sync sandbox %s is gone, nothing to pause",
                    self._sandbox_id,
                    exc_info=True,
                )
                self._retiring = None

    async def stop(self) -> None:
        async with self._lock:
            await self._disconnect()
            try:
                async with asyncio.timeout(START_TIMEOUT_SECONDS):
                    await self._provider.kill(self._sandbox_id)
            except self._provider.sandbox_not_found:
                logger.debug(
                    "Sync sandbox %s is gone, nothing to stop",
                    self._sandbox_id,
                    exc_info=True,
                )
            self._retiring = None

    async def _connection(self) -> _Sandbox:
        if self._sandbox is None:
            sandbox = await self._provider.connect(self._sandbox_id)
            if sandbox.sandbox_id != self._sandbox_id:
                raise RuntimeError("Connected to the wrong sync sandbox")
            self._sandbox = sandbox
        return self._sandbox

    async def _sync_home(self, sandbox: _Sandbox) -> str:
        if self._home is None:
            result = await sandbox.commands.run(
                "printf '%s' \"$HOME\"", request_timeout=START_TIMEOUT_SECONDS
            )
            home = result.stdout
            if (
                home is None
                or not home.startswith("/")
                or re.search(r"[\0\r\n]", home)
            ):
                raise RuntimeError("The sandbox user has no absolute HOME")
            self._home = f"{home.rstrip('/')}/{SYNC_HOME}"
        return self._home

    async def _open_channel(self, mode: _Mode) -> _ControlChannel:
        await self._require_termination()
        sandbox = await self._connection()
        home = await self._sync_home(sandbox)
        helper = f"{home}/{HELPER_NAME}"
        await self._install_helper(sandbox.files, helper)
        frames = _ControlFrames()
        command = f"exec python3 -I {single_quote(helper)} {mode}"
        process = await sandbox.commands.run(
            f"{command} --home {single_quote(home)}",
            background=True,
            stdin=True,
            timeout=0,
            request_timeout=START_TIMEOUT_SECONDS,
            retain_output=False,
            on_stdout=frames.feed,
        )
        watch = asyncio.create_task(self._watch_channel(process, frames))
        channel = _ControlChannel(sandbox.commands, process, frames, watch)
        self._channel = channel
        return channel

    async def _install_helper(self, files: _Files, helper: str) -> None:
        if await files.exists(helper):
            return
        staged = f"{helper}.{uuid.uuid4()}.tmp"
        await self._publish_file(files, staged, helper, HELPER_BYTES)

    async def _publish_file(
        self, files: _Files, staged: str, destination: str, data: bytes
    ) -> None:
        try:
            await files.write(staged, data)
            await files.rename(staged, destination)
        except (asyncio.CancelledError, Exception):
            try:
                async with asyncio.timeout(CLEANUP_TIMEOUT_SECONDS):
                    await files.remove(staged)
            except Exception:
                logger.debug(
                    "Sync staging file was not removed", exc_info=True
                )
            raise

    async def _watch_channel(
        self, process: _CommandProcess, frames: _ControlFrames
    ) -> bool:
        try:
            await process.wait()
        except (asyncio.CancelledError, Exception) as exc:
            error = GuestChannelLost("Sync helper control channel failed")
            error.__cause__ = exc
            frames.fail(error)
            return process.exit_code is not None
        else:
            frames.fail(GuestChannelLost("Sync helper control channel ended"))
            return True

    async def _disconnect(self) -> None:
        self._sandbox = None
        channel, self._channel = self._channel, None
        if channel is not None:
            channel.frames.fail(
                GuestChannelLost("Sync helper control channel closed")
            )
            self._retiring = channel
            if await self._clean_process(channel):
                self._retiring = None

    async def _close_stdin(self, channel: _ControlChannel) -> None:
        try:
            async with asyncio.timeout(CLEANUP_TIMEOUT_SECONDS):
                await channel.process.close_stdin(
                    request_timeout=CLEANUP_TIMEOUT_SECONDS
                )
        except Exception:
            logger.debug("Could not close sync helper stdin", exc_info=True)

    async def _require_termination(self) -> None:
        if self._retiring is not None:
            if not await self._has_exited(self._retiring):
                # Retry EOF if the previous teardown could not reach the process.
                await self._close_stdin(self._retiring)
                if not await self._has_exited(self._retiring):
                    raise GuestChannelLost(
                        "Sync helper termination is uncertain"
                    )
            self._retiring = None

    async def _has_exited(self, channel: _ControlChannel) -> bool:
        if channel.process.exit_code is not None or (
            channel.watch.done()
            and not channel.watch.cancelled()
            and channel.watch.result()
        ):
            return True
        try:
            async with asyncio.timeout(CLEANUP_TIMEOUT_SECONDS):
                commands = await channel.commands.list(
                    request_timeout=CLEANUP_TIMEOUT_SECONDS
                )
        except Exception:
            logger.debug("Could not verify sync helper exit", exc_info=True)
            return False
        return all(command.pid != channel.process.pid for command in commands)

    async def _wait_for_exit(
        self, channel: _ControlChannel, seconds: float
    ) -> bool:
        try:
            async with asyncio.timeout(seconds):
                if await asyncio.shield(channel.watch):
                    return True
                while not await self._has_exited(channel):
                    await asyncio.sleep(EXIT_POLL_SECONDS)
                return True
        except TimeoutError:
            return False

    async def _clean_process(self, channel: _ControlChannel) -> bool:
        exited = channel.process.exit_code is not None
        try:
            if not exited:
                await self._close_stdin(channel)
                exited = await self._wait_for_exit(channel, GRACE_SECONDS)
            if not exited:
                try:
                    async with asyncio.timeout(CLEANUP_TIMEOUT_SECONDS):
                        exited = not await channel.commands.kill(
                            channel.process.pid,
                            request_timeout=CLEANUP_TIMEOUT_SECONDS,
                        )
                except Exception:
                    logger.debug(
                        "Sync helper in %s was not killed",
                        self._sandbox_id,
                        exc_info=True,
                    )
                if not exited:
                    exited = await self._has_exited(channel)
            return exited
        finally:
            await self._disconnect_process(channel)

    async def _disconnect_process(self, channel: _ControlChannel) -> None:
        try:
            async with asyncio.timeout(CLEANUP_TIMEOUT_SECONDS):
                await channel.process.disconnect()
        except Exception:
            logger.debug(
                "Sync helper in %s was not disconnected",
                self._sandbox_id,
                exc_info=True,
            )
        finally:
            channel.watch.cancel()
