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
from __future__ import annotations

import asyncio
import concurrent.futures
import logging
import os
import re
import signal
import threading
from collections import deque
from collections.abc import Callable, Mapping
from dataclasses import dataclass
from typing import Any

from mirage.concurrency.limiter import owned_task, settle
from mirage.context.session_context import current_caller
from mirage.core.render.json import ecma_json_text
from mirage.io.errors import MemoryExhausted
from mirage.io.memory import memory_budget, memory_room
from mirage.io.types import materialize
from mirage.runtime.python.execution import main_filename
from mirage.runtime.python.monty.constants import (
    DEFAULT_PROG,
    LIMITS,
    POOL_WORKERS,
    REMOTE_REQUEST_TIMEOUT,
)
from mirage.runtime.python.monty.fs import MontyFs
from mirage.runtime.python.monty.loader import load_monty_module
from mirage.runtime.types import CodeControl, OutputFn, Program, RunResult
from mirage.types import JsonValue, PathSpec

logger = logging.getLogger(__name__)


class _SharedPool:
    """The one pool of monty workers every workspace in the process runs
    on, so an idle workspace holds no worker of its own.

    The first runtime that needs it opens it and the last to let go
    closes it. Its workers serve any event loop, so workspaces running on
    loops of their own share them; ``POOL_WORKERS`` run at once and a run
    past them waits. Each run still checks out with its own limits.
    Mirrors the TypeScript ``SharedPool``.
    """

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._users = 0
        self._opened: concurrent.futures.Future[Any] | None = None
        self._opener: asyncio.Task[None] | None = None

    async def acquire(self) -> Any:
        """The pool, opened by the first caller; every acquire is
        released once."""
        with self._lock:
            self._users += 1
            opened = self._opened
            opener = opened is None
            if opened is None:
                opened = self._opened = concurrent.futures.Future()
        if opener:
            self._opener = owned_task(self._open(opened))
        try:
            return await asyncio.shield(asyncio.wrap_future(opened))
        except BaseException:
            await self.release()
            raise

    async def _open(self, opened: concurrent.futures.Future[Any]) -> None:
        try:
            pool = load_monty_module().AsyncMonty(max_processes=POOL_WORKERS)
            await pool.__aenter__()
        except BaseException as exc:
            with self._lock:
                if self._opened is opened:
                    self._opened = None
            opened.set_exception(exc)
            if not isinstance(exc, Exception):
                raise
            return
        opened.set_result(pool)

    async def release(self) -> None:
        """Let go of the pool, closing it once no runtime holds it."""
        with self._lock:
            self._users -= 1
            opened = self._opened
            if self._users > 0 or opened is None:
                return
            self._opened = None
        try:
            pool = await asyncio.wrap_future(opened)
        except Exception as exc:
            logger.debug("monty pool being opened at close failed: %s", exc)
            return
        await pool.__aexit__(None, None, None)


_shared_pool = _SharedPool()

# Where a monty traceback places its error: the frame's line.
_ERROR_LINE = re.compile(r", line (\d+)")


@dataclass(frozen=True, slots=True)
class CompileError:
    """Why monty refuses a program, and the program's own line it names.

    Args:
        line (int | None): the program's line, None when monty names none.
        message (str): monty's message.
    """

    line: int | None
    message: str


async def compile_error(code: str) -> CompileError | None:
    """Why monty would refuse a program before running any of it, or
    None when it would run it: fed after a ``raise SystemExit``, the
    program is parsed and compiled whole on the shared pool, and the exit
    stops the feed before the program's first line. So a syntax error, or
    syntax monty does not support, is found, and nothing the program does
    at its top level happens. Mirrors the TypeScript ``compileError``.

    Args:
        code (str): the program.

    Raises:
        ImportError: the ``monty`` extra is not installed.
    """
    module = load_monty_module()
    pool = await _shared_pool.acquire()
    try:
        async with pool.checkout(limits=LIMITS) as session:
            try:
                await session.feed_run(f"raise SystemExit\n{code}")
            except (
                module.MontySyntaxError,
                module.MontyRuntimeError,
            ) as exc:
                if isinstance(exc.exception(), SystemExit):
                    return None
                # One line above the program's own: the exit's.
                found = _ERROR_LINE.search(exc.display(format="traceback"))
                return CompileError(
                    line=None if found is None else int(found.group(1)) - 1,
                    message=exc.display(format="msg"),
                )
        return None
    finally:
        await _shared_pool.release()


