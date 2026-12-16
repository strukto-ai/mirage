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
import functools
import importlib
import logging
import os
import signal
import socket
import threading
import time
from collections.abc import AsyncIterator, Callable, Sequence
from contextlib import asynccontextmanager
from pathlib import Path
from types import FrameType
from typing import Any, Literal, cast

import uvicorn
from fastapi import FastAPI, Request
from fastapi.responses import JSONResponse, Response
from starlette.exceptions import HTTPException as StarletteHTTPException
from starlette.types import ASGIApp, Receive, Scope, Send
from uvicorn.middleware.proxy_headers import ProxyHeadersMiddleware

from mirage.concurrency.limiter import run_blocking
from mirage.policy.base import Policy
from mirage.resources.base import ResourceStore
from mirage.resources.constants import STRUKTO
from mirage.secrets.registry import register_secrets
from mirage.server.auth import (
    AuthConfig,
    AuthMiddleware,
    AuthMode,
    resolve_auth_config,
)
from mirage.server.auth.middleware import CredentialVerifier
from mirage.server.constants import RAW_BODIES
from mirage.server.daemon_config import (
    DaemonConfigError,
    read_daemon_table,
    validate_daemon_table,
)
from mirage.server.e2b.constants import CONNECT_STREAM
from mirage.server.e2b.sandbox import Sandboxes
from mirage.server.env import ENV_E2B_PORT
from mirage.server.errors import (
    WorkspaceMissing,
    register_error_handlers,
)
from mirage.server.host_validation import (
    HostHeaderMiddleware,
    resolve_allowed_hosts,
    resolve_forwarded_allow_ips,
)
from mirage.server.mcp.http import register_mcp_routes
from mirage.server.metrics import register_metrics
from mirage.server.paths import (
    mirage_home,
    pid_file_path,
    state_root_path,
)
from mirage.server.rate_limit import (
    RateLimit,
    RateLimitBuckets,
    RateLimitMiddleware,
    resolve_rate_limits,
)
from mirage.server.registry import (
    CONFIGS_PREFIX,
    OWNERS_PREFIX,
    WorkspaceRegistry,
    resolve_ceilings,
    resolve_graceful_timeout,
    resolve_max_sessions,
    resolve_max_workspaces,
    resolve_policy_file,
)
from mirage.server.resources.config import (
    build_resource_store,
    resolve_resource_store,
)
from mirage.server.resources.strukto import StruktoSourceConfig, fetch_strukto
from mirage.server.routers import (
    asks,
    documents,
    e2b,
    entries,
    health,
    jobs,
    lines,
    machines,
    oauth,
    processes,
    sessions,
    shell,
    ssh,
    templates,
    tools,
    vfs,
    workspaces,
)
from mirage.server.routers import policies as policy_routes
from mirage.server.rpc.http import register_rpc_routes
from mirage.server.ssh.config import SSHConfig, resolve_ssh_config
from mirage.server.ssh.constants import SERVER_MODULE
from mirage.server.ssh.errors import SSHConfigError
from mirage.server.ssh.types import SSHListener
from mirage.server.trace import TraceContextMiddleware
from mirage.vfs.s3.config import S3Config
from mirage.workspace.record.disk import DiskRecordClient

logger = logging.getLogger(__name__)


def _write_pid_file(path: Path) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(str(os.getpid()))


def _remove_pid_file(path: Path) -> None:
    try:
        path.unlink(missing_ok=True)
    except OSError:
        logger.debug("could not remove pid file %s", path)


async def _watch_exit(
    exit_event: asyncio.Event, on_exit: Callable[[], None]
) -> None:
    """Call ``on_exit`` once ``exit_event`` is set: the idle timer fired
    or ``POST /v1/daemon/shutdown`` asked.

    Args:
        exit_event (asyncio.Event): the app's exit event.
        on_exit (Callable[[], None]): what stopping the app means to
            whoever runs it.
    """
    try:
        await exit_event.wait()
    except asyncio.CancelledError:
        return
    logger.info("exit event tripped")
    on_exit()


