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
import concurrent.futures
import hashlib
import logging
import os
import tempfile
import threading
from collections.abc import Callable, Coroutine
from pathlib import Path
from typing import Any

from mirage.concurrency.limiter import settle
from mirage.io.async_line_iterator import AsyncLineIterator
from mirage.io.types import ByteSource
from mirage.runtime.types import OutputFn
from mirage.runtime.wasm.files import WasiFiles
from mirage.runtime.wasm.fs import WasiFs, install_wasi_fs
from mirage.runtime.wasm.loader import engine_config, wasmtime
from mirage.shell.bytes import lossy_text
from mirage.shell.constants import INTERRUPTED_STATUS

logger = logging.getLogger(__name__)

# Answers one line a guest wrote to its host descriptor (``HOST_FD``), the
# guest waiting on its thread for the answer.
HostAnswer = Callable[[bytes], Coroutine[Any, Any, bytes]]


def epoch_engine() -> "wasmtime.Engine":
    """Build an engine with epoch interruption so runs can be trapped."""
    config = engine_config()
    config.epoch_interruption = True
    return wasmtime.Engine(config)


async def _join_cancelled(task: asyncio.Task[Any]) -> None:
    """Join owned work while preserving the caller's original cancellation."""
    try:
        await settle(task)
    except Exception:
        logger.debug("WASM cleanup failed", exc_info=True)


async def _written(
    sink: OutputFn, chunk: bytes, writes: set[asyncio.Task[Any]]
) -> None:
    """Hand one guest write to its sink, on the loop, held in ``writes``
    until it ends so a cancelled run can wait for it.

    Args:
        sink (OutputFn): where the stream goes.
        chunk (bytes): what the guest wrote.
        writes (set[asyncio.Task[Any]]): the run's writes on the loop.
    """
    task = asyncio.current_task()
    assert task is not None
    writes.add(task)
    try:
        await sink(chunk)
    finally:
        writes.discard(task)


