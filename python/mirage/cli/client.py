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

import logging
import os
import socket
import subprocess
import sys
import threading
import time
from contextlib import AbstractContextManager
from types import TracebackType
from typing import Any
from urllib.parse import urlparse

import httpx

from mirage.cli.constants import TEAM_HEADER
from mirage.cli.credentials import (
    LoginError,
    fresh_token,
    login_command,
    login_path,
    read_login,
)
from mirage.cli.env import ENV_AUTH_MODE, ENV_AUTH_TOKEN, ENV_DAEMON_PORT
from mirage.cli.output import error_of
from mirage.cli.settings import (
    DaemonSettings,
    is_local_url,
    load_daemon_settings,
)
from mirage.server.auth import AuthMode
from mirage.server.auth import storage as auth_storage
from mirage.server.daemon_config import (
    read_daemon_table,
    validate_daemon_table,
)
from mirage.server.env import trace_headers
from mirage.server.paths import mirage_home

logger = logging.getLogger(__name__)

# What a server on its way out says: the code of the error it answers a
# request with, and its status at ``/v1/daemon/ready``.
SHUTTING_DOWN = "shutting_down"


class DaemonUnreachable(RuntimeError):
    pass


def request_failed(url: str | httpx.URL) -> DaemonUnreachable:
    origin = httpx.URL(url).copy_with(
        path="", query=None, fragment=None, username=None, password=None
    )
    return DaemonUnreachable(f"Request to {origin} failed")


