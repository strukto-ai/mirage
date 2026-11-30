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

import socket
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from http.server import BaseHTTPRequestHandler, HTTPServer

import httpx
import pytest

from mirage.cli import credentials
from mirage.cli.client import DaemonClient, DaemonUnreachable
from mirage.cli.credentials import (
    Login,
    LoginError,
    read_login,
    remove_login,
    write_login,
)
from mirage.cli.settings import DaemonSettings
from mirage.server.auth import storage as auth_storage
from mirage.server.daemon_config import DaemonConfigError
from mirage.server.env import ENV_HOME


def test_spawn_daemon_uses_mirage_home_for_log_and_token(
    tmp_path, monkeypatch
):
    monkeypatch.setenv(ENV_HOME, str(tmp_path))
    monkeypatch.delenv("MIRAGE_AUTH_MODE", raising=False)
    spawned = []
    monkeypatch.setattr(
        "mirage.cli.client.subprocess.Popen",
        lambda *args, **kwargs: spawned.append(kwargs),
    )
    with DaemonClient(DaemonSettings()) as client:
        client._spawn_daemon()
    assert spawned, "daemon process must be spawned"
    assert (tmp_path / "daemon.log").exists()
    assert (tmp_path / "auth_token").exists()
    assert client.settings.auth_token


def test_spawn_daemon_rejects_bad_config(tmp_path, monkeypatch):
    monkeypatch.setenv(ENV_HOME, str(tmp_path))
    monkeypatch.delenv("MIRAGE_AUTH_MODE", raising=False)
    (tmp_path / "config.toml").write_text('[daemon]\ntypo_key = "x"\n')
    spawned = []
    monkeypatch.setattr(
        "mirage.cli.client.subprocess.Popen",
        lambda *args, **kwargs: spawned.append(kwargs),
    )
    with DaemonClient(DaemonSettings()) as client:
        with pytest.raises(DaemonConfigError, match="typo_key"):
            client._spawn_daemon()
    assert not spawned


class _FakePopen:
    def __init__(self, sink, cmd, **kwargs):
        sink.append(cmd)


def test_spawn_port_config_beats_url(tmp_path, monkeypatch):
    monkeypatch.setenv(ENV_HOME, str(tmp_path))
    monkeypatch.delenv("MIRAGE_AUTH_MODE", raising=False)
    monkeypatch.delenv("MIRAGE_DAEMON_PORT", raising=False)
    (tmp_path / "config.toml").write_text("[daemon]\nport = 9100\n")
    cmds = []
    monkeypatch.setattr(
        "mirage.cli.client.subprocess.Popen",
        lambda cmd, **kwargs: _FakePopen(cmds, cmd, **kwargs),
    )
    with DaemonClient(DaemonSettings()) as client:
        client._spawn_daemon()
    assert "9100" in cmds[0]


def test_spawn_port_env_beats_config(tmp_path, monkeypatch):
    monkeypatch.setenv(ENV_HOME, str(tmp_path))
    monkeypatch.delenv("MIRAGE_AUTH_MODE", raising=False)
    monkeypatch.setenv("MIRAGE_DAEMON_PORT", "9200")
    (tmp_path / "config.toml").write_text("[daemon]\nport = 9100\n")
    cmds = []
    monkeypatch.setattr(
        "mirage.cli.client.subprocess.Popen",
        lambda cmd, **kwargs: _FakePopen(cmds, cmd, **kwargs),
    )
    with DaemonClient(DaemonSettings()) as client:
        client._spawn_daemon()
    assert "9200" in cmds[0]


def test_spawn_port_falls_back_to_url(tmp_path, monkeypatch):
    monkeypatch.setenv(ENV_HOME, str(tmp_path))
    monkeypatch.delenv("MIRAGE_AUTH_MODE", raising=False)
    monkeypatch.delenv("MIRAGE_DAEMON_PORT", raising=False)
    cmds = []
    monkeypatch.setattr(
        "mirage.cli.client.subprocess.Popen",
        lambda cmd, **kwargs: _FakePopen(cmds, cmd, **kwargs),
    )
    with DaemonClient(DaemonSettings(url="http://127.0.0.1:9331")) as client:
        client._spawn_daemon()
    assert "9331" in cmds[0]


