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
"""Every access to a workspace, under every deployment, on both hosts.

Run from the repository root after building the TypeScript packages:
    ./python/.venv/bin/python integ/access/run.py

The corpus (cases.json, and the tool sources suite in
integ/tools/sources/access.json) runs in-app first on each host; every case pins
the in-app answer. Then each deployment starts on each host (``dev``,
the CLI's own daemon; ``token`` and ``jwt``, the server as a service
runs it) and every access that has a suite's operation runs the suite
on a fresh workspace and must give the in-app answers. Auth is checked
per deployment: every credential over HTTP, and a good and a bad one
through each other access. ``dev`` adds the CLI's lifecycle: spawning,
status, restart, stop, kill, idle exit, config, the stdio relays, and a
remote URL that must neither start a daemon nor receive the token file.
``token`` and ``jwt`` also print how late the server's loop ran, on
Python check how many turns of its workspace's loop a quiet line takes,
and check that a line joins the trace its caller sent, through every
access.
Every deployment times a quiet line beside a busy one (``isolation``).

Three gates end a run over both hosts and every access: every HTTP
route was hit on each host and deployment run (the two hosts' route
tables must match), every CLI command ran on both hosts when ``dev`` is
among them (the two CLIs' commands must match), and the ops table
matches the adapters and the overview's matrix.

Set ``MIRAGE_QUICKJS_HOME`` to the directory holding qjs-wasi.wasm to run
the MCP progress cases in QuickJS as well as Monty.

``--deployment`` picks deployments, one per CI leg. ``--access`` and
``--host`` narrow a run further and skip the route and command gates;
``--host-jobs 2`` overlaps both hosts and ``--suite-jobs N`` runs N suites
of a deployment at once, neither narrowing coverage nor skipping gates.
``--print`` prints the in-app answers for pinning.
"""

import argparse
import asyncio
import base64
import json
import os
import re
import secrets
import shlex
import statistics
import subprocess
import sys
import tempfile
import time
import uuid
from pathlib import Path
from typing import Any

import httpx
import websockets
from adapters import (
    NESTED_GROUPS,
    SSH_OPTIONS,
    Answer,
    Cli,
    Http,
    InAppPython,
    InAppTypeScript,
    Mcp,
    McpStdio,
    Recorder,
    Rpc,
    RpcStdio,
    RpcStream,
    Server,
    Ssh,
    SshProxy,
    io_answer,
    run,
    server_accesses,
)
from deploy import (
    DEPLOYMENTS,
    HOSTS,
    INTEG,
    ROOT,
    SEED,
    STORE_DEPLOYMENTS,
    TOKEN,
    Deployment,
    SnapshotStore,
    clean_env,
    deployed,
    free_port,
    mirage_cli,
    snapshot_store,
)
from issuer import Issuer
from loop_turns import QUIET
from starlette.routing import WebSocketRoute

from mirage.server.app import build_app
from mirage.server.errors import ErrorCode

CASES = json.loads(Path(__file__).with_name("cases.json").read_text())
CASES["suites"] += json.loads(
    (INTEG / "tools" / "sources" / "access.json").read_text()
)["suites"]
OVERVIEW = ROOT / "docs" / "home" / "access" / "overview.mdx"
COLUMNS = {
    "In-app": ("inapp",),
    "HTTP": ("http",),
    "MCP": ("mcp", "mcp_stdio"),
    "RPC": ("rpc", "rpc_stdio"),
    "CLI": ("cli",),
    "SSH": ("ssh", "ssh_proxy"),
}
ACCESSES = (
    "inapp",
    "http",
    "cli",
    "mcp",
    "mcp_stdio",
    "rpc",
    "rpc_stdio",
    "ssh",
    "ssh_proxy",
)
BUSY = "isolation-busy"
ISOLATION_WINDOW = 1.5
ISOLATION_PAUSE = 0.1
ISOLATION_ROUNDS = 3
ISOLATION = {
    "workspace": (
        "awk 'BEGIN { for (i = 0; i < 3000000; i++) s += i }'",
        "isolation-quiet",
        None,
        25.0,
    ),
    "session": (
        "for ((i = 0; i < 20000; i++)); do :; done",
        BUSY,
        "other",
        60.0,
    ),
}
TURNS_LINES = 10
TURNS = {
    "line": ("echo", QUIET, 9),
    "pipe": ("echo hi | cat", f"{QUIET}-pipe", 16),
}


class Report:
    """Collects every check and prints the failures."""

    def __init__(self) -> None:
        self.passed = 0
        self.failures: list[str] = []

    def check(self, label: str, got: Any, want: Any) -> None:
        if got == want:
            self.passed += 1
            return
        self.failures.append(f"{label}: got {got!r}, want {want!r}")
        print(f"FAIL {label}: got {got!r}, want {want!r}", flush=True)

    def note(self, label: str) -> None:
        print(f"ok   {label}", flush=True)


def config_of(suite: dict[str, Any]) -> dict[str, Any]:
    return suite.get("workspace") or CASES["workspace"]


def suites_for(access: str) -> list[dict[str, Any]]:
    return [s for s in CASES["suites"] if access in CASES["ops"][s["op"]]]


def compare(
    report: Report,
    label: str,
    suite: dict[str, Any],
    access: str,
    answers: list[Answer],
) -> None:
    before = len(report.failures)
    for case, answer in zip(suite["cases"], answers, strict=True):
        want = case.get("expect_by_access", {}).get(access, case.get("expect"))
        report.check(f"{label} {suite['id']}.{case['id']}", answer, want)
    if len(report.failures) == before:
        report.note(f"{label} {suite['id']} ({len(answers)} cases)")


def runnable(suite: dict[str, Any], access: str) -> dict[str, Any]:
    cases = [
        c
        for c in suite["cases"]
        if access in c.get("accesses", ACCESSES)
        and ("requires_env" not in c or os.getenv(c["requires_env"]))
    ]
    return {**suite, "cases": cases}


async def in_app(
    host: str,
    scratch: Path,
    store: SnapshotStore,
    report: Report,
    printing: bool,
) -> None:
    access = (
        InAppPython(scratch, store.config(host))
        if host == "python"
        else InAppTypeScript(scratch, store.config(host))
    )
    pinned: dict[str, list[Answer]] = {}
    for suite in suites_for("inapp"):
        run_suite = runnable(suite, "inapp")
        answers = await access.suite(
            run_suite, f"{suite['id']}-inapp-", config_of(suite)
        )
        pinned[suite["id"]] = answers
        if not printing:
            compare(report, f"{host} inapp", run_suite, "inapp", answers)
    if printing:
        print(json.dumps(pinned, indent=1, ensure_ascii=False))


async def through_accesses(
    server: Server,
    scratch: Path,
    wanted: set[str],
    report: Report,
    jobs: int,
) -> None:
    """Run every suite through every access the server has, ``jobs`` at a
    time: each suite gets its own workspace, sessions and snapshot names
    under its access's prefix, so suites in flight never meet.

    Args:
        server (Server): the deployed server.
        scratch (Path): a private directory.
        wanted (set[str]): the accesses to run.
        report (Report): the report.
        jobs (int): how many suites run at once.
    """
    slots = asyncio.Semaphore(jobs)

    async def through(access: Any, suite: dict[str, Any]) -> None:
        run_suite = runnable(suite, access.name)
        prefix = f"{suite['id']}-{access.name}-"
        async with slots:
            started = time.monotonic()
            try:
                answers = await access.suite(
                    run_suite, prefix, config_of(suite)
                )
            except Exception as exc:
                report.check(
                    f"{server.key} {access.name} {suite['id']}",
                    repr(exc),
                    "answers",
                )
                return
            took = f"{time.monotonic() - started:.1f}s"
        compare(
            report,
            f"{server.key} {access.name} [{took}]",
            run_suite,
            access.name,
            answers,
        )

    await asyncio.gather(
        *(
            through(access, suite)
            for access in server_accesses(server, scratch)
            if access.name in wanted
            for suite in suites_for(access.name)
            if server.d.name in suite.get("deployments", DEPLOYMENTS)
        )
    )


def credentials(d: Deployment, issuer: Issuer) -> dict[str, str | None]:
    found: dict[str, str | None] = {
        "none": None,
        "other_token": "some-other-token",
        "fixed_token": TOKEN,
        "jwt_valid": issuer.token(),
        "oauth_valid": issuer.oauth_token(),
        **issuer.bad(),
    }
    if d.name == "dev":
        found["local_token"] = d.bearer()
    return found