class MontyExecution:
    """Runs on pooled monty workers: the process's shared pool, or one of
    its own for a run nested in another, which must not queue behind its
    parent's worker. With a ``url`` the workers are a remote server's,
    on a pool of the execution's own, so no run goes out on another
    workspace's key.

    Args:
        max_memory (int | None): the heap one run may use, in bytes;
            None for no cap.
        shared (bool): run on the process's shared pool; a remote
            execution never does.
        url (str | None): the remote server; None for local workers.
        api_key (str | None): the remote server's bearer token.
    """

    name = "monty"

    def __init__(
        self,
        max_memory: int | None = None,
        shared: bool = False,
        url: str | None = None,
        api_key: str | None = None,
    ) -> None:
        self._limits: dict[str, int] = (
            LIMITS
            if max_memory is None
            else {**LIMITS, "max_memory": max_memory}
        )
        self._shared = shared and url is None
        self._url = url
        self._api_key = api_key
        self._pool: Any = None
        self._pool_task: asyncio.Task[Any] | None = None

    async def _ensure_pool(self) -> Any:
        """The execution's worker pool, taken on first use.

        A pool of its own spawns `min_processes` workers eagerly and
        reuses one across sequential checkouts; the shared pool is
        opened once for the whole process.

        Creation is cached as a task, not guarded by an `is None`
        check: two commands reaching a cold runtime together would both
        see no pool and both await `__aenter__`, and only the last
        assignment stays reachable, so `close()` could not stop the
        other pool's workers. Mirrors the TypeScript runtime's
        `poolPromise`.
        """
        if self._pool is not None:
            return self._pool
        if self._pool_task is None:
            self._pool_task = asyncio.ensure_future(self._open_pool())
        opening = self._pool_task
        try:
            pool = await asyncio.shield(opening)
        except asyncio.CancelledError:
            if opening.cancelled() and self._pool_task is opening:
                self._pool_task = None
            raise
        except BaseException:
            if self._pool_task is opening:
                self._pool_task = None
            raise
        if self._pool_task is opening:
            self._pool = pool
        return pool

    async def _open_pool(self) -> Any:
        if self._shared:
            return await _shared_pool.acquire()
        module = load_monty_module()
        pool = (
            module.AsyncMonty()
            if self._url is None
            else module.AsyncMontyRemote(
                self._url,
                request_timeout=REMOTE_REQUEST_TIMEOUT,
                metadata=self._metadata(),
            )
        )
        await pool.__aenter__()
        return pool

    def _metadata(self) -> Callable[[], dict[str, str]] | None:
        """The bearer header each remote session opens with, or None
        when the server takes no key."""
        key = self._api_key
        if key is None:
            return None
        return lambda: {"authorization": f"Bearer {key}"}

    async def run(
        self,
        program: Program,
        cwd: PathSpec | None,
        fs: MontyFs,
        output: OutputFn,
        errors: OutputFn,
        external_lookup: Mapping[str, Any] | None = None,
        *,
        stop_functions: Callable[[], None] | None = None,
        control: CodeControl | None = None,
    ) -> RunResult:
        """Run one program on a pooled worker.

        Args:
            program (Program): the source and argv to run.
            cwd (PathSpec | None): the directory a feed starts in.
            fs (MontyFs): the files the program reaches.
            output (OutputFn): receives stdout as it is printed.
            errors (OutputFn): the same for stderr, the traceback or
                crash note last.
            external_lookup (Mapping[str, Any] | None):
                the host functions the program may call and the values
                it may read, by name.
            control (CodeControl | None): the observer of a running program.
            stop_functions (Callable[[], None] | None): stop host calls when
                the guest ends, before waiting for its output to drain.
        """
        module = load_monty_module()
        prints = _Prints(output, errors)
        if control is not None:

            def notify(value: JsonValue) -> None:
                message = (
                    value if isinstance(value, str) else ecma_json_text(value)
                )
                if not message.strip():
                    raise TypeError("notify expects non-empty text")
                if control("notify", message):
                    prints("stdout", f"[Notification] {message}\n")

            external_lookup = {
                "notify": notify,
                **(external_lookup or {}),
                "yield_control": lambda: control("yield", str(prints.size)),
            }
        try:
            try:
                code, note = await self._feed(
                    program, cwd, fs, prints, external_lookup
                )
            except (
                module.MontyRefusedError,
                module.MontyConnectError,
                module.MontyDisconnectError,
                module.MontyShutdown,
            ) as exc:
                code = 1
                said = self._error_message(exc)
                note = f"{self.name}: remote server: {said}\n".encode()
            finally:
                if stop_functions is not None:
                    stop_functions()
            if prints.exhausted is None:
                await prints.end()
            else:
                # The run ends as a program out of memory does, whatever
                # stopping its worker made of the feed.
                await prints.stop()
                code = 1
                note = f"MemoryError: {prints.exhausted}\n".encode()
            # What the program still held open to write lands as its
            # exit would land it; a file that cannot is the run's error.
            # Shielded: a cancel here joins the same landing below.
            lost = await asyncio.shield(fs.finish())
            if lost:
                note += "".join(
                    f"{self.name}: {line}\n" for line in lost
                ).encode()
                code = code or 1
        except BaseException:
            await prints.stop()
            # What the program wrote still lands, as a killed process's
            # writes do; nobody else hears of one that cannot.
            for line in await settle(fs.finish()):
                logger.warning(
                    "%s: an interrupted run's file did not land: %s",
                    self.name,
                    line,
                )
            raise
        if note:
            await errors(note)
        return RunResult(exit_code=code)

    async def _feed(
        self,
        program: Program,
        cwd: PathSpec | None,
        fs: MontyFs,
        prints: _Prints,
        external_lookup: Mapping[str, Any] | None = None,
    ) -> tuple[int, bytes]:
        """Feed the program to a worker; its status and what to add to
        its stderr.

        Args:
            program (Program): the source and argv to run.
            cwd (PathSpec | None): the directory a feed starts in.
            fs (MontyFs): the files the program reaches.
            prints (_Prints): where its prints go.
            external_lookup (Mapping[str, Any] | None):
                the host functions the program may call and the values
                it may read, by name.
        """
        # Execution lives in a monty worker subprocess (0.0.19 moved it
        # out of process so an interpreter crash cannot take the host
        # with it). feed_run awaits off the event loop, so the loop
        # stays free; a dead or timed-out worker surfaces as
        # MontyCrashedError and the pool replaces it.
        module = load_monty_module()
        pool = await self._ensure_pool()
        # argv[0] is the program's own name when the caller has one (a
        # CLI install's head word), else the interpreter's placeholder.
        # `is None`, not falsy: "" is CPython's own argv[0] for a
        # program piped in with no operand, so an empty prog is an
        # answer rather than an absent one.
        prog = program.prog if program.prog is not None else DEFAULT_PROG
        argv = [prog, *program.args]
        # Monty has no `sys.stdin`, so piped bytes ride in as a global
        # the same way argv does: raw bytes, None when nothing was piped.
        stdin = (
            None if program.stdin is None else await materialize(program.stdin)
        )
        inputs = {"argv": argv, "stdin": stdin}
        start = cwd.virtual if cwd is not None else None
        # A script is Monty's own script_name, which it keeps the last
        # part of for `__file__`, under the directory a feed starts in.
        room = memory_room()
        own = self._limits.get("max_memory")
        checkout = pool.checkout(
            limits=(
                self._limits
                if room is None
                else {
                    **self._limits,
                    "max_memory": room if own is None else min(own, room),
                }
            ),
            assert_message_annotations=False,
            # A workspace's system_time and a session's TZ answer the
            # wall clocks (MontyFs).
            os_policy=(
                {"sleep_system_max": float("inf")}
                if not fs.answers_clock
                else {
                    "sleep_system_max": float("inf"),
                    "datetime": "call_host",
                }
            ),
            **(
                {"script_name": main_filename(program, cwd)}
                if program.script_path is not None
                else {}
            ),
        )
        try:
            async with checkout as session:
                # Read the pid before the turn starts: the getter reports
                # None while a turn is in flight, and cancelling the await
                # does NOT stop the worker (0.0.19 runs it in its own
                # process). Without the kill, a safeguard timeout would
                # report exit 124 and leave the worker spinning forever,
                # and pool teardown would block on it uninterruptibly.
                worker_pid = session.worker_pid
                let_go = hold_worker(worker_pid)

                def printed(stream: str, text: str) -> None:
                    # Monty goes on printing whatever its callback
                    # raises, so the write that passes the memory room
                    # stops the worker here.
                    try:
                        prints(stream, text)
                    except MemoryExhausted:
                        logger.debug(
                            "monty worker %s printed past the memory room",
                            worker_pid,
                        )
                        _kill_worker(worker_pid)

                try:
                    await session.feed_run(
                        program.code,
                        inputs=inputs,
                        print_callback=printed,
                        cwd=start,
                        os=fs,
                        external_lookup=(
                            dict(external_lookup) if external_lookup else None
                        ),
                    )
                except asyncio.CancelledError:
                    _kill_worker(worker_pid)
                    raise
                finally:
                    let_go()
        except module.MontySyntaxError as exc:
            return 1, (exc.display(format="traceback") + "\n").encode()
        except module.MontyRuntimeError as exc:
            if isinstance(exc.exception(), SystemExit):
                message = exc.display(format="msg")
                if message:
                    return 1, (message + "\n").encode()
                return 0, b""
            return 1, (exc.display(format="traceback") + "\n").encode()
        except module.MontyCrashedError as exc:
            reason = "timed out" if exc.timed_out else "crashed"
            return 1, f"{self.name}: worker {reason}\n".encode()
        return 0, b""

    def _error_message(self, exc: Exception) -> str:
        said = str(exc)
        if self._api_key:
            said = said.replace(self._api_key, "<redacted>")
        return re.sub(r"\r\n?|\n", " ", said)

    async def close(self) -> None:
        # A pool still being opened must be awaited before teardown, or
        # its workers outlive the runtime that asked for them. One that
        # fails to open has nothing to close; the command that asked
        # already reported it.
        if self._pool is None and self._pool_task is not None:
            try:
                self._pool = await self._pool_task
            except Exception as exc:
                logger.debug(
                    "monty pool being opened at close failed: %s",
                    self._error_message(exc),
                )
        self._pool_task = None
        if self._pool is not None:
            pool, self._pool = self._pool, None
            if self._shared:
                await _shared_pool.release()
            else:
                await pool.__aexit__(None, None, None)