def test_spawn_respects_config_auth_mode(tmp_path, monkeypatch):
    monkeypatch.setenv(ENV_HOME, str(tmp_path))
    monkeypatch.delenv("MIRAGE_AUTH_MODE", raising=False)
    monkeypatch.delenv("MIRAGE_DAEMON_PORT", raising=False)
    (tmp_path / "config.toml").write_text('[daemon]\nauth_mode = "token"\n')
    spawned = []
    monkeypatch.setattr(
        "mirage.cli.client.subprocess.Popen",
        lambda *args, **kwargs: spawned.append(kwargs),
    )
    with DaemonClient(DaemonSettings()) as client:
        client._spawn_daemon()
    assert "MIRAGE_AUTH_MODE" not in spawned[0]["env"]


def test_a_remote_url_is_never_spawned(tmp_path, monkeypatch):
    monkeypatch.setenv(ENV_HOME, str(tmp_path))
    spawned = []
    monkeypatch.setattr(
        "mirage.cli.client.subprocess.Popen",
        lambda *args, **kwargs: spawned.append(kwargs),
    )
    monkeypatch.setattr(
        DaemonClient, "is_reachable", lambda self, timeout=0.5: False
    )
    with DaemonClient(DaemonSettings(url="https://mirage.invalid")) as client:
        with pytest.raises(DaemonUnreachable, match="mirage.invalid"):
            client.ensure_running()
    assert spawned == []
    assert not (tmp_path / "auth_token").exists()


def test_a_remote_server_slow_to_answer_is_waited_for(tmp_path, monkeypatch):
    # A server woken from idle answers after a second, past a local probe's
    # half second.
    monkeypatch.setenv(ENV_HOME, str(tmp_path))
    monkeypatch.setattr("mirage.cli.client.is_local_url", lambda url: False)

    class Waking(BaseHTTPRequestHandler):
        def do_GET(self):
            time.sleep(1)
            self.send_response(200)
            self.end_headers()

        def log_message(self, *args):
            pass

    server = HTTPServer(("127.0.0.1", 0), Waking)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    url = f"http://127.0.0.1:{server.server_address[1]}"
    try:
        with DaemonClient(DaemonSettings(url=url)) as client:
            client.ensure_running(allow_spawn=False)
    finally:
        server.shutdown()
        server.server_close()


def test_a_local_daemon_busy_past_the_first_probe_is_waited_for(
    tmp_path, monkeypatch
):
    # A daemon another command just spawned misses the half-second probe
    # and writes its token meanwhile; it holds its port, so the command
    # waits for it, spawns nothing and picks the token up.
    monkeypatch.setenv(ENV_HOME, str(tmp_path))
    spawned = []
    monkeypatch.setattr(
        "mirage.cli.client.subprocess.Popen",
        lambda *args, **kwargs: spawned.append(kwargs),
    )
    asked = []
    written = []

    class Busy(BaseHTTPRequestHandler):
        def do_GET(self):
            asked.append(self.path)
            if len(asked) == 1:
                written.append(
                    auth_storage.ensure_token_file(
                        auth_storage.default_token_file()
                    )
                )
                time.sleep(1)
            self.send_response(200)
            self.end_headers()

        def log_message(self, *args):
            pass

    server = HTTPServer(("127.0.0.1", 0), Busy)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    url = f"http://127.0.0.1:{server.server_address[1]}"
    try:
        with DaemonClient(DaemonSettings(url=url)) as client:
            client.ensure_running(allow_spawn=False)
            assert client.settings.auth_token == written[0]
    finally:
        server.shutdown()
        server.server_close()
    assert len(asked) >= 2
    assert spawned == []


