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

import os
import socket
import sys
import threading
from http.server import BaseHTTPRequestHandler, HTTPServer

import httpx
import pytest

from mirage.cli import main as main_module
from mirage.cli import stream
from mirage.cli.client import DaemonUnreachable
from mirage.server.daemon_config import DaemonConfigError
from mirage.version import __version__


@pytest.mark.parametrize("flag", ["--version", "-V"])
def test_version_prints_only_the_installed_version(capsys, flag):
    with pytest.raises(SystemExit) as exc:
        main_module.main([flag])
    assert exc.value.code == 0
    assert capsys.readouterr() == (f"{__version__}\n", "")


def test_an_unreachable_daemon_is_one_line_and_exit_one(monkeypatch, capsys):
    def down() -> None:
        raise DaemonUnreachable("daemon not reachable at http://x")

    monkeypatch.setattr("mirage.cli.workspace.make_client", down)
    with pytest.raises(SystemExit) as exc:
        main_module.main(["workspace", "list"])
    assert exc.value.code == 1
    assert capsys.readouterr().err == "daemon not reachable at http://x\n"


@pytest.mark.parametrize("error", [httpx.ConnectError, httpx.ReadTimeout])
def test_remote_machine_list_network_failure_is_one_line(
    home, monkeypatch, capsys, error
):
    url = "https://mirage.invalid"
    monkeypatch.setenv("MIRAGE_DAEMON_URL", url)
    requests: list[tuple[str, str]] = []

    def reject(request: httpx.Request) -> httpx.Response:
        requests.append((request.method, request.url.path))
        raise error("transport failed", request=request)

    client = httpx.Client(base_url=url, transport=httpx.MockTransport(reject))
    monkeypatch.setattr(
        "mirage.cli.client.httpx.Client", lambda **kwargs: client
    )

    with pytest.raises(SystemExit) as exc:
        main_module.main(["machine", "list"])

    assert exc.value.code == 1
    output = capsys.readouterr()
    assert output.out == ""
    assert output.err == f"Request to {url} failed\n"
    assert requests == [("GET", "/v1/machines")]


@pytest.mark.parametrize(
    "args", [["shell", "-w", "demo", "-c", "pwd"], ["ssh-proxy", "demo"]]
)
def test_remote_stream_or_tunnel_connection_failure_is_one_line(
    home, monkeypatch, capfd, args
):
    with socket.socket() as port, open(os.devnull) as stdin:
        port.bind(("127.0.0.1", 0))
        url = f"http://[::ffff:127.0.0.1]:{port.getsockname()[1]}"
        monkeypatch.setenv("MIRAGE_DAEMON_URL", url)
        monkeypatch.setenv("NO_PROXY", "*")
        monkeypatch.setattr("sys.stdin", stdin)
        with pytest.raises(SystemExit) as exc:
            main_module.main(args)

    assert exc.value.code == 1
    output = capfd.readouterr()
    assert output.out == ""
    assert output.err == f"Request to {url} failed\n"


@pytest.mark.parametrize(
    "args",
    [
        ["machine", "list"],
        ["shell", "-w", "demo", "-c", "pwd"],
        ["ssh-proxy", "demo"],
    ],
)
def test_interrupted_remote_response_is_one_line(
    home, monkeypatch, capfd, args
):
    class Interrupted(BaseHTTPRequestHandler):
        def do_GET(self):
            if self.headers.get("Upgrade") != "websocket":
                self.do_POST()

        def do_POST(self):
            self.send_response(200)
            self.send_header("Content-Length", "20")
            self.end_headers()
            self.wfile.write(b"{")

        def log_message(self, *_):
            pass

    with HTTPServer(("127.0.0.1", 0), Interrupted) as server:
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            url = f"http://[::ffff:127.0.0.1]:{server.server_port}"
            monkeypatch.setenv("MIRAGE_DAEMON_URL", url)
            monkeypatch.setenv("NO_PROXY", "*")
            with open(os.devnull) as stdin:
                monkeypatch.setattr("sys.stdin", stdin)
                with pytest.raises(SystemExit) as exc:
                    main_module.main(args)
        finally:
            server.shutdown()
            thread.join()

    assert exc.value.code == 1
    output = capfd.readouterr()
    assert output.out == ""
    assert output.err == f"Request to {url} failed\n"