async def access_auth(server: Server, access: str, token: str) -> str:
    """Whether one access gets in with ``token``.

    Args:
        server (Server): the deployment.
        access (str): the access.
        token (str): the bearer token, or for SSH ``plain`` or ``unknown``.

    Returns:
        str: ``ok`` or ``refused``.
    """
    d = server.d
    if access == "cli":
        code, _, _ = await run(
            server.cli("workspace", "list"), server.env(token)
        )
        return "ok" if code == 0 else "refused"
    if access == "rpc":
        async with server.client(token) as http:
            reply = await http.post(
                f"/v1/workspaces/{SEED}/rpc",
                json={
                    "jsonrpc": "2.0",
                    "id": 1,
                    "method": "initialize",
                    "params": {},
                },
            )
            return "ok" if reply.status_code == 200 else "refused"
    if access == "rpc_stdio":
        try:
            async with RpcStream(
                server.cli("rpc", "-w", SEED), server.env(token)
            ) as stream:
                reply = await asyncio.wait_for(
                    stream.call("initialize", {}), 30
                )
            return "ok" if "result" in reply else "refused"
        except (RuntimeError, TimeoutError):
            return "refused"
    if access in ("mcp", "mcp_stdio"):
        from mcp import Client, StdioServerParameters
        from mcp.client.streamable_http import streamable_http_client

        async def connect() -> None:
            if access == "mcp":
                url = f"{d.url}/v1/workspaces/{SEED}/mcp"
                async with (
                    server.mcp_client(url, token) as http,
                    Client(
                        streamable_http_client(url, http_client=http)
                    ) as client,
                ):
                    await client.list_tools()
                return
            argv = server.cli("mcp", "-w", SEED)
            params = StdioServerParameters(
                command=argv[0],
                args=argv[1:],
                env=server.env(token),
                cwd=str(ROOT),
            )
            async with Client(params) as client:
                await client.list_tools()

        try:
            await asyncio.wait_for(connect(), 20)
            return "ok"
        except (Exception, TimeoutError):
            return "refused"
    if access == "ssh_proxy":
        proxy = SshProxy(server, Path(tempfile.mkdtemp()))
        proxy.token = token
        code, _, _ = await proxy.run(
            [*proxy.argv("ssh"), "-T", f"{SEED}@127.0.0.1", "true"]
        )
        return "ok" if code == 0 else "refused"
    key = "plain" if token == "plain" else "unknown"
    ssh = [
        "ssh",
        "-F",
        "/dev/null",
        "-o",
        "IdentitiesOnly=yes",
        "-o",
        "BatchMode=yes",
        "-o",
        "StrictHostKeyChecking=no",
        "-o",
        "UserKnownHostsFile=/dev/null",
        "-o",
        "LogLevel=ERROR",
        "-p",
        str(d.ssh_port),
        "-i",
        str(d.ssh_key(key)),
    ]
    code, _, _ = await run([*ssh, "-T", f"{SEED}@127.0.0.1", "true"])
    return "ok" if code == 0 else "refused"


async def auth(
    server: Server, issuer: Issuer, wanted: set[str], report: Report
) -> None:
    d = server.d
    if "http" in wanted:
        creds = credentials(d, issuer)
        async with httpx.AsyncClient(
            base_url=d.url,
            timeout=30,
            event_hooks={"request": [server.recorder.hook(server.key)]},
        ) as http:
            for name, want in CASES["auth"]["http"][d.name].items():
                token = creds[name]
                headers = (
                    {}
                    if token is None
                    else {"Authorization": f"Bearer {token}"}
                )
                reply = await http.get("/v1/workspaces", headers=headers)
                report.check(
                    f"{server.key} auth.http.{name}", reply.status_code, want
                )
        report.note(f"{server.key} auth.http")
    for access in CASES["ops"]["auth"]:
        if access == "http" or access not in wanted:
            continue
        valid, wrong = (
            ("plain", "unknown")
            if access == "ssh"
            else (d.bearer(), "some-other-token")
        )
        got = {
            "valid": await access_auth(server, access, valid),
            "wrong": await access_auth(server, access, wrong),
        }
        report.check(
            f"{server.key} auth.{access}", got, CASES["auth"]["accesses"]
        )
        report.note(f"{server.key} auth.{access}")


async def login(server: Server, scratch: Path, report: Report) -> None:
    """``mirage login``, ``whoami`` and ``logout`` against one deployment.

    The CLI gets a home of its own and no token, so the login is all it
    has. On ``jwt`` the browser is a user already signed in to the
    issuer; the login then drives the CLI and SSH through
    ``ssh-proxy``, refreshes its ended token, and ends after 30 days.

    Args:
        server (Server): the deployment.
        scratch (Path): a directory for the CLI's home and browser.
        report (Report): where the checks go.
    """
    d = server.d
    home = scratch / "home"
    home.mkdir(parents=True, exist_ok=True)
    browser = scratch / "browser"
    browser.write_text(
        "#!/bin/sh\nexec "
        + shlex.join([sys.executable, str(INTEG / "access" / "browser.py")])
        + ' "$1"\n'
    )
    browser.chmod(0o755)
    env = {**d.cli_env(), "MIRAGE_HOME": str(home), "BROWSER": str(browser)}
    env.pop("MIRAGE_TOKEN", None)
    stored = home / "logins" / "local.json"

    async def cli(*args: str) -> tuple[int, str, str]:
        return await run(server.cli(*args), env)

    async def lists() -> str:
        code, _, err = await cli("workspace", "list")
        return (
            "ok" if code == 0 else err.strip().splitlines()[-1].split(";")[0]
        )

    got: dict[str, Any] = {}
    async with httpx.AsyncClient(
        base_url=d.url,
        timeout=30,
        event_hooks={"request": [server.recorder.hook(server.key)]},
    ) as http:
        found = await http.get("/.well-known/oauth-protected-resource")
        got["resource"] = found.status_code
    _, out, _ = await cli("login", d.url)
    got["login"] = out.strip().replace(d.url, "{url}")
    if d.name == "token":
        got["login_wrong_token"], _, _ = await cli(
            "login", d.url, "--token", "some-other-token"
        )
        got["login_token"], _, _ = await cli("login", d.url, "--token", TOKEN)
    code, out, _ = await cli("whoami")
    got["whoami"] = json.loads(out)["user"] if code == 0 else code
    if stored.exists():
        got["list"] = await lists()
    if d.name == "jwt":
        proxy = shlex.join(server.cli("ssh-proxy", "%r"))
        code, _, _ = await run(
            ["ssh", *SSH_OPTIONS, "-o", f"ProxyCommand={proxy}"]
            + [f"{SEED}@mirage", "true"],
            env,
        )
        got["ssh_proxy"] = code
        kept = json.loads(stored.read_text())
        stored.write_text(json.dumps({**kept, "expires_at": time.time() - 1}))
        got["ended_token"] = await lists()
        got["refreshed"] = (
            json.loads(stored.read_text())["access_token"]
            != kept["access_token"]
        )
        month = time.time() - 31 * 24 * 60 * 60
        stored.write_text(
            json.dumps(
                {**json.loads(stored.read_text()), "logged_in_at": month}
            )
        )
        got["after_30_days"] = await lists()
    _, out, _ = await cli("logout")
    got["logout"] = out.strip().replace(d.url, "{url}")
    if d.name != "dev":
        got["after_logout"] = await lists()
    for key, want in CASES["login"][d.name].items():
        report.check(f"{server.key} login.{key}", got.get(key), want)


async def cross_host(
    server: Server, recorder: Recorder, report: Report
) -> None:
    other = "typescript" if server.host == "python" else "python"
    recorder.command(other, ("shell",))
    argv = mirage_cli(other, "shell", "--json", "-w", SEED, "-c", "echo cross")
    code, out, err = await run(argv, server.env(), tty=True)
    got = (
        io_answer(json.loads(out))
        if out.strip()
        else {"text": err, "is_error": True}
    )
    report.check(
        f"{server.key} cross_host.{other}_cli",
        got,
        {"text": "cross\n", "is_error": False},
    )


async def codex_exec(server: Server, report: Report) -> None:
    """``mirage codex-exec`` as ``codex exec-server forward`` reaches it.

    The relay listens on a free local port and carries each connection
    to the workspace's codex-exec route with the CLI's token; on ``jwt``
    that is an OAuth access token, as for ``ssh-proxy``. A client
    speaking Codex's exec-server protocol writes a file through it and
    reads it back. The route is recorded once the relay answers, since
    the request comes from the relay's process.

    Args:
        server (Server): the deployment.
        report (Report): where the checks go.
    """
    d = server.d
    token = d.issuer.oauth_token() if d.name == "jwt" else None
    child = await asyncio.create_subprocess_exec(
        *server.cli("codex-exec", SEED, "--listen", "127.0.0.1:0"),
        env=server.env(token),
        cwd=ROOT,
        stdin=asyncio.subprocess.DEVNULL,
        stdout=asyncio.subprocess.DEVNULL,
        stderr=asyncio.subprocess.PIPE,
    )
    assert child.stderr is not None
    got: dict[str, Any] = {}
    try:
        line = await asyncio.wait_for(child.stderr.readline(), 30)
        url = line.decode().strip().rsplit(" ", 1)[-1]
        async with websockets.connect(url, max_size=None) as ws:

            async def call(
                request_id: int, method: str, params: dict[str, Any]
            ) -> dict[str, Any]:
                request = {
                    "id": request_id,
                    "method": method,
                    "params": params,
                }
                await ws.send(json.dumps(request).encode())
                while True:
                    reply = json.loads(await asyncio.wait_for(ws.recv(), 30))
                    if reply.get("id") == request_id and "method" not in reply:
                        return reply

            opened = await call(1, "initialize", {"clientName": "integ"})
            got["initialize"] = "sessionId" in opened.get("result", {})
            data = base64.b64encode(b"codex\n").decode()
            wrote = await call(
                2,
                "fs/writeFile",
                {"path": "file:///codex.txt", "dataBase64": data},
            )
            got["write"] = wrote.get("result")
            read = await call(3, "fs/readFile", {"path": "file:///codex.txt"})
            got["read"] = base64.b64decode(
                read.get("result", {}).get("dataBase64", "")
            ).decode()
    finally:
        child.terminate()
        await child.wait()
    if got.get("initialize"):
        server.recorder.requests.setdefault(server.key, set()).add(
            ("GET", f"/v1/workspaces/{SEED}/codex-exec")
        )
    for key, want in CASES["codex_exec"].items():
        report.check(f"{server.key} codex_exec.{key}", got.get(key), want)