class _GonePopen:
    """A spawned daemon that has already exited, as a crash leaves it."""

    returncode = 3

    def __init__(self, cmd, **kwargs):
        pass

    def poll(self):
        return self.returncode


def _free_port() -> int:
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return sock.getsockname()[1]


def test_a_daemon_that_exits_ends_the_wait(tmp_path, monkeypatch):
    monkeypatch.setenv(ENV_HOME, str(tmp_path))
    monkeypatch.delenv("MIRAGE_DAEMON_PORT", raising=False)
    monkeypatch.setattr("mirage.cli.client.subprocess.Popen", _GonePopen)
    url = f"http://127.0.0.1:{_free_port()}"
    with DaemonClient(DaemonSettings(url=url)) as client:
        started = time.monotonic()
        with pytest.raises(DaemonUnreachable, match="exited with code 3"):
            client.ensure_running()
        assert time.monotonic() - started < 5


class _SilentPopen:
    """A spawned daemon that runs on and never answers."""

    returncode = None

    def __init__(self, cmd, **kwargs):
        pass

    def poll(self):
        return None


def test_a_spawned_daemon_that_never_answers_ends_the_wait(
    tmp_path, monkeypatch
):
    monkeypatch.setenv(ENV_HOME, str(tmp_path))
    monkeypatch.delenv("MIRAGE_DAEMON_PORT", raising=False)
    monkeypatch.setattr("mirage.cli.client.subprocess.Popen", _SilentPopen)
    url = f"http://127.0.0.1:{_free_port()}"
    with DaemonClient(DaemonSettings(url=url)) as client:
        with pytest.raises(DaemonUnreachable, match="spawned but did not"):
            client.ensure_running(startup_timeout=0.5)


def test_a_daemon_that_takes_connections_but_never_answers_ends_the_wait(
    tmp_path, monkeypatch
):
    monkeypatch.setenv(ENV_HOME, str(tmp_path))
    with socket.socket() as held:
        held.bind(("127.0.0.1", 0))
        held.listen()
        url = f"http://127.0.0.1:{held.getsockname()[1]}"
        with DaemonClient(DaemonSettings(url=url, auth_token="t")) as client:
            with pytest.raises(
                DaemonUnreachable, match="accepts connections but did not"
            ):
                client.ensure_running(startup_timeout=0.5)


def test_a_daemon_that_lost_the_bind_waits_for_the_winner(
    tmp_path, monkeypatch
):
    # Two commands spawned at once: the loser exits on a held port while
    # the winner, already listening, is still starting up.
    monkeypatch.setenv(ENV_HOME, str(tmp_path))
    monkeypatch.delenv("MIRAGE_DAEMON_PORT", raising=False)
    spawned = []

    def popen(cmd, **kwargs):
        spawned.append(cmd)
        return _GonePopen(cmd)

    monkeypatch.setattr("mirage.cli.client.subprocess.Popen", popen)
    # The winner binds only after this command's first look at the port.
    real = DaemonClient._listening
    looked = []

    def listening(self):
        looked.append(True)
        return len(looked) > 1 and real(self)

    monkeypatch.setattr(DaemonClient, "_listening", listening)
    asked = []

    class Starting(BaseHTTPRequestHandler):
        def do_GET(self):
            asked.append(self.path)
            self.send_response(200 if len(asked) > 3 else 503)
            self.end_headers()

        def log_message(self, *args):
            pass

    server = HTTPServer(("127.0.0.1", 0), Starting)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    url = f"http://127.0.0.1:{server.server_address[1]}"
    try:
        with DaemonClient(DaemonSettings(url=url)) as client:
            client.ensure_running()
    finally:
        server.shutdown()
        server.server_close()
    assert asked[-1] == "/v1/health" and len(asked) == 4
    assert len(spawned) == 1


