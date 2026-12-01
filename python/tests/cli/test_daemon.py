import json
import os
import signal
import subprocess
from collections.abc import Iterator
from types import SimpleNamespace
from typing import Any

import httpx
import pytest
from typer.testing import CliRunner

from mirage.cli import daemon as daemon_cli
from mirage.cli.daemon import (
    _format_kill,
    _format_restart,
    _format_status,
    _format_stop,
)

URL = "http://127.0.0.1:8765"


def test_status_reads_uptime_in_milliseconds():
    said = _format_status(
        {
            "running": True,
            "pid": 7,
            "url": "http://127.0.0.1:8765",
            "uptime_ms": 90_000,
            "workspaces": 1,
        }
    )
    assert said == (
        "Running. PID 7, uptime 1m, 1 workspace. URL: http://127.0.0.1:8765"
    )


def test_the_human_lines_name_what_happened():
    assert _format_status({"running": False, "url": URL}) == (
        f"Daemon not running. URL: {URL}"
    )
    assert _format_status({"running": True, "url": URL, "workspaces": 2}) == (
        f"Running. PID ?, 2 workspaces. URL: {URL}"
    )
    assert _format_stop({"via": "graceful"}) == "Stopped (via graceful)."
    assert _format_stop({"via": "sigterm", "pid": 9}) == (
        "Stopped (via sigterm, PID 9)."
    )
    assert _format_restart({"spawned_fresh": True}) == (
        "Restarted (eager spawn)."
    )
    assert _format_restart({"spawned_fresh": False}) == (
        "Restarted; next CLI command will auto-spawn."
    )
    assert _format_kill({"killed": True, "pid": 9}) == "Killed PID 9."
    assert _format_kill({"killed": False, "pid": None}) == (
        "Daemon not running."
    )
    assert _format_kill({"killed": False, "pid": 9}) == (
        "Already gone (PID 9)."
    )


class _Answer:
    def __init__(self, status_code: int, body: dict[str, Any]) -> None:
        self.status_code = status_code
        self.text = json.dumps(body)

    def json(self) -> dict[str, Any]:
        return json.loads(self.text)


class _Daemon:
    """The daemon the commands reach: answers to give, whether it is still
    reachable, and the calls it got."""

    def __init__(self) -> None:
        self.url = URL
        self.answers: dict[str, _Answer | Exception] = {}
        self.reachable = False
        self.calls: list[tuple[str, str]] = []
        self.spawned = 0

    def client(self) -> "_Client":
        return _Client(self)


class _Client:
    def __init__(self, daemon: _Daemon) -> None:
        self.daemon = daemon
        self.settings = SimpleNamespace(url=daemon.url)

    def __enter__(self) -> "_Client":
        return self

    def __exit__(self, *_: object) -> bool:
        return False

    def request(self, method: str, path: str) -> _Answer:
        self.daemon.calls.append((method, path))
        answer = self.daemon.answers.get(path)
        if answer is None or isinstance(answer, Exception):
            raise answer or httpx.ConnectError("refused")
        return answer

    def is_reachable(self, timeout: float = 0.5) -> bool:
        return self.daemon.reachable

    def ensure_running(self) -> None:
        self.daemon.spawned += 1


@pytest.fixture
def daemon(home, monkeypatch) -> _Daemon:
    held = _Daemon()
    monkeypatch.setattr(daemon_cli, "make_client", held.client)
    return held


@pytest.fixture
def stand_in(home) -> Iterator[subprocess.Popen[bytes]]:
    """A live process named in the pid file, for the signals to reach."""
    process = subprocess.Popen(["sleep", "30"])
    (home / "daemon.pid").write_text(f"{process.pid}\n")
    yield process
    if process.poll() is None:
        process.kill()
    process.wait()


def _run(*args: str):
    return CliRunner().invoke(daemon_cli.app, list(args))


def test_status_reports_the_health_answer_and_the_pid(daemon, home):
    (home / "daemon.pid").write_text("4242\n")
    daemon.answers["/v1/health"] = _Answer(200, {"workspaces": 3})
    result = _run("status")
    assert result.exit_code == 0
    assert json.loads(result.output) == {
        "running": True,
        "pid": 4242,
        "url": URL,
        "workspaces": 3,
    }


def test_status_of_an_unreachable_daemon_exits_1(daemon, home):
    (home / "daemon.pid").write_text("not a pid\n")
    result = _run("status")
    assert result.exit_code == 1
    assert json.loads(result.output) == {
        "running": False,
        "pid": None,
        "url": URL,
    }


def test_stop_asks_the_daemon_to_shut_down_and_waits_it_out(daemon):
    daemon.answers["/v1/daemon/shutdown"] = _Answer(200, {})
    result = _run("stop", "--timeout", "1")
    assert result.exit_code == 0
    assert json.loads(result.output) == {"stopped": True, "via": "graceful"}
    assert daemon.calls == [("POST", "/v1/daemon/shutdown")]