async def isolation(server: Server, report: Report) -> None:
    """Time a quiet line beside a busy one, in another workspace and in
    another session of the busy workspace.

    ``echo`` is timed alone, then ``ISOLATION_PAUSE`` apart while the busy
    workspace loops one CPU-bound line for ``ISOLATION_WINDOW`` seconds,
    which keeps the TypeScript server's request limit far off. The bound
    is on the wait the busy line adds, the median beside it less the
    median alone, so what every request costs a deployment (its auth)
    drops out. Beside awk, whose steps run in mirage-rs, another
    workspace's line waits on none of them: Python releases the GIL for
    each step, TypeScript yields between them. Beside a shell loop,
    another session's line waits on the loop's yields, a few per line,
    so it stays within a few yield intervals. Both bounds are wall-clock,
    a hand-off and a yield interval: Python adds about 1 and 35 ms, and
    40 and 100 ms with the GIL held and a 10 ms interval; TypeScript, one
    thread for every workspace, adds up to a turn of its own 10 ms budget.

    The timing runs on a thread and loop of its own, so a sibling host
    starting or stopping a deployment on the run's loop never counts as
    this server's wait. The sibling host's programs share the runner's
    cores, though, and a window they crowd can lift one median past the
    bound while the busy line adds nothing (52 ms beside 10 alone on
    main, where the run's other windows add 0 to 13). So a miss is timed
    again, up to ``ISOLATION_ROUNDS`` windows, each with its own median
    alone, and the bound holds when one window keeps to it: a wait the
    busy line adds shows in every window.

    Args:
        server (Server): the running deployment.
        report (Report): the run's report.
    """
    timed = await asyncio.to_thread(asyncio.run, waits_beside_busy(server))
    for scope, rounds in timed.items():
        report.check(
            f"{server.key} server.isolation.{scope}",
            any(
                beside - alone < ISOLATION[scope][3]
                for alone, beside, _ in rounds
            ),
            True,
        )
        for alone, beside, lines in rounds:
            report.note(
                f"{server.key} echo beside a busy {scope}: median"
                f" {beside:.1f} ms over {lines} lines, {alone:.1f} alone"
            )


async def waits_beside_busy(
    server: Server,
) -> dict[str, list[tuple[float, float, int]]]:
    """Each scope's windows: the median ``echo`` alone and beside its
    busy line, and how many ran beside it, timed until one keeps to the
    scope's bound or ``ISOLATION_ROUNDS`` have run.

    Args:
        server (Server): the running deployment.
    """
    d = server.d
    async with httpx.AsyncClient(
        base_url=d.url,
        timeout=60,
        headers={"Authorization": f"Bearer {d.bearer()}"},
        event_hooks={"request": [server.recorder.hook(server.key)]},
    ) as http:

        async def line(wid: str, session: str | None, command: str) -> float:
            began = time.monotonic()
            reply = await http.post(
                f"/v1/workspaces/{wid}/shell",
                params={} if session is None else {"session_id": session},
                json={"command": command, "record": False},
            )
            reply.raise_for_status()
            result = reply.json()
            assert result["exit_code"] == 0, (command, result["stderr"])
            return (time.monotonic() - began) * 1000

        wids = sorted({BUSY, *(wid for _, wid, _, _ in ISOLATION.values())})
        for wid in wids:
            created = await http.post(
                "/v1/workspaces", json={"id": wid, "config": {"mounts": {}}}
            )
            created.raise_for_status()
        opened = await http.post(
            f"/v1/workspaces/{BUSY}/sessions", json={"session_id": "other"}
        )
        opened.raise_for_status()
        timed: dict[str, list[tuple[float, float, int]]] = {}
        for scope, (command, wid, session, bound) in ISOLATION.items():
            await line(wid, session, "true")
            rounds: list[tuple[float, float, int]] = []
            while len(rounds) < ISOLATION_ROUNDS:
                alone = statistics.median(
                    [await line(wid, session, "echo") for _ in range(10)]
                )
                end = time.monotonic() + ISOLATION_WINDOW
                waits: list[float] = []

                async def busy() -> None:
                    while time.monotonic() < end:
                        await line(BUSY, None, command)

                async def quiet() -> None:
                    while time.monotonic() < end:
                        waits.append(await line(wid, session, "echo"))
                        await asyncio.sleep(ISOLATION_PAUSE)

                async with asyncio.TaskGroup() as group:
                    group.create_task(busy())
                    group.create_task(quiet())
                beside = statistics.median(waits)
                rounds.append((alone, beside, len(waits)))
                if beside - alone < bound:
                    break
            timed[scope] = rounds
        for wid in wids:
            (await http.delete(f"/v1/workspaces/{wid}")).raise_for_status()
    return timed


JOINED = "under the caller's span"
TRACE_WAIT = 10.0


def joined(spans: list[dict[str, Any]], command: str, sent: str) -> str:
    """Where a line's ``shell`` span sits against the caller's span.

    Args:
        spans (list[dict[str, Any]]): the spans the server wrote.
        command (str): the line.
        sent (str): the ``traceparent`` it was sent with, or empty.

    Returns:
        str: ``JOINED`` when the span is in the caller's trace and the
        caller's span is among its ancestors, ``a trace of its own`` for a
        root span, else what went wrong.
    """
    found = [
        s for s in spans if s["name"] == "shell" and s["command"] == command
    ]
    if len(found) != 1:
        return f"{len(found)} shell spans"
    line = found[0]
    if not sent:
        return (
            "a trace of its own" if line["parent_id"] is None else "a parent"
        )
    _, trace_id, span_id, _ = sent.split("-")
    if line["trace_id"] != trace_id:
        return "another trace"
    parents = {s["span_id"]: s["parent_id"] for s in spans}
    at = line["parent_id"]
    while at is not None and at != span_id:
        at = parents.get(at)
    return JOINED if at == span_id else "not under the caller's span"


async def trace_parents(
    server: Server, scratch: Path, wanted: set[str], report: Report
) -> None:
    """Check that a line joins the trace its caller sent, on every access.

    Each access runs one line under a fresh caller span, carried the way
    its protocol carries one: the ``traceparent`` header over HTTP and RPC,
    ``_meta`` over MCP, ``TRACEPARENT`` for the CLI's verbs and SSH. The
    line's ``shell`` span, read back from the spans the server wrote, must
    sit under that span in that trace; a line sent with none starts a
    trace of its own.

    Args:
        server (Server): the deployed server.
        scratch (Path): a private directory.
        wanted (set[str]): the accesses to run.
        report (Report): the report.
    """
    sent: dict[str, tuple[str, str]] = {}
    for access in server_accesses(server, scratch):
        if access.name not in wanted:
            continue
        command = f"echo trace-{access.name}"
        traceparent = f"00-{secrets.token_hex(16)}-{secrets.token_hex(8)}-01"
        await access.traced(SEED, command, traceparent)
        sent[access.name] = (command, traceparent)
    if "http" in wanted:
        command = "echo trace-none"
        async with server.client() as http:
            reply = await http.post(
                f"/v1/workspaces/{SEED}/shell", json={"command": command}
            )
            reply.raise_for_status()
        sent["untraced"] = (command, "")
    deadline = time.monotonic() + TRACE_WAIT
    while True:
        text = server.d.spans.read_text() if server.d.spans.exists() else ""
        spans = [json.loads(line) for line in text.splitlines()]
        found = {s["command"] for s in spans if s["name"] == "shell"}
        if {c for c, _ in sent.values()} <= found:
            break
        if time.monotonic() > deadline:
            break
        await asyncio.sleep(0.1)
    for name, (command, traceparent) in sent.items():
        want = JOINED if traceparent else "a trace of its own"
        report.check(
            f"{server.key} {name} trace.parent",
            joined(spans, command, traceparent),
            want,
        )