def test_the_token_is_the_settings_own_else_the_login(tmp_path, monkeypatch):
    monkeypatch.setenv(ENV_HOME, str(tmp_path))
    login = Login(
        url="https://mirage.example.com",
        access_token="from-login",
        logged_in_at=time.time(),
    )
    write_login(login)
    with DaemonClient(
        DaemonSettings(url=login.url, auth_token="set", login=login)
    ) as client:
        assert client.token() == "set"
    with DaemonClient(DaemonSettings(url=login.url, login=login)) as client:
        assert client.token() == "from-login"
        assert client.headers() == {"Authorization": "Bearer from-login"}
    with DaemonClient(DaemonSettings(url=login.url)) as client:
        assert client.headers() == {}


def test_an_ended_login_stops_the_command(tmp_path, monkeypatch):
    monkeypatch.setenv(ENV_HOME, str(tmp_path))
    login = Login(
        url="https://mirage.example.com",
        access_token="from-login",
        logged_in_at=time.time() - 31 * 24 * 60 * 60,
    )
    write_login(login)
    with DaemonClient(DaemonSettings(url=login.url, login=login)) as client:
        with pytest.raises(LoginError, match="30 days old"):
            client.token()


def test_requests_at_once_refresh_the_login_once(tmp_path, monkeypatch):
    monkeypatch.setenv(ENV_HOME, str(tmp_path))
    posted = []

    def post(url, data, timeout):
        posted.append(url)
        time.sleep(0.05)
        return httpx.Response(
            200,
            json={"access_token": "new", "expires_in": 86400},
            request=httpx.Request("POST", url),
        )

    monkeypatch.setattr(credentials.httpx, "post", post)
    login = Login(
        url="https://mirage.example.com",
        access_token="old",
        logged_in_at=time.time(),
        refresh_token="r1",
        expires_at=time.time() - 1,
        client_id="client_cli",
        token_endpoint="https://clerk.example.com/oauth/token",
    )
    write_login(login)
    with DaemonClient(DaemonSettings(url=login.url, login=login)) as client:
        with ThreadPoolExecutor(4) as pool:
            got = list(pool.map(lambda _: client.token(), range(4)))
    assert got == ["new"] * 4
    assert len(posted) == 1


def test_a_process_that_outlives_logout_stops_sending_the_login(
    tmp_path, monkeypatch
):
    monkeypatch.setenv(ENV_HOME, str(tmp_path))
    posted = []

    def post(url, data, timeout):
        posted.append(url)
        return httpx.Response(
            200,
            json={"access_token": "new", "expires_in": 86400},
            request=httpx.Request("POST", url),
        )

    monkeypatch.setattr(credentials.httpx, "post", post)
    login = Login(
        url="https://mirage.example.com",
        access_token="old",
        logged_in_at=time.time(),
        refresh_token="r1",
        expires_at=time.time() - 1,
        client_id="client_cli",
        token_endpoint="https://clerk.example.com/oauth/token",
    )
    write_login(login)
    with DaemonClient(DaemonSettings(url=login.url, login=login)) as client:
        remove_login()
        with pytest.raises(LoginError, match="not logged in to"):
            client.token()
    assert posted == []
    assert read_login() is None


def test_a_new_login_stops_a_client_bound_to_the_old_one(
    tmp_path, monkeypatch
):
    monkeypatch.setenv(ENV_HOME, str(tmp_path))
    first = Login(
        url="https://mirage.example.com",
        access_token="alice",
        logged_in_at=time.time() - 60,
    )
    write_login(first)
    with DaemonClient(DaemonSettings(url=first.url, login=first)) as client:
        assert client.token() == "alice"
        assert client.held == "alice"
        write_login(
            Login(url=first.url, access_token="bob", logged_in_at=time.time())
        )
        with pytest.raises(LoginError, match="changed"):
            client.token()