def test_remote_shell_times_out_waiting_for_headers(home, monkeypatch, capfd):
    seen = threading.Event()
    release = threading.Event()
    expired = threading.Event()

    class Silent(BaseHTTPRequestHandler):
        def do_POST(self):
            seen.set()
            if not release.wait(3):
                expired.set()

    monkeypatch.setattr(stream, "REMOTE_OPEN_TIMEOUT_SECONDS", 0.5)
    with HTTPServer(("127.0.0.1", 0), Silent) as server:
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            url = f"http://[::ffff:127.0.0.1]:{server.server_port}"
            monkeypatch.setenv("MIRAGE_DAEMON_URL", url)
            monkeypatch.setenv("NO_PROXY", "*")
            with open(os.devnull) as stdin:
                monkeypatch.setattr("sys.stdin", stdin)
                with pytest.raises(SystemExit) as exc:
                    main_module.main(["shell", "-w", "demo", "-c", "pwd"])
        finally:
            release.set()
            server.shutdown()
            thread.join()

    assert seen.is_set()
    assert not expired.is_set()
    assert exc.value.code == 1
    assert capfd.readouterr().err == f"Request to {url} failed\n"


@pytest.mark.parametrize(
    "args",
    [
        ["--context", "nope", "whoami"],
        ["--context=nope", "whoami"],
        ["--context", "nope", "--", "whoami"],
    ],
)
def test_an_unknown_context_is_one_line_and_exit_two(home, capsys, args):
    with pytest.raises(SystemExit) as exc:
        main_module.main(args)
    assert exc.value.code == 2
    assert capsys.readouterr().err == (
        "no context 'nope'; run `mirage context list`\n"
    )


def test_a_bad_config_is_one_line_and_exit_two(monkeypatch, capsys):
    def bad() -> None:
        raise DaemonConfigError("unknown key: nope")

    monkeypatch.setattr("mirage.cli.workspace.make_client", bad)
    with pytest.raises(SystemExit) as exc:
        main_module.main(["workspace", "list"])
    assert exc.value.code == 2
    assert capsys.readouterr().err == "unknown key: nope\n"


@pytest.mark.parametrize(
    ("args", "code", "text"),
    [
        ([], 2, "Commands"),
        (["--help"], 0, "whoami"),
        (["--help", "shell"], 0, "Manage workspaces."),
        (["--help", "config"], 0, "Manage the daemon process lifecycle."),
        (["workspce"], 2, "No such command"),
        (["workspace", "--help"], 0, "Manage workspaces."),
        (["workspace", "--", "shell", "--help"], 0, "Run a shell line"),
        (["daemon", "config", "--help"], 0, "unset"),
    ],
)
def test_entry_point_help_and_usage(capsys, args, code, text):
    with pytest.raises(SystemExit) as exc:
        main_module.main(args)

    assert exc.value.code == code
    output = capsys.readouterr()
    assert text in output.out + output.err


@pytest.mark.parametrize(
    ("package", "program", "complete_var"),
    [
        (None, "mirage", "_MIRAGE_COMPLETE"),
        (
            "mirage.cli",
            "mirage/cli/main.py",
            "_PYTHON _M MIRAGE.CLI.MAIN_COMPLETE",
        ),
    ],
)
def test_shell_completion_sees_all_root_commands(
    monkeypatch, capsys, package, program, complete_var
):
    monkeypatch.setattr(sys.modules["__main__"], "__package__", package)
    monkeypatch.setattr(sys, "argv", [program, "shell"])
    monkeypatch.setenv(complete_var, "complete_bash")
    monkeypatch.setenv("COMP_WORDS", "mirage work")
    monkeypatch.setenv("COMP_CWORD", "1")

    with pytest.raises(SystemExit) as exc:
        main_module.main()

    assert exc.value.code == 0
    assert capsys.readouterr().out.strip() == "workspace"