async def error_checks(
    server: Server,
    http: httpx.AsyncClient,
    auth: dict[str, str],
    report: Report,
) -> None:
    """Each shared error case: its status, its code and its param, and
    that every code a server answers is a registered one."""
    d = server.d
    stopped = f"stopped-{uuid.uuid4().hex[:8]}"
    made = await http.post(
        "/v1/workspaces",
        headers=auth,
        json={"id": stopped, "config": CASES["workspace"]},
    )
    made.raise_for_status()
    (
        await http.post(f"/v1/workspaces/{stopped}/stop", headers=auth)
    ).raise_for_status()
    try:
        for case in CASES["server"]["errors"]:
            if d.name not in case.get("deployments", [d.name]):
                continue
            ask = case["request"]
            headers = {
                **(auth if ask.get("auth", True) else {}),
                **ask.get("headers", {}),
            }
            if "type" in ask:
                headers["Content-Type"] = ask["type"]
            path = ask["path"].format(seed=SEED, stopped=stopped)
            reply = await http.request(
                ask["method"],
                path,
                headers=headers,
                **(
                    {"json": ask["json"]}
                    if "json" in ask
                    else {"content": ask["content"]}
                    if "content" in ask
                    else {}
                ),
            )
            got: dict[str, Any] = {"status": reply.status_code}
            if reply.status_code >= 400:
                error = reply.json()["error"]
                got["code"] = error["code"]
                if "param" in error:
                    got["param"] = error["param"]
                report.check(
                    f"{server.key} server.error_code_registered.{case['id']}",
                    error["code"] in {code.value for code in ErrorCode},
                    True,
                )
            report.check(
                f"{server.key} server.errors.{case['id']}", got, case["expect"]
            )
    finally:
        await http.delete(f"/v1/workspaces/{stopped}", headers=auth)


# Every time the API reports: RFC 3339 in UTC to the millisecond.
INSTANT = re.compile(r"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z")


async def time_checks(
    server: Server,
    http: httpx.AsyncClient,
    auth: dict[str, str],
    report: Report,
) -> None:
    """Each time a workspace, its lines and its logs report has one shape.

    Args:
        server (Server): the server under test.
        http (httpx.AsyncClient): a client on it.
        auth (dict[str, str]): the bearer header.
        report (Report): where the check lands.
    """
    base = f"/v1/workspaces/{SEED}"
    ran = await http.post(
        f"{base}/shell", headers=auth, json={"command": "true"}
    )
    ran.raise_for_status()
    listed = (await http.get("/v1/workspaces", headers=auth)).json()
    detail = (await http.get(base, headers=auth)).json()
    lines = (await http.get(f"{base}/lines", headers=auth)).json()
    logs = (await http.get(f"{base}/logs", headers=auth)).json()
    stamps = [w["created_at"] for w in listed["items"]]
    stamps.append(detail["created_at"])
    for line in lines["items"]:
        stamps += [line["started_at"], line["ended_at"]]
    stamps += [log["started_at"] for log in logs["items"]]
    shapes = {
        "YYYY-MM-DDTHH:MM:SS.mmmZ"
        if isinstance(s, str) and INSTANT.fullmatch(s)
        else repr(s)
        for s in stamps
        if s is not None
    }
    report.check(
        f"{server.key} server.time_shape",
        sorted(shapes),
        CASES["server"]["time_shape"],
    )


async def shared_connection(
    http: httpx.AsyncClient, auth: dict[str, str], name: str
) -> dict[str, int | bool]:
    token = f"secret-{uuid.uuid4().hex}"
    connection = f"/v1/connections/{name}"
    workspace = f"/v1/workspaces/{name}"
    gh = {"source": {"cli": "gh"}, "connection": name}
    repo = {
        **gh,
        "interfaces": {"cli": "project"},
        "config": {"repo": "acme/tools"},
    }
    config = {"mounts": {}, "tools": {"gh": gh, "project": repo}}
    redirected = {
        **gh,
        "interfaces": {"cli": "pulls"},
        "config": {"base_url": "https://other.example"},
    }
    replies = {
        "save": await http.post(
            "/v1/connections",
            json={"name": name, "type": "github", "fields": {"token": token}},
            headers=auth,
        ),
        "create": await http.post(
            "/v1/workspaces", json={"id": name, "config": config}, headers=auth
        ),
        "list": await http.get("/v1/connections", headers=auth),
        "stop": await http.post(f"{workspace}/stop", headers=auth),
        "stopped": await http.get(connection, headers=auth),
        "delete_in_use": await http.delete(connection, headers=auth),
        "start": await http.post(f"{workspace}/start", headers=auth),
        "saved_tool": await http.get(f"/v1/tools/{name}", headers=auth),
        "sources": await http.get(f"{workspace}/tools", headers=auth),
        "retarget": await http.post(
            f"{workspace}/tools",
            json={"tools": {"reviews": redirected}},
            headers=auth,
        ),
        "shell": await http.post(
            f"{workspace}/shell",
            json={"command": "gh auth token"},
            headers=auth,
        ),
        "remove": await http.delete(workspace, headers=auth),
        "unused": await http.get(connection, headers=auth),
        "delete": await http.delete(connection, headers=auth),
    }
    listed = replies["list"].json()["items"]
    stopped = replies["stopped"].json()
    unused = replies["unused"].json()
    return {
        **{op: reply.status_code for op, reply in replies.items()},
        "cli_source": {
            item["name"]
            for item in replies["sources"].json()["items"]
            if item["name"] == item["cli"] and item["kind"] == "cli"
        }
        == {"gh", "project"},
        "one_workspace": [e["used_by"] for e in listed if e["name"] == name]
        == [1],
        "retained": stopped["used_by"] == 1
        and stopped["workspaces"] == [name],
        "released": unused["used_by"] == 0 and unused["workspaces"] == [],
        "redacted": all(token not in reply.text for reply in replies.values()),
        "token_refused": "never printed" in replies["shell"].text,
    }


async def server_checks(server: Server, report: Report) -> None:
    d = server.d
    want = CASES["server"]
    async with httpx.AsyncClient(
        base_url=d.url,
        timeout=30,
        event_hooks={"request": [server.recorder.hook(server.key)]},
    ) as http:
        report.check(
            f"{server.key} server.health_without_token",
            (await http.get("/v1/health")).status_code,
            want["health_without_token"],
        )
        ready = await http.get("/v1/daemon/ready")
        report.check(
            f"{server.key} server.ready_without_token",
            [ready.status_code, ready.json()],
            want["ready_without_token"],
        )
        evil = await http.get("/v1/health", headers={"Host": "evil.example"})
        report.check(
            f"{server.key} server.unknown_host",
            evil.status_code,
            want["unknown_host"],
        )
        auth = {"Authorization": f"Bearer {d.bearer()}"}
        for case in CASES["invalid_workspace_configs"]:
            reply = await http.post(
                "/v1/workspaces",
                headers=auth,
                json={"id": "bad", "config": case["config"]},
            )
            report.check(
                f"{server.key} server.invalid_config.{case['id']}",
                {"status": reply.status_code, "error": reply.json()["error"]},
                case["expect"],
            )
        await error_checks(server, http, auth, report)
        await time_checks(server, http, auth, report)
        mcp = f"/v1/workspaces/{SEED}/mcp"
        got = {}
        for method in ("GET", "DELETE"):
            async with http.stream(method, mcp, headers=auth) as reply:
                got[method.lower()] = reply.status_code
        report.check(
            f"{server.key} server.mcp_methods", got, want["mcp_methods"]
        )
        if d.name not in STORE_DEPLOYMENTS:
            refused = await http.post(
                f"/v1/workspaces/{SEED}/snapshot",
                json={"key": "seed.tar"},
                headers=auth,
            )
            report.check(
                f"{server.key} server.no_snapshot_store",
                [refused.status_code, refused.json()["error"]["message"]],
                want["no_snapshot_store"],
            )
        name = f"access-{uuid.uuid4().hex[:8]}"
        config = {"mounts": {"/": {"vfs": "ram"}}}
        template = f"/v1/templates/{name}"
        codes = [
            (
                await http.post(
                    "/v1/templates",
                    json={"name": name, "config": config},
                    headers=auth,
                )
            ).status_code,
            (await http.get("/v1/templates", headers=auth)).status_code,
            (await http.get(template, headers=auth)).status_code,
            (await http.delete(template, headers=auth)).status_code,
            (await http.get(template, headers=auth)).status_code,
        ]
        report.check(
            f"{server.key} server.templates", codes, want["templates"][d.name]
        )
        fields = {"repo_id": "o/r", "token": "t"}
        pointers = {
            key: {"from": "strukto", "ref": name, "key": key} for key in fields
        }
        uses = {
            "mounts": {"/data": {"vfs": "hf_datasets", "config": pointers}}
        }
        codes = [
            (
                await http.post(
                    "/v1/vfs",
                    json={
                        "name": name,
                        "type": "hf_datasets",
                        "fields": fields,
                    },
                    headers=auth,
                )
            ).status_code,
            (
                await http.post(
                    "/v1/templates",
                    json={"name": name, "config": uses},
                    headers=auth,
                )
            ).status_code,
            (await http.delete(f"/v1/vfs/{name}", headers=auth)).status_code,
            (await http.get(template, headers=auth)).status_code,
            (await http.delete(template, headers=auth)).status_code,
        ]
        report.check(
            f"{server.key} server.entry_outlives_template",
            codes,
            want["entry_outlives_template"][d.name],
        )
        policy = f"/v1/policies/{name}.py"
        source = {"source": "pass\n"}
        codes = [
            (
                await http.post(
                    "/v1/policies",
                    json={"name": f"{name}.py", **source},
                    headers=auth,
                )
            ).status_code,
            (await http.get("/v1/policies", headers=auth)).status_code,
            (await http.get(policy, headers=auth)).status_code,
            (await http.put(policy, json=source, headers=auth)).status_code,
            (await http.delete(policy, headers=auth)).status_code,
        ]
        report.check(
            f"{server.key} server.policies", codes, want["policies"][d.name]
        )
        for route in (
            "/v1/connections",
            "/v1/vfs",
            "/v1/tools",
            "/v1/machines",
        ):
            entry = f"{route}/{name}"
            unknown = {"name": name, "type": "nope", "fields": {}}
            codes = [
                (await http.get(route, headers=auth)).status_code,
                (await http.get(f"{route}/types", headers=auth)).status_code,
                (
                    await http.post(route, json=unknown, headers=auth)
                ).status_code,
                (await http.get(entry, headers=auth)).status_code,
                (
                    await http.put(entry, json={"fields": {}}, headers=auth)
                ).status_code,
                (await http.delete(entry, headers=auth)).status_code,
            ]
            report.check(
                f"{server.key} server.entries {route}",
                codes,
                want["entries"][d.name],
            )
        if d.name != "jwt":
            report.check(
                f"{server.key} server.shared_connection",
                await shared_connection(http, auth, name),
                want["shared_connection"],
            )
        report.check(
            f"{server.key} server.no_secret_stores",
            (await http.get("/v1/stores", headers=auth)).status_code,
            404,
        )
        stop = await http.post("/v1/daemon/shutdown", headers=auth)
        report.check(
            f"{server.key} server.shutdown",
            stop.status_code,
            want["shutdown"][d.name],
        )
    deadline = time.monotonic() + 15
    state = "serving"
    while time.monotonic() < deadline:
        if not d.ready():
            state = "exited"
            break
        if d.name != "dev" and time.monotonic() > deadline - 13:
            break
        await asyncio.sleep(0.2)
    report.check(
        f"{server.key} server.after_shutdown",
        state,
        want["after_shutdown"][d.name],
    )