def _drain_on_signals(
    app: FastAPI,
) -> dict[signal.Signals, Callable[[int, FrameType | None], Any]]:
    """End subscriptions, drain running lines and revoke sandbox leases
    before the server starts draining HTTP connections.

    The server installs its handlers before the lifespan starts. Only the
    main thread may wrap them. With zero grace and no leases, wrap only
    Uvicorn's handlers so an embedded app keeps its own.

    Args:
        app (FastAPI): the app.

    Returns:
        dict[signal.Signals, Callable[[int, FrameType | None], Any]]: the
            handlers it wrapped, to put back as the app stops.
    """
    app.state.drain_task = None
    graceful = app.state.graceful_timeout > 0
    if threading.current_thread() is not threading.main_thread():
        return {}
    loop = asyncio.get_running_loop()
    wrapped = {}
    for signum in (signal.SIGTERM, signal.SIGINT):
        stop = signal.getsignal(signum)
        if not graceful and app.state.e2b is None:
            server = getattr(stop, "__self__", None)
            if not isinstance(server, uvicorn.Server) or server.should_exit:
                continue
        if callable(stop) and (
            graceful or stop is not signal.default_int_handler
        ):
            wrapped[signum] = stop
            signal.signal(
                signum, functools.partial(_on_signal, app, loop, stop)
            )
    return wrapped


def _on_signal(
    app: FastAPI,
    loop: asyncio.AbstractEventLoop,
    stop: Callable[[int, FrameType | None], Any],
    signum: int,
    frame: FrameType | None,
) -> None:
    """Start the drain on the app's loop; a signal handler may only hand
    work to it.

    Args:
        app (FastAPI): the app.
        loop (asyncio.AbstractEventLoop): the app's loop.
        stop (Callable[[int, FrameType | None], Any]): the handler the
            server installed.
        signum (int): the signal.
        frame (FrameType | None): the interrupted frame.
    """
    loop.call_soon_threadsafe(_start_drain, app, stop, signum)


def _start_drain(
    app: FastAPI, stop: Callable[[int, FrameType | None], Any], signum: int
) -> None:
    """Drain once; a signal that arrives while it runs changes nothing.

    Args:
        app (FastAPI): the app.
        stop (Callable[[int, FrameType | None], Any]): the handler the
            server installed.
        signum (int): the signal.
    """
    if app.state.drain_task is None:
        app.state.drain_task = asyncio.ensure_future(
            _drain_then_stop(app, stop, signum)
        )


async def _drain_then_stop(
    app: FastAPI, stop: Callable[[int, FrameType | None], Any], signum: int
) -> None:
    """Drain the app, then hand the signal to the server's handler.

    Args:
        app (FastAPI): the app.
        stop (Callable[[int, FrameType | None], Any]): the handler the
            server installed.
        signum (int): the signal.
    """
    app.state.registry.draining = True
    try:
        if app.state.graceful_timeout > 0:
            await app.state.registry.drain(app.state.graceful_timeout)
    finally:
        try:
            if app.state.e2b is not None:
                await app.state.e2b.close()
        finally:
            stop(signum, None)


def resolve_e2b_port(port: int | None = None) -> int | None:
    """Resolve the optional port for the loopback E2B listener."""
    if port is None:
        text = os.environ.get(ENV_E2B_PORT)
        if text is None:
            return None
        digits = text.strip().lstrip("0") or "0"
        if digits.isascii() and digits.isdecimal() and len(digits) <= 5:
            port = int(digits)
    if type(port) is not int or not 1 <= port <= 65535:
        raise DaemonConfigError(
            f"{ENV_E2B_PORT} must be a port from 1 to 65535"
        )
    return port


async def _start_e2b(app: FastAPI, port: int) -> uvicorn.Server:
    config = uvicorn.Config(
        app,
        host="127.0.0.1",
        port=port,
        lifespan="off",
        proxy_headers=False,
        log_config=None,
        timeout_graceful_shutdown=1,
    )
    config.load()
    server = uvicorn.Server(config)
    server.lifespan = config.lifespan_class(config)
    # Binding here lets an occupied port fail the native lifespan without
    # letting a second server install signals or exit the process.
    listener = socket.socket()
    try:
        listener.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        listener.bind((config.host, port))
        listener.setblocking(False)
        await server.startup(sockets=[listener])
    except BaseException:
        listener.close()
        raise
    logger.info("E2B HTTP listening on %s:%s", config.host, port)
    return server


