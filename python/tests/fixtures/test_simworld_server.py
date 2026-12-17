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

import json
import os
import shutil
import signal
import socket
import subprocess
import sys
import time
from contextlib import suppress
from pathlib import Path
from typing import Any
from urllib.parse import urlsplit

import pytest
from simworld.constants import START_SECONDS, STOP_SECONDS

from tests.fixtures.simworld_server import stop_launcher

STARTUP_GATE_MODULE = """
import { writeFileSync } from 'node:fs'
import http from 'node:http'

const origListen = http.Server.prototype.listen
let calls = 0
http.Server.prototype.listen = function (...args) {
  calls += 1
  if (calls === 2) {
    if (process.env.SIMWORLD_STARTUP_GATE) {
      writeFileSync(process.env.SIMWORLD_STARTUP_GATE, 'blocked')
    }
    return this
  }
  return origListen.apply(this, args)
}
"""

BROKER_OWNER = """
import json
import subprocess
import threading

import tests.fixtures.simworld_server as simworld_server

orig_popen = subprocess.Popen
launcher_pids: list[int] = []
temp_dirs: list[str] = []


def spy_popen(*args, **kwargs):
    proc = orig_popen(*args, **kwargs)
    launcher_pids.append(proc.pid)
    tmpdir = kwargs.get("env", {}).get("TMPDIR")
    if tmpdir:
        temp_dirs.append(tmpdir)
    return proc


subprocess.Popen = spy_popen
simworld_server.SERVICES = ("box", "slack")
broker = simworld_server.SimworldBroker()
origins = simworld_server.read_origins(broker.server_address[1])
print(
    json.dumps(
        {
            "origins": origins,
            "launcher_pid": launcher_pids[0],
            "temp_dir": temp_dirs[0],
        }
    ),
    flush=True,
)
threading.Event().wait()
"""

STARTUP_OWNER = """
import json
import os
import threading
import time
from contextlib import suppress
from pathlib import Path

from simworld.constants import ANNOUNCE_RE

import tests.fixtures.simworld_server as simworld_server

gate_file = Path(os.environ["SIMWORLD_STARTUP_GATE"])


def wait_gated_startup(process, log: Path, stopping: threading.Event):
    deadline = time.monotonic() + simworld_server.START_SECONDS
    while True:
        output = log.read_text(encoding="utf-8", errors="replace")
        announced = {
            match[1]: match[2].rstrip("/")
            for line in output.rpartition("\\n")[0].splitlines()
            if (match := ANNOUNCE_RE.fullmatch(line))
        }
        if "BOX_URL" in announced and gate_file.is_file():
            assert "SLACK_URL" not in announced, output
            print(
                json.dumps(
                    {
                        "origin": announced["BOX_URL"],
                        "launcher_pid": process.pid,
                        "log": str(log),
                        "temp_dir": str(log.parent),
                    }
                ),
                flush=True,
            )
            threading.Event().wait()
        status = process.poll()
        if status is not None:
            raise RuntimeError(f"launcher exited {status}: {output}")
        if time.monotonic() >= deadline:
            raise RuntimeError(f"timed out waiting for gated startup: {output}")
        time.sleep(0.01)


simworld_server.SERVICES = ("box", "slack")
simworld_server.wait_for_origins = wait_gated_startup
broker = simworld_server.SimworldBroker()
simworld_server.read_origins(broker.server_address[1])
"""


def _answers(origin: str) -> bool:
    at = urlsplit(origin)
    try:
        socket.create_connection((at.hostname, at.port), timeout=1).close()
    except OSError:
        return False
    return True


def _pid_alive(pid: int) -> bool:
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    return True


def _wait_closed(origin: str, timeout: float) -> bool:
    deadline = time.monotonic() + timeout
    while _answers(origin) and time.monotonic() < deadline:
        time.sleep(0.05)
    return not _answers(origin)


def _wait_pid_gone(pid: int, timeout: float) -> bool:
    deadline = time.monotonic() + timeout
    while _pid_alive(pid) and time.monotonic() < deadline:
        time.sleep(0.05)
    return not _pid_alive(pid)