# A CLI started under a trace sends its TRACEPARENT as the W3C header, so
# the line it runs goes under the caller's span.
def test_requests_carry_the_trace_context_in_the_environment(
    tmp_path, monkeypatch
):
    monkeypatch.setenv(ENV_HOME, str(tmp_path))
    traceparent = "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01"
    monkeypatch.setenv("TRACEPARENT", traceparent)
    seen = []

    class Recording(BaseHTTPRequestHandler):
        def do_GET(self):
            seen.append(self.headers.get("traceparent"))
            self.send_response(200)
            self.end_headers()

        def log_message(self, *args):
            pass

    server = HTTPServer(("127.0.0.1", 0), Recording)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    url = f"http://127.0.0.1:{server.server_address[1]}"
    try:
        with DaemonClient(DaemonSettings(url=url, auth_token="t")) as client:
            client.request("GET", "/v1/health")
    finally:
        server.shutdown()
        server.server_close()
    assert seen == [traceparent]


# Claude Code's sandbox sets a SOCKS ALL_PROXY and lists local and private
# addresses in NO_PROXY; a command must still reach the server.
def test_a_socks_proxy_in_the_environment_does_not_stop_a_command(
    tmp_path, monkeypatch
):
    monkeypatch.setenv(ENV_HOME, str(tmp_path))
    monkeypatch.setenv("ALL_PROXY", "socks5h://127.0.0.1:9")
    monkeypatch.setenv("NO_PROXY", "localhost,127.0.0.1")

    class Ok(BaseHTTPRequestHandler):
        def do_GET(self):
            self.send_response(200)
            self.end_headers()

        def log_message(self, *args):
            pass

    server = HTTPServer(("127.0.0.1", 0), Ok)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    url = f"http://127.0.0.1:{server.server_address[1]}"
    try:
        with DaemonClient(DaemonSettings(url=url, auth_token="t")) as client:
            r = client.request("GET", "/v1/health")
    finally:
        server.shutdown()
        server.server_close()
    assert r.status_code == 200


def _refused_once(sent: list[bytes]) -> httpx.MockTransport:
    def handle(request: httpx.Request) -> httpx.Response:
        sent.append(request.read())
        if len(sent) == 1:
            raise httpx.ConnectError("refused", request=request)
        return httpx.Response(201)

    return httpx.MockTransport(handle)


def _spawning_client(
    monkeypatch,
    sent: list[bytes],
    transport: httpx.MockTransport | None = None,
) -> DaemonClient:
    client = DaemonClient(
        DaemonSettings(url="http://127.0.0.1:1", auth_token="t")
    )
    monkeypatch.setattr(client, "is_reachable", lambda timeout=0.5: True)
    client.ensure_running()
    client._client.close()
    client._client = httpx.Client(
        base_url=client.settings.url,
        transport=transport or _refused_once(sent),
    )
    return client


def test_a_daemon_that_exited_idle_is_started_again_for_the_next_request(
    monkeypatch,
):
    # The CLI checks /v1/health and then creates: a daemon whose idle
    # exit came between the two refused the create.
    sent: list[bytes] = []
    started = []
    with _spawning_client(monkeypatch, sent) as client:
        monkeypatch.setattr(
            client, "ensure_running", lambda: started.append(True)
        )
        r = client.request("POST", "/v1/workspaces", content=b"{}")
    assert r.status_code == 201
    assert sent == [b"{}", b"{}"]
    assert started == [True]


def test_a_client_that_may_not_start_the_daemon_passes_a_refusal_on():
    sent: list[bytes] = []
    with DaemonClient(
        DaemonSettings(url="http://127.0.0.1:1", auth_token="t")
    ) as client:
        client._client.close()
        client._client = httpx.Client(
            base_url=client.settings.url, transport=_refused_once(sent)
        )
        with pytest.raises(httpx.ConnectError):
            client.request("GET", "/v1/workspaces")
    assert len(sent) == 1


def test_a_streamed_body_is_not_sent_twice(monkeypatch):
    sent: list[bytes] = []
    with _spawning_client(monkeypatch, sent) as client:
        with pytest.raises(httpx.ConnectError):
            client.request("POST", "/v1/upload", content=iter([b"part"]))
    assert len(sent) == 1