@asynccontextmanager
async def _lifespan(app: FastAPI) -> AsyncIterator[None]:
    """Open the app's endpoints, and close them as it stops."""
    config: SSHConfig = app.state.ssh_config
    listener: SSHListener | None = None
    companion: uvicorn.Server | None = None
    exit_task: asyncio.Task[None] | None = None
    wrapped = {}
    pid_written = False
    forget = register_metrics(app.state.registry)
    try:
        if config.port is not None:
            module_path, attr = SERVER_MODULE.split(":")
            try:
                module = importlib.import_module(module_path)
            except ModuleNotFoundError as exc:
                raise SSHConfigError(
                    "ssh_port is set but the SSH server needs asyncssh; install "
                    "the ssh extra (pip install 'mirage-ai[ssh]')"
                ) from exc
            listener = await getattr(module, attr)(app.state.registry, config)
        app.state.ssh = listener
        if app.state.e2b_app is not None:
            companion = await _start_e2b(app.state.e2b_app, app.state.e2b_port)
        if app.state.pid_file is not None:
            await run_blocking(_write_pid_file, app.state.pid_file)
            pid_written = True
        on_exit = app.state.on_idle_exit
        if on_exit is not None:
            app.state.registry.exit_watched = True
            exit_task = asyncio.create_task(
                _watch_exit(app.state.exit_event, on_exit)
            )
        wrapped = _drain_on_signals(app)
        yield
    finally:
        for signum, stop in wrapped.items():
            signal.signal(signum, stop)
        if exit_task is not None:
            exit_task.cancel()
        app.state.registry.draining = True
        try:
            try:
                if listener is not None:
                    listener.close()
                    await listener.wait_closed()
                if app.state.graceful_timeout > 0:
                    await app.state.registry.drain(app.state.graceful_timeout)
            finally:
                try:
                    if app.state.e2b is not None:
                        await app.state.e2b.close()
                finally:
                    if companion is not None:
                        await companion.shutdown()
                        await asyncio.gather(
                            *companion.server_state.tasks,
                            return_exceptions=True,
                        )
            await app.state.mcp.close()
            await app.state.jobs.close()
        finally:
            try:
                await app.state.registry.close_all()
            finally:
                forget()
                if pid_written:
                    await run_blocking(_remove_pid_file, app.state.pid_file)


async def answer_missing(request: Request, exc: Exception) -> Response:
    """A workspace a route needs and the caller has none of live: 409
    when the caller's own is stopped, else 404.

    Args:
        request (Request): the request.
        exc (Exception): the ``WorkspaceMissing`` raised.
    """
    missing = cast(WorkspaceMissing, exc)
    if await workspaces.is_stopped(request, missing.workspace_id):
        return missing.stopped().response()
    return missing.response()


class LenientJson:
    """Read a request body as JSON whatever its Content-Type says, save a
    multipart or raw byte upload, so ``curl -d`` reaches a JSON route as
    sent.

    Args:
        app (ASGIApp): the app behind.
        raw_request (Callable[[Scope], bool] | None): routes that consume
            the request with its original media type.
        raw_content_types (tuple[bytes, ...]): additional media types to
            pass through as sent.
    """

    def __init__(
        self,
        app: ASGIApp,
        raw_request: Callable[[Scope], bool] | None = None,
        raw_content_types: tuple[bytes, ...] = (),
    ) -> None:
        self.app = app
        self.raw_request = raw_request
        self.raw_content_types = raw_content_types

    async def __call__(
        self, scope: Scope, receive: Receive, send: Send
    ) -> None:
        if scope["type"] == "http" and (
            self.raw_request is None or not self.raw_request(scope)
        ):
            given = next(
                (v for k, v in scope["headers"] if k == b"content-type"), b""
            ).lower()
            media = given.partition(b";")[0].strip()
            if (
                not given.startswith(RAW_BODIES)
                and media not in self.raw_content_types
            ):
                scope = {
                    **scope,
                    "headers": [
                        *(
                            h
                            for h in scope["headers"]
                            if h[0] != b"content-type"
                        ),
                        (b"content-type", b"application/json"),
                    ],
                }
        await self.app(scope, receive, send)


class IdleExitHold:
    """Count each request in flight, so the daemon's idle exit waits for
    it to be answered.

    Args:
        app (ASGIApp): the app behind.
    """

    def __init__(self, app: ASGIApp) -> None:
        self.app = app

    async def __call__(
        self, scope: Scope, receive: Receive, send: Send
    ) -> None:
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return
        registry: WorkspaceRegistry = scope["app"].state.registry
        registry.request_began()
        try:
            await self.app(scope, receive, send)
        finally:
            registry.request_ended()


