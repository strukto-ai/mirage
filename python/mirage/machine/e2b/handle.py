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
import time
import uuid
from collections.abc import Awaitable, Callable
from functools import cached_property
from math import ceil
from time import monotonic
from typing import Any, cast

import httpx

from mirage.context.session_context import current_caller
from mirage.io.stream import feed
from mirage.io.types import ByteSource
from mirage.machine.constants import (
    MACHINE_START_HOLD_SECONDS,
    MACHINE_START_POLL_SECONDS,
    PIPE_UNSENT_BYTES,
    PROCESS,
    decode_output,
    encode_output,
    is_run,
    not_running_hint,
    run_tag,
    stop_signal,
    wrap_line,
)
from mirage.machine.e2b.config import E2BConfig
from mirage.machine.e2b.constants import (
    BUSY_REFRESH_SECONDS,
    BUSY_TIMEOUT_SECONDS,
    CLOSED_INPUT,
    DEFAULT_TEMPLATE,
    IDLE_MARGIN_SECONDS,
    IDLE_TIMEOUT_SECONDS,
    MACHINE_KEY,
    PTY_MARK,
    PTY_RAW,
    SANDBOX_GONE,
    START_KEY,
    WORKSPACE_KEY,
)
from mirage.machine.e2b.sdk import E2bSdk
from mirage.machine.errors import ConnectionLostError
from mirage.machine.handle import MachineHandle
from mirage.machine.mixin import PipeTransportMixin
from mirage.machine.types import MachineOwner, MachinePipe, MachineStart
from mirage.runtime.types import OutputFn, RunAnswer, RunResult

logger = logging.getLogger(__name__)


def past_mark(data: bytes) -> int:
    """Where the PTY marker ends in ``data``, or -1 while it has not come.

    Args:
        data (bytes): the PTY's output so far.
    """
    at = data.find(PTY_MARK)
    return -1 if at < 0 else at + len(PTY_MARK)


class LineDecoder:
    """The bytes in output an ``encode_output`` command streams, decoded
    a whole line at a time as its text arrives."""

    def __init__(self) -> None:
        self._held = ""

    def feed(self, text: str) -> bytes:
        lines, _, self._held = (self._held + text).rpartition("\n")
        return decode_output(lines)

    def flush(self) -> bytes:
        held, self._held = self._held, ""
        return decode_output(held)


class PtyWriter:
    """A PTY's stdin as a pipe writer.

    Writes queue, and one task sends what has queued in one E2B call, in
    order: each call is a round trip, so a reply split into many writes
    would otherwise cost one trip per write. A send that fails hands its
    error to ``fail`` and sends nothing more. ``drain`` waits while more
    than PIPE_UNSENT_BYTES are queued or on their way.

    Args:
        send (Callable[[bytes], Awaitable[None]]): sends the PTY's program
            bytes.
        fail (Callable[[Exception], Awaitable[None]]): ends the pipe with
            the send's error.
    """

    def __init__(
        self,
        send: Callable[[bytes], Awaitable[None]],
        fail: Callable[[Exception], Awaitable[None]],
    ) -> None:
        self._stdin = send
        self._fail = fail
        self._queue: asyncio.Queue[bytes | None] = asyncio.Queue()
        self._unsent = 0
        self._sent = asyncio.Event()
        self._task = asyncio.create_task(self._send())

    def write(self, data: bytes) -> None:
        self._unsent += len(data)
        self._queue.put_nowait(bytes(data))

    async def drain(self) -> None:
        while self._unsent > PIPE_UNSENT_BYTES and not self._task.done():
            self._sent.clear()
            await self._sent.wait()

    def close(self) -> None:
        self._queue.put_nowait(None)

    async def _send(self) -> None:
        try:
            while (data := await self._queue.get()) is not None:
                chunks = [data]
                ended = False
                while not ended and not self._queue.empty():
                    more = self._queue.get_nowait()
                    if more is None:
                        ended = True
                    else:
                        chunks.append(more)
                batch = b"".join(chunks)
                try:
                    await self._stdin(batch)
                except Exception as exc:
                    await self._fail(exc)
                    return
                self._unsent -= len(batch)
                self._sent.set()
                if ended:
                    return
        finally:
            self._sent.set()