def _daemon(
    sent: list[bytes],
    first: httpx.Response | type[httpx.TransportError],
    ready: list[str | None],
) -> httpx.MockTransport:
    # A daemon that answers `first` to the first request and 201 to the
    # next; its /v1/daemon/ready says each of `ready` in turn, None being
    # no answer.
    def handle(request: httpx.Request) -> httpx.Response:
        if request.url.path == "/v1/daemon/ready":
            status = ready.pop(0)
            if status is None:
                raise httpx.ConnectError("refused", request=request)
            return httpx.Response(
                200 if status == "ready" else 503, json={"status": status}
            )
        sent.append(request.read())
        if len(sent) > 1:
            return httpx.Response(201)
        if isinstance(first, httpx.Response):
            return first
        raise first("dropped", request=request)

    return httpx.MockTransport(handle)


def _refusal(code: str) -> httpx.Response:
    return httpx.Response(503, json={"error": {"code": code, "message": "no"}})


def test_a_daemon_that_says_it_is_shutting_down_is_waited_out_and_replaced(
    monkeypatch,
):
    # The idle exit came as the create reached the daemon, which builds
    # nothing from then on: it answers that it is shutting down, and says
    # so at /v1/daemon/ready until its server stops listening.
    sent: list[bytes] = []
    ready: list[str | None] = ["shutting_down", "shutting_down", None]
    left_to_say: list[int] = []
    transport = _daemon(sent, _refusal("shutting_down"), ready)
    with _spawning_client(monkeypatch, sent, transport) as client:
        monkeypatch.setattr(client, "_listening", lambda: False)
        monkeypatch.setattr(
            client, "ensure_running", lambda: left_to_say.append(len(ready))
        )
        r = client.request("POST", "/v1/workspaces", content=b"{}")
    assert r.status_code == 201
    assert sent == [b"{}", b"{}"]
    # One is started only after the old daemon left its port: a daemon
    # started before then could not take it.
    assert left_to_say == [0]


def test_a_daemon_started_in_its_place_takes_the_request(monkeypatch):
    # Two commands were told the daemon is shutting down, and the other
    # started one in its place before this one looked again. The daemon on
    # the port says it is ready, so the request goes to it at once: waiting
    # for it to stop answering would last the whole wait and fail.
    sent: list[bytes] = []
    ready: list[str | None] = ["ready"]
    started = []
    transport = _daemon(sent, _refusal("shutting_down"), ready)
    with _spawning_client(monkeypatch, sent, transport) as client:
        monkeypatch.setattr(
            client, "ensure_running", lambda: started.append(True)
        )
        r = client.request("POST", "/v1/workspaces", content=b"{}")
    assert r.status_code == 201
    assert sent == [b"{}", b"{}"]
    assert ready == []
    assert started == [True]


def test_a_daemon_that_holds_its_port_without_answering_is_still_going(
    monkeypatch,
):
    # One missed answer is no proof the daemon left: while it holds its
    # port nothing can be started in its place, and a request sent then
    # would reach the daemon that is going.
    sent: list[bytes] = []
    ready: list[str | None] = [None, None]
    listening = [True, False]
    left_holding: list[int] = []
    transport = _daemon(sent, _refusal("shutting_down"), ready)
    with _spawning_client(monkeypatch, sent, transport) as client:
        monkeypatch.setattr(client, "_listening", lambda: listening.pop(0))
        monkeypatch.setattr(
            client,
            "ensure_running",
            lambda: left_holding.append(len(listening)),
        )
        r = client.request("POST", "/v1/workspaces", content=b"{}")
    assert r.status_code == 201
    assert sent == [b"{}", b"{}"]
    assert left_holding == [0]