async def _e2b_http_error(request: Request, exc: Exception) -> JSONResponse:
    error = cast(StarletteHTTPException, exc)
    return JSONResponse(
        {"code": error.status_code, "message": error.detail},
        status_code=error.status_code,
        headers=error.headers,
    )


def _build_e2b_app(
    native: FastAPI,
    verifier: CredentialVerifier,
    buckets: RateLimitBuckets,
    proxies: Sequence[str],
) -> FastAPI:
    app = FastAPI(openapi_url=None, docs_url=None, redoc_url=None)
    app.state.registry = native.state.registry
    app.state.state_root = native.state.state_root
    app.state.resources = native.state.resources
    app.state.e2b = native.state.e2b
    app.add_exception_handler(StarletteHTTPException, _e2b_http_error)
    app.add_middleware(
        LenientJson,
        raw_request=e2b.is_data_request,
        raw_content_types=(CONNECT_STREAM.encode(),),
    )
    app.add_middleware(
        HostHeaderMiddleware, allowed_hosts=native.state.allowed_hosts
    )
    app.add_middleware(
        RateLimitMiddleware,
        buckets=buckets,
        signed_in=True,
        reply_error=e2b.rate_limit_error,
        verified_workspace=e2b.sandbox_workspace,
    )
    app.add_middleware(e2b.SandboxAuthMiddleware, verifier=verifier)
    app.add_middleware(
        RateLimitMiddleware, buckets=buckets, reply_error=e2b.rate_limit_error
    )
    if proxies:
        app.add_middleware(ProxyHeadersMiddleware, trusted_hosts=list(proxies))
    app.add_middleware(TraceContextMiddleware)
    app.add_middleware(IdleExitHold)
    app.include_router(e2b.router)
    app.include_router(e2b.data_router)
    return app