class WasmExecution:
    """Compile-once, run-many WASI module under wasmtime, in-process.

    Shared machinery for the WASI-based runtimes (`wasi` CPython,
    `quickjs` JavaScript): compile the module once and cache the
    compilation on disk next to the `.wasm`, then run each request on a
    worker thread with its own epoch-interruption engine so a cancelled
    run traps the module and reclaims the thread. Per-run engines keep an
    epoch bump from reaching concurrent runs.

    Filesystem imports are intercepted: every fd_*/path_* call the guest
    makes lands in WasiFs host functions backed by the caller's
    WasiFiles, so the run sees exactly what those serve (interpreter
    build read-only, workspace mounts through dispatch): no host
    filesystem, no network, only the passed environment.

    Args:
        wasm_path (Path): the `.wasm` module to run.
        trap_prefix (str): command name prefixing a wasm-trap stderr line.
        max_memory (int | None): the linear memory one run may grow to,
            in bytes; None for no cap.
    """

    def __init__(
        self,
        wasm_path: Path,
        trap_prefix: str,
        max_memory: int | None = None,
    ) -> None:
        self._wasm = Path(wasm_path)
        self._cache = self._wasm.with_suffix(".cwasm")
        self._trap_prefix = trap_prefix
        self._max_memory = max_memory
        self._compile_lock = threading.Lock()
        self._serialized: bytes | None = None
        self._idle: list[tuple[Any, Any]] = []
        self._closed = False

    def _ensure_serialized(self) -> bytes:
        """Compile the module once, caching the compilation on disk.

        The precompiled artifact (`<name>.cwasm` next to the `.wasm`)
        deserializes in milliseconds versus a fresh compile. Epoch
        checks are compiled in, so a cache produced with different
        engine settings fails deserialization and is recompiled; an
        unwritable directory just skips the disk cache.

        Deserializing trusts the bytes, so a cache is used only when it
        is whole: the SHA-256 of the compiled bytes follows them, and a
        cache read back whose digest does not match (torn by a crash or
        a power cut) is compiled again. A new cache is written to a
        temp file beside it, synced and renamed into place, so a process
        reading it meanwhile meets the old one or the new one.
        """
        with self._compile_lock:
            if self._closed:
                raise RuntimeError("WASM execution is closed")
            if self._serialized is not None:
                return self._serialized
            with epoch_engine() as engine:
                if (
                    self._cache.is_file()
                    and self._cache.stat().st_mtime
                    >= self._wasm.stat().st_mtime
                ):
                    try:
                        cached = self._cache.read_bytes()
                        body = cached[: -hashlib.sha256().digest_size]
                        if (
                            hashlib.sha256(body).digest()
                            != cached[len(body) :]
                        ):
                            raise ValueError("digest does not match")
                        with wasmtime.Module.deserialize(engine, body):
                            pass
                        self._serialized = body
                        return body
                    except (
                        OSError,
                        ValueError,
                        wasmtime.WasmtimeError,
                    ) as exc:
                        logger.debug(
                            "unusable %s cache, recompiling: %s",
                            self._cache.name,
                            exc,
                        )
                with wasmtime.Module.from_file(
                    engine, str(self._wasm)
                ) as module:
                    serialized = bytes(module.serialize())
                self._serialized = serialized
                staged: str | None = None
                try:
                    fd, staged = tempfile.mkstemp(
                        dir=self._cache.parent, prefix=f".{self._cache.name}."
                    )
                    with os.fdopen(fd, "wb") as f:
                        f.write(serialized)
                        f.write(hashlib.sha256(serialized).digest())
                        f.flush()
                        os.fsync(f.fileno())
                    os.replace(staged, self._cache)
                    staged = None
                except OSError as exc:
                    logger.debug(
                        "cannot write %s cache: %s", self._cache.name, exc
                    )
                finally:
                    if staged is not None:
                        try:
                            os.unlink(staged)
                        except OSError as exc:
                            logger.debug("cannot remove %s: %s", staged, exc)
                return serialized

    def _checkout(self) -> tuple[Any, Any]:
        serialized = self._ensure_serialized()
        with self._compile_lock:
            if self._closed:
                raise RuntimeError("WASM execution is closed")
            if self._idle:
                return self._idle.pop()
        engine = epoch_engine()
        try:
            return engine, wasmtime.Module.deserialize(engine, serialized)
        except BaseException:
            engine.close()
            raise

    def _checkin(self, engine: Any, module: Any) -> None:
        with self._compile_lock:
            if not self._closed:
                self._idle.append((engine, module))
                return
        module.close()
        engine.close()

    async def run(
        self,
        argv: list[str],
        stdin: ByteSource | None,
        env: list[tuple[str, str]],
        fs: WasiFiles,
        output: OutputFn,
        errors: OutputFn,
        max_memory: int | None = None,
        ask: HostAnswer | None = None,
    ) -> int:
        """Run the module once and return its exit status; what it wrote
        went to the sinks, a trap's or a lost landing's message last on
        ``errors``.

        A guest write waits on its worker thread until the sink takes
        it, so a reader that falls behind holds the guest back, as a full
        pipe would.

        Args:
            argv (list[str]): full argv, including the program name.
            stdin (ByteSource | None): the run's stdin, which the guest
                takes as it reads it, as from a pipe.
            env (list[tuple[str, str]]): environment as (name, value) pairs.
            fs (WasiFiles): the files the run's guest reaches.
            output (OutputFn): receives stdout as the guest writes it.
            errors (OutputFn): the same for stderr.
            max_memory (int | None): the linear memory this run may grow
                to, in bytes, on top of the engine's own cap.
            ask (HostAnswer | None):
                answers each line the guest writes to its host
                descriptor (``HOST_FD``), the guest waiting on its
                thread for the answer; None gives it no such
                descriptor.
        """
        reader = None if stdin is None else AsyncLineIterator(stdin)
        compilation = asyncio.create_task(asyncio.to_thread(self._checkout))
        try:
            engine, module = await asyncio.shield(compilation)
        except asyncio.CancelledError:
            await _join_cancelled(compilation)
            if not compilation.cancelled() and compilation.exception() is None:
                engine, module = compilation.result()
                self._checkin(engine, module)
            raise
        canceled = threading.Event()
        loop = asyncio.get_running_loop()
        writing: list[concurrent.futures.Future[None]] = []
        reading: list[concurrent.futures.Future[bytes]] = []
        writes: set[asyncio.Task[Any]] = set()

        def emitter(sink: OutputFn) -> Callable[[bytes], None]:
            def emit(chunk: bytes) -> None:
                future: concurrent.futures.Future[None] = (
                    asyncio.run_coroutine_threadsafe(
                        _written(sink, chunk, writes), loop
                    )
                )
                writing.append(future)
                if canceled.is_set():
                    future.cancel()
                try:
                    future.result()
                finally:
                    writing.remove(future)

            return emit

        def taken(pending: Coroutine[Any, Any, bytes]) -> bytes:
            future: concurrent.futures.Future[bytes] = (
                asyncio.run_coroutine_threadsafe(pending, loop)
            )
            reading.append(future)
            if canceled.is_set():
                future.cancel()
            try:
                return future.result()
            finally:
                reading.remove(future)

        def intake(size: int) -> bytes:
            assert reader is not None
            return taken(reader.read1(size))

        def asked(request: bytes) -> bytes:
            assert ask is not None
            return taken(ask(request))

        worker = asyncio.create_task(
            asyncio.to_thread(
                self._run_sync,
                engine,
                module,
                argv,
                None if reader is None else intake,
                env,
                fs,
                canceled,
                emitter(output),
                emitter(errors),
                max_memory,
                None if ask is None else asked,
            )
        )
        try:
            exit_code, said = await asyncio.shield(worker)
        except asyncio.CancelledError:
            canceled.set()
            engine.increment_epoch()
            for future in list(writing):
                future.cancel()
            for taking in list(reading):
                taking.cancel()

            async def stop() -> None:
                try:
                    await fs.abort()
                finally:
                    await worker
                    await asyncio.gather(*writes, return_exceptions=True)

            await _join_cancelled(asyncio.create_task(stop()))
            raise
        finally:
            self._checkin(engine, module)
        if said:
            await errors(said)
        return exit_code

    async def close(self) -> None:
        """Release pooled native modules outside a guest's host callbacks."""
        with self._compile_lock:
            self._closed = True
            self._serialized = None
            idle, self._idle = self._idle, []
        for engine, module in idle:
            module.close()
            engine.close()

    def _run_sync(
        self,
        engine: "wasmtime.Engine",
        module: "wasmtime.Module",
        argv: list[str],
        stdin: Callable[[int], bytes] | None,
        env: list[tuple[str, str]],
        fs: WasiFiles,
        canceled: threading.Event,
        output: Callable[[bytes], None],
        errors: Callable[[bytes], None],
        max_memory: int | None,
        ask: Callable[[bytes], bytes] | None = None,
    ) -> tuple[int, bytes]:
        caps = [c for c in (self._max_memory, max_memory) if c is not None]
        cap = min(caps) if caps else None
        with (
            wasmtime.Linker(engine) as linker,
            wasmtime.Store(engine) as store,
        ):
            linker.define_wasi()
            store.set_epoch_deadline(1)
            if cap is not None:
                store.set_limits(memory_size=cap)
            if canceled.is_set():
                return INTERRUPTED_STATUS, b""
            wasi_fs = WasiFs(
                fs,
                stdin,
                canceled,
                output=output,
                errors=errors,
                ask=ask,
                room=cap,
            )
            install_wasi_fs(linker, store, wasi_fs)
            wasi = wasmtime.WasiConfig()
            # wasmtime takes both as text only.
            wasi.argv = [lossy_text(word) for word in argv]
            wasi.env = [(lossy_text(k), lossy_text(v)) for k, v in env]
            store.set_wasi(wasi)
            try:
                instance = linker.instantiate(store, module)
            except wasmtime.WasmtimeError as exc:
                if cap is None:
                    raise
                msg = (
                    f"{self._trap_prefix}: cannot start within max_memory "
                    f"({cap} bytes): {exc}\n"
                )
                return 1, msg.encode()
            wasi_fs._memory = instance.exports(store).get("memory")
            start = instance.exports(store)["_start"]
            if not isinstance(start, wasmtime.Func):
                raise RuntimeError("WASI module exports a non-function _start")
            exit_code = 0
            trap_message = b""
            try:
                start(store)
            except wasmtime.ExitTrap as exc:
                exit_code = exc.code
            except wasmtime.WasmtimeError as exc:
                exit_code = 1
                trap_message = f"{self._trap_prefix}: {exc}\n".encode()
            except wasmtime.Trap as exc:
                if wasi_fs.exit_code is not None:
                    exit_code = wasi_fs.exit_code
                else:
                    exit_code = 1
                    msg = f"{self._trap_prefix}: wasm trap: {exc.message}\n"
                    trap_message = msg.encode()
            lost = wasi_fs.close_all()
            if lost:
                trap_message += "".join(
                    f"{self._trap_prefix}: {line}\n" for line in lost
                ).encode()
                exit_code = exit_code or 1
            return exit_code, trap_message