@pytest.mark.parametrize(
    "dropped", [httpx.ReadError, httpx.WriteError, httpx.RemoteProtocolError]
)
def test_an_idempotent_request_goes_again_after_a_dropped_connection(
    monkeypatch, dropped
):
    # The idle exit closed the daemon's server as the create arrived: the
    # connection drops with no answer, and nothing listens after it. The
    # create names its workspace, so sent again it makes that one.
    sent: list[bytes] = []
    started = []
    transport = _daemon(sent, dropped, [None])
    with _spawning_client(monkeypatch, sent, transport) as client:
        monkeypatch.setattr(client, "_listening", lambda: False)
        monkeypatch.setattr(
            client, "ensure_running", lambda: started.append(True)
        )
        r = client.request(
            "POST", "/v1/workspaces", content=b"{}", idempotent=True
        )
    assert r.status_code == 201
    assert sent == [b"{}", b"{}"]
    assert started == [True]


def test_an_idempotent_request_goes_again_to_a_daemon_that_serves(
    monkeypatch,
):
    # The connection dropped and the daemon is not going: it gets the
    # request again, which does the same whether it took the first or not.
    sent: list[bytes] = []
    started = []
    transport = _daemon(sent, httpx.ReadError, ["ready"])
    with _spawning_client(monkeypatch, sent, transport) as client:
        monkeypatch.setattr(
            client, "ensure_running", lambda: started.append(True)
        )
        r = client.request(
            "POST", "/v1/workspaces", content=b"{}", idempotent=True
        )
    assert r.status_code == 201
    assert sent == [b"{}", b"{}"]
    assert started == [True]


def test_a_dropped_connection_is_passed_on_for_any_other_request(monkeypatch):
    # The daemon may have taken the request before the connection dropped:
    # a create that names no workspace, sent again, would make a second.
    sent: list[bytes] = []
    started = []
    transport = _daemon(sent, httpx.ReadError, [])
    with _spawning_client(monkeypatch, sent, transport) as client:
        monkeypatch.setattr(
            client, "ensure_running", lambda: started.append(True)
        )
        with pytest.raises(httpx.ReadError):
            client.request("POST", "/v1/workspaces", content=b"{}")
    assert sent == [b"{}"]
    assert started == []


def test_a_daemon_that_never_goes_keeps_its_shutting_down_answer(monkeypatch):
    # A shutdown that drains long lines answers for longer than the wait:
    # nothing is started beside it, and its answer is the caller's.
    sent: list[bytes] = []
    started = []
    transport = _daemon(
        sent, _refusal("shutting_down"), ["shutting_down"] * 50
    )
    with _spawning_client(monkeypatch, sent, transport) as client:
        assert client._gone(timeout=0.12) is False
        monkeypatch.setattr(client, "_gone", lambda: False)
        monkeypatch.setattr(
            client, "ensure_running", lambda: started.append(True)
        )
        r = client.request("POST", "/v1/workspaces", content=b"{}")
    assert r.status_code == 503
    assert sent == [b"{}"]
    assert started == []


def test_a_full_server_is_not_taken_for_one_shutting_down(monkeypatch):
    sent: list[bytes] = []
    started = []
    transport = _daemon(sent, _refusal("server_full"), [])
    with _spawning_client(monkeypatch, sent, transport) as client:
        monkeypatch.setattr(
            client, "ensure_running", lambda: started.append(True)
        )
        r = client.request("POST", "/v1/workspaces", content=b"{}")
    assert r.status_code == 503
    assert sent == [b"{}"]
    assert started == []


def test_a_client_that_may_not_start_the_daemon_passes_shutting_down_on():
    sent: list[bytes] = []
    with DaemonClient(
        DaemonSettings(url="http://127.0.0.1:1", auth_token="t")
    ) as client:
        client._client.close()
        client._client = httpx.Client(
            base_url=client.settings.url,
            transport=_daemon(sent, _refusal("shutting_down"), []),
        )
        r = client.request("POST", "/v1/workspaces/w/execute", content=b"{}")
    assert r.status_code == 503
    assert sent == [b"{}"]