def _run_owner_and_kill(
    script: str,
    sig: signal.Signals,
    extra_env: dict[str, str] | None = None,
) -> dict[str, Any]:
    python_root = str(Path(__file__).resolve().parents[2])
    env = {
        **os.environ,
        "PYTHONPATH": os.pathsep.join(
            [python_root, os.environ.get("PYTHONPATH", "")]
        ).rstrip(os.pathsep),
        **(extra_env or {}),
    }
    owner = subprocess.Popen(
        [sys.executable, "-c", script],
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        env=env,
    )
    try:
        assert owner.stdout is not None
        line = owner.stdout.readline().strip()
        assert line, (
            owner.stderr.read() if owner.stderr is not None else "no output"
        )
        info: dict[str, Any] = json.loads(line)
        assert _pid_alive(info["launcher_pid"]), (
            f"expected launcher pid {info['launcher_pid']} to be alive"
        )
        origins = info.get("origins")
        if isinstance(origins, dict):
            for origin in origins.values():
                assert _answers(origin), f"expected {origin} to listen"
        elif isinstance(info.get("origin"), str):
            assert _answers(info["origin"]), (
                f"expected {info['origin']} to listen"
            )
    finally:
        if owner.poll() is None:
            owner.send_signal(sig)
            try:
                owner.wait(timeout=STOP_SECONDS)
            except subprocess.TimeoutExpired:
                owner.kill()
                owner.wait()
        if owner.stdout is not None:
            owner.stdout.close()
        if owner.stderr is not None:
            owner.stderr.close()
    return info


@pytest.mark.parametrize("sig", [signal.SIGTERM, signal.SIGKILL])
def test_broker_launcher_stops_when_owner_is_killed(
    sig: signal.Signals,
) -> None:
    info = _run_owner_and_kill(BROKER_OWNER, sig)
    temp_dir = info.get("temp_dir")
    try:
        origins: dict[str, str] = info["origins"]
        launcher_pid: int = info["launcher_pid"]
        assert set(origins) == {"box", "slack"}
        for name, origin in origins.items():
            assert _wait_closed(origin, START_SECONDS), (
                f"{name} sim at {origin} outlived its owner after {sig.name}"
            )
        assert _wait_pid_gone(launcher_pid, START_SECONDS), (
            f"launcher pid {launcher_pid} outlived its owner after {sig.name}"
        )
    finally:
        if _pid_alive(info["launcher_pid"]):
            with suppress(ProcessLookupError):
                os.killpg(info["launcher_pid"], signal.SIGKILL)
        if temp_dir:
            shutil.rmtree(temp_dir, ignore_errors=True)


@pytest.mark.parametrize("sig", [signal.SIGTERM, signal.SIGKILL])
def test_broker_launcher_stops_when_owner_is_killed_during_startup(
    sig: signal.Signals, tmp_path: Path
) -> None:
    gate = tmp_path / "gate.mjs"
    gate.write_text(STARTUP_GATE_MODULE, encoding="utf-8")
    gate_file = tmp_path / "blocked"
    node_options = " ".join(
        part
        for part in (
            os.environ.get("NODE_OPTIONS", "").strip(),
            f"--import {gate.as_uri()}",
        )
        if part
    )
    info = _run_owner_and_kill(
        STARTUP_OWNER,
        sig,
        extra_env={
            "NODE_OPTIONS": node_options,
            "SIMWORLD_STARTUP_GATE": str(gate_file),
        },
    )
    temp_dir = info.get("temp_dir")
    try:
        origin: str = info["origin"]
        launcher_pid: int = info["launcher_pid"]
        log = Path(info["log"])
        assert _wait_closed(origin, START_SECONDS), (
            f"first sim at {origin} outlived its owner after "
            f"blocked-startup {sig.name}"
        )
        assert _wait_pid_gone(launcher_pid, START_SECONDS), (
            f"launcher pid {launcher_pid} outlived its owner after "
            f"blocked-startup {sig.name}"
        )
        assert "SLACK_URL=" not in log.read_text(
            encoding="utf-8", errors="replace"
        )
    finally:
        if _pid_alive(info["launcher_pid"]):
            with suppress(ProcessLookupError):
                os.killpg(info["launcher_pid"], signal.SIGKILL)
        if temp_dir:
            shutil.rmtree(temp_dir, ignore_errors=True)


def test_stop_launcher_closes_stdin_when_process_already_exited() -> None:
    process = subprocess.Popen(
        [sys.executable, "-c", "pass"],
        stdin=subprocess.PIPE,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )
    process.wait(timeout=STOP_SECONDS)
    assert process.stdin is not None
    assert not process.stdin.closed
    stop_launcher(process)
    assert process.stdin.closed