class DaemonClient:
    """Thin httpx wrapper around the Mirage daemon REST API.

    Constructs once per CLI invocation and is reused across calls.
    Handles auth header injection, daemon auto-spawn on first
    ``workspace create``, and discovery via the settings chain.
    """

    def __init__(self, settings: DaemonSettings) -> None:
        self.settings = settings
        self._client = httpx.Client(base_url=settings.url, timeout=60.0)
        self._refreshing = threading.Lock()
        self.held = ""
        # A local daemon this client may start: one that exited idle after
        # answering it is started again for the next request.
        self._may_spawn = False

    def __enter__(self) -> "DaemonClient":
        return self

    def __exit__(
        self,
        exc_type: type[BaseException] | None,
        exc: BaseException | None,
        traceback: TracebackType | None,
    ) -> None:
        self._client.close()

    def token(self) -> str:
        """The bearer token to send: the settings' own, else the
        login's, refreshed when it is about to end.

        The client stays bound to the login it started with. That login
        is read from its file each time, so a refresh made by another
        process is shared, while ``mirage logout`` or a new login stops
        this one; one caller at a time reads it, so requests sent at once
        refresh it once. The token sent is kept as ``held``.

        Returns:
            str: the token; empty when there is none.

        Raises:
            LoginError: the login ended or changed, or cannot give a
                token.
        """
        if self.settings.auth_token or self.settings.login is None:
            self.held = self.settings.auth_token
            return self.held
        bound = self.settings.login
        path = login_path(self.settings.context)
        with self._refreshing:
            login = read_login(path)
            if login is None or login.url != bound.url:
                raise LoginError(
                    f"not logged in to {bound.url} any more; "
                    f"run `{login_command(bound.url, self.settings.context)}`"
                )
            if login.logged_in_at != bound.logged_in_at:
                raise LoginError(
                    f"the login to {bound.url} changed; run the command again"
                )
            self.held = fresh_token(login, path)
            return self.held

    def team_header(self) -> dict[str, str]:
        """The header naming the team the login acts in.

        Returns:
            dict[str, str]: the header; empty when the context names no
                team.
        """
        team = self.settings.team
        return {TEAM_HEADER: team} if team else {}

    def headers(self) -> dict[str, str]:
        """The headers every request sends: the trace context this
        process's environment holds, the team the login acts in, and the
        bearer token."""
        headers = {**trace_headers(os.environ), **self.team_header()}
        token = self.token()
        if token:
            headers["Authorization"] = f"Bearer {token}"
        return headers

    def request(
        self,
        method: str,
        path: str,
        *,
        idempotent: bool = False,
        **kwargs: Any,
    ) -> httpx.Response:
        """Send a request to the daemon.

        A daemon this client may start can exit idle between two of its
        requests, or as one reaches it. One that refuses the connection,
        or answers that it is shutting down, did nothing with the request:
        once it is gone a daemon is started in its place, and a request
        whose body can be sent twice goes once more. One that drops the
        connection may have taken the request first, so only an
        idempotent request goes again.

        Args:
            method (str): the HTTP method.
            path (str): the path under the daemon's URL.
            idempotent (bool): the request does the same sent twice, as a
                create that names its workspace does.
            **kwargs (Any): what ``httpx.Client.request`` takes.
        """
        extra = kwargs.pop("headers", {})
        content = kwargs.get("content")
        resend = (
            self._may_spawn
            and "files" not in kwargs
            and (content is None or isinstance(content, (bytes, str)))
        )
        try:
            answer = self._client.request(
                method, path, headers={**self.headers(), **extra}, **kwargs
            )
        except httpx.ConnectError:
            if not resend:
                raise
        except (httpx.ReadError, httpx.WriteError, httpx.RemoteProtocolError):
            if not (resend and idempotent and self._gone()):
                raise
        else:
            if not (resend and self._shutting_down(answer) and self._gone()):
                return answer
        self.ensure_running()
        return self._client.request(
            method, path, headers={**self.headers(), **extra}, **kwargs
        )

    @staticmethod
    def _shutting_down(answer: httpx.Response) -> bool:
        """Whether the daemon answered that it is shutting down.

        Args:
            answer (httpx.Response): the daemon's answer.
        """
        if answer.status_code != 503:
            return False
        error = error_of(answer.text)
        return error is not None and error.get("code") == SHUTTING_DOWN

    def _gone(self, timeout: float = 30.0) -> bool:
        """Whether a daemon on its way out is gone within ``timeout``
        seconds, so another can take its port. True at once when none is
        going: nothing listens, or the daemon there serves.

        Args:
            timeout (float): seconds the daemon has to go.
        """
        deadline = time.monotonic() + timeout
        while self._going():
            if time.monotonic() >= deadline:
                return False
            time.sleep(0.05)
        return True

    def _going(self) -> bool:
        """Whether the daemon on the port is on its way out: it says it is
        shutting down, or holds the port without answering. A daemon
        another command started in its place says it is ready."""
        try:
            said = self._client.get(
                "/v1/daemon/ready", timeout=0.5, headers=self.headers()
            )
        except httpx.RequestError as exc:
            logger.debug("the daemon did not say whether it is ready: %s", exc)
            return self._listening()
        try:
            body = said.json()
        except ValueError as exc:
            logger.debug("the daemon's readiness is not JSON: %s", exc)
            return False
        return isinstance(body, dict) and body.get("status") == SHUTTING_DOWN

    def stream(
        self, method: str, path: str, **kwargs: Any
    ) -> AbstractContextManager[httpx.Response]:
        headers = {**self.headers(), **kwargs.pop("headers", {})}
        return self._client.stream(method, path, headers=headers, **kwargs)

    def is_reachable(self, timeout: float = 0.5) -> bool:
        try:
            r = self._client.get(
                "/v1/health", timeout=timeout, headers=self.headers()
            )
            return r.status_code == 200
        except httpx.RequestError:
            return False

    def ensure_running(
        self, startup_timeout: float = 30.0, allow_spawn: bool = True
    ) -> None:
        """Wait for the local daemon, optionally spawning it.

        Commands use their actual request to reach remote servers. A local
        daemon that holds its port gets time to answer while busy or starting.

        Args:
            startup_timeout (float): seconds to wait for a daemon that
                holds the port, or the spawned one, to answer
                ``/v1/health``. A first start imports the whole server,
                and compiles it on a fresh install. A spawned daemon that
                exits first ends the wait, unless another daemon already
                holds the port.
            allow_spawn (bool): if True and the daemon is unreachable
                at a local URL, starts ``mirage.server.daemon:app``
                detached. A remote URL never starts one.

        Raises:
            DaemonUnreachable: daemon is not reachable and either
                ``allow_spawn=False`` or the spawned daemon failed to
                come up within ``startup_timeout``.
        """
        if not is_local_url(self.settings.url):
            return
        self._may_spawn = self._may_spawn or allow_spawn
        if self.is_reachable():
            return
        if self._listening():
            deadline = time.monotonic() + startup_timeout
            while time.monotonic() < deadline:
                if self.is_reachable(timeout=1.0):
                    # The daemon another command spawned may have written
                    # the token after these settings were read.
                    if (
                        not self.settings.auth_token
                        and self.settings.login is None
                    ):
                        self.settings.auth_token = (
                            auth_storage.read_token_file(
                                auth_storage.default_token_file()
                            )
                            or ""
                        )
                    return
                time.sleep(0.1)
            raise DaemonUnreachable(
                f"daemon at {self.settings.url} accepts connections but did "
                f"not answer /v1/health within {startup_timeout:.1f}s"
            )
        if not allow_spawn:
            raise DaemonUnreachable(
                f"daemon not reachable at {self.settings.url}; "
                "run `mirage workspace create CONFIG.yaml` to spawn one"
            )
        daemon = self._spawn_daemon()
        deadline = time.monotonic() + startup_timeout
        while time.monotonic() < deadline:
            if self.is_reachable(timeout=0.3):
                return
            # Gone without answering: a crash, or a bind lost to a daemon
            # another command spawned, which holds the port and is waited
            # for.
            if daemon.poll() is not None and not self._listening():
                raise DaemonUnreachable(
                    f"daemon exited with code {daemon.returncode} before "
                    f"answering /v1/health; see {mirage_home() / 'daemon.log'}"
                )
            time.sleep(0.1)
        raise DaemonUnreachable(
            f"daemon spawned but did not answer /v1/health within "
            f"{startup_timeout:.1f}s"
        )

    def _listening(self) -> bool:
        """Whether anything accepts a connection on the daemon's port."""
        parsed = urlparse(self.settings.url)
        try:
            with socket.create_connection(
                (parsed.hostname or "127.0.0.1", self._port_from_url()),
                timeout=0.3,
            ):
                return True
        except OSError as exc:
            logger.debug("nothing accepts on the daemon's port: %s", exc)
            return False

    def _spawn_daemon(self) -> subprocess.Popen[bytes]:
        table = read_daemon_table(mirage_home())
        validate_daemon_table(table)
        port = self._resolve_port(table)
        env = dict(os.environ)
        if not self.settings.auth_token:
            self.settings.auth_token = auth_storage.ensure_token_file(
                auth_storage.default_token_file()
            )
        env[ENV_AUTH_TOKEN] = self.settings.auth_token
        if ENV_AUTH_MODE not in env and not table.get("auth_mode"):
            env[ENV_AUTH_MODE] = AuthMode.LOCAL.value
        cmd = [
            sys.executable,
            "-m",
            "uvicorn",
            "mirage.server.daemon:app",
            "--host",
            "127.0.0.1",
            "--port",
            str(port),
            "--log-level",
            "warning",
        ]
        log_dir = mirage_home()
        log_dir.mkdir(parents=True, exist_ok=True)
        log_file = log_dir / "daemon.log"
        with open(log_file, "ab") as f:
            return subprocess.Popen(
                cmd,
                env=env,
                stdout=f,
                stderr=subprocess.STDOUT,
                start_new_session=True,
            )

    def _resolve_port(self, table: dict[str, Any]) -> int:
        """Resolve the listen port for a spawned daemon.

        Priority: ``$MIRAGE_DAEMON_PORT``, then the ``port`` key in
        ``config.toml`` ``[daemon]``, then the port embedded in the
        client ``url`` setting, then 8765.

        Args:
            table (dict): the already-read ``[daemon]`` table.

        Returns:
            int: the port to bind.
        """
        env_port = os.environ.get(ENV_DAEMON_PORT)
        if env_port:
            return int(env_port)
        config_port = table.get("port")
        if config_port:
            return int(config_port)
        return self._port_from_url()

    def _port_from_url(self) -> int:
        parsed = urlparse(self.settings.url)
        return parsed.port or 8765


def make_client() -> DaemonClient:
    return DaemonClient(load_daemon_settings())
