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
import os
import sys
import tempfile
from collections.abc import Iterator

import pytest

from mirage.server.workers import worker as module
from mirage.server.workers.worker import ProcessWorker, Worker


@pytest.fixture
def path() -> Iterator[str]:
    """A socket's path, shorter than one under pytest's own folder."""
    with tempfile.TemporaryDirectory() as folder:
        yield f"{folder}/w.sock"


class _Served(Worker):
    """A worker this process serves.

    Args:
        path (str): the Unix socket it serves on.
        statuses (list[int]): what its health checks get, in order; with
            none, nothing serves its socket.
    """

    def __init__(self, path: str, statuses: list[int]) -> None:
        super().__init__(3, path, "localhost")
        self.statuses = statuses
        self.stops: list[float] = []
        self._server: asyncio.Server | None = None

    async def _launch(self) -> None:
        if self.statuses:
            self._server = await asyncio.start_unix_server(
                self._answer, self.socket
            )

    async def _answer(
        self, reader: asyncio.StreamReader, writer: asyncio.StreamWriter
    ) -> None:
        await reader.readuntil(b"\r\n\r\n")
        head = (
            "HTTP/1.1 %d -\r\ncontent-length: 0\r\nconnection: close\r\n\r\n"
        )
        writer.write((head % self.statuses.pop(0)).encode())
        await writer.drain()
        writer.close()

    async def stop(self, graceful_timeout: float) -> None:
        self.stops.append(graceful_timeout)

    async def close(self) -> None:
        await super().close()
        if self._server is not None:
            self._server.close()


class _Exits(_Served):
    """A worker that exits with status 7 as it starts."""

    async def _launch(self) -> None:
        self._exited(7)


def _logged(caplog: pytest.LogCaptureFixture) -> list[tuple[int, str]]:
    return [
        (record.levelno, record.getMessage())
        for record in caplog.records
        if record.name == module.logger.name
    ]


@pytest.mark.asyncio
async def test_a_start_waits_for_a_healthy_answer(path):
    worker = _Served(path, [503, 200])
    await worker.start()
    assert worker.statuses == []
    assert worker.stops == []
    await worker.close()


@pytest.mark.asyncio
async def test_a_worker_that_exits_as_it_starts_fails_the_start(path, caplog):
    worker = _Exits(path, [])
    with pytest.raises(RuntimeError, match="worker 3 exited as it started"):
        await worker.start()
    assert _logged(caplog) == [
        (logging.ERROR, "mirage: worker 3 exited (7)"),
    ]


@pytest.mark.asyncio
async def test_a_worker_that_never_answers_is_stopped(
    path, monkeypatch, caplog
):
    monkeypatch.setattr(module, "READY_SECONDS", 0)
    caplog.set_level(logging.DEBUG, logger=module.logger.name)
    worker = _Served(path, [])
    with pytest.raises(RuntimeError, match="worker 3 did not answer"):
        await worker.start()
    await worker.close()
    assert worker.stops == [0]
    assert {level for level, _ in _logged(caplog)} == {logging.DEBUG}


def test_an_exit_counts_once_and_a_clean_one_is_no_error(path, caplog):
    worker = _Served(path, [])
    exits: list[bool] = []
    worker.on_exit = lambda: exits.append(worker.dead)
    worker._exited(0)
    worker._exited(1)
    assert exits == [True]
    assert _logged(caplog) == []


@pytest.mark.asyncio
async def test_a_process_that_ignores_its_stop_is_killed(
    path, tmp_path, monkeypatch, caplog
):
    ready = tmp_path / "ready"
    program = tmp_path / "program"
    program.write_text(
        f"#!/bin/sh\ntrap '' TERM\n: > '{ready}'\nexec sleep 60\n"
    )
    program.chmod(0o755)
    monkeypatch.setattr(sys, "executable", str(program))
    monkeypatch.setattr(module, "EXIT_SECONDS", 0)
    worker = ProcessWorker(3, path, "localhost", dict(os.environ))
    await worker.stop(0)
    assert not worker.dead
    await worker._launch()
    while not ready.exists():
        await asyncio.sleep(0.01)
    await worker.stop(0)
    assert worker.dead
    assert _logged(caplog) == [
        (logging.ERROR, "mirage: worker 3 exited (-9)"),
    ]