async def capture_token(
    port: int, seen: list[str]
) -> asyncio.base_events.Server:
    """A stand-in remote server that records the Authorization it gets."""

    async def answer(
        reader: asyncio.StreamReader, writer: asyncio.StreamWriter
    ) -> None:
        head = (await reader.readuntil(b"\r\n\r\n")).decode(errors="replace")
        found = [
            line.split(":", 1)[1].strip()
            for line in head.split("\r\n")
            if line.lower().startswith("authorization:")
        ]
        seen.append(found[0] if found else "")
        writer.write(
            b"HTTP/1.1 200 OK\r\ncontent-type: application/json\r\n"
            b"content-length: 2\r\nconnection: close\r\n\r\n[]"
        )
        await writer.drain()
        writer.close()

    return await asyncio.start_server(
        answer, host=["127.0.0.1", "::1"], port=port
    )


async def lifecycle(
    host: str, root: Path, recorder: Recorder, report: Report
) -> None:
    """The CLI's own daemon: spawn, status, restart, stop, kill, idle exit,
    config, the stdio relays, and a remote URL.

    Args:
        host (str): ``python`` or ``typescript``.
        root (Path): a private directory.
        recorder (Recorder): where the commands run go.
        report (Report): the report.
    """
    from deploy import RAM, ssh_keys
    from mcp import Client, StdioServerParameters

    root.mkdir(parents=True, exist_ok=True)
    ssh_keys(root)
    port, ssh_port = free_port(), free_port()
    url = f"http://127.0.0.1:{port}"
    home = root / "home"
    env = {
        **clean_env(),
        "MIRAGE_HOME": str(home),
        "MIRAGE_DAEMON_URL": url,
        "MIRAGE_DAEMON_PORT": str(port),
        "MIRAGE_IDLE_GRACE_SECONDS": "600",
        "MIRAGE_TEST_GH_TOKEN": "ghp_test_host_value",
        "MIRAGE_SSH_PORT": str(ssh_port),
        "MIRAGE_SSH_HOST_KEY_FILE": str(root / "host_key"),
        "MIRAGE_SSH_AUTHORIZED_KEYS": str(root / "authorized_keys"),
    }
    config = root / "ram.yaml"
    config.write_text(RAM)
    got: dict[str, str] = {}

    async def cli(
        *args: str,
        use: dict[str, str] | None = None,
        tty: bool = False,
        stdin: bytes = b"",
    ) -> tuple[int, str, str]:
        recorder.command(host, args)
        return await run(
            mirage_cli(host, *args), use or env, stdin=stdin, tty=tty
        )

    def alive(at: str = url) -> bool:
        try:
            return httpx.get(f"{at}/v1/health", timeout=1).status_code == 200
        except httpx.TransportError:
            return False

    async def gone(at: str = url, timeout: float = 15) -> bool:
        deadline = time.monotonic() + timeout
        while alive(at):
            if time.monotonic() > deadline:
                return False
            await asyncio.sleep(0.2)
        return True

    def listed() -> dict[str, str]:
        token = (home / "auth_token").read_text().strip()
        return {
            w["id"]: w["status"]
            for w in httpx.get(
                f"{url}/v1/workspaces",
                headers={"Authorization": f"Bearer {token}"},
            ).json()["items"]
        }

    def ids() -> list[str]:
        return sorted(i for i, s in listed().items() if s == "running")

    version = await cli("--version")
    short = await cli("-V")
    got["version_flags"] = (
        "ok"
        if version == short
        and version[0] == 0
        and not version[2]
        and re.fullmatch(r"\d+\.\d+\.\d+[\w.+-]*\n", version[1])
        else "invalid"
    )
    malformed = root / "malformed"
    malformed.mkdir()
    for defect in ('auth_token "hidden"', 'auth_token = "hidden" extra'):
        (malformed / "config.toml").write_text(f"[daemon]\n{defect}\n")
        code, out, err = await cli(
            "daemon",
            "config",
            "list",
            use={**env, "MIRAGE_HOME": str(malformed)},
        )
        if code != 2 or out or "malformed" not in err or "hidden" in err:
            got["config_malformed_token"] = "unsafe or accepted"
            break
    else:
        got["config_malformed_token"] = "rejected"
    code, _, _ = await cli("daemon", "status")
    got["status_without_daemon"] = str(code)
    code, _, _ = await cli("workspace", "list")
    got["list_without_daemon"] = (
        f"{code} {'started' if alive() else 'not started'}"
    )
    code, _, err = await cli("workspace", "create", str(config), "--id", "a")
    got["create_starts_the_daemon"] = f"{code} {'running' if alive() else err}"
    code, out, _ = await cli("daemon", "status")
    status = json.loads(out)
    got["status_reports"] = (
        f"running={status['running']} workspaces={status['workspaces']}"
    )
    ssh = [
        "ssh",
        "-F",
        "/dev/null",
        "-o",
        "IdentitiesOnly=yes",
        "-o",
        "BatchMode=yes",
        "-o",
        "StrictHostKeyChecking=no",
        "-o",
        "UserKnownHostsFile=/dev/null",
        "-o",
        "LogLevel=ERROR",
        "-p",
        str(ssh_port),
        "-i",
        str(root / "id_plain"),
    ]
    _, out, _ = await run([*ssh, "-T", "a@127.0.0.1", "echo ok"])
    got["ssh_is_on"] = out
    await cli("daemon", "restart")
    got["restart_stops"] = "running" if alive() else "stopped"
    await cli("workspace", "create", str(config), "--id", "b")
    got["restart_stops_workspaces"] = " ".join(
        f"{i}:{s}" for i, s in sorted(listed().items())
    )
    await cli("daemon", "restart", "--eager")
    got["restart_eager"] = (
        f"{'running' if alive() else 'stopped'} {len(ids()) if alive() else '-'}"
    )
    await cli("daemon", "stop")
    code, _, _ = await cli("daemon", "status")
    got["stop"] = f"{code} {'stopped' if not alive() else 'running'}"
    await cli("workspace", "create", str(config), "--id", "c")
    await cli("daemon", "kill")
    got["kill"] = "killed" if await gone() else "still running"
    idle = {**env, "MIRAGE_IDLE_GRACE_SECONDS": "1"}
    await cli("workspace", "create", str(config), "--id", "d", use=idle)
    await cli("workspace", "delete", "d", use=idle)
    got["idle_exit"] = "exited" if await gone() else "still running"

    # A create that reaches a daemon on its way out. A shutdown that lets a
    # running line end keeps answering meanwhile, and says that it is
    # shutting down: the CLI waits for it to go and starts another.
    drains = {**env, "MIRAGE_GRACEFUL_TIMEOUT": "3"}
    await cli("workspace", "create", str(config), "--id", "drains", use=drains)
    busy = asyncio.create_task(
        cli("shell", "-w", "drains", "-c", "sleep 30", use=drains)
    )
    token = (home / "auth_token").read_text().strip()
    auth = {"Authorization": f"Bearer {token}"}
    running = False
    deadline = time.monotonic() + 15
    while not running and time.monotonic() < deadline:
        await asyncio.sleep(0.2)
        lines = httpx.get(f"{url}/v1/workspaces/drains/lines", headers=auth)
        running = any(
            line["ended_at"] is None for line in lines.json()["items"]
        )
    if running:
        httpx.post(f"{url}/v1/daemon/shutdown", headers=auth)
        said = httpx.get(f"{url}/v1/daemon/ready").json()["status"]
        code, _, err = await cli(
            "workspace", "create", str(config), "--id", "after"
        )
        got["create_as_the_daemon_goes"] = (
            f"{said} {code} "
            f"{' '.join(ids()) if alive() else err.strip()[-120:]}"
        )
        await busy
    else:
        # With no line to drain the daemon exits at once, and the create
        # would pass by starting another without ever being refused.
        code, _, err = await busy
        got["create_as_the_daemon_goes"] = (
            f"no line ran: {code} {err.strip()[-120:]}"
        )
    await cli("workspace", "delete", "after")

    await cli("workspace", "create", str(config), "--id", "e")
    unnamed = root / "unnamed.yaml"
    unnamed.write_text(RAM)
    argv = mirage_cli(host, "mcp", str(unnamed))
    recorder.command(host, ("mcp",))
    async with Client(
        StdioServerParameters(
            command=argv[0], args=argv[1:], env=env, cwd=str(ROOT)
        )
    ) as client:
        await client.list_tools()
        during = len(ids())
    deadline = time.monotonic() + 15
    while len(ids()) != 1 and time.monotonic() < deadline:
        await asyncio.sleep(0.2)
    got["mcp_unnamed"] = f"{during} {len(ids())}"
    named = root / "named.yaml"
    named.write_text(
        '{"workspace_id": "named", "mounts": {"/": {"vfs": "ram", "mode": "write"}}}\n'
    )
    argv = mirage_cli(host, "mcp", str(named))
    for _ in range(2):
        async with Client(
            StdioServerParameters(
                command=argv[0], args=argv[1:], env=env, cwd=str(ROOT)
            )
        ) as client:
            await client.call_tool("shell", {"command": "echo kept >> /k"})
    _, out, _ = await cli(
        "shell", "--json", "-w", "named", "-c", "cat /k", tty=True
    )
    got["mcp_named"] = json.loads(out)["stdout"]
    code, _, _ = await cli("mcp", "-w", "e", "-s", "nope")
    got["mcp_unknown_session"] = str(code)
    async with RpcStream(mirage_cli(host, "rpc", str(unnamed)), env) as stream:
        reply = await stream.call("initialize", {})
        during = len(ids())
    deadline = time.monotonic() + 15
    while len(ids()) != during - 1 and time.monotonic() < deadline:
        await asyncio.sleep(0.2)
    got["rpc_unnamed"] = (
        f"{'initialized' if 'result' in reply else reply} {during - len(ids())} gone"
    )

    daemon_config = ("daemon", "config")
    _, out, _ = await cli(*daemon_config, "set", "idle_grace_seconds", "45")
    _, out, _ = await cli(*daemon_config, "get", "idle_grace_seconds")
    got["config_set_get"] = str(json.loads(out)["idle_grace_seconds"])
    _, out, _ = await cli(
        *daemon_config,
        "list",
        "--resolved",
        use={
            **env,
            "MIRAGE_IDLE_GRACE_SECONDS": "9",
            "MIRAGE_TOKEN": "secret",
        },
    )
    resolved = json.loads(out)
    grace = resolved["idle_grace_seconds"]
    got["config_env_wins"] = f"{grace['value']} {grace['origin']}"
    got["config_token_masked"] = str(resolved["auth_token"]["value"])
    await cli(*daemon_config, "unset", "idle_grace_seconds")
    code, _, _ = await cli(*daemon_config, "get", "idle_grace_seconds")
    got["config_unset"] = str(code)
    code, _, _ = await cli(*daemon_config, "set", "typo_key", "1")
    got["config_unknown_key"] = str(code)
    await cli("daemon", "stop")
    moved = free_port()
    plain = {
        k: v
        for k, v in env.items()
        if k not in ("MIRAGE_DAEMON_URL", "MIRAGE_DAEMON_PORT")
    }
    await cli(*daemon_config, "set", "port", str(moved), use=plain)
    await cli(*daemon_config, "set", "allowed_hosts", "127.0.0.1", use=plain)
    hosts = {
        **plain,
        "MIRAGE_ALLOWED_HOSTS": "evil.example",
    }
    await cli("workspace", "create", str(config), "--id", "f", use=hosts)
    got["config_port_moves"] = (
        "answers" if alive(f"http://127.0.0.1:{moved}") else "silent"
    )
    evil = httpx.get(
        f"http://127.0.0.1:{moved}/v1/health",
        headers={"Host": "evil.example"},
        timeout=5,
    )
    got["allowed_hosts_env_wins"] = str(evil.status_code)
    await cli("daemon", "stop", use=hosts)
    for key in ("port", "allowed_hosts"):
        await cli(*daemon_config, "unset", key, use=plain)
    (home / "config.toml").write_text("[daemon\n")
    code, _, _ = await cli("workspace", "create", str(config), "--id", "g")
    got["config_malformed"] = str(code)
    (home / "config.toml").write_text("")

    remote = {**env, "MIRAGE_DAEMON_URL": "http://mirage.invalid:8765"}
    code, _, _ = await cli(
        "workspace", "create", str(config), "--id", "h", use=remote
    )
    got["remote_never_spawns"] = (
        f"{code} {'started' if alive() else 'not started'}"
    )
    capture_port = free_port()
    seen: list[str] = []
    capture = await capture_token(capture_port, seen)
    try:
        await cli(
            "workspace",
            "list",
            use={
                **env,
                "MIRAGE_DAEMON_URL": f"http://localhost.:{capture_port}",
            },
        )
    finally:
        capture.close()
        await capture.wait_closed()
    got["remote_gets_no_token_file"] = (
        "no token sent" if seen and not any(seen) else f"sent {seen!r}"
    )

    await cli("workspace", "create", str(config), "--id", "i")
    tty_code, _, _ = await cli("shell", "-w", "i", "-c", "exit 3", tty=True)
    piped_code, _, _ = await cli(
        "workspace", "shell", "-w", "i", "-c", "exit 3"
    )
    got["shell_exit_status"] = f"{tty_code} {piped_code}"
    _, out, _ = await cli(
        "shell", "-c", "echo current", use={**env, "MIRAGE_WORKSPACE": "i"}
    )
    got["workspace_env"] = out
    token = (home / "auth_token").read_text().strip().encode()
    await cli("login", url, "--name", "spare", "--token", "-", stdin=token)

    async def contexts() -> str:
        _, out, _ = await cli("context", "list")
        return " ".join(
            ("*" if c["current"] else "") + c["name"] for c in json.loads(out)
        )

    got["context_list"] = await contexts()
    await cli("context", "use", "local")
    code, _, _ = await cli(
        "workspace", "list", use={**env, "MIRAGE_CONTEXT": "spare"}
    )
    got["context_once"] = f"{code} {await contexts()}"
    await cli("context", "delete", "spare")
    got["context_delete"] = await contexts()

    rule = root / "guard.py"
    rule.write_text("def check(call):\n    return None\n")
    await cli("policy", "create", "guard.py", "--source", f"@{rule}")
    await cli("policy", "update", "guard.py", "--source", "pass\n")
    _, out, _ = await cli("policy", "get", "guard.py")
    source = json.loads(out)["source"].strip()
    await cli("policy", "delete", "guard.py")
    _, out, _ = await cli("policy", "list")
    got["policy_round_trip"] = f"{source} {len(json.loads(out))}"
    await cli("connection", "types", "github")
    await cli(
        "connection",
        "create",
        "work",
        "--type",
        "github",
        "--secret",
        "token=env://MIRAGE_TEST_GH_TOKEN",
    )
    bindings = root / "bindings.yaml"
    bindings.write_text(
        "mounts: {}\ntools:\n  gh: {source: {cli: gh}, connection: work}\n"
    )
    code, _, _ = await cli("workspace", "create", str(bindings), "-w", "demo")
    _, out, _ = await cli("connection", "get", "work")
    detail = json.loads(out)
    private = (
        "MIRAGE_TEST_GH_TOKEN" not in out and "ghp_test_host_value" not in out
    )
    got["connection_reference"] = (
        f"{code} {detail['credential_sources']['token']} "
        f"{','.join(detail['workspaces'])} {private}"
    )
    await cli("workspace", "delete", "demo")
    code, _, _ = await cli(
        "connection",
        "update",
        "work",
        "--secret",
        "token",
        stdin=b"next-token\n",
    )
    _, out, _ = await cli("connection", "get", "work")
    entry = json.loads(out)
    await cli("connection", "delete", "work")
    _, out, _ = await cli("connection", "list")
    got["connection_round_trip"] = (
        f"{code} {entry['type']} {','.join(entry['sealed'])} "
        f"{len(entry['config'])} {len(json.loads(out)['items'])}"
    )
    await cli("vfs", "types", "hf_datasets")
    await cli(
        "vfs",
        "create",
        "data",
        "--type",
        "hf_datasets",
        "--set",
        "repo_id=r",
        "--secret",
        "token",
        stdin=b"t\n",
    )
    await cli("vfs", "update", "data", "--set", "repo_id=r2")
    _, out, _ = await cli("vfs", "get", "data")
    entry = json.loads(out)
    await cli("vfs", "delete", "data")
    _, out, _ = await cli("vfs", "list")
    got["vfs_round_trip"] = (
        f"{entry['config']['repo_id']} {','.join(entry['sealed'])} "
        f"{len(json.loads(out)['items'])}"
    )
    refused = []
    for kind in ("tool", "machine"):
        codes = [
            (await cli(kind, "types"))[0],
            (await cli(kind, "list"))[0],
            (await cli(kind, "create", "nope"))[0],
            (await cli(kind, "get", "nope"))[0],
            (await cli(kind, "update", "nope", "--set", "a=b"))[0],
            (await cli(kind, "delete", "nope"))[0],
        ]
        refused.append(f"{kind}:{''.join(map(str, codes))}")
    got["entries_refuse_unknown"] = " ".join(refused)
    _, out, _ = await cli(
        "api", "/v1/workspaces/i/shell", "--command", "echo api"
    )
    got["api_sends_fields"] = json.loads(out)["stdout"]
    _, out, _ = await cli("api", "/v1/workspaces/i/logs?limit=1")
    got["api_keeps_the_route_query"] = str(len(json.loads(out)["items"]))
    code, _, _ = await cli("api", "https://mirage.invalid/v1/workspaces")
    got["api_takes_only_a_route"] = str(code)
    code, _, _ = await cli("workspace", "get", "nope")
    got["unknown_workspace"] = str(code)
    code, _, _ = await cli("workspace", "load", "--key", "ghost.tar")
    got["no_snapshot_store"] = str(code)
    taken = root / "taken.yaml"
    taken.write_text(
        '{"workspace_id": "i", "mounts": {"/": {"vfs": "ram", "mode": "read"}}}\n'
    )
    code, _, err = await cli("mcp", str(taken))
    got["mcp_name_taken"] = (
        f"{code} {'already exists' if 'already exists' in err else err.strip()[-120:]}"
    )
    interpolated = root / "interpolated.yaml"
    interpolated.write_text(
        "mounts:\n  /:\n    vfs: ram\n    mode: ${MOUNT_MODE_FROM_ENV}\n"
    )
    await cli(
        "workspace",
        "create",
        str(interpolated),
        "--id",
        "j",
        use={**env, "MOUNT_MODE_FROM_ENV": "write"},
    )
    _, out, _ = await cli("workspace", "get", "j")
    got["config_interpolates_cli_env"] = " ".join(
        m["mode"] for m in json.loads(out)["mounts"] if m["prefix"] == "/"
    )
    code, _, _ = await cli(
        "workspace", "create", str(interpolated), "--id", "k"
    )
    got["missing_variable_fails_first"] = (
        f"{code} {'created' if 'k' in ids() else 'not created'}"
    )
    await cli("daemon", "stop")

    for key, want in CASES["lifecycle"].items():
        report.check(f"{host} lifecycle.{key}", got.get(key), want)