class E2BMachine(MachineHandle, PipeTransportMixin):
    """An E2B sandbox, reached through its SDK.

    Yours, by ``sandbox_id`` (`e2b sandbox spawn` or the SDK), or,
    without one, a sandbox Mirage starts from ``template`` at the first
    run that needs it and keeps in the workspace's memory: a later build
    connects to it again (resuming it when paused), and one that is gone
    is started anew. Mirage pauses a sandbox it started as the workspace
    closes and kills it as the workspace is deleted. While Mirage has work
    there (a program's run or one of its own lines) the sandbox's E2B
    timeout is ``BUSY_TIMEOUT_SECONDS``, pushed out every
    ``BUSY_REFRESH_SECONDS``; once the work ends it is ``idle_timeout``,
    after which E2B pauses the sandbox itself, and the next work resumes
    it. ``api_key`` falls back to E2B_API_KEY.
    E2B's exec reports stdout and stderr separately, stdout as it arrives
    when streamed, each base64-encoded in the sandbox since the exec
    decodes output as text (``encode_output``: the sandbox needs dd and
    base64). Piped bytes use native stdin, chunk by chunk, followed by an
    explicit EOF;
    no input closes stdin when the command starts. The SDK's own
    command timeout is off: a command runs until mirage's limits stop
    it. A ``mount_type`` serves the workspace over a PTY, since E2B's
    exec decodes output as text.

    A sandbox you brought is yours: Mirage never kills it, and pauses it
    only when the workspace pauses and its config says ``on_pause:
    pause`` or the call names it. Once
    the SDK says it is gone, connecting fails with how to replace it, and a line
    it cut short loses its connection (129) with the same advice; the
    next line connects again.

    Args:
        name (str): the machine's name, its key under ``machines:``.
        config (E2BConfig | dict[str, Any] | None): how to reach the sandbox.
    """

    provider = "e2b"
    pauses = True
    starts_on_connect = True
    config_cls = E2BConfig
    config: E2BConfig

    @cached_property
    def _sdk(self) -> E2bSdk:
        return cast(E2bSdk, self._load_sdk("e2b", E2bSdk))

    _sandbox: Any = None

    def __init__(
        self, name: str, config: E2BConfig | dict[str, Any] | None = None
    ) -> None:
        super().__init__(name, config)
        # The sandbox this handle reaches: the config's, or the one Mirage
        # started; None before that.
        self._sandbox_id: str | None = self.config.sandbox_id
        # When Mirage's last work here ended, monotonic; None while it has
        # work or had none.
        self._idle_at: float | None = None
        # Whether the sandbox paused itself since its last work and is being
        # reached again: the pipes it held are joined again once it answers.
        self._resuming = False
        # Whether work came while the idle timeout ran, its busy timeout not
        # landed yet: the sandbox may have paused first.
        self._landing = False
        # What joins each open pipe again after a pause: its program, frozen
        # with the sandbox's memory, still runs.
        self._pipes: set[Callable[[], Awaitable[None]]] = set()
        # Pushes the busy timeout out again while Mirage's work here lasts.
        self._refresher: asyncio.Task[None] | None = None
        # The timeout, in seconds, still to send E2B, and the sending under
        # way.
        self._wanted: float | None = None
        self._pushing: asyncio.Task[None] | None = None
        # Whether the last timeout sent failed to arrive.
        self._missed = False
        # Whether the sandbox Mirage started here is one the workspace
        # failed to remember and that could not be killed either: the next
        # connect saves it.
        self._unsaved = False
        # Whether work that came out of idle found its busy timeout missed:
        # the sandbox may have paused first, so the next connect reaches it
        # anew.
        self._asleep = False

    @property
    def instance(self) -> str:
        """The sandbox's id at E2B; its name before Mirage starts one."""
        return self._sandbox_id if self._sandbox_id is not None else self.name

    def _api_params(self) -> dict[str, Any]:
        api_key = self.config.api_key
        return {"api_key": api_key} if api_key is not None else {}

    async def connect(self) -> None:
        """Connect to the config's sandbox, or to the one Mirage started
        for this workspace (resuming it when paused), or start one: from
        ``template``, set to pause itself on its timeout and stay paused
        until a connect resumes it (a call that reaches it paused, such as
        the SDK's own health check, leaves it paused), and remembered. A
        connect comes with work, so a started one's timeout is
        ``BUSY_TIMEOUT_SECONDS``. A started one that is
        gone is forgotten and started anew; the config's fails with how to
        replace it."""
        sandbox = self._sdk.AsyncSandbox
        if self.config.sandbox_id is None and self._sandbox_id is None:
            if self._memory is not None:
                self._sandbox_id = await self._recalled()
            self._started_here = self._sandbox_id is not None
        if self._sandbox_id is not None:
            params = self._api_params()
            if self._started_here:
                params["timeout"] = BUSY_TIMEOUT_SECONDS
            try:
                self._sandbox = await sandbox.connect(
                    self._sandbox_id, **params
                )
                if self._unsaved and self._memory is not None:
                    await self._memory.remember(self.name, self._sandbox_id)
                self._unsaved = False
                self._reached = True
                await self._rejoin()
                return
            except Exception as exc:
                if (hint := self._gone(exc)) is None:
                    raise
                if not self._started_here:
                    raise RuntimeError(hint) from exc
                if self._memory is not None:
                    await self._memory.forget(self.name)
                self._sandbox_id = None
                self._pipes_lost()
        start = await self._begin_start()
        if start is None:
            await self.connect()
            return
        try:
            # The start's tag is its idempotency key too, so a create the
            # SDK or ``_sent`` sends again lands on the sandbox the first
            # made, if it made one.
            self._sandbox = await self._sent(
                lambda: sandbox.create(
                    self.config.template or DEFAULT_TEMPLATE,
                    timeout=BUSY_TIMEOUT_SECONDS,
                    lifecycle={"on_timeout": "pause", "auto_resume": False},
                    metadata=self._metadata(start),
                    idempotency_key=start.tag,
                    **self._api_params(),
                )
            )
        except BaseException as exc:
            await self._settle_start(start, self._made_nothing(exc))
            raise
        self._sandbox_id = self._sandbox.sandbox_id
        self._started_here = True
        if self._memory is not None:
            try:
                await self._memory.remember(self.name, self._sandbox_id)
            except Exception:
                await self._settle_start(start, await self._drop_unkept())
                raise
        self._reached = True

    async def _settle_start(
        self, start: MachineStart, made_nothing: bool
    ) -> None:
        """Settle a start whose attempt failed: drop it when it surely
        made no sandbox; else keep its tag for a later build to find the
        sandbox by, owned by no process, so the next build waits out
        ``MACHINE_START_HOLD_SECONDS`` rather than this process. A record
        that cannot be written is logged; the start's own failure is what
        propagates.

        Args:
            start (MachineStart): the start that failed.
            made_nothing (bool): whether it surely made no sandbox.
        """
        memory = self._memory
        if memory is None:
            return
        try:
            if made_nothing:
                await memory.end_start(self.name, start.tag)
            else:
                await memory.release_start(self.name, start.tag)
        except Exception:
            logger.debug(
                "%s: start %s not settled",
                self.machine,
                start.tag,
                exc_info=True,
            )

    async def _recalled(self) -> str | None:
        """The sandbox Mirage started for this machine: the one the
        workspace keeps, else the one a start under way made, found by
        its tag and kept. A start another build has under way is waited
        out while its owner runs or, when that cannot be told (an owner
        on another host, or a start its attempt released), for
        ``MACHINE_START_HOLD_SECONDS`` from when it was kept; one whose
        owner went without making a sandbox is dropped, and this build
        starts its own.

        Raises:
            RuntimeError: a start whose owner still runs has not finished
                within ``MACHINE_START_HOLD_SECONDS``.
        """
        memory = self._memory
        if memory is None:
            return None
        while True:
            # The start first: the write that keeps a start's sandbox drops
            # the start with it, so a start gone by now left its sandbox
            # for the read after.
            start = await memory.start_of(self.name)
            instance = await memory.recall(self.name)
            if start is None:
                return instance
            found = await self._found(start.tag)
            if found is not None:
                # Kept only while its start is still the one under way; a
                # start ended since leaves the record to the next look.
                if await memory.adopt(self.name, start.tag, found):
                    return found
                continue
            runs = await memory.owner_runs(start.owner)
            waited = time.time() - start.at
            if runs is False or (
                runs is None and waited >= MACHINE_START_HOLD_SECONDS
            ):
                await memory.end_start(self.name, start.tag)
                return instance
            if waited >= MACHINE_START_HOLD_SECONDS:
                raise RuntimeError(
                    f"{self.machine}: another build has been starting its "
                    f"sandbox for {int(waited)} s and has not finished"
                )
            await asyncio.sleep(MACHINE_START_POLL_SECONDS)

    async def _begin_start(self) -> MachineStart | None:
        """Keep a start of this machine before E2B is asked for a sandbox,
        so a build after a lost answer or a crash finds the sandbox by its
        tag instead of starting another. None when another build's start
        is kept first, which this build's next connect waits out, or its
        sandbox already is, which that connect reaches; a handle with no
        workspace memory keeps nothing and starts at once."""
        tag = uuid.uuid4().hex
        if self._memory is None:
            return MachineStart(tag, MachineOwner("", 0, 0.0), time.time())
        start = MachineStart(tag, await self._memory.owner(), time.time())
        held = await self._memory.begin_start(self.name, start)
        return start if held is not None and held.tag == tag else None

    def _metadata(self, start: MachineStart) -> dict[str, str]:
        """What a sandbox this handle starts carries: the machine's name,
        the workspace's id and the start's tag (``START_KEY``).

        Args:
            start (MachineStart): the start making the sandbox.
        """
        metadata = {MACHINE_KEY: self.name, START_KEY: start.tag}
        if self._memory is not None:
            metadata[WORKSPACE_KEY] = self._memory.workspace_id
        return metadata

    async def _found(self, tag: str) -> str | None:
        """The sandbox the start tagged ``tag`` made, running or paused;
        None when E2B lists none.

        Args:
            tag (str): the start's tag.
        """
        sdk = self._sdk
        query = sdk.SandboxQuery(
            metadata={START_KEY: tag},
            state=[sdk.SandboxState.RUNNING, sdk.SandboxState.PAUSED],
        )
        listing = sdk.AsyncSandbox.list(query=query, **self._api_params())
        found = await listing.next_items()
        return found[0].sandbox_id if found else None

    async def _sent[T](self, ask: Callable[[], Awaitable[T]]) -> T:
        """Ask E2B, and ask once more when the first request never reached
        it: a start, kill or pause never sent did nothing, so sending it
        again is safe. One whose answer was lost on its way may have
        happened, so it is not sent again; its error propagates.

        Args:
            ask (Callable[[], Awaitable[T]]): sends the request.
        """
        try:
            return await ask()
        except httpx.ConnectError:
            logger.debug(
                "%s: E2B not reached, asking once more",
                self.machine,
                exc_info=True,
            )
        return await ask()

    def _made_nothing(self, exc: BaseException) -> bool:
        """Whether a failed start is sure to have made no sandbox: E2B
        answered it with a refusal (a 4xx, or busy), or the request never
        reached E2B. A start whose answer was lost on its way, or that a
        gateway answered with a 5xx, may have made one, so its start stays
        kept for the next build to find.

        Args:
            exc (BaseException): what the start raised.
        """
        sdk = self._sdk
        if isinstance(exc, sdk.TimeoutException):
            return False
        if isinstance(
            exc,
            (
                sdk.AuthenticationException,
                sdk.RateLimitException,
                sdk.ServiceBusyException,
                httpx.ConnectError,
            ),
        ):
            return True
        status = getattr(exc, "status_code", None)
        return isinstance(status, int) and 400 <= status < 500

    async def _drop_unkept(self) -> bool:
        """Kill a sandbox just started that the workspace could not keep:
        no later build would reach it, so it would outlive the workspace
        unseen. The next connect starts another. One the kill misses stays
        this handle's, so the next connect reaches it and saves it, and a
        delete removes it. Whether it is gone."""
        sandbox_id = self._sandbox_id
        self._sandbox = None
        if sandbox_id is None:
            return True
        try:
            await self._sent(
                lambda: self._sdk.AsyncSandbox.kill(
                    sandbox_id, **self._api_params()
                )
            )
        except Exception:
            self._unsaved = True
            logger.debug(
                "%s: unkept sandbox %s not killed",
                self.machine,
                sandbox_id,
                exc_info=True,
            )
            return False
        self._sandbox_id = None
        self._started_here = False
        return True

    async def _became_busy(self) -> None:
        """Keep a sandbox Mirage manages up while Mirage has work there:
        its E2B timeout goes to ``BUSY_TIMEOUT_SECONDS``, pushed out again
        every ``BUSY_REFRESH_SECONDS``. One whose idle timeout has passed
        has paused, and gets its timeout as the work's connect resumes it
        (``_stale``). Work that comes while the idle timeout runs waits for
        the busy one to land, or the sandbox could pause under it; when it
        misses, the sandbox may have paused first, and the work's connect
        reaches it anew."""
        if self.config.sandbox_id is not None:
            return
        if not self._lapsed():
            waking = self._idle_at is not None
            self._idle_at = None
            self._push(BUSY_TIMEOUT_SECONDS)
            if waking and self._pushing is not None:
                self._landing = True
                try:
                    await asyncio.shield(self._pushing)
                finally:
                    self._landing = False
                if self._missed:
                    self._asleep = True
        if self._refresher is None:
            self._refresher = asyncio.get_running_loop().create_task(
                self._refresh()
            )

    def _became_idle(self) -> None:
        """Let a sandbox Mirage manages pause itself ``idle_timeout``
        after its work ends."""
        if self.config.sandbox_id is not None:
            return
        self._idle_at = monotonic()
        self._stop_refresher()
        self._push(self._idle_seconds())

    def _stale(self) -> bool:
        """A sandbox Mirage manages whose idle timeout has passed has
        paused: the next connect resumes it and reads its mounts anew."""
        if self.config.sandbox_id is not None or (
            not self._asleep and not self._lapsed()
        ):
            return False
        self._asleep = False
        self._idle_at = None
        return True

    def _slept(self) -> None:
        """The sandbox paused itself: its memory, with each pipe's program,
        is kept, so the pipes are joined again once it answers rather than
        served anew."""
        self._connected = False
        self._resuming = True

    def _sleeps(self, exc: BaseException) -> bool:
        """Whether the sandbox is paused, or may be, for no work of
        Mirage's.

        Args:
            exc (BaseException): what an SDK call raised.
        """
        return isinstance(exc, self._sdk.SandboxNotRunningException) and (
            self._idle_at is not None
            or self._landing
            or self._asleep
            or self._resuming
        )

    async def _rejoin(self) -> None:
        """Join each pipe a pause left once the sandbox runs again; a pipe
        whose program is gone has the next line serve the mounts again."""
        if not self._resuming:
            return
        joined = await asyncio.gather(
            *(join() for join in tuple(self._pipes)), return_exceptions=True
        )
        self._resuming = False
        failures = [exc for exc in joined if isinstance(exc, Exception)]
        for exc in failures:
            logger.debug("%s: pipe not joined again: %s", self.machine, exc)
        if failures:
            self._pipes_lost()

    def _lapsed(self) -> bool:
        """Whether the idle timeout has passed since Mirage's last work
        ended."""
        return (
            self._idle_at is not None
            and monotonic() - self._idle_at
            >= self._idle_seconds() - IDLE_MARGIN_SECONDS
        )

    def _idle_seconds(self) -> float:
        """Seconds the sandbox stays up once Mirage's work there ends."""
        idle = self.config.idle_timeout
        return idle if idle is not None else IDLE_TIMEOUT_SECONDS

    async def _refresh(self) -> None:
        """Push the busy timeout out every ``BUSY_REFRESH_SECONDS`` until
        the work ends."""
        while True:
            await asyncio.sleep(BUSY_REFRESH_SECONDS)
            self._push(BUSY_TIMEOUT_SECONDS)

    def _stop_refresher(self) -> None:
        if self._refresher is None:
            return
        self._refresher.cancel()
        self._refresher = None

    def _push(self, seconds: float) -> None:
        """Set a started sandbox's E2B timeout to ``seconds`` from now,
        without holding the work up. The timeouts go out one at a time,
        the newest asked replacing any not yet sent; a sandbox not started
        yet gets its timeout as it starts, and one that fails to arrive
        leaves the sandbox on the timeout it had (``_missed``).

        Args:
            seconds (float): the timeout from now.
        """
        if self._sandbox_id is None or not self._started_here:
            return
        self._wanted = seconds
        if self._pushing is None:
            self._pushing = asyncio.get_running_loop().create_task(
                self._send_timeouts()
            )

    async def _send_timeouts(self) -> None:
        try:
            while self._wanted is not None:
                seconds, self._wanted = self._wanted, None
                sandbox_id = self._sandbox_id
                if sandbox_id is None or not self._started_here:
                    continue
                try:
                    await self._sdk.AsyncSandbox.set_timeout(
                        sandbox_id, ceil(seconds), **self._api_params()
                    )
                    self._missed = False
                except Exception:
                    self._missed = True
                    logger.debug(
                        "%s: timeout not set", self.machine, exc_info=True
                    )
        finally:
            self._pushing = None

    async def destroy(self) -> None:
        """Kill the sandbox Mirage started for this workspace, as the
        workspace is deleted, and forget it; one the config names stays,
        with the mounts the workspace left there released. Reaches the one
        the workspace remembers when this build never connected, or the one
        a start under way made, found by its tag."""
        if self.config.sandbox_id is not None:
            await self._release_mounts()
            return
        self._stop_refresher()
        sandbox_id = self._sandbox_id
        if sandbox_id is None and self._memory is not None:
            sandbox_id = await self._memory.recall(self.name)
            start = await self._memory.start_of(self.name)
            if sandbox_id is None and start is not None:
                sandbox_id = await self._found(start.tag)
        if sandbox_id is not None:
            await self._sent(
                lambda: self._sdk.AsyncSandbox.kill(
                    sandbox_id, **self._api_params()
                )
            )
        if self._memory is not None:
            await self._memory.forget(self.name)
        self._sandbox_id = None
        self._started_here = False

    def config_asks_to_pause(self) -> bool:
        """Whether the config says ``on_pause: pause``."""
        return self.config.on_pause == "pause"

    async def _pause_machine(self) -> None:
        """Pause the sandbox, keeping its disk and memory; the next connect
        resumes it. A sandbox already gone has nothing to pause."""
        self._stop_refresher()
        if self._sandbox_id is None:
            return
        try:
            sandbox_id = self._sandbox_id
            await self._sent(
                lambda: self._sdk.AsyncSandbox.pause(
                    sandbox_id, **self._api_params()
                )
            )
        except self._sdk.SandboxNotFoundException:
            logger.debug(
                "%s: sandbox already gone, nothing to pause",
                self.machine,
                exc_info=True,
            )

    def _gone(self, exc: BaseException) -> str | None:
        """How to replace the sandbox when ``exc`` says it is gone, else
        None.

        Args:
            exc (BaseException): what an SDK call raised.
        """
        if isinstance(exc, self._sdk.SandboxNotFoundException):
            state = "deleted"
        elif isinstance(exc, self._sdk.SandboxNotRunningException):
            state = "ended"
        else:
            return None
        return not_running_hint("sandbox", self.instance, state, SANDBOX_GONE)

    def _lost(self, exc: BaseException) -> ConnectionLostError | None:
        """The lost connection ``exc`` is when it says the sandbox is
        gone, which also lets the next line connect again; None otherwise.

        Args:
            exc (BaseException): what an SDK call raised.
        """
        if (hint := self._gone(exc)) is None:
            return None
        self._disconnected()
        return ConnectionLostError(hint)

    async def _exec_argv(
        self,
        argv: tuple[str, ...],
        stdin: ByteSource | None,
        env: dict[str, str],
        cwd: str,
        output: OutputFn,
        errors: OutputFn,
    ) -> RunResult:
        out, err = LineDecoder(), LineDecoder()

        async def emit(text: str) -> None:
            if data := out.feed(text):
                await output(data)

        async def emit_errors(text: str) -> None:
            if data := err.feed(text):
                await errors(data)

        try:
            handle = await self._sandbox.commands.run(
                encode_output(wrap_line(argv, env, cwd)),
                background=True,
                stdin=stdin is not None,
                on_stdout=emit,
                on_stderr=emit_errors,
                timeout=0,
            )
        except Exception as exc:
            if (lost := self._lost(exc)) is None:
                raise
            await errors(f"e2b: {lost}\n".encode())
            raise lost from exc
        exited = asyncio.Event()

        async def write(chunk: bytes) -> None:
            if chunk:
                await handle.send_stdin(chunk)

        async def end() -> None:
            if stdin is not None:
                await handle.close_stdin()

        # The command may exit before the input RPC arrives, or close its
        # input while it runs (head): its real exit status decides.
        feeding = asyncio.create_task(
            feed(
                stdin,
                write,
                end,
                exited.is_set,
                lambda exc: (
                    self._gone(exc) is None
                    and (
                        isinstance(exc, self._sdk.NotFoundException)
                        or (
                            isinstance(exc, self._sdk.SandboxException)
                            and any(
                                message in str(exc) for message in CLOSED_INPUT
                            )
                        )
                    )
                ),
            )
        )

        async def wait_exit() -> Any:
            # The command may end without reading all its input (head), so
            # its exit, not the end of the input, ends the line.
            try:
                result = await handle.wait()
            except self._sdk.CommandExitException as exc:
                result = exc
            exited.set()
            if not feeding.done():
                feeding.cancel()
            return result

        exiting = asyncio.create_task(wait_exit())
        try:
            await asyncio.gather(feeding, exiting)
            result = exiting.result()
        except BaseException as exc:
            if (lost := self._lost(exc)) is not None:
                await errors(f"e2b: {lost}\n".encode())
                raise lost from exc
            # A tagged command a kill stopped with a gentler signal is left
            # to the caller's stop, which sends it that signal first.
            try:
                if (
                    not (PROCESS in env or is_run(argv))
                    or stop_signal(current_caller().process) is None
                ):
                    await handle.kill()
            except Exception:
                logger.warning("Failed to stop the E2B command", exc_info=True)
            # The kill stops only the encoding shell; the caller stops a cancel.
            tag = run_tag(argv) if is_run(argv) else env.get(PROCESS)
            if tag is not None and not isinstance(exc, asyncio.CancelledError):
                await self.stop(tag, 15)
            raise
        finally:
            for task in (feeding, exiting):
                if not task.done():
                    task.cancel()
            await asyncio.gather(feeding, exiting, return_exceptions=True)
            await handle.disconnect()
        if data := out.flush():
            await output(data)
        if data := err.flush():
            await errors(data)
        return RunResult(exit_code=int(result.exit_code))

    async def exec_line(
        self,
        line: str,
        stdin: ByteSource | None,
        env: dict[str, str],
        cwd: str,
        *,
        bounded: bool = False,
    ) -> RunAnswer:
        """Execute one shell line, under a ``PROCESS`` tag of its own
        when the caller gave none: a cancel kills only the encoding shell,
        so a cancelled line is stopped by that tag.

        Args:
            line (str): the raw shell line.
            stdin (ByteSource | None): bytes piped into the line.
            env (dict[str, str]): the merged environment.
            cwd (str): the working directory, passed through verbatim.
            bounded (bool): hold what it keeps to the workspace's memory
                room, for a line that reads a file's content.
        """
        if PROCESS in env:
            return await super().exec_line(
                line, stdin, env, cwd, bounded=bounded
            )
        tag = uuid.uuid4().hex
        try:
            return await super().exec_line(
                line, stdin, {**env, PROCESS: tag}, cwd, bounded=bounded
            )
        except asyncio.CancelledError:
            await asyncio.shield(self.stop(tag, 15))
            raise

    async def open_pipe(self, command: str) -> MachinePipe:
        reader = asyncio.StreamReader()
        head = bytearray()
        started = False
        # Whether the reader has ended: the PTY ended or a stop closed it.
        closed = False

        def on_data(data: bytes) -> None:
            nonlocal started
            if closed:
                return
            if started:
                reader.feed_data(data)
                return
            head.extend(data)
            past = past_mark(bytes(head))
            if past >= 0:
                started = True
                rest = bytes(head[past:])
                if rest:
                    reader.feed_data(rest)

        try:
            handle = await self._sandbox.pty.create(
                self._sdk.PtySize(rows=24, cols=80), on_data=on_data, timeout=0
            )
        except Exception as exc:
            if (lost := self._lost(exc)) is None:
                raise
            raise lost from exc
        # Which connection to the program is the current one, and whether its
        # writes may go: they wait while the sandbox sleeps.
        turn = 0
        awake = asyncio.Event()
        awake.set()

        async def fail(exc: Exception) -> None:
            reader.set_exception(exc)
            try:
                await stop()
            except Exception:
                logger.debug(
                    "e2b: stopping the PTY for %r failed",
                    command,
                    exc_info=True,
                )

        async def send(data: bytes) -> None:
            while not closed:
                await awake.wait()
                if closed:
                    return
                mine = turn
                try:
                    await self._sandbox.pty.send_stdin(handle.pid, data)
                    return
                except Exception as exc:
                    # Only an input the sandbox refused is sent again: one
                    # whose connection dropped, the error's cause, may have
                    # landed.
                    refused = exc.__cause__ is None and isinstance(
                        exc, self._sdk.SandboxNotRunningException
                    )
                    if refused and mine != turn:
                        continue
                    if not refused or not self._sleeps(exc):
                        raise
                    awake.clear()

        writer = PtyWriter(send, fail)

        def close() -> None:
            nonlocal closed
            if closed:
                return
            closed = True
            self._pipes.discard(join)
            awake.set()
            reader.feed_eof()
            writer.close()

        async def follow(current: Any, mine: int) -> None:
            try:
                await current.wait()
            except asyncio.CancelledError:
                if mine == turn:
                    raise
                return
            except Exception as exc:
                if mine != turn:
                    return
                if not closed and self._sleeps(exc):
                    awake.clear()
                    return
                logger.debug("e2b: the PTY for %r ended: %s", command, exc)
            if mine == turn:
                close()

        waiter = asyncio.create_task(follow(handle, turn))

        async def join() -> None:
            # The program ran on through the pause, or it did not and this
            # fails.
            nonlocal handle, turn, waiter
            if closed:
                return
            turn += 1
            try:
                await handle.disconnect()
                handle = await self._sandbox.pty.connect(
                    handle.pid, on_data=on_data, timeout=0
                )
            except BaseException:
                close()
                raise
            waiter = asyncio.create_task(follow(handle, turn))
            awake.set()
            if closed:
                # Stopped meanwhile, when ``stop`` could not reach it.
                await self._sandbox.pty.kill(handle.pid)

        self._pipes.add(join)

        async def stop() -> None:
            # The reader closes first, so the server ends even when a PTY
            # whose connection went answers neither the kill nor its wait. A
            # PTY of a sandbox that sleeps goes with its next mount.
            sleeping = not awake.is_set()
            close()
            if not waiter.done() and not sleeping:
                await self._sandbox.pty.kill(handle.pid)
            await waiter

        try:
            await self._sandbox.pty.send_stdin(
                handle.pid, f"{PTY_RAW}{command}\n".encode()
            )
        except BaseException as exc:
            try:
                await stop()
            except Exception:
                logger.debug(
                    "e2b: stopping the PTY for %r failed",
                    command,
                    exc_info=True,
                )
            if (lost := self._lost(exc)) is not None:
                raise lost from exc
            raise
        return MachinePipe(reader, writer, stop)