def build_app(
    idle_grace_seconds: float = 30.0,
    exit_event: asyncio.Event | None = None,
    on_idle_exit: Callable[[], None] | None = None,
    allowed_hosts: list[str] | None = None,
    auth_config: AuthConfig | None = None,
    snapshot_store: S3Config | None = None,
    state_root: str | Path | None = None,
    pid_file: str | Path | None = None,
    ssh_config: SSHConfig | None = None,
    max_workspaces: int | None = None,
    policies: Sequence[Policy] = (),
    policy_file: str | Path | None = None,
    rate_limits: Sequence[RateLimit] | None = None,
    forwarded_allow_ips: Sequence[str] | None = None,
    max_sessions: int | None = None,
    graceful_timeout: float | None = None,
    max_memory: str | int | None = None,
    max_processes: int | None = None,
    max_line_seconds: float | None = None,
    max_env: str | int | None = None,
    resource_store: ResourceStore | None = None,
    e2b_port: int | Literal[False] | None = None,
) -> FastAPI:
    """Construct the Mirage server's FastAPI app.

    The app serves until whoever runs it stops it: it neither exits on
    its own nor writes a PID file unless asked to, which is what the
    daemon entry (``mirage.server.daemon:app``) does. The workspace
    registry is created eagerly so the app is usable even without ASGI
    lifespan events firing (e.g. inside an ``httpx.ASGITransport`` test
    client).

    Args:
        idle_grace_seconds (float): seconds to wait after the last
            workspace is removed before signalling shutdown.
        exit_event (asyncio.Event | None): event the registry trips
            when the idle timer fires, and ``POST /v1/daemon/shutdown`` sets.
            Defaults to a fresh event.
        on_idle_exit (Callable[[], None] | None): called once the exit
            event is set, from when the app builds no workspace. None
            (default) keeps the app serving; the daemon passes one that
            stops its process.
        allowed_hosts (list[str] | None): ``Host`` names the app
            answers besides the loopback names (``127.0.0.1``,
            ``localhost``, ``::1``), which it always answers. ``None``
            (default) reads ``$MIRAGE_ALLOWED_HOSTS`` (CSV), else the
            ``allowed_hosts`` key in ``config.toml`` ``[daemon]``.
            Pass ``["*"]`` to skip the Host comparison (only safe
            behind a trusted reverse proxy). Browser requests from
            another origin are refused either way.
        auth_config (AuthConfig | None): bearer/JWT auth config.
            ``None`` (default) resolves from ``MIRAGE_AUTH_MODE`` env
            and the mode-specific ``MIRAGE_*`` env vars.
        snapshot_store (S3Config | None): the S3-like store a snapshot
            request may name a key in. ``None`` (default) has none: a
            snapshot then only goes back to the caller, as the server
            never writes one to its own disk.
        state_root (str | Path | None): live-state root for the disk
            store the daemon defaults workspaces to. ``None`` (default)
            uses ``$MIRAGE_HOME/state``.
        pid_file (str | Path | None): a file to hold the process id
            while the app runs. ``None`` (default) writes none; the
            daemon passes ``$MIRAGE_HOME/daemon.pid``.
        ssh_config (SSHConfig | None): the SSH endpoint, opened with the
            app's lifespan. ``None`` (default) resolves it from the
            ``MIRAGE_SSH_*`` env vars and the ``ssh_*`` config keys; it
            stays shut unless a port is set.
        max_workspaces (int | None): the most workspaces the app holds
            at once; past it a create, clone or load answers 503.
            ``None`` (default) reads ``$MIRAGE_MAX_WORKSPACES`` or the
            ``max_workspaces`` config key, else sets no cap.
        policies (Sequence[Policy]): the server's own policies: each
            answers ``pre_workspace`` before a create, clone or load
            builds anything, and is registered on every workspace the
            app builds, so a tenant cannot lift it.
        policy_file (str | Path | None): a file of policy programs that
            answer the same way. ``None`` (default) reads
            ``$MIRAGE_POLICY_FILE`` or the ``policy_file`` config key,
            else runs none.
        rate_limits (Sequence[RateLimit] | None): limits on the requests
            the app answers, each keyed on the client address, the
            account, the workspace, a header or a function of the
            request; past one a request answers 429. ``None`` (default)
            reads ``$MIRAGE_RATE_LIMITS`` or the ``rate_limits`` config
            key, else allows 1000 requests per minute per IP. An empty
            list disables the limits.
        forwarded_allow_ips (Sequence[str] | None): the proxies whose
            ``X-Forwarded-For`` names the client, addresses or networks,
            ``*`` for any. ``None`` (default) reads
            ``$MIRAGE_FORWARDED_ALLOW_IPS`` or the ``forwarded_allow_ips``
            config key, else believes none.
        max_sessions (int | None): the most sessions each workspace
            holds; past it a new session answers 429. ``None`` (default)
            reads ``$MIRAGE_MAX_SESSIONS`` or the ``max_sessions`` config
            key, else 16.
        graceful_timeout (float | None): how long a shutdown (SIGTERM,
            SIGINT, or the lifespan ending) lets running lines finish,
            holding new ones and refusing new workspaces, before it
            cancels the rest. ``None`` (default) reads
            ``$MIRAGE_GRACEFUL_TIMEOUT`` or the ``graceful_timeout`` config key,
            else 0, which drains nothing.
        max_memory (str | int | None): the most a workspace's
            ``max_memory`` reaches, a lifted one included, as a size.
            ``None`` (default) reads ``$MIRAGE_MAX_MEMORY`` or the
            ``max_memory`` config key, else sets no ceiling.
        max_processes (int | None): the most a session's
            ``processes.max`` reaches, a lifted one included. ``None``
            (default) reads ``$MIRAGE_MAX_PROCESSES`` or the
            ``max_processes`` config key, else sets no ceiling.
        max_line_seconds (float | None): the most seconds a line runs,
            whatever ``@line`` a config or profile sets. ``None``
            (default) reads ``$MIRAGE_MAX_LINE_SECONDS`` or the
            ``max_line_seconds`` config key, else sets no ceiling.
        max_env (str | int | None): the most a workspace's ``max_env``
            reaches, a lifted one included, as a size. ``None`` (default)
            reads ``$MIRAGE_MAX_ENV`` or the ``max_env`` config key, else
            sets no ceiling.
        resource_store (ResourceStore | None): where saved vfs, cli,
            runtime, policy and template configs are kept. ``None``
            (default) reads ``$MIRAGE_RESOURCE_STORE`` or the
            ``resource_store`` config key, else files under the mirage
            home.
        e2b_port (int | Literal[False] | None): the E2B HTTP port on
            127.0.0.1. ``None`` (default) reads ``$MIRAGE_E2B_PORT``,
            enabling the listener when set. ``False`` disables the listener
            regardless of the environment.

    Returns:
        FastAPI: configured app with all routers mounted.
    """
    validate_daemon_table(read_daemon_table(mirage_home()))
    register_secrets(STRUKTO, StruktoSourceConfig, fetch_strukto)
    app = FastAPI(title="Mirage daemon", version="0.1", lifespan=_lifespan)
    register_error_handlers(app)
    app.add_exception_handler(WorkspaceMissing, answer_missing)
    port = None if e2b_port is False else resolve_e2b_port(e2b_port)
    app.add_middleware(LenientJson)
    hosts = resolve_allowed_hosts(allowed_hosts)
    app.add_middleware(HostHeaderMiddleware, allowed_hosts=hosts)
    buckets = RateLimitBuckets(resolve_rate_limits(rate_limits))
    app.add_middleware(RateLimitMiddleware, buckets=buckets, signed_in=True)
    auth = auth_config if auth_config is not None else resolve_auth_config()
    if auth.mode == AuthMode.LOCAL and auth.local_token is None:
        logger.warning(
            "daemon starting without bearer auth; anyone who can reach "
            "it can drive it. Set MIRAGE_AUTH_TOKEN or use a non-local "
            "MIRAGE_AUTH_MODE to enforce authentication."
        )
    verifier = CredentialVerifier(auth)
    app.add_middleware(AuthMiddleware, config=verifier)
    app.add_middleware(RateLimitMiddleware, buckets=buckets)
    proxies = resolve_forwarded_allow_ips(forwarded_allow_ips)
    if proxies:
        app.add_middleware(ProxyHeadersMiddleware, trusted_hosts=proxies)
    app.add_middleware(TraceContextMiddleware)
    app.add_middleware(IdleExitHold)
    app.state.allowed_hosts = hosts
    app.state.auth_config = auth
    app.state.started_at = time.time()
    app.state.exit_event = exit_event or asyncio.Event()
    app.state.on_idle_exit = on_idle_exit
    app.state.state_root = state_root_path(state_root)
    app.state.registry = WorkspaceRegistry(
        idle_grace_seconds=idle_grace_seconds,
        exit_event=app.state.exit_event,
        accounts_required=auth.mode == AuthMode.JWT,
        owners=DiskRecordClient(str(app.state.state_root), OWNERS_PREFIX),
        configs=DiskRecordClient(str(app.state.state_root), CONFIGS_PREFIX),
        max_workspaces=resolve_max_workspaces(max_workspaces),
        policies=policies,
        programs=resolve_policy_file(policy_file),
        max_sessions=resolve_max_sessions(max_sessions),
        ceilings=resolve_ceilings(
            max_memory, max_processes, max_line_seconds, max_env
        ),
    )
    app.state.graceful_timeout = resolve_graceful_timeout(graceful_timeout)
    app.state.resources = (
        resource_store
        if resource_store is not None
        else build_resource_store(resolve_resource_store())
    )
    app.state.jobs = app.state.registry.jobs
    app.state.e2b_port = port
    app.state.e2b = None if port is None else Sandboxes(app.state.registry)
    app.state.e2b_app = (
        None
        if port is None
        else _build_e2b_app(app, verifier, buckets, proxies)
    )
    app.state.pid_file = (
        pid_file_path(pid_file) if pid_file is not None else None
    )
    app.state.snapshot_store = snapshot_store
    app.state.ssh_config = (
        ssh_config if ssh_config is not None else resolve_ssh_config()
    )
    app.state.ssh = None
    app.include_router(workspaces.router)
    app.include_router(templates.router)
    app.include_router(policy_routes.router)
    for router in entries.ROUTERS:
        app.include_router(router)
    app.include_router(documents.router)
    app.include_router(sessions.router)
    app.include_router(asks.router)
    app.include_router(lines.router)
    app.include_router(jobs.router)
    app.include_router(processes.router)
    app.include_router(machines.router)
    app.include_router(shell.router)
    app.include_router(ssh.router)
    app.include_router(tools.router)
    app.include_router(vfs.router)
    app.include_router(health.router)
    app.include_router(oauth.router)
    app.state.mcp = register_mcp_routes(
        app, app.state.registry, app.state.jobs
    )
    register_rpc_routes(app, app.state.registry, app.state.jobs, app.state.mcp)
    return app