NATIVE_ROUTE_PREFIXES = ("/v1", "/.well-known")


def python_routes() -> set[tuple[str, str]]:
    found = set()
    for route in build_app().routes:
        methods = getattr(route, "methods", None) or (
            ("GET",) if isinstance(route, WebSocketRoute) else ()
        )
        for method in methods:
            if method not in ("HEAD", "OPTIONS") and route.path.startswith(
                NATIVE_ROUTE_PREFIXES
            ):
                found.add((method, re.sub(r"\{[^}]+\}", "{}", route.path)))
    return found


def typescript_routes() -> set[tuple[str, str]]:
    out = subprocess.run(
        ["node", "--import", "tsx", "access/serve.ts", "--routes"],
        cwd=ROOT / "integ",
        env={**clean_env(), "MIRAGE_HOME": tempfile.mkdtemp()},
        capture_output=True,
        text=True,
        check=True,
        timeout=120,
    ).stdout
    lines = json.loads(out.strip().splitlines()[-1])
    found: set[tuple[str, str]] = set()
    stack: list[str] = []
    for line in lines:
        match = re.match(
            r"^((?:│   |    )*)(?:├── |└── )(\S+) \(([^)]*)\)", line
        )
        if not match:
            continue
        depth = len(match.group(1)) // 4
        stack = stack[:depth] + [re.sub(r":[^/]+", "{}", match.group(2))]
        path = "".join(stack)
        if not path.startswith(NATIVE_ROUTE_PREFIXES):
            continue
        for method in match.group(3).split(", "):
            if method not in ("HEAD", "OPTIONS"):
                found.add((method, path))
    return found