def _kill_worker(pid: int | None) -> None:
    """Stop a monty worker whose turn was cancelled.

    Args:
        pid (int | None): the worker process id, None when the pool
            had not attached one yet.
    """
    if pid is None:
        return
    try:
        os.kill(pid, signal.SIGKILL)
    except ProcessLookupError:
        # Already gone: the turn finished between the cancel and here.
        logger.debug("monty worker %s already exited", pid)


def hold_worker(pid: int | None) -> Callable[[], None]:
    """Stop a monty worker for as long as a ``kill -STOP`` holds the
    process running it, which holds a program between its calls too.

    Args:
        pid (int | None): the worker process id, None when the pool
            had not attached one yet.

    Returns:
        Callable[[], None]: what lets the worker go.
    """

    def hold(held: bool) -> None:
        assert pid is not None
        try:
            os.kill(pid, signal.SIGSTOP if held else signal.SIGCONT)
        except ProcessLookupError:
            logger.debug("monty worker %s already exited", pid)

    process = current_caller().process
    if pid is None or process is None:
        return lambda: None
    return process.on_hold(hold)


class _Prints:
    """What a program prints, in the order it printed it: each write
    handed to its stream's sink as it comes.

    Monty calls back on the loop without waiting, so a write is queued
    and one task hands the queue on in order; the first write that fails
    drops the rest, and ``end`` reports it. A reader that falls behind
    holds nothing back, so what is queued counts against the memory room
    of the workspace the run began in, as any object a command builds
    does: the write that passes it raises and drops the rest. ``stop``
    cancels that task when the run is cancelled, so no write outlives
    the run, however many are queued.

    Args:
        output (OutputFn): where stdout goes.
        errors (OutputFn): where stderr goes.

    Attributes:
        exhausted (MemoryExhausted | None): what the write that passed
            the memory room raised, None while the queue has fitted.
    """

    def __init__(self, output: OutputFn, errors: OutputFn) -> None:
        self._sinks = {"stdout": output, "stderr": errors}
        self._queued: deque[tuple[OutputFn, bytes]] = deque()
        self._held = 0
        self.size = 0
        self._budget = memory_budget()
        self.exhausted: MemoryExhausted | None = None
        self._writing: asyncio.Task[None] | None = None
        self._stopped = False

    def __call__(self, stream: str, text: str) -> None:
        sink = self._sinks.get(stream)
        if sink is None:
            logger.debug("monty print to unknown stream %r dropped", stream)
            return
        if self._stopped:
            return
        data = text.encode()
        self._held += len(data)
        if self._budget is not None and self._held > self._budget.room():
            self.exhausted = MemoryExhausted()
            self._drop()
            raise self.exhausted
        self.size += len(data)
        self._queued.append((sink, data))
        if self._writing is None or self._writing.done():
            self._writing = asyncio.ensure_future(self._hand_on())

    async def _hand_on(self) -> None:
        try:
            while self._queued:
                sink, data = self._queued.popleft()
                await sink(data)
                self._held -= len(data)
        except BaseException:
            self._drop()
            raise

    def _drop(self) -> None:
        self._stopped = True
        self._queued.clear()

    async def end(self) -> None:
        """Wait until every write has been handed on."""
        if self._writing is not None:
            await self._writing

    async def stop(self) -> None:
        """Drop the writes still queued and cancel the one its sink
        holds, unless a cancel already reached it, then wait for it."""
        self._drop()
        if self._writing is None:
            return
        if not self._writing.cancelling():
            self._writing.cancel()
        await asyncio.gather(self._writing, return_exceptions=True)
