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
import logging
import os
import signal
import socket
import socketserver
import subprocess
import tempfile
import threading
import time
from collections.abc import Coroutine, Iterator
from contextlib import ExitStack, contextmanager, suppress
from functools import cached_property
from pathlib import Path
from typing import Any, TypeVar

from simworld import RUN_TOKEN_ENV, RUN_TOKENS, Run, run_token
from simworld.constants import ANNOUNCE_RE, STOP_SECONDS, STOP_WITH_STDIN_ENV
from simworld.process import node, program

FIXTURES = Path(__file__).resolve().parents[3] / "integ" / "fixtures"
SERVICES = (
    "airtable",
    "box",
    "databricks",
    "dify",
    "discord",
    "dropbox",
    "github",
    "gws",
    "hf",
    "hf-hub",
    "hubspot",
    "linear",
    "notion",
    "onedrive",
    "onenote",
    "outlook",
    "slack",
    "trello",
)
START_SECONDS = 60
T = TypeVar("T")
logger = logging.getLogger(__name__)

__all__ = [
    "FIXTURES",
    "LoopThread",
    "Run",
    "SimworldBroker",
    "launch_origins",
    "read_origins",
    "run_token",
]


def temp_dir() -> tempfile.TemporaryDirectory[str]:
    """Prefer RAM-backed SQLite files when shared memory is writable."""
    try:
        return tempfile.TemporaryDirectory(
            prefix="pytest-simworld-", dir="/dev/shm"
        )
    except OSError as err:
        logger.debug(
            "Falling back from /dev/shm for simworld temp dir: %s", err
        )
        return tempfile.TemporaryDirectory(prefix="pytest-simworld-")


def stop_launcher(process: subprocess.Popen[bytes]) -> None:
    if process.stdin is not None:
        with suppress(OSError):
            process.stdin.close()
    if process.poll() is not None:
        return
    with suppress(ProcessLookupError):
        os.killpg(process.pid, signal.SIGTERM)
    try:
        process.wait(timeout=STOP_SECONDS)
    except subprocess.TimeoutExpired:
        with suppress(ProcessLookupError):
            os.killpg(process.pid, signal.SIGKILL)
        process.wait()


def wait_for_origins(
    process: subprocess.Popen[bytes], log: Path, stopping: threading.Event
) -> dict[str, str]:
    tokens = {
        f"{name.upper().replace('-', '_')}_URL": name for name in SERVICES
    }
    deadline = time.monotonic() + START_SECONDS
    while True:
        output = log.read_text(encoding="utf-8", errors="replace")
        origins = {}
        for line in output.rpartition("\n")[0].splitlines():
            match = ANNOUNCE_RE.fullmatch(line)
            if match and match[1] in tokens:
                origins[tokens[match[1]]] = match[2].rstrip("/")
        status = process.poll()
        if status is not None:
            raise RuntimeError(
                f"Simworld launcher exited with status {status}:\n{output}"
            )
        if len(origins) == len(SERVICES):
            return origins
        if time.monotonic() >= deadline:
            missing = ", ".join(sorted(set(SERVICES) - origins.keys()))
            raise RuntimeError(
                f"Simworld launcher timed out waiting for {missing}:\n{output}"
            )
        if stopping.wait(0.05):
            raise RuntimeError("Simworld startup interrupted")


@contextmanager
def launch_origins(stopping: threading.Event) -> Iterator[dict[str, str]]:
    """Launch the fixture worlds in one process, each on an ephemeral port.

    Args:
        stopping (threading.Event): set by the controller on teardown.
    """
    argv, cwd = program()
    if cwd is not None:
        # Load checkout sources without the tsx CLI's Node supervisor.
        argv = [node(), "--import", "tsx", str(cwd / "src" / "cli.ts")]
    with temp_dir() as directory:
        config = Path(directory) / "config.json"
        config.write_text(
            json.dumps({name: {"fixture": "v1"} for name in SERVICES}),
            encoding="utf-8",
        )
        log = Path(directory) / "launcher.log"
        process = None
        try:
            with log.open("wb") as output:
                process = subprocess.Popen(
                    [
                        *argv,
                        "launch",
                        "--config",
                        str(config),
                        "--fixture-root",
                        str(FIXTURES),
                    ],
                    cwd=cwd,
                    env={
                        **os.environ,
                        RUN_TOKEN_ENV: RUN_TOKENS,
                        STOP_WITH_STDIN_ENV: "1",
                        "TMPDIR": directory,
                    },
                    stdin=subprocess.PIPE,
                    stdout=output,
                    stderr=subprocess.STDOUT,
                    start_new_session=True,
                )
            yield wait_for_origins(process, log, stopping)
        finally:
            if process is not None:
                stop_launcher(process)


class OriginRequest(socketserver.BaseRequestHandler):
    server: "SimworldBroker"

    def handle(self) -> None:
        response = self.server.response
        with suppress(BrokenPipeError, ConnectionResetError):
            self.request.sendall(response)


class SimworldBroker(socketserver.TCPServer):
    """Let xdist workers ask their controller to start the launcher once."""

    request_queue_size = socket.SOMAXCONN

    def __init__(self) -> None:
        super().__init__(("127.0.0.1", 0), OriginRequest)
        self.stopping = threading.Event()
        self.launcher = ExitStack()
        self.thread = threading.Thread(
            target=self.serve_forever,
            kwargs={"poll_interval": 0.05},
            daemon=True,
        )
        self.thread.start()

    @cached_property
    def response(self) -> bytes:
        try:
            origins = self.launcher.enter_context(
                launch_origins(self.stopping)
            )
        except (OSError, RuntimeError) as err:
            return json.dumps({"error": str(err)}).encode()
        return json.dumps({"origins": origins}).encode()

    def close(self) -> None:
        self.stopping.set()
        try:
            self.shutdown()
            self.thread.join()
        finally:
            self.server_close()
            self.launcher.close()


def read_origins(port: int) -> dict[str, str]:
    """Ask the controller for the origins shared by all workers.

    Args:
        port (int): the controller's loopback listener.
    """
    with socket.create_connection(
        ("127.0.0.1", port), START_SECONDS + STOP_SECONDS + 5
    ) as conn:
        with conn.makefile("rb") as response:
            result = json.load(response)
    if "error" in result:
        raise RuntimeError(result["error"])
    return result["origins"]


class LoopThread:
    """An event loop on a thread of its own, for a caller that cannot await.

    A synchronous callable handed to the code under test (a fetch count, a
    rewrite) runs a coroutine here and blocks until it ends; the fake it
    reaches is another process, so the caller's own loop waiting meanwhile
    holds nothing up.
    """

    def __init__(self) -> None:
        self.loop = asyncio.new_event_loop()
        self.thread = threading.Thread(target=self.loop.run_forever)
        self.thread.start()

    def run(self, call: Coroutine[Any, Any, T]) -> T:
        """Run ``call`` on this thread's loop and return what it returns.

        Args:
            call (Coroutine[Any, Any, T]): the coroutine to run.
        """
        return asyncio.run_coroutine_threadsafe(call, self.loop).result()

    def close(self) -> None:
        """Stop the loop and its thread."""
        self.loop.call_soon_threadsafe(self.loop.stop)
        self.thread.join()
        self.loop.close()