def gate_routes(recorder: Recorder, keys: list[str], report: Report) -> None:
    py, ts = python_routes(), typescript_routes()
    report.check("routes.python_equals_typescript", sorted(py ^ ts), [])
    for key in keys:
        hits = recorder.requests.get(key, set())
        missing = []
        for method, path in sorted(py):
            pattern = "^" + re.escape(path).replace(r"\{\}", "[^/]+") + "$"
            if not any(m == method and re.match(pattern, p) for m, p in hits):
                missing.append(f"{method} {path}")
        report.check(f"{key} routes.missing", missing, [])


def python_commands() -> set[str]:
    from typer.main import get_command

    from mirage.cli.main import app

    def walk(command: Any, words: list[str]) -> list[str]:
        subs = getattr(command, "commands", None)
        if not subs:
            return [" ".join(words)]
        return [
            leaf
            for name, sub in subs.items()
            if not sub.hidden
            for leaf in walk(sub, [*words, name])
        ]

    return set(walk(get_command(app), []))


def typescript_commands() -> set[str]:
    def listed(*words: str) -> list[str]:
        out = subprocess.run(
            mirage_cli("typescript", *words, "--help"),
            capture_output=True,
            text=True,
            timeout=60,
        ).stdout
        names, inside = [], False
        for line in out.splitlines():
            if line.startswith("Commands:"):
                inside = True
                continue
            command = re.match(r"^  (\S+)", line) if inside else None
            if command and command.group(1) != "help":
                names.append(command.group(1).split("|")[0])
            elif inside and not line.strip():
                inside = False
        return names

    found = set()
    for name in listed():
        subs = listed(name)
        if not subs:
            found.add(name)
        for sub in subs:
            if (name, sub) in NESTED_GROUPS:
                found |= {f"{name} {sub} {leaf}" for leaf in listed(name, sub)}
            else:
                found.add(f"{name} {sub}")
    return found


def gate_commands(
    recorder: Recorder, hosts: list[str], report: Report
) -> None:
    py, ts = python_commands(), typescript_commands()
    report.check("cli.python_equals_typescript", sorted(py ^ ts), [])
    for host in hosts:
        missing = sorted(py - recorder.commands.get(host, set()))
        report.check(f"{host} cli.missing", missing, [])