def test_stop_refuses_an_unreachable_or_refusing_daemon(daemon):
    result = _run("stop")
    assert result.exit_code == 1
    assert "daemon not reachable" in result.output
    daemon.answers["/v1/daemon/shutdown"] = _Answer(500, {"error": "busy"})
    result = _run("stop")
    assert result.exit_code == 2
    assert "shutdown failed" in result.output


def test_stop_sends_sigterm_to_a_daemon_that_outlasts_the_wait(
    daemon, stand_in
):
    daemon.answers["/v1/daemon/shutdown"] = _Answer(200, {})
    daemon.reachable = True
    result = _run("stop", "--timeout", "0.3")
    assert result.exit_code == 0
    assert json.loads(result.output) == {
        "stopped": True,
        "via": "sigterm",
        "pid": stand_in.pid,
    }
    assert stand_in.wait(timeout=5) == -signal.SIGTERM


def test_stop_fails_when_the_daemon_stays_and_no_pid_is_alive(daemon, home):
    daemon.answers["/v1/daemon/shutdown"] = _Answer(200, {})
    daemon.reachable = True
    result = _run("stop", "--timeout", "0.3")
    assert result.exit_code == 2
    assert "no live PID found" in result.output


def test_restart_leaves_the_spawn_to_the_next_command(daemon):
    result = _run("restart", "--timeout", "1")
    assert result.exit_code == 0
    assert json.loads(result.output)["spawned_fresh"] is False
    assert daemon.calls == [("POST", "/v1/daemon/shutdown")]
    assert daemon.spawned == 0


@pytest.mark.parametrize("flags", [(), ("--eager",)])
def test_restart_refuses_a_remote_context(daemon, flags):
    daemon.url = "https://mirage.invalid"
    result = _run("restart", *flags)
    assert result.exit_code == 1
    assert result.stderr == (
        "Switch to a local context before restarting the daemon.\n"
    )
    assert daemon.calls == []
    assert daemon.spawned == 0


def test_restart_eager_spawns_at_once_and_signals_a_daemon_that_stays(
    daemon, stand_in
):
    daemon.answers["/v1/daemon/shutdown"] = _Answer(200, {})
    daemon.reachable = True
    result = _run("restart", "--timeout", "0.3", "--eager")
    assert result.exit_code == 0
    assert json.loads(result.output) == {
        "restarted": True,
        "spawned_fresh": True,
    }
    assert daemon.spawned == 1
    assert stand_in.wait(timeout=5) == -signal.SIGTERM


def test_kill_reports_no_daemon_and_a_gone_one(daemon, home):
    result = _run("kill")
    assert json.loads(result.output)["reason"] == "no daemon running"
    gone = subprocess.Popen(["true"])
    gone.wait()
    (home / "daemon.pid").write_text(f"{gone.pid}\n")
    result = _run("kill")
    assert json.loads(result.output) == {
        "killed": False,
        "reason": "process already gone",
        "pid": gone.pid,
    }


def _garbled() -> _Answer:
    answer = _Answer(200, {})
    answer.text = "{not json"
    return answer


@pytest.mark.parametrize(
    "answer", [_Answer(503, {}), _garbled()], ids=["503", "garbled body"]
)
def test_status_of_a_daemon_whose_health_check_errs_exits_1(daemon, answer):
    daemon.answers["/v1/health"] = answer
    result = _run("status")
    assert result.exit_code == 1
    assert json.loads(result.output)["running"] is False


# A pid nothing runs as: the signals sent to it are answered here, as a
# process that is still there for the check and gone for the signal.
_PID = 999_999


def _racing(home, monkeypatch, check: str = "alive") -> None:
    (home / "daemon.pid").write_text(f"{_PID}\n")
    real = os.kill

    def kill(pid: int, sig: int) -> None:
        if pid != _PID:
            real(pid, sig)
        elif sig == 0 and check == "alive":
            return
        elif sig == 0:
            raise PermissionError("not permitted")
        elif check != "EPERM":
            raise ProcessLookupError("no such process")

    monkeypatch.setattr(daemon_cli.os, "kill", kill)


def test_a_daemon_gone_before_its_signal_fails_stop_but_not_restart_or_kill(
    daemon, home, monkeypatch
):
    _racing(home, monkeypatch)
    daemon.answers["/v1/daemon/shutdown"] = _Answer(200, {})
    daemon.reachable = True
    stopped = _run("stop", "--timeout", "0.3")
    assert stopped.exit_code == 2
    assert "no live PID found" in stopped.output
    restarted = _run("restart", "--timeout", "0.3")
    assert json.loads(restarted.output)["spawned_fresh"] is False
    assert json.loads(_run("kill").output) == {
        "killed": False,
        "reason": "process gone",
        "pid": _PID,
    }


def test_a_process_it_may_not_signal_counts_as_alive(
    daemon, home, monkeypatch
):
    _racing(home, monkeypatch, "EPERM")
    assert json.loads(_run("kill").output) == {"killed": True, "pid": _PID}


def test_kill_sends_sigkill(daemon, stand_in):
    result = _run("kill")
    assert result.exit_code == 0
    assert json.loads(result.output) == {"killed": True, "pid": stand_in.pid}
    assert stand_in.wait(timeout=5) == -signal.SIGKILL