def gate_ops(report: Report) -> None:
    table = CASES["ops"]
    implemented = {
        cls.name: cls.OPS
        for cls in (
            InAppPython,
            Http,
            Cli,
            Mcp,
            McpStdio,
            Rpc,
            RpcStdio,
            Ssh,
            SshProxy,
        )
    }
    report.check("ops.inapp_hosts_match", InAppTypeScript.OPS, InAppPython.OPS)
    for access, ops in implemented.items():
        listed = {
            op
            for op, accesses in table.items()
            if access in accesses and op not in ("auth", "server")
        }
        report.check(f"ops.{access}", sorted(ops), sorted(listed))
    covered = {s["op"] for s in CASES["suites"]}
    report.check(
        "ops.every_op_has_a_suite",
        sorted(set(table) - covered - {"auth", "server"}),
        [],
    )
    rows: dict[str, list[str]] = {}
    header: list[str] = []
    for line in OVERVIEW.read_text().splitlines():
        if not line.startswith("|"):
            continue
        cells = [c.strip() for c in line.strip("|").split("|")]
        if cells[0] == "" and "In-app" in cells:
            header = cells
        elif (
            header
            and len(cells) == len(header)
            and not set(cells[0]) <= {"-", " "}
        ):
            rows[cells[0]] = cells
    for label, op in CASES["matrix"].items():
        cells = rows.get(label)
        if cells is None:
            report.check(f"ops.matrix.{label}", "missing row", "a row")
            continue
        shown = set()
        for column, cell in zip(header[1:], cells[1:], strict=True):
            if cell not in ("–", "-") and not cell.startswith("via"):
                shown |= set(COLUMNS[column])
        report.check(
            f"ops.matrix.{label}", sorted(shown), sorted(set(table[op]))
        )


async def quiet_lines(server: Server) -> None:
    """Run each ``TURNS`` line ``TURNS_LINES`` times, one at a time, in a
    workspace of its own.

    Nothing else runs on that workspace's loop meanwhile, so the turns
    ``serve.py`` counts for each are what one line costs it.

    Args:
        server (Server): the running deployment.
    """
    d = server.d
    async with httpx.AsyncClient(
        base_url=d.url,
        timeout=30,
        headers={"Authorization": f"Bearer {d.bearer()}"},
        event_hooks={"request": [server.recorder.hook(server.key)]},
    ) as http:
        for command, wid, _ in TURNS.values():
            created = await http.post(
                "/v1/workspaces", json={"id": wid, "config": {"mounts": {}}}
            )
            created.raise_for_status()
            for _ in range(TURNS_LINES):
                reply = await http.post(
                    f"/v1/workspaces/{wid}/shell",
                    json={"command": command, "record": False},
                )
                reply.raise_for_status()
                assert reply.json()["exit_code"] == 0, reply.json()
            (await http.delete(f"/v1/workspaces/{wid}")).raise_for_status()


def loop_turns(key: str, path: Path, report: Report) -> None:
    """Check how many turns of its workspace's loop each quiet line took.

    A line in another session of a busy workspace waits a yield of the
    busy line per turn of the loop it shares, so turns are what a line
    costs its neighbours. ``serve.py`` counts them per shell request and
    writes them as the server stops; the median of each ``quiet_lines``
    line must stay within its ``TURNS`` budget. ``echo`` took 16 before
    the turns spent joining event waiters and on a separate session-load
    call were cut, then 10, then 8 once the shell execution, the line
    and its process started eagerly, and takes 7 now that its wait on
    itself and its cancel event wakes it as either ends: the rest is
    the hand-off between the server's loop and the workspace's. The
    pipeline also closes output and activity streams, which a plain
    ``echo`` never opens: it took 30, then 15, and takes 14; 17 with
    each wait for a forked child behind ``asyncio.shield``, 23 with its
    output streams' close started a turn late again and 24 with no
    close started eagerly.

    A count is the line's code alone: ``loop_turns.py`` runs a quiet
    line with no time-driven yield, which would add three turns each
    time the line outlived two GIL switch intervals, on a loaded runner
    and not on a quiet one. So a budget is its count and two more for
    the hand-off, which lands a turn apart now and then, and a line
    the code makes three turns longer fails here on every run. A
    streamed request is left out, since its output crosses to the
    server's own loop and its turns follow that hand-off more than the
    line.

    Args:
        key (str): the server, as ``host/deployment``.
        path (Path): the counts the server wrote.
        report (Report): the run's report.
    """
    written = json.loads(path.read_text()) if path.exists() else {}
    for scope, (command, wid, budget) in TURNS.items():
        counts = sorted(written.get(wid, []))
        median = counts[len(counts) // 2] if counts else None
        if budget is not None:
            report.check(
                f"{key} server.loop_turns.{scope}",
                len(counts) == TURNS_LINES
                and median is not None
                and median <= budget,
                True,
            )
        if counts:
            report.note(
                f"{key} {command!r} took {median} turns of its loop"
                f" ({counts[0]}-{counts[-1]} over {len(counts)} lines)"
            )


def loop_lag(key: str, path: Path, report: Report) -> None:
    """Print how late a deployed server's loop ran over the whole run.

    ``serve.py`` and ``serve.ts`` write the summary as the server stops;
    no file, or no samples, means the timer never ran or the server did
    not stop cleanly.

    Args:
        key (str): the server, as ``host/deployment``.
        path (Path): the summary the server wrote.
        report (Report): the run's report.
    """
    lag = json.loads(path.read_text()) if path.exists() else {}
    report.check(f"{key} server.loop_lag", lag.get("samples", 0) > 0, True)
    if lag:
        report.note(
            f"{key} loop lag p50 {lag['p50_ms']} ms, p99 {lag['p99_ms']} ms,"
            f" max {lag['max_ms']} ms, {lag['stalls']} stalls,"
            f" gc {lag['gc_ms']} ms over {lag['samples']} samples"
        )


async def main(args: argparse.Namespace) -> int:
    report = Report()
    hosts = args.host or list(HOSTS)
    deployments = args.deployment or list(DEPLOYMENTS)
    wanted = set(args.access or ACCESSES)
    full = not (args.host or args.access)
    if args.print:
        with (
            tempfile.TemporaryDirectory(prefix="mirage-access-") as tmp,
            snapshot_store() as store,
        ):
            await in_app(hosts[0], Path(tmp), store, report, printing=True)
        return 0
    gate_ops(report)
    recorder = Recorder()
    issuer = Issuer()
    keys: list[str] = []
    with (
        tempfile.TemporaryDirectory(prefix="mirage-access-") as tmp,
        snapshot_store() as store,
        issuer.serving(),
    ):

        async def run_host(host: str) -> None:
            scratch = Path(tmp) / host
            if "inapp" in wanted:
                await in_app(
                    host, scratch / "inapp", store, report, printing=False
                )
            if wanted == {"inapp"}:
                return
            for name in deployments:
                async with deployed(
                    name, host, scratch / name, issuer, store
                ) as d:
                    server = Server(d, recorder)
                    keys.append(server.key)
                    await through_accesses(
                        server,
                        scratch / name / "scratch",
                        wanted,
                        report,
                        args.suite_jobs,
                    )
                    await auth(server, issuer, wanted, report)
                    if "cli" in wanted:
                        await login(server, scratch / name / "login", report)
                    if name != "dev" and "cli" in wanted:
                        await cross_host(server, recorder, report)
                    if "cli" in wanted:
                        await codex_exec(server, report)
                    await isolation(server, report)
                    if name != "dev":
                        await trace_parents(
                            server, scratch / name / "trace", wanted, report
                        )
                    if name != "dev" and host == "python":
                        await quiet_lines(server)
                    await server_checks(server, report)
                if name != "dev":
                    loop_lag(server.key, d.loop_lag, report)
                if name != "dev" and host == "python":
                    loop_turns(server.key, d.loop_turns, report)
            if "dev" in deployments and "cli" in wanted:
                await lifecycle(host, scratch / "lifecycle", recorder, report)

        if args.host_jobs == 1:
            for host in hosts:
                await run_host(host)
        else:
            # Drain both hosts before surfacing an exception, so a failing
            # host cannot leave its sibling using a stopped store or issuer.
            results = await asyncio.gather(
                *(run_host(host) for host in hosts), return_exceptions=True
            )
            for result in results:
                if isinstance(result, BaseException):
                    raise result
        if full and keys:
            gate_routes(recorder, keys, report)
        if full and "dev" in deployments:
            gate_commands(recorder, hosts, report)
    print(f"{report.passed} passed, {len(report.failures)} failed")
    return 1 if report.failures else 0


def at_least_one(value: str) -> int:
    """An argument that counts workers, refused below one: a semaphore
    with no permits would hold every suite forever.

    Args:
        value (str): the argument as typed.
    """
    jobs = int(value)
    if jobs < 1:
        raise argparse.ArgumentTypeError(f"must be at least 1, not {jobs}")
    return jobs


def parse() -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description=__doc__,
        formatter_class=argparse.RawDescriptionHelpFormatter,
    )
    parser.add_argument("--host", action="append", choices=HOSTS)
    parser.add_argument("--host-jobs", type=int, choices=(1, 2), default=1)
    parser.add_argument("--suite-jobs", type=at_least_one, default=1)
    parser.add_argument("--deployment", action="append", choices=DEPLOYMENTS)
    parser.add_argument("--access", action="append", choices=ACCESSES)
    parser.add_argument(
        "--print",
        action="store_true",
        help="print the in-app answers for pinning",
    )
    return parser.parse_args()


if __name__ == "__main__":
    sys.exit(asyncio.run(main(parse())))
