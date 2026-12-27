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
"""One adapter per access, each speaking only what its protocol has.

An access is a way into a workspace: in-app, HTTP, the CLI, MCP over
HTTP and ``mirage mcp``, RPC over HTTP and ``mirage rpc``, and SSH. Each
adapter turns a case's input into a call through its access and the
reply into the canonical answer the corpus pins, so every access is
compared with the in-app answer. ``OPS`` names the operations an access
has; the runner checks them against the corpus's ops table.
"""

import asyncio
import base64
import json
import os
import re
import shlex
import signal
import time
from collections.abc import AsyncIterator, Awaitable, Callable
from pathlib import Path
from typing import Any
from urllib.parse import quote, urlencode

import httpx
import httpx2
import websockets
from deploy import ROOT, SEED, Deployment, mirage_cli
from mcp import Client, StdioServerParameters
from mcp.client.streamable_http import streamable_http_client

from mirage import Workspace
from mirage.errors.classify import classify
from mirage.policy.types import Outcome
from mirage.server.io_serde import answered, checked, explanation_to_dict
from mirage.server.vfs_calls import BYTES, FLAG, VFS_CALL_BY_NAME
from mirage.server.workspace_config import build_workspace_from_config
from mirage.vfs.s3.config import S3Config

Answer = dict[str, Any]
CLI_GROUPS = (
    "workspace",
    "daemon",
    "context",
    "policy",
    "connection",
    "vfs",
    "tool",
    "machine",
)
# A group inside a group: its commands are three words.
NESTED_GROUPS = (
    ("daemon", "config"),
    ("workspace", "session"),
    ("workspace", "tools"),
    ("workspace", "vfs"),
)
WAITED = "the line waited for all of its input"
# A case line touches BEGUN as it starts; a cancel case's line then sleeps
# CANCEL_SLEEP seconds and touches LEAKED. A session of WATCH's looks.
BEGUN = "/begun"
LEAKED = "/leaked"
CANCEL_SLEEP = 5
WATCH = "watch"
HELD = "the access held the output until the line ended"
STREAM_WAIT = 10.0
BESIDE_WAIT = 20.0
UNSTARTED = "the line beside never started"
BEHIND = "the line ran behind the held one"


def shell_answer(stdout: str, stderr: str, code: int) -> Answer:
    """A line's answer as the shell tool gives it.

    Args:
        stdout (str): the line's stdout.
        stderr (str): the line's stderr.
        code (int): its exit status.

    Returns:
        Answer: stdout, then stderr, and whether it failed.
    """
    text = f"{stdout}\n{stderr}" if stdout and stderr else stdout or stderr
    return {"text": text, "is_error": code != 0}


def io_answer(reply: dict[str, Any]) -> Answer:
    return shell_answer(
        reply["stdout"], reply["stderr"], int(reply["exit_code"])
    )


def shell_params(command: str, cwd: str | None) -> dict[str, Any]:
    return {"command": command, **({"cwd": cwd} if cwd else {})}


async def rpc_answer(reply: Awaitable[dict[str, Any]]) -> Answer:
    return io_answer(rpc_result(await reply))


async def streamed_answer(
    reply: httpx.Response,
    gate: "Gate | None" = None,
    on_line: Callable[[str], Awaitable[None]] | None = None,
) -> Answer:
    streams: dict[str, list[bytes]] = {"stdout": [], "stderr": []}
    completed: dict[str, Any] | None = None
    reply.raise_for_status()
    assert reply.headers["content-type"].startswith("application/x-ndjson")
    async for line in reply.aiter_lines():
        record = json.loads(line)
        assert completed is None, "output arrived after the completion record"
        if "line_id" in record:
            assert on_line is not None
            await on_line(record["line_id"])
        elif "stream" in record:
            data = base64.b64decode(record["data"], validate=True)
            assert len(data) <= 16 * 1024
            streams[record["stream"]].append(data)
            if gate is not None:
                await gate.open()
        else:
            completed = record
    assert completed is not None, "stream ended without completion"
    assert completed["status"] == "done", completed
    return shell_answer(
        b"".join(streams["stdout"]).decode(),
        b"".join(streams["stderr"]).decode(),
        int(completed["result"]["exit_code"]),
    )


def tool_answer(reply: dict[str, Any]) -> Answer:
    return {"text": reply["text"], "is_error": bool(reply["is_error"])}


def stdin_bytes(spec: str | dict[str, Any]) -> bytes:
    """A case's stdin: a string, or ``{"repeat", "times"}`` for bulk.

    Args:
        spec (str | dict[str, Any]): the case's ``stdin``.

    Returns:
        bytes: the bytes to send.
    """
    if isinstance(spec, str):
        return spec.encode()
    return (spec["repeat"] * spec["times"]).encode()


async def beside_answer(
    run: Callable[[str, str | None], Awaitable[Answer]],
    start: Callable[[str, str], Awaitable[Awaitable[Answer]]],
    exists: Callable[[str], Awaitable[bool]],
    write: Callable[[str], Awaitable[None]],
    step: dict[str, Any],
) -> Answer:
    """A shell case run while a line with its own cwd still runs beside it.

    The line beside writes ``up`` and then waits for ``go``, which only
    the case's line writes, so the case's line ends only if it ran
    beside the held one rather than behind it. After ``BESIDE_WAIT`` the
    access writes ``go`` itself, so the held line ends, and the case
    answers ``BEHIND``; a case line that fails releases and settles the
    held one before its error is raised.

    Args:
        run (Callable[[str, str | None], Awaitable[Answer]]): runs a line,
            with its own cwd or none, to its answer.
        start (Callable[[str, str], Awaitable[Awaitable[Answer]]]): sends
            a line with its own cwd, returning what its answer awaits on.
        exists (Callable[[str], Awaitable[bool]]): whether a path exists,
            asked from outside any line.
        write (Callable[[str], Awaitable[None]]): writes a path from
            outside any line.
        step (dict[str, Any]): the case's input.
    """
    other = step["beside"]
    held = await start(other["command"], other["cwd"])
    deadline = time.monotonic() + BESIDE_WAIT
    while not await exists(other["up"]):
        if time.monotonic() > deadline:
            await write(other["go"])
            await asyncio.wait_for(held, 60)
            return {"text": UNSTARTED, "is_error": True}
        await asyncio.sleep(0.05)
    try:
        answer = await asyncio.wait_for(
            run(step["command"], None), BESIDE_WAIT
        )
    except TimeoutError:
        await write(other["go"])
        answer = {"text": BEHIND, "is_error": True}
    except Exception:
        await write(other["go"])
        await asyncio.wait_for(
            asyncio.gather(held, return_exceptions=True), 60
        )
        raise
    return {**answer, "beside": await asyncio.wait_for(held, 60)}


def _logs_as_events(
    page: dict[str, Any], vfs: bool, last: int | None
) -> list[dict[str, Any]]:
    events: list[dict[str, Any]] = []
    for item in reversed(page["items"]):
        events.append({"type": "command", "command": item["command"]})
        if vfs:
            events.extend(
                {"type": "vfs", "vfs": call["op"], "path": call["path"]}
                for call in item["mounts"]
            )
        events.append(
            {
                "type": "result",
                "exit_code": item["exit_code"],
                "stdout": item["stdout"],
                "stderr": item["stderr"],
            }
        )
    return events if last is None else events[max(0, len(events) - last) :]


class Recorder:
    """What the run touched: HTTP routes per server and CLI commands."""

    def __init__(self) -> None:
        self.requests: dict[str, set[tuple[str, str]]] = {}
        self.commands: dict[str, set[str]] = {}

    def hook(self, key: str) -> Callable[[Any], Awaitable[None]]:
        seen = self.requests.setdefault(key, set())

        async def record(request: Any) -> None:
            seen.add((request.method, request.url.path))

        return record

    def command(self, host: str, args: tuple[str, ...]) -> None:
        if tuple(args[:2]) in NESTED_GROUPS:
            words = args[:3]
        elif args and args[0] in CLI_GROUPS:
            words = args[:2]
        else:
            words = args[:1]
        self.commands.setdefault(host, set()).add(" ".join(words))


async def run(
    argv: list[str],
    env: dict[str, str] | None = None,
    stdin: bytes | None = b"",
    timeout: float = 120,
    tty: bool = False,
) -> tuple[int, str, str]:
    """Run a command to its end.

    Args:
        argv (list[str]): the command.
        env (dict[str, str] | None): its environment.
        stdin (bytes | None): what to pipe in; ignored with ``tty``.
        timeout (float): seconds before it is killed.
        tty (bool): give it a terminal for stdin instead of a pipe.

    Returns:
        tuple[int, str, str]: exit status, stdout, stderr.
    """
    master = slave = -1
    if tty:
        master, slave = os.openpty()
    process = await asyncio.create_subprocess_exec(
        *argv,
        cwd=ROOT,
        env=env,
        stdin=slave if tty else asyncio.subprocess.PIPE,
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
    )
    if tty:
        os.close(slave)
    try:
        out, err = await asyncio.wait_for(
            process.communicate(None if tty else stdin), timeout
        )
    except TimeoutError:
        process.kill()
        await process.wait()
        raise
    finally:
        if tty:
            os.close(master)
    return (
        process.returncode or 0,
        out.decode(errors="replace"),
        err.decode(errors="replace"),
    )


async def run_raw(
    argv: list[str], env: dict[str, str] | None = None, timeout: float = 120
) -> tuple[int, bytes, str]:
    """Run a command to its end, keeping its stdout as bytes.

    Args:
        argv (list[str]): the command.
        env (dict[str, str] | None): its environment.
        timeout (float): seconds before it is killed.

    Returns:
        tuple[int, bytes, str]: exit status, stdout, stderr.
    """
    process = await asyncio.create_subprocess_exec(
        *argv,
        cwd=ROOT,
        env=env,
        stdin=asyncio.subprocess.DEVNULL,
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
    )
    try:
        out, err = await asyncio.wait_for(process.communicate(), timeout)
    except TimeoutError:
        process.kill()
        await process.wait()
        raise
    return process.returncode or 0, out, err.decode(errors="replace")


class RpcStream:
    """Line-delimited JSON-RPC over ``mirage rpc``'s stdio.

    Args:
        argv (list[str]): the ``mirage rpc`` command.
        env (dict[str, str]): its environment.
    """

    def __init__(self, argv: list[str], env: dict[str, str]) -> None:
        self.argv = argv
        self.env = env
        self.next_id = 0
        self.process: asyncio.subprocess.Process | None = None
        self.early: dict[int, dict[str, Any]] = {}

    async def __aenter__(self) -> "RpcStream":
        self.process = await asyncio.create_subprocess_exec(
            *self.argv,
            cwd=ROOT,
            env=self.env,
            stdin=asyncio.subprocess.PIPE,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
            limit=64 * 1024 * 1024,
        )
        return self

    async def __aexit__(self, *exc: object) -> None:
        assert self.process is not None and self.process.stdin is not None
        self.process.stdin.close()
        await asyncio.wait_for(self.process.wait(), 30)

    async def send(self, message: dict[str, Any]) -> None:
        assert self.process is not None and self.process.stdin is not None
        self.process.stdin.write((json.dumps(message) + "\n").encode())
        await self.process.stdin.drain()

    async def receive(self, request_id: int) -> dict[str, Any]:
        assert self.process is not None and self.process.stdout is not None
        if request_id in self.early:
            return self.early.pop(request_id)
        while True:
            line = await asyncio.wait_for(self.process.stdout.readline(), 60)
            if not line:
                assert self.process.stderr is not None
                err = await self.process.stderr.read()
                raise RuntimeError(f"mirage rpc closed its output: {err!r}")
            reply = json.loads(line)
            if reply.get("id") == request_id:
                return reply
            if isinstance(reply.get("id"), int):
                self.early[reply["id"]] = reply

    async def call(
        self, method: str, params: dict[str, Any]
    ) -> dict[str, Any]:
        self.next_id += 1
        await self.send(rpc_request(self.next_id, method, params))
        return await self.receive(self.next_id)


def rpc_request(
    request_id: int, method: str, params: dict[str, Any]
) -> dict[str, Any]:
    return {
        "jsonrpc": "2.0",
        "id": request_id,
        "method": method,
        "params": params,
    }


def rpc_result(reply: dict[str, Any]) -> dict[str, Any]:
    if "error" in reply:
        raise RuntimeError(f"rpc error: {reply['error']}")
    return reply["result"]


def cli_args(tool: str, args: dict[str, Any]) -> list[str]:
    """A tool's JSON input as its CLI command's words.

    Args:
        tool (str): the tool.
        args (dict[str, Any]): its input.

    Returns:
        list[str]: the flags and operands.
    """
    if tool == "shell":
        return [args["command"]]
    if tool == "read":
        words = [args["path"]]
        for key in ("offset", "limit"):
            if key in args:
                words += [f"--{key}", str(args[key])]
        return words
    if tool == "write":
        return [args["path"], "--content", args["content"]]
    if tool == "edit":
        words = [args["path"], args["old_string"], args["new_string"]]
        return words + (["--replace-all"] if args.get("replace_all") else [])
    if tool == "ls":
        return [args["path"]]
    if tool == "glob":
        return [args["pattern"], args.get("path", "/")]
    if tool == "code_wait":
        return [args["cell_id"]]
    if tool == "code_execute":
        words = [args["runtime"]] if "runtime" in args else []
        return words + ["--code", args["code"]]
    flags = {
        "ignore_case": "-i",
        "fixed_strings": "-F",
        "files_with_matches": "-l",
        "count": "-c",
    }
    words = [flag for key, flag in flags.items() if args.get(key)]
    for key, flag in (("include", "--include"), ("context", "-C")):
        if key in args:
            words += [flag, str(args[key])]
    if "max_count" in args:
        words += ["-m", str(args["max_count"])]
    return words + [args["pattern"], args["path"]]


class Server:
    """A running deployment, as the accesses reach it.

    Args:
        deployment (Deployment): the running server.
        recorder (Recorder): where the run's routes and commands go.
    """

    def __init__(self, deployment: Deployment, recorder: Recorder) -> None:
        self.d = deployment
        self.recorder = recorder

    @property
    def host(self) -> str:
        return self.d.host

    @property
    def key(self) -> str:
        return f"{self.d.host}/{self.d.name}"

    def client(self, token: str | None = None) -> httpx.AsyncClient:
        return httpx.AsyncClient(
            base_url=self.d.url,
            headers={"Authorization": f"Bearer {token or self.d.bearer()}"},
            timeout=120,
            event_hooks={"request": [self.recorder.hook(self.key)]},
        )

    def mcp_client(
        self, url: str, token: str | None = None
    ) -> httpx2.AsyncClient:
        return httpx2.AsyncClient(
            headers={"Authorization": f"Bearer {token or self.d.bearer()}"},
            event_hooks={"request": [self.recorder.hook(self.key)]},
        )

    def cli(self, *args: str) -> list[str]:
        self.recorder.command(self.d.host, args)
        return mirage_cli(self.d.host, *args)

    def env(self, token: str | None = None) -> dict[str, str]:
        return self.d.cli_env(token)

    async def provision(
        self, suite: dict[str, Any], wid: str, config: dict[str, Any]
    ) -> None:
        """Create a suite's workspace, run its setup and make its session.

        Args:
            suite (dict[str, Any]): the suite.
            wid (str): the workspace id.
            config (dict[str, Any]): the workspace config.
        """
        async with self.client() as http:
            (
                await http.post(
                    "/v1/workspaces", json={"id": wid, "config": config}
                )
            ).raise_for_status()
            for line in suite.get("setup", []):
                reply = await http.post(
                    f"/v1/workspaces/{wid}/shell", json={"command": line}
                )
                reply.raise_for_status()
                assert reply.json()["exit_code"] == 0, (line, reply.json())
            session = suite.get("session")
            if session is not None:
                (
                    await http.post(
                        f"/v1/workspaces/{wid}/sessions",
                        json={
                            "session_id": session["id"],
                            "profile": session["profile"],
                        },
                    )
                ).raise_for_status()

    async def exists(self, wid: str, path: str) -> bool:
        """Whether a path exists, asked through the VFS route, outside any
        line.

        Args:
            wid (str): the workspace.
            path (str): the path.
        """
        async with self.client() as http:
            reply = await http.post(
                f"/v1/workspaces/{wid}/vfs/exists", json={"path": path}
            )
            reply.raise_for_status()
            return reply.json()["exists"] is True

    async def write_file(self, wid: str, path: str) -> None:
        """Write ``ready`` at a path through the VFS route, outside any
        line.

        Args:
            wid (str): the workspace.
            path (str): the path.
        """
        async with self.client() as http:
            reply = await http.post(
                f"/v1/workspaces/{wid}/vfs/write",
                json={"path": path, "data": "cmVhZHk="},
            )
            reply.raise_for_status()

    async def _watch(self, wid: str, command: str) -> int:
        """Run ``command`` beside the case's line: in a session of its
        own, since a line sent to the line's session queues behind it.

        Returns:
            int: the command's exit code.
        """
        async with self.client() as http:
            made = await http.post(
                f"/v1/workspaces/{wid}/sessions", json={"session_id": WATCH}
            )
            assert made.status_code in (201, 409), made.text
            reply = await http.post(
                f"/v1/workspaces/{wid}/shell",
                params={"session_id": WATCH},
                json={"command": command, "record": False},
            )
            reply.raise_for_status()
            return reply.json()["exit_code"]

    async def begun(self, wid: str, timeout: float) -> bool:
        """Whether the case's line started within ``timeout``: it touches
        ``BEGUN`` first."""
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            if await self._watch(wid, f"test -e {BEGUN}") == 0:
                return True
            await asyncio.sleep(0.05)
        return False

    async def cleared(self, wid: str) -> None:
        """Take a finished case line's markers away for the next case."""
        await self._watch(wid, f"rm -f {BEGUN} {LEAKED}")

    async def outcome(self, wid: str) -> str:
        """What came of a cancelled case line. It sleeps, then touches
        ``LEAKED``, so past its sleep a cancelled one has left none.
        """
        await asyncio.sleep(CANCEL_SLEEP + 0.5)
        leaked = await self._watch(wid, f"test -e {LEAKED}") == 0
        await self.cleared(wid)
        return "finished" if leaked else "canceled"


class Gate:
    """A line held at a VFS path until its first output reaches the access.

    The case's line loops until ``path`` exists. Opening the gate on the
    first output byte proves the access delivered that byte while the
    line was still running; after ``STREAM_WAIT`` it opens anyway so the
    line can end, and ``held`` says the access kept its output back.

    Args:
        server (Server): the HTTP server the gate file is written through.
        wid (str): the case's workspace.
        path (str): the file the line waits for.
    """

    def __init__(self, server: Server, wid: str, path: str) -> None:
        self.server = server
        self.wid = wid
        self.path = path
        self.held = False
        self._opened = False
        self._timer: asyncio.Task[None] | None = None

    async def __aenter__(self) -> "Gate":
        self._timer = asyncio.create_task(self._late())
        return self

    async def __aexit__(self, *exc: object) -> None:
        assert self._timer is not None
        self._timer.cancel()
        await asyncio.gather(self._timer, return_exceptions=True)

    async def _late(self) -> None:
        await asyncio.sleep(STREAM_WAIT)
        if not self._opened:
            self.held = True
            await self.open()

    async def open(self) -> None:
        if self._opened:
            return
        self._opened = True
        await self.server.write_file(self.wid, self.path)

    async def run(
        self, argv: list[str], env: dict[str, str] | None, tty: bool = False
    ) -> tuple[int, str, str]:
        """Run a client to its end, opening the gate on its first byte.

        Args:
            argv (list[str]): the client.
            env (dict[str, str] | None): its environment.
            tty (bool): give it a terminal for stdin.

        Returns:
            tuple[int, str, str]: exit status, stdout, stderr.
        """
        master = slave = -1
        if tty:
            master, slave = os.openpty()
        process = await asyncio.create_subprocess_exec(
            *argv,
            cwd=ROOT,
            env=env,
            stdin=slave if tty else asyncio.subprocess.DEVNULL,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
        )
        if tty:
            os.close(slave)
        try:
            assert process.stdout is not None
            first = await process.stdout.read(1)
            await self.open()
            out, err = await asyncio.wait_for(process.communicate(), 60)
        finally:
            if tty:
                os.close(master)
        return (
            process.returncode or 0,
            (first + out).decode(errors="replace"),
            err.decode(errors="replace"),
        )


class HttpSteps:
    """The admin steps over the HTTP routes."""

    def __init__(
        self, server: Server, config: dict[str, Any], snapshots: Path
    ) -> None:
        self.server = server
        self.config = config
        self.snapshots = snapshots
        self.http = server.client()

    async def close(self) -> None:
        await self.http.aclose()

    async def _ok(self, method: str, path: str, **kwargs: Any) -> Any:
        reply = await self.http.request(method, path, **kwargs)
        reply.raise_for_status()
        return reply.json() if reply.content else None

    async def create(self, wid: str) -> None:
        await self._ok(
            "POST", "/v1/workspaces", json={"id": wid, "config": self.config}
        )

    async def shell(
        self, wid: str, command: str, session: str | None
    ) -> Answer:
        params = {"session_id": session} if session is not None else {}
        return io_answer(
            await self._ok(
                "POST",
                f"/v1/workspaces/{wid}/shell",
                json={"command": command},
                params=params,
            )
        )

    async def ids(self) -> list[str]:
        listed = await self._ok("GET", "/v1/workspaces")
        return [w["id"] for w in listed["items"]]

    async def mounts(self, wid: str) -> list[str]:
        detail = await self._ok("GET", f"/v1/workspaces/{wid}")
        return [m["prefix"] for m in detail["mounts"]]

    async def internals(self, wid: str) -> list[str]:
        detail = await self._ok(
            "GET", f"/v1/workspaces/{wid}", params={"verbose": "true"}
        )
        return sorted(detail["internals"] or {})

    async def clone(self, wid: str, to: str) -> None:
        await self._ok("POST", f"/v1/workspaces/{wid}/clone", json={"id": to})

    async def delete(self, wid: str) -> None:
        await self._ok("DELETE", f"/v1/workspaces/{wid}")

    async def session_create(
        self, wid: str, session: str, profile: str
    ) -> None:
        await self._ok(
            "POST",
            f"/v1/workspaces/{wid}/sessions",
            json={"session_id": session, "profile": profile},
        )

    async def session_ids(self, wid: str) -> list[str]:
        listed = await self._ok("GET", f"/v1/workspaces/{wid}/sessions")
        return [s["session_id"] for s in listed["items"]]

    async def session_delete(self, wid: str, session: str) -> None:
        await self._ok("DELETE", f"/v1/workspaces/{wid}/sessions/{session}")

    def _scope(self, wid: str, session: str | None) -> str:
        base = f"/v1/workspaces/{wid}"
        return base if session is None else f"{base}/sessions/{session}"

    async def cancel_lines(self, wid: str, session: str | None) -> int:
        reply = await self._ok("POST", f"{self._scope(wid, session)}/cancel")
        return reply["canceled"]

    async def kill_jobs(self, wid: str, session: str | None) -> int:
        reply = await self._ok("POST", f"{self._scope(wid, session)}/kill")
        return reply["killed"]

    async def document(
        self,
        wid: str,
        kind: str,
        session: str | None,
        profile: str | None,
        path: str | None,
    ) -> str:
        route = f"{self._scope(wid, session)}/{kind}-md"
        if path is None:
            params = {} if profile is None else {"profile": profile}
            reply = await self.http.get(route, params=params)
        else:
            reply = await self.http.put(route, json={"path": path})
        reply.raise_for_status()
        return reply.text

    async def session_update(
        self, wid: str, session: str, profile: str | dict[str, Any] | None
    ) -> None:
        await self._ok(
            "PATCH",
            f"/v1/workspaces/{wid}/sessions/{session}",
            json={"profile": profile},
        )

    async def add_tools(self, wid: str, tools: dict[str, Any]) -> None:
        await self._ok(
            "POST", f"/v1/workspaces/{wid}/tools", json={"tools": tools}
        )

    async def remove_tool(self, wid: str, name: str) -> None:
        await self._ok(
            "DELETE", f"/v1/workspaces/{wid}/tools/{quote(name, safe='')}"
        )

    async def list_tools(self, wid: str) -> list[Answer]:
        return (await self._ok("GET", f"/v1/workspaces/{wid}/tools"))["items"]

    async def search_tools(self, wid: str, query: str) -> list[Answer]:
        response = await self._ok(
            "POST",
            f"/v1/workspaces/{wid}/tools/search",
            json={"query": query, "mcp": True, "limit": 1},
        )
        return response["items"]

    async def call_tool(self, wid: str, name: str) -> Answer:
        return tool_answer(
            await self._ok(
                "POST",
                f"/v1/workspaces/{wid}/tools/call",
                json={"name": name, "arguments": {}},
            )
        )

    async def set_profile(
        self, wid: str, name: str, profile: dict[str, Any]
    ) -> None:
        await self._ok(
            "PUT", f"/v1/workspaces/{wid}/profiles/{name}", json=profile
        )

    async def stop_workspace(self, wid: str) -> None:
        await self._ok("POST", f"/v1/workspaces/{wid}/stop")

    async def start_workspace(self, wid: str) -> None:
        await self._ok("POST", f"/v1/workspaces/{wid}/start")

    async def snapshot(self, wid: str, name: str) -> None:
        reply = await self.http.get(f"/v1/workspaces/{wid}/snapshot")
        reply.raise_for_status()
        (self.snapshots / name).write_bytes(reply.content)

    async def load(self, name: str, to: str) -> None:
        await self._ok(
            "POST",
            "/v1/workspaces/load",
            files={
                "request": (
                    "request.json",
                    json.dumps({"id": to}),
                    "application/json",
                ),
                "snapshot": (
                    name,
                    (self.snapshots / name).read_bytes(),
                    "application/x-tar",
                ),
            },
        )

    async def store_snapshot(self, wid: str, key: str) -> None:
        await self._ok(
            "POST", f"/v1/workspaces/{wid}/snapshot", json={"key": key}
        )

    async def store_load(self, key: str, to: str) -> None:
        await self._ok(
            "POST", "/v1/workspaces/load", json={"key": key, "id": to}
        )

    async def history(
        self, wid: str, vfs: bool, last: int | None
    ) -> list[dict[str, Any]]:
        page = await self._ok(
            "GET", f"/v1/workspaces/{wid}/logs", params={"limit": "200"}
        )
        return _logs_as_events(page, vfs, last)

    async def asks(self, wid: str) -> list[tuple[str, str]]:
        listed = await self._ok("GET", f"/v1/workspaces/{wid}/asks")
        return [(a["id"], a["reason"]) for a in listed["items"]]

    async def records(
        self, wid: str, kind: str, state: str | None
    ) -> list[dict[str, Any]]:
        """A record list, each record as its own route answers it; the
        doctor's findings as its one route answers them."""
        params = {"state": state} if state is not None else {}
        listed = await self._ok(
            "GET", f"/v1/workspaces/{wid}/{kind}", params=params
        )
        if kind == "doctor":
            return list(listed["items"])
        key = "pid" if kind == "processes" else "id"
        refs = [
            f"{r['type']}:{r['name']}" if kind == "machines" else r[key]
            for r in listed["items"]
        ]
        return [
            await self._ok("GET", f"/v1/workspaces/{wid}/{kind}/{ref}")
            for ref in refs
        ]

    async def explain(
        self, wid: str, session: str, command: str
    ) -> tuple[str, int]:
        said = await self._ok(
            "POST",
            f"/v1/workspaces/{wid}/shell",
            json={"command": command},
            params={"session_id": session, "explain": "true"},
        )
        return said["outcome"], said["exit_code"]

    async def allow(self, wid: str, ask: str) -> None:
        await self._ok(
            "POST",
            f"/v1/workspaces/{wid}/asks/{ask}",
            json={"answer": "allow"},
        )

    async def deny(self, wid: str, ask: str) -> None:
        await self._ok(
            "POST", f"/v1/workspaces/{wid}/asks/{ask}", json={"answer": "deny"}
        )


class CliSteps:
    """The admin steps through the ``mirage`` CLI."""

    def __init__(
        self,
        server: Server,
        config: dict[str, Any],
        snapshots: Path,
        scratch: Path,
    ) -> None:
        self.server = server
        self.snapshots = snapshots
        self.scratch = scratch
        self.config_file = scratch / "workspace.json"
        self.config_file.write_text(json.dumps(config))

    async def close(self) -> None:
        return None

    async def _json(self, *args: str, tty: bool = False) -> Any:
        code, out, err = await run(
            self.server.cli(*args), self.server.env(), tty=tty
        )
        if code != 0:
            raise RuntimeError(f"mirage {' '.join(args)} exited {code}: {err}")
        return json.loads(out) if out.strip() else None

    async def create(self, wid: str) -> None:
        await self._json(
            "workspace", "create", str(self.config_file), "--id", wid
        )

    async def shell(
        self, wid: str, command: str, session: str | None
    ) -> Answer:
        args = ["shell", "-w", wid, "-c", command, "--json"]
        if session is not None:
            args += ["-s", session]
        code, out, err = await run(
            self.server.cli(*args), self.server.env(), tty=True
        )
        if not out.strip():
            raise RuntimeError(f"mirage shell exited {code}: {err}")
        return io_answer(json.loads(out))

    async def ids(self) -> list[str]:
        return [w["id"] for w in await self._json("workspace", "list")]

    async def mounts(self, wid: str) -> list[str]:
        return [
            m["prefix"]
            for m in (await self._json("workspace", "get", wid))["mounts"]
        ]

    async def internals(self, wid: str) -> list[str]:
        return sorted(
            (await self._json("workspace", "get", wid, "--verbose"))[
                "internals"
            ]
            or {}
        )

    async def clone(self, wid: str, to: str) -> None:
        await self._json("workspace", "clone", wid, "--id", to)

    async def delete(self, wid: str) -> None:
        await self._json("workspace", "delete", wid)

    async def session_create(
        self, wid: str, session: str, profile: str
    ) -> None:
        await self._json(
            "workspace",
            "session",
            "create",
            "-w",
            wid,
            "-s",
            session,
            "-p",
            profile,
        )

    async def session_ids(self, wid: str) -> list[str]:
        return [
            s["session_id"]
            for s in await self._json(
                "workspace", "session", "list", "-w", wid
            )
        ]

    async def session_delete(self, wid: str, session: str) -> None:
        await self._json(
            "workspace", "session", "delete", "-w", wid, "-s", session
        )

    async def cancel_lines(self, wid: str, session: str | None) -> int:
        reply = await self._json(
            *(
                ("api", "-X", "POST", f"/v1/workspaces/{wid}/cancel")
                if session is None
                else (
                    "workspace",
                    "session",
                    "cancel",
                    "-w",
                    wid,
                    "-s",
                    session,
                )
            )
        )
        return reply["canceled"]

    async def kill_jobs(self, wid: str, session: str | None) -> int:
        reply = await self._json(
            *(
                ("api", "-X", "POST", f"/v1/workspaces/{wid}/kill")
                if session is None
                else ("workspace", "session", "kill", "-w", wid, "-s", session)
            )
        )
        return reply["killed"]

    async def document(
        self,
        wid: str,
        kind: str,
        session: str | None,
        profile: str | None,
        path: str | None,
    ) -> str:
        args = ["workspace", f"{kind}-md", wid]
        for flag, value in (
            ("--session", session),
            ("--profile", profile),
            ("--path", path),
        ):
            if value is not None:
                args += [flag, value]
        code, out, err = await run(self.server.cli(*args), self.server.env())
        if code != 0:
            raise RuntimeError(f"mirage {' '.join(args)} exited {code}: {err}")
        return out

    def _profile_file(self, profile: dict[str, Any]) -> str:
        path = self.scratch / "profile.json"
        path.write_text(json.dumps(profile))
        return str(path)

    async def session_update(
        self, wid: str, session: str, profile: str | dict[str, Any] | None
    ) -> None:
        if isinstance(profile, dict):
            chosen = ["--profile-file", self._profile_file(profile)]
        elif profile is not None:
            chosen = ["-p", profile]
        else:
            chosen = ["--default-profile"]
        await self._json(
            "workspace", "session", "update", "-w", wid, "-s", session, *chosen
        )

    async def add_tools(self, wid: str, tools: dict[str, Any]) -> None:
        path = self.scratch / "tools.json"
        path.write_text(json.dumps({"tools": tools}))
        await self._json(
            "workspace", "tools", "add", "-f", str(path), "-w", wid
        )

    async def remove_tool(self, wid: str, name: str) -> None:
        await self._json("workspace", "tools", "remove", name, "-w", wid)

    async def list_tools(self, wid: str) -> list[Answer]:
        return await self._json("workspace", "tools", "list", "-w", wid)

    async def search_tools(self, wid: str, query: str) -> list[Answer]:
        return await self._json(
            "workspace",
            "tools",
            "search",
            query,
            "--mcp",
            "--limit",
            "1",
            "-w",
            wid,
        )

    async def call_tool(self, wid: str, name: str) -> Answer:
        return tool_answer(
            await self._json("workspace", "tools", "call", name, "-w", wid)
        )

    async def set_profile(
        self, wid: str, name: str, profile: dict[str, Any]
    ) -> None:
        await self._json(
            "workspace", "set-profile", wid, name, self._profile_file(profile)
        )

    async def stop_workspace(self, wid: str) -> None:
        await self._json("workspace", "stop", wid)

    async def start_workspace(self, wid: str) -> None:
        await self._json("workspace", "start", wid)

    async def snapshot(self, wid: str, name: str) -> None:
        await self._json(
            "workspace", "snapshot", wid, str(self.snapshots / name)
        )

    async def load(self, name: str, to: str) -> None:
        await self._json(
            "workspace", "load", str(self.snapshots / name), "--id", to
        )

    async def store_snapshot(self, wid: str, key: str) -> None:
        await self._json("workspace", "snapshot", wid, "--key", key)

    async def store_load(self, key: str, to: str) -> None:
        await self._json("workspace", "load", "--key", key, "--id", to)

    async def history(
        self, wid: str, vfs: bool, last: int | None
    ) -> list[dict[str, Any]]:
        page = await self._json(
            "workspace", "logs", "-w", wid, "--limit", "200"
        )
        return _logs_as_events(page, vfs, last)

    async def asks(self, wid: str) -> list[tuple[str, str]]:
        return [
            (a["id"], a["reason"])
            for a in await self._json("workspace", "list-asks", "-w", wid)
        ]

    async def records(
        self, wid: str, kind: str, state: str | None
    ) -> list[dict[str, Any]]:
        verb = "doctor" if kind == "doctor" else f"list-{kind}"
        args = ["workspace", verb, "-w", wid]
        if state is not None:
            args += ["--state", state]
        return await self._json(*args)

    async def explain(
        self, wid: str, session: str, command: str
    ) -> tuple[str, int]:
        said = await self._json(
            "shell", "-w", wid, "-s", session, "-c", command, "--explain"
        )
        return said["outcome"], said["exit_code"]

    async def allow(self, wid: str, ask: str) -> None:
        await self._json("workspace", "allow", wid, ask)

    async def deny(self, wid: str, ask: str) -> None:
        await self._json("workspace", "deny", wid, ask)


def _headings(markdown: str) -> str:
    """The paths a VFS.md names, one per row of its first table.

    Args:
        markdown (str): the rendered document.
    """
    first = markdown.split("| Path | Description |", 1)[-1].split("\n\n", 1)[0]
    return " ".join(
        line.split("`")[1]
        for line in first.splitlines()
        if line.startswith("| `/")
    )


def _prefix(path: str) -> str:
    return path.rstrip("/") or "/"


def record_row(kind: str, record: dict[str, Any]) -> str:
    """One line, job, process, machine or doctor's finding as a
    ``records`` step prints it.

    Args:
        kind (str): ``lines``, ``jobs``, ``processes``, ``machines`` or
            ``doctor``.
        record (dict[str, Any]): the record's fields.
    """
    if kind == "machines":
        return record["state"]
    if kind == "doctor":
        return f"{record['check']} {record['state']}"
    if kind == "jobs":
        return f"%{record['number']} {record['command']} {record['state']}"
    if kind == "processes":
        return f"{record['command']} {record['state']}"
    return f"{record['command']} {record['state']} {record['exit']}"


class InAppSteps:
    """The admin steps through the in-app Python API."""

    def __init__(
        self, config: dict[str, Any], scratch: Path, store: dict[str, Any]
    ) -> None:
        self.config = config
        self.scratch = scratch
        self.store = store
        self.workspaces: dict[str, Any] = {}

    async def close(self) -> None:
        for ws in self.workspaces.values():
            await ws.close()

    async def create(self, wid: str) -> None:
        path = self.scratch / f"{wid}.json"
        path.write_text(json.dumps({**self.config, "workspace_id": wid}))
        self.workspaces[wid] = await build_workspace_from_config(path)

    async def shell(
        self, wid: str, command: str, session: str | None
    ) -> Answer:
        ws = self.workspaces[wid]
        io = (
            await (await ws.session(session)).shell(command)
            if session
            else await ws.shell(command)
        )
        return shell_answer(
            await io.stdout_str(), await io.stderr_str(), io.exit_code
        )

    async def ids(self) -> list[str]:
        return list(self.workspaces)

    async def mounts(self, wid: str) -> list[str]:
        return [m.prefix for m in self.workspaces[wid].mounts()]

    async def clone(self, wid: str, to: str) -> None:
        self.workspaces[to] = await self.workspaces[wid].copy()

    async def delete(self, wid: str) -> None:
        await self.workspaces.pop(wid).close()

    async def session_create(
        self, wid: str, session: str, profile: str
    ) -> None:
        self.workspaces[wid].create_session(session, profile=profile)

    async def session_ids(self, wid: str) -> list[str]:
        return [s.session_id for s in self.workspaces[wid].list_sessions()]

    async def session_delete(self, wid: str, session: str) -> None:
        await self.workspaces[wid].close_session(session)

    async def cancel_lines(self, wid: str, session: str | None) -> int:
        return await self.workspaces[wid].cancel(session)

    async def kill_jobs(self, wid: str, session: str | None) -> int:
        return await self.workspaces[wid].kill(session)

    async def document(
        self,
        wid: str,
        kind: str,
        session: str | None,
        profile: str | None,
        path: str | None,
    ) -> str:
        ws = self.workspaces[wid]
        method = ws.vfs_md if kind == "vfs" else ws.skill_md
        return await method(path, session_id=session, profile=profile)

    async def session_update(
        self, wid: str, session: str, profile: str | dict[str, Any] | None
    ) -> None:
        await self.workspaces[wid].set_session_profile(session, profile)

    async def set_profile(
        self, wid: str, name: str, profile: dict[str, Any]
    ) -> None:
        self.workspaces[wid].set_profile(name, profile)

    async def add_tools(self, wid: str, tools: dict[str, Any]) -> None:
        await self.workspaces[wid].add_tools(tools)

    async def remove_tool(self, wid: str, name: str) -> None:
        await self.workspaces[wid].remove_tool(name)

    async def list_tools(self, wid: str) -> list[Answer]:
        return await self.workspaces[wid].tools.list()

    async def search_tools(self, wid: str, query: str) -> list[Answer]:
        return await self.workspaces[wid].tools.search(
            query, mcp=True, limit=1
        )

    async def call_tool(self, wid: str, name: str) -> Answer:
        result = await self.workspaces[wid].tools.call(name, {})
        return {"text": result.text, "is_error": result.is_error}

    async def stop_workspace(self, wid: str) -> None:
        await self.workspaces.pop(wid).close()

    async def start_workspace(self, wid: str) -> None:
        path = self.scratch / f"{wid}.json"
        self.workspaces[wid] = await build_workspace_from_config(path)

    async def snapshot(self, wid: str, name: str) -> None:
        await self.workspaces[wid].snapshot(str(self.scratch / name))

    async def load(self, name: str, to: str) -> None:
        self.workspaces[to] = await Workspace.load(str(self.scratch / name))

    async def store_snapshot(self, wid: str, key: str) -> None:
        await self.workspaces[wid].snapshot(key, s3=S3Config(**self.store))

    async def store_load(self, key: str, to: str) -> None:
        self.workspaces[to] = await Workspace.load(
            key, s3=S3Config(**self.store)
        )

    async def history(
        self, wid: str, vfs: bool, last: int | None
    ) -> list[dict[str, Any]]:
        return await self.workspaces[wid].history(last=last, vfs=vfs)

    async def asks(self, wid: str) -> list[tuple[str, str]]:
        return [
            (d.id, d.reason) for d in self.workspaces[wid].decisions.pending()
        ]

    async def records(
        self, wid: str, kind: str, state: str | None
    ) -> list[dict[str, Any]]:
        ws = self.workspaces[wid]
        if kind == "machines":
            return [
                {"name": str(m.name), "state": m.state.value}
                for m in await ws.machines()
            ]
        if kind == "doctor":
            return [
                {"check": f.check, "state": f.state.value}
                for f in await ws.doctor()
            ]
        listed = {
            "lines": ws.lines,
            "jobs": ws.jobs,
            "processes": ws.processes,
        }
        found = [
            r
            for r in await listed[kind]()
            if state is None or r.state.value == state
        ]
        return [
            {
                "number": getattr(r, "number", None),
                "command": r.command,
                "state": r.state.value,
                "exit": r.exit,
            }
            for r in found
        ]

    async def explain(
        self, wid: str, session: str, command: str
    ) -> tuple[str, int]:
        explain = (await self.workspaces[wid].session(session)).explain
        said = await explain.shell(command)
        return said.outcome.value, said.exit_code

    async def allow(self, wid: str, ask: str) -> None:
        await self.workspaces[wid].decisions.answer(ask, Outcome.ALLOW)

    async def deny(self, wid: str, ask: str) -> None:
        await self.workspaces[wid].decisions.answer(ask, Outcome.DENY)


def search_answer(matches: list[Answer]) -> Answer:
    return {
        "items": [
            {
                "source": m["source"],
                "mcp": m["mcp"],
                "input_type": m["inputSchema"]["type"],
                "read_only": m["readOnlyHint"],
                "output_type": m.get("outputSchema", {}).get("type"),
            }
            for m in matches
        ]
    }


async def run_steps(
    steps: Any, suite: dict[str, Any], prefix: str, config: dict[str, Any]
) -> list[Answer]:
    """Run an admin suite's steps through one access.

    Workspace ids carry ``prefix`` so accesses sharing a server never
    meet; answers name them without it.

    Args:
        steps (Any): the access's steps.
        suite (dict[str, Any]): the suite.
        prefix (str): the prefix for this access's workspace ids.
        config (dict[str, Any]): the workspace config.

    Returns:
        list[Answer]: one answer per case.
    """
    declared = {_prefix(p) for p in config["mounts"]}
    named: set[str] = set()
    answers: list[Answer] = []
    try:
        for case in suite["cases"]:
            step = case["input"]
            kind = step["step"]
            wid = prefix + step["id"] if "id" in step else ""
            if kind == "create":
                await steps.create(wid)
                answer: Answer = {"text": step["id"]}
            elif kind == "shell":
                answer = await steps.shell(
                    wid, step["command"], step.get("session")
                )
            elif kind == "list":
                own = sorted(
                    i[len(prefix) :]
                    for i in await steps.ids()
                    if i.startswith(prefix)
                )
                answer = {"text": " ".join(own)}
            elif kind == "mounts":
                found = {_prefix(p) for p in await steps.mounts(wid)}
                answer = {"text": " ".join(sorted(found & declared))}
            elif kind == "internals":
                found = await steps.internals(wid)
                answer = {
                    "text": " ".join(
                        k for k in found if k.startswith("cache_")
                    )
                }
            elif kind == "clone":
                await steps.clone(wid, prefix + step["to"])
                answer = {"text": step["to"]}
            elif kind == "delete":
                await steps.delete(wid)
                answer = {"text": "deleted"}
            elif kind == "session_create":
                await steps.session_create(
                    wid, step["session"], step["profile"]
                )
                named.add(step["session"])
                answer = {"text": step["session"]}
            elif kind == "session_list":
                found = await steps.session_ids(wid)
                answer = {
                    "text": " ".join(sorted(i for i in found if i in named))
                }
            elif kind == "session_delete":
                await steps.session_delete(wid, step["session"])
                answer = {"text": "deleted"}
            elif kind == "cancel_lines":
                canceled = await steps.cancel_lines(wid, step.get("session"))
                answer = {"text": str(canceled)}
            elif kind == "kill_jobs":
                killed = await steps.kill_jobs(wid, step.get("session"))
                answer = {"text": str(killed)}
            elif kind == "document":
                markdown = await steps.document(
                    wid,
                    step["kind"],
                    step.get("session"),
                    step.get("profile"),
                    None,
                )
                answer = {"text": _headings(markdown)}
            elif kind == "expose":
                await steps.document(
                    wid, step["kind"], step.get("session"), None, step["path"]
                )
                answer = {"text": "exposed"}
            elif kind == "session_update":
                await steps.session_update(
                    wid, step["session"], step.get("profile")
                )
                answer = {"text": step["session"]}
            elif kind == "add_tools":
                await steps.add_tools(wid, step["tools"])
                answer = {"text": "added"}
            elif kind == "remove_tool":
                await steps.remove_tool(wid, step["name"])
                answer = {"text": "removed"}
            elif kind == "list_tools":
                answer = {"items": await steps.list_tools(wid)}
            elif kind == "search_tools":
                answer = search_answer(
                    await steps.search_tools(wid, step["query"])
                )
            elif kind == "call_tool":
                result = await steps.call_tool(wid, step["name"])
                answer = {
                    "starts_with": result["text"].startswith(step["prefix"]),
                    "is_error": result["is_error"],
                }
            elif kind == "set_profile":
                await steps.set_profile(wid, step["name"], step["profile"])
                answer = {"text": step["name"]}
            elif kind == "stop_workspace":
                await steps.stop_workspace(wid)
                answer = {"text": "stopped"}
            elif kind == "start_workspace":
                await steps.start_workspace(wid)
                answer = {"text": step["id"]}
            elif kind == "snapshot":
                await steps.snapshot(wid, prefix + step["name"])
                answer = {"text": "saved"}
            elif kind == "load":
                await steps.load(prefix + step["name"], prefix + step["to"])
                answer = {"text": step["to"]}
            elif kind == "store_snapshot":
                await steps.store_snapshot(wid, prefix + step["key"])
                answer = {"text": "saved"}
            elif kind == "store_load":
                await steps.store_load(
                    prefix + step["key"], prefix + step["to"]
                )
                answer = {"text": step["to"]}
            elif kind == "asks":
                answer = {
                    "text": "\n".join(
                        reason for _, reason in await steps.asks(wid)
                    )
                }
            elif kind == "records":
                found = await steps.records(
                    wid, step["kind"], step.get("state")
                )
                answer = {
                    "text": "\n".join(
                        record_row(step["kind"], r) for r in found
                    )
                }
            elif kind == "history":
                entries = await steps.history(
                    wid, step.get("vfs", False), step.get("last")
                )
                answer = {
                    "text": "\n".join(
                        e["command"]
                        if e["type"] == "command"
                        else f"{e['vfs']} {e['path']}"
                        if e["type"] == "vfs"
                        else f"exit {e['exit_code']}: {e['stdout']}{e['stderr']}"
                        for e in entries
                    )
                }
            elif kind == "explain":
                outcome, code = await steps.explain(
                    wid, step["session"], step["command"]
                )
                answer = {"text": f"{outcome} {code}"}
            elif kind in ("allow", "deny"):
                pending = await steps.asks(wid)
                await getattr(steps, kind)(wid, pending[0][0])
                answer = {"text": {"allow": "allowed", "deny": "denied"}[kind]}
            else:
                raise ValueError(f"unknown step {kind}")
            answers.append(answer)
    finally:
        await steps.close()
    return answers


STEP_OPS = frozenset(
    {
        "workspace",
        "tool_sources",
        "session_admin",
        "snapshot",
        "ask",
        "history",
    }
)


def _entries(path: str, names: list[str]) -> list[str]:
    base = path.rstrip("/")
    return sorted(n if n.startswith("/") else f"{base}/{n}" for n in names)


LISTED = frozenset({"list_files", "listxattr", "glob"})


def bytes_answer(step: dict[str, Any], wire: Any) -> Any:
    """One VFS call's answer as every access must give it: the call's
    JSON, a stat narrowed to its type and size and a listing sorted, or
    the errno a failure names.

    Args:
        step (dict[str, Any]): the case's input, naming the call.
        wire (Any): the call's JSON, or ``{"errno": ...}``.
    """
    if isinstance(wire, dict) and "errno" in wire:
        return {"error": wire["errno"]}
    call = step["call"]
    if call == "stat":
        return {"type": wire["type"], "size": wire["size"]}
    if call == "readdir":
        return _entries(step["path"], wire)
    if call in LISTED:
        return sorted(wire)
    return wire


def _commands(node: dict[str, Any]) -> list[list[Any]]:
    mine = (
        [[node["command"], node["outcome"], node["exit_code"]]]
        if "command" in node
        else []
    )
    return mine + [c for child in node["children"] for c in _commands(child)]


def explain_answer(wire: dict[str, Any]) -> Answer:
    """An explanation as every access must give it: the verdict, then a
    VFS call's error, or a line's exit code, stderr and each command's
    verdict in source order.

    Args:
        wire (dict[str, Any]): the explanation's JSON.
    """
    decision = wire["decision"]
    said = {
        "outcome": wire["outcome"],
        "reason": wire["reason"],
        "source": wire["source"],
        "decision": decision["kind"] if decision else None,
    }
    if "call" in wire:
        return {**said, "call": wire["call"], "error": wire["error"]}
    return {
        **said,
        "exit_code": wire["exit_code"],
        "stderr": wire["stderr"],
        "commands": _commands(wire["node"]),
    }


def route(step: dict[str, Any], sep: str = "/") -> str:
    """The route, method or tool a bytes or explain case calls.

    Args:
        step (dict[str, Any]): the case's input.
        sep (str): what joins ``vfs`` and the call; MCP's tools use ``_``.
    """
    call = step["call"]
    return call if call == "shell" else f"vfs{sep}{call}"


def remote_answer(step: dict[str, Any], body: Any) -> Any:
    """A call's answer from the object a remote entry point (HTTP, MCP,
    JSON-RPC) carries it in: the explanation, the value under the call's
    key, or None for a call that answers ``{}``. A line's explanation
    travels bare.

    Args:
        step (dict[str, Any]): the case's input, naming the call.
        body (Any): the entry point's answer.
    """
    if step["call"] == "shell":
        return body
    if "explanation" in body:
        return body["explanation"]
    key = VFS_CALL_BY_NAME[step["call"]].key
    return None if key is None else body[key]


def call_params(step: dict[str, Any]) -> dict[str, Any]:
    """A bytes or explain case's arguments, without the case's own keys.

    Args:
        step (dict[str, Any]): the case's input.
    """
    return {
        k: v for k, v in step.items() if k not in ("call", "via", "explain")
    }


def vfs_words(step: dict[str, Any]) -> tuple[list[str], bytes]:
    """A VFS call as its ``mirage workspace vfs`` command's words, with the bytes
    it reads on stdin.

    Args:
        step (dict[str, Any]): the case's input.

    Returns:
        tuple[list[str], bytes]: the words after ``mirage``, and stdin.
    """
    call = VFS_CALL_BY_NAME[step["call"]]
    words = ["workspace", "vfs", call.name.replace("_", "-")]
    stdin = b""
    for name, schema in call.params.items():
        if name not in step:
            continue
        if schema is BYTES:
            stdin = base64.b64decode(step[name])
        elif name in call.required:
            words.append(str(step[name]))
        elif schema is FLAG:
            words += [f"--{name}"] if step[name] else []
        else:
            words += [f"--{name}", str(step[name])]
    return words, stdin


def wire_failure(status: int, body: Any) -> dict[str, Any]:
    """A refused or failed call's answer off an HTTP error body.

    Args:
        status (int): the response status.
        body (Any): its JSON body.
    """
    error = body.get("error") if isinstance(body, dict) else None
    errno = error.get("errno") if isinstance(error, dict) else None
    return {"errno": errno or f"HTTP {status}"}


class InAppPython:
    """In-app on the Python host: ``Workspace`` and ``Session`` in this process."""

    name = "inapp"
    OPS = frozenset(
        {
            "shell",
            "stdin",
            "tool",
            "bytes",
            "explain",
            "cancel",
            "session",
            "workspace",
            "tool_sources",
            "session_admin",
            "snapshot",
            "ask",
            "history",
        }
    )

    def __init__(self, scratch: Path, store: dict[str, Any]) -> None:
        self.scratch = scratch
        self.store = store

    async def suite(
        self, suite: dict[str, Any], prefix: str, config: dict[str, Any]
    ) -> list[Answer]:
        scratch = self.scratch / prefix
        scratch.mkdir(parents=True, exist_ok=True)
        if suite["op"] in STEP_OPS:
            return await run_steps(
                InAppSteps(config, scratch, self.store), suite, prefix, config
            )
        path = scratch / "workspace.json"
        path.write_text(json.dumps(config))
        ws = await build_workspace_from_config(path)
        try:
            for line in suite.get("setup", []):
                io = await ws.shell(line)
                assert io.exit_code == 0, (line, await io.stderr_str())
            spec = suite.get("session")
            session = (
                await ws.session(spec["id"], profile=spec["profile"])
                if spec
                else await ws.session(ws.default_session_id)
            )
            tools = session.tools
            answers = []
            for case in suite["cases"]:
                answers.append(
                    await self.case(suite["op"], session, tools, case["input"])
                )
            return answers
        finally:
            await ws.close()

    async def case(
        self, op: str, session: Any, tools: Any, step: dict[str, Any]
    ) -> Answer:
        if op in ("shell", "session") and "beside" in step:

            async def line(command: str, cwd: str | None) -> Answer:
                io = await session.shell(command, cwd=cwd)
                return shell_answer(
                    await io.stdout_str(), await io.stderr_str(), io.exit_code
                )

            async def held(command: str, cwd: str) -> Awaitable[Answer]:
                return asyncio.ensure_future(line(command, cwd))

            async def write(path: str) -> None:
                await session.vfs.write(path, b"ready")

            return await beside_answer(
                line, held, session.vfs.exists, write, step
            )
        if op in ("shell", "session"):
            io = await session.shell(step["command"])
            return shell_answer(
                await io.stdout_str(), await io.stderr_str(), io.exit_code
            )
        if op == "stdin":
            return await self.stdin(session, step)
        if op == "tool":
            result = await tools.call(step["tool"], step["arguments"])
            return {"text": result.text, "is_error": result.is_error}
        if op == "bytes":
            return await self.bytes(session, step)
        if op == "explain":
            return await self.explain(session, step)
        if op == "cancel":
            cancel = asyncio.Event()
            asyncio.get_running_loop().call_later(0.5, cancel.set)
            try:
                await session.shell(step["command"], cancel=cancel)
            except asyncio.CancelledError:
                return {"text": "canceled"}
            except Exception as exc:
                return {
                    "text": "canceled"
                    if type(exc).__name__ == "MirageAbortError"
                    else repr(exc)
                }
            return {"text": "finished"}
        raise ValueError(op)

    async def stdin(self, session: Any, step: dict[str, Any]) -> Answer:
        if "stream" not in step:
            io = await session.shell(
                step["command"], stdin=stdin_bytes(step["stdin"])
            )
            return shell_answer(
                await io.stdout_str(), await io.stderr_str(), io.exit_code
            )
        done = asyncio.Event()
        waited = False

        async def produce() -> AsyncIterator[bytes]:
            nonlocal waited
            first, *rest = step["stream"]
            yield first.encode()
            try:
                await asyncio.wait_for(done.wait(), STREAM_WAIT)
            except TimeoutError:
                waited = True
            for chunk in rest:
                yield chunk.encode()

        line = asyncio.ensure_future(
            session.shell(step["command"], stdin=produce())
        )
        line.add_done_callback(lambda _: done.set())
        io = await line
        if waited:
            return {"text": WAITED, "is_error": True}
        return shell_answer(
            await io.stdout_str(), await io.stderr_str(), io.exit_code
        )

    async def bytes(self, session: Any, step: dict[str, Any]) -> Answer:
        params = call_params(step)
        try:
            if step["call"] == "glob":
                wire = list(await session.glob(params["pattern"]))
            else:
                call = VFS_CALL_BY_NAME[step["call"]]
                wire = await answered(
                    session, call, checked(call, params), False
                )
        except OSError as exc:
            condition = classify(exc)
            wire = {"errno": condition.name if condition else repr(exc)}
        return bytes_answer(step, wire)

    async def explain(self, session: Any, step: dict[str, Any]) -> Answer:
        if step["call"] == "shell":
            said = await session.explain.shell(step["command"])
            return explain_answer(explanation_to_dict(said))
        call = VFS_CALL_BY_NAME[step["call"]]
        wire = await answered(
            session, call, checked(call, call_params(step)), True
        )
        return explain_answer(wire)


class InAppTypeScript:
    """In-app on the TypeScript host, through ``inapp.ts``."""

    name = "inapp"
    OPS = InAppPython.OPS

    def __init__(self, scratch: Path, store: dict[str, Any]) -> None:
        self.scratch = scratch
        self.store = store

    async def suite(
        self, suite: dict[str, Any], prefix: str, config: dict[str, Any]
    ) -> list[Answer]:
        scratch = self.scratch / prefix
        scratch.mkdir(parents=True, exist_ok=True)
        request = json.dumps(
            {
                "suite": suite,
                "prefix": prefix,
                "config": config,
                "scratch": str(scratch),
                "store": self.store,
            }
        )
        process = await asyncio.create_subprocess_exec(
            "node",
            "--import",
            "tsx",
            "access/inapp.ts",
            cwd=ROOT / "integ",
            stdin=asyncio.subprocess.PIPE,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
        )
        out, err = await asyncio.wait_for(
            process.communicate(request.encode()), 300
        )
        if process.returncode != 0:
            raise RuntimeError(f"inapp.ts failed: {err.decode()}")
        answers = json.loads(out)
        if suite["op"] == "bytes":
            return [
                bytes_answer(c["input"], a)
                for c, a in zip(suite["cases"], answers, strict=True)
            ]
        if suite["op"] == "explain":
            return [explain_answer(a) for a in answers]
        return answers


class Http:
    """The HTTP routes."""

    name = "http"
    OPS = frozenset(
        {
            "shell",
            "stdin",
            "tool",
            "bytes",
            "explain",
            "cancel",
            "session",
            "workspace",
            "tool_sources",
            "session_admin",
            "snapshot",
            "ask",
            "history",
        }
    )

    def __init__(self, server: Server, scratch: Path) -> None:
        self.server = server
        self.scratch = scratch

    async def suite(
        self, suite: dict[str, Any], prefix: str, config: dict[str, Any]
    ) -> list[Answer]:
        if suite["op"] in STEP_OPS:
            scratch = self.scratch / prefix
            scratch.mkdir(parents=True, exist_ok=True)
            return await run_steps(
                HttpSteps(self.server, config, scratch),
                suite,
                prefix,
                config,
            )
        wid = prefix.rstrip("-")
        await self.server.provision(suite, wid, config)
        session = (suite.get("session") or {}).get("id")
        async with self.server.client() as http:
            return [
                await self.case(http, suite["op"], wid, session, c["input"])
                for c in suite["cases"]
            ]

    async def traced(self, wid: str, command: str, traceparent: str) -> None:
        """Run a line with the caller's span in the ``traceparent`` header.

        Args:
            wid (str): the workspace.
            command (str): the line.
            traceparent (str): the caller's span, W3C-encoded.
        """
        async with self.server.client() as http:
            reply = await http.post(
                f"/v1/workspaces/{wid}/shell",
                json={"command": command},
                headers={"traceparent": traceparent},
            )
            reply.raise_for_status()

    async def case(
        self,
        http: httpx.AsyncClient,
        op: str,
        wid: str,
        session: str | None,
        step: dict[str, Any],
    ) -> Answer:
        base = f"/v1/workspaces/{wid}"
        params = {"session_id": session} if session else {}
        if step.get("output_stream"):
            params["stream"] = "true"
        if op in ("shell", "session"):
            if "beside" in step:

                async def line(command: str, cwd: str | None) -> Answer:
                    reply = await http.post(
                        f"{base}/shell",
                        json=shell_params(command, cwd),
                        params=params,
                    )
                    reply.raise_for_status()
                    return io_answer(reply.json())

                async def held(command: str, cwd: str) -> Awaitable[Answer]:
                    return asyncio.ensure_future(line(command, cwd))

                return await beside_answer(
                    line,
                    held,
                    lambda path: self.server.exists(wid, path),
                    lambda path: self.server.write_file(wid, path),
                    step,
                )
            if gated := step.get("output_gate"):
                async with (
                    Gate(self.server, wid, gated) as gate,
                    http.stream(
                        "POST",
                        f"{base}/shell",
                        json={"command": step["command"]},
                        params=params,
                    ) as reply,
                ):
                    answer = await streamed_answer(reply, gate)
                return (
                    {"text": HELD, "is_error": True} if gate.held else answer
                )
            if step.get("output_stream"):
                async with http.stream(
                    "POST",
                    f"{base}/shell",
                    json={"command": step["command"]},
                    params=params,
                ) as reply:
                    return await streamed_answer(reply)
            reply = await http.post(
                f"{base}/shell",
                json={"command": step["command"]},
                params=params,
            )
            reply.raise_for_status()
            return io_answer(reply.json())
        if op == "tool":
            reply = await http.post(
                f"{base}/tools/{step['tool']}",
                json=step["arguments"],
                params=params,
            )
            reply.raise_for_status()
            return tool_answer(reply.json())
        if op == "bytes" and step.get("stream") is True:
            async with http.stream(
                "POST",
                f"{base}/vfs/read",
                json=call_params(step),
                params=params,
            ) as reply:
                data = await reply.aread()
                if reply.status_code >= 400:
                    return bytes_answer(
                        step, wire_failure(reply.status_code, reply.json())
                    )
                return base64.b64encode(data).decode()
        if op in ("bytes", "explain"):
            explain = {"explain": "true"} if op == "explain" else {}
            reply = await http.post(
                f"{base}/{route(step)}",
                json=call_params(step),
                params={**params, **explain},
            )
            if op == "explain":
                reply.raise_for_status()
                return explain_answer(remote_answer(step, reply.json()))
            if reply.status_code >= 400:
                return bytes_answer(
                    step, wire_failure(reply.status_code, reply.json())
                )
            return bytes_answer(step, remote_answer(step, reply.json()))
        if op == "stdin" and "open_stdin" in step:

            async def feed(line_id: str) -> None:
                stdin = f"{base}/lines/{line_id}/stdin"
                for chunk in step["open_stdin"]:
                    written = await http.post(
                        stdin,
                        content=chunk.encode(),
                        headers={"content-type": "application/octet-stream"},
                    )
                    written.raise_for_status()
                (await http.delete(stdin)).raise_for_status()

            async with http.stream(
                "POST",
                f"{base}/shell",
                json={"command": step["command"], "open_stdin": True},
                params={**params, "stream": "true"},
            ) as reply:
                answer = await streamed_answer(reply, on_line=feed)
            await self.server.cleared(wid)
            return answer
        if op == "stdin" and "stream" not in step:
            request = json.dumps({"command": step["command"]})
            reply = await http.post(
                f"{base}/shell",
                params=params,
                files={
                    "request": ("request.json", request, "application/json"),
                    "stdin": (
                        "stdin.bin",
                        stdin_bytes(step["stdin"]),
                        "application/octet-stream",
                    ),
                },
            )
            reply.raise_for_status()
            if step.get("output_stream"):
                return await streamed_answer(reply)
            return io_answer(reply.json())
        if op == "stdin":
            return await self.stream(http, wid, step)
        if op == "cancel":
            try:
                await http.post(
                    f"{base}/shell",
                    json={"command": step["command"]},
                    timeout=1,
                )
            except httpx.TimeoutException:
                pass
            if not await self.server.begun(wid, 15):
                return {"text": "the line never started"}
            return {"text": await self.server.outcome(wid)}
        raise ValueError(op)

    async def stream(
        self, http: httpx.AsyncClient, wid: str, step: dict[str, Any]
    ) -> Answer:
        boundary = "access-integ"
        first, *rest = step["stream"]
        waited = False

        async def body() -> AsyncIterator[bytes]:
            nonlocal waited
            disposition = "Content-Disposition: form-data"
            yield (
                f'--{boundary}\r\n{disposition}; name="request"\r\n\r\n'
                f"{json.dumps({'command': step['command']})}\r\n"
                f"--{boundary}\r\n"
                f'{disposition}; name="stdin"; filename="stdin.bin"\r\n\r\n'
                f"{first}"
            ).encode()
            waited = not await self.server.begun(wid, STREAM_WAIT)
            yield ("".join(rest) + f"\r\n--{boundary}--\r\n").encode()

        reply = await http.post(
            f"/v1/workspaces/{wid}/shell",
            content=body(),
            headers={
                "content-type": f"multipart/form-data; boundary={boundary}"
            },
        )
        reply.raise_for_status()
        await self.server.cleared(wid)
        if waited:
            return {"text": WAITED, "is_error": True}
        return io_answer(reply.json())


class Cli:
    """The ``mirage`` CLI."""

    name = "cli"
    OPS = frozenset(
        {
            "shell",
            "stdin",
            "tool",
            "bytes",
            "explain",
            "cancel",
            "session",
            "workspace",
            "tool_sources",
            "session_admin",
            "snapshot",
            "ask",
            "history",
        }
    )

    def __init__(self, server: Server, scratch: Path) -> None:
        self.server = server
        self.scratch = scratch

    async def suite(
        self, suite: dict[str, Any], prefix: str, config: dict[str, Any]
    ) -> list[Answer]:
        if suite["op"] in STEP_OPS:
            scratch = self.scratch / prefix
            scratch.mkdir(parents=True, exist_ok=True)
            return await run_steps(
                CliSteps(self.server, config, scratch, scratch),
                suite,
                prefix,
                config,
            )
        wid = prefix.rstrip("-")
        await self.server.provision(suite, wid, config)
        session = (suite.get("session") or {}).get("id")
        return [
            await self.case(suite["op"], wid, session, c["input"])
            for c in suite["cases"]
        ]

    def _session(self, session: str | None) -> list[str]:
        return ["-s", session] if session else []

    async def traced(self, wid: str, command: str, traceparent: str) -> None:
        """Run a line from a CLI started with ``TRACEPARENT`` set."""
        code, _, err = await run(
            self.server.cli("shell", "-w", wid, "-c", command, "--json"),
            {**self.server.env(), "TRACEPARENT": traceparent},
            tty=True,
        )
        assert code == 0, err

    async def case(
        self, op: str, wid: str, session: str | None, step: dict[str, Any]
    ) -> Answer:
        env = self.server.env()
        if op in ("shell", "session") and "beside" in step:

            async def line(command: str, cwd: str | None) -> Answer:
                code, out, err = await run(
                    self.server.cli(
                        "shell",
                        "-w",
                        wid,
                        *self._session(session),
                        *([f"--cwd={cwd}"] if cwd else []),
                        "-c",
                        command,
                        "--json",
                    ),
                    env,
                    tty=True,
                )
                return (
                    io_answer(json.loads(out))
                    if out.strip()
                    else {"text": err, "is_error": True}
                )

            async def held(command: str, cwd: str) -> Awaitable[Answer]:
                return asyncio.ensure_future(line(command, cwd))

            return await beside_answer(
                line,
                held,
                lambda path: self.server.exists(wid, path),
                lambda path: self.server.write_file(wid, path),
                step,
            )
        if op in ("shell", "session"):
            argv = self.server.cli(
                "shell",
                "-w",
                wid,
                *self._session(session),
                "-c",
                step["command"],
                *([] if step.get("output_stream") else ["--json"]),
            )
            if gated := step.get("output_gate"):
                async with Gate(self.server, wid, gated) as gate:
                    code, out, err = await gate.run(argv, env, tty=True)
                if gate.held:
                    return {"text": HELD, "is_error": True}
                return shell_answer(out, err, code)
            code, out, err = await run(argv, env, tty=True)
            if step.get("output_stream"):
                return shell_answer(out, err, code)
            return (
                io_answer(json.loads(out))
                if out.strip()
                else {"text": err, "is_error": True}
            )
        if op == "tool":
            argv = self.server.cli(
                "workspace",
                "tools",
                step["tool"],
                "-w",
                wid,
                *self._session(session),
                *cli_args(step["tool"], step["arguments"]),
            )
            code, out, err = await run(argv, env)
            return tool_answer(json.loads(out))
        if op == "bytes":
            words, stdin = vfs_words(step)
            argv = self.server.cli(*words, "-w", wid, *self._session(session))
            if step["call"] == "read":
                # A read prints the file's bytes, not JSON.
                code, raw, err = await run_raw(argv, env)
                out = base64.b64encode(raw).decode()
            else:
                code, out, err = await run(argv, env, stdin=stdin)
            if code != 0:
                named = re.search(r"\(([A-Z][A-Z_]+)\)", err)
                return bytes_answer(
                    step, {"errno": named.group(1) if named else err.strip()}
                )
            if step["call"] == "read":
                return bytes_answer(step, out)
            return bytes_answer(step, json.loads(out) if out.strip() else None)
        if op == "explain":
            words, stdin = (
                (["shell", "-c", step["command"]], b"")
                if step["call"] == "shell"
                else vfs_words(step)
            )
            argv = self.server.cli(
                *words, "-w", wid, *self._session(session), "--explain"
            )
            code, out, err = await run(argv, env, stdin=stdin)
            if not out.strip():
                raise RuntimeError(
                    f"mirage {' '.join(words)} --explain: {err}"
                )
            return explain_answer(json.loads(out))
        if op == "stdin" and "stream" not in step:
            argv = self.server.cli(
                "shell",
                "-w",
                wid,
                "-c",
                step["command"],
                *([] if step.get("output_stream") else ["--json"]),
            )
            code, out, err = await run(
                argv, env, stdin=stdin_bytes(step["stdin"])
            )
            if step.get("output_stream"):
                return shell_answer(out, err, code)
            return (
                io_answer(json.loads(out))
                if out.strip()
                else {"text": err, "is_error": True}
            )
        if op == "stdin":
            return await self.stream(wid, step, env)
        if op == "cancel":
            return {"text": await self.cancel(wid, step["command"], env)}
        raise ValueError(op)

    async def stream(
        self, wid: str, step: dict[str, Any], env: dict[str, str]
    ) -> Answer:
        first, *rest = step["stream"]
        process = await asyncio.create_subprocess_exec(
            *self.server.cli(
                "shell", "-w", wid, "-c", step["command"], "--json"
            ),
            cwd=ROOT,
            env=env,
            stdin=asyncio.subprocess.PIPE,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
        )
        assert process.stdin is not None
        # A line that reads nothing may have ended by now, and draining its
        # closed stdin raises.
        if first:
            process.stdin.write(first.encode())
            await process.stdin.drain()
        seen = await self.server.begun(wid, STREAM_WAIT)
        process.stdin.write("".join(rest).encode())
        process.stdin.close()
        out, err = await asyncio.wait_for(process.communicate(), 60)
        await self.server.cleared(wid)
        if not seen:
            return {"text": WAITED, "is_error": True}
        return io_answer(json.loads(out))

    async def cancel(self, wid: str, command: str, env: dict[str, str]) -> str:
        results = []
        for tty, line in (
            (True, f"{command} # tty"),
            (False, f"{command} # piped"),
        ):
            master = slave = -1
            if tty:
                master, slave = os.openpty()
            process = await asyncio.create_subprocess_exec(
                *self.server.cli("shell", "-w", wid, "-c", line),
                cwd=ROOT,
                env=env,
                stdin=slave if tty else asyncio.subprocess.PIPE,
                stdout=asyncio.subprocess.DEVNULL,
                stderr=asyncio.subprocess.DEVNULL,
            )
            if tty:
                os.close(slave)
            elif process.stdin is not None:
                process.stdin.write(b"\n")
                await process.stdin.drain()
            begun = await self.server.begun(wid, 15)
            process.send_signal(signal.SIGINT)
            code = await asyncio.wait_for(process.wait(), 15)
            if tty:
                os.close(master)
            status = await self.server.outcome(wid) if begun else "unstarted"
            results.append(
                "canceled"
                if code == 130 and status == "canceled"
                else f"exit {code}, line {status}"
            )
        return results[0] if results[0] == results[1] else " / ".join(results)


ALL_CALLS = frozenset({"bytes", "explain"})


class Mcp:
    """MCP over the HTTP endpoint. The ``bytes`` and ``explain`` suites
    ask for every call (``?calls=all``). Only the ``tool_sources`` suite
    opts in to adding and removing tools."""

    name = "mcp"
    OPS = frozenset(
        {
            "shell",
            "tool",
            "tool_sources",
            "bytes",
            "explain",
            "cancel",
            "session",
        }
    )

    def __init__(self, server: Server, scratch: Path) -> None:
        self.server = server

    async def provision(
        self, suite: dict[str, Any], wid: str, config: dict[str, Any]
    ) -> None:
        """Use another workspace as a local MCP server for gated tool calls."""
        if suite.get("demo_mcp"):
            demo = f"{wid}-demo"
            await self.server.provision(
                {}, demo, {"mounts": {"/": {"vfs": "ram", "mode": "write"}}}
            )
            url = f"{self.server.d.url}/v1/workspaces/{demo}/mcp"
            auth = {"type": "bearer", "token": self.server.d.bearer()}
            tools = {
                "demo": {
                    "source": {"mcp": url},
                    "interfaces": {
                        "cli": False,
                        "mcp": False,
                        "code_mode": True,
                    },
                    "config": {"auth": auth},
                }
            }
            machines = dict(config["machines"])
            if home := os.getenv("MIRAGE_QUICKJS_HOME"):
                machines["js"] = {
                    "provider": "in_process",
                    "runtime": "quickjs",
                    "home": home,
                }
            config = {**config, "tools": tools, "machines": machines}
        await self.server.provision(suite, wid, config)

    def client(self, wid: str, session: str | None, op: str) -> Any:
        query = {"session_id": session} if session else {}
        if op in ALL_CALLS:
            query["calls"] = "all"
        if op == "tool_sources":
            query["manage_tools"] = "true"
        url = f"{self.server.d.url}/v1/workspaces/{wid}/mcp" + (
            f"?{urlencode(query)}" if query else ""
        )
        http = self.server.mcp_client(url)
        return http, Client(streamable_http_client(url, http_client=http))

    async def suite(
        self, suite: dict[str, Any], prefix: str, config: dict[str, Any]
    ) -> list[Answer]:
        wid = prefix.rstrip("-")
        await self.provision(suite, wid, config)
        session = (suite.get("session") or {}).get("id")
        http, client = self.client(wid, session, suite["op"])
        async with http, client:
            return [
                await mcp_case(
                    self.server, client, wid, suite["op"], c["input"]
                )
                for c in suite["cases"]
            ]

    async def traced(self, wid: str, command: str, traceparent: str) -> None:
        """Call the shell tool with the caller's span in ``_meta``."""
        http, client = self.client(wid, None, "shell")
        async with http, client:
            await client.call_tool(
                "shell",
                {"command": command},
                meta={"traceparent": traceparent},
            )


class McpStdio(Mcp):
    """MCP over ``mirage mcp``'s stdio."""

    name = "mcp_stdio"

    async def suite(
        self, suite: dict[str, Any], prefix: str, config: dict[str, Any]
    ) -> list[Answer]:
        wid = prefix.rstrip("-")
        await self.provision(suite, wid, config)
        session = (suite.get("session") or {}).get("id")
        argv = self.server.cli(
            "mcp",
            "-w",
            wid,
            *(["-s", session] if session else []),
            *(["--all-calls"] if suite["op"] in ALL_CALLS else []),
            *(["--manage-tools"] if suite["op"] == "tool_sources" else []),
        )
        params = StdioServerParameters(
            command=argv[0],
            args=argv[1:],
            env=self.server.env(),
            cwd=str(ROOT),
        )
        async with Client(params) as client:
            return [
                await mcp_case(
                    self.server, client, wid, suite["op"], c["input"]
                )
                for c in suite["cases"]
            ]

    async def traced(self, wid: str, command: str, traceparent: str) -> None:
        """Call the shell tool through ``mirage mcp`` with the caller's span
        in ``_meta``."""
        argv = self.server.cli("mcp", "-w", wid)
        params = StdioServerParameters(
            command=argv[0],
            args=argv[1:],
            env=self.server.env(),
            cwd=str(ROOT),
        )
        async with Client(params) as client:
            await client.call_tool(
                "shell",
                {"command": command},
                meta={"traceparent": traceparent},
            )


async def mcp_source_case(client: Any, step: dict[str, Any]) -> Answer:
    kind = step["step"]
    if kind == "add_tools":
        result = await client.call_tool("tools_add", {"tools": step["tools"]})
        assert (
            not result.is_error and result.content[0].text == "Added tools."
        ), result
        return {"text": "added"}
    if kind == "remove_tool":
        result = await client.call_tool("tools_remove", {"name": step["name"]})
        assert (
            not result.is_error
            and result.content[0].text == "Removed tool source."
        ), result
        return {"text": "removed"}
    if kind == "call_tool":
        result = await client.call_tool(step["name"], {})
        return {
            "starts_with": result.content[0].text.startswith(step["prefix"]),
            "is_error": bool(result.is_error),
        }
    if kind == "list_tools":
        result = await client.call_tool("tools_list", {})
    elif kind == "search_tools":
        result = await client.call_tool(
            "tools_search", {"query": step["query"], "mcp": True, "limit": 1}
        )
    else:
        raise ValueError(kind)
    assert not result.is_error, result
    body = json.loads(result.content[0].text)
    assert body == result.structured_content, result
    return body if kind == "list_tools" else search_answer(body["items"])


async def mcp_case(
    server: Server, client: Any, wid: str, op: str, step: dict[str, Any]
) -> Answer:
    if step.get("step") == "mcp_catalog":
        tools = (await client.list_tools()).tools
        return {
            "names": sorted(
                t.name for t in tools if t.name.startswith("tools_")
            )
        }
    if op in ("shell", "session") or step.get("step") == "shell":
        tool, arguments = "shell", {"command": step["command"]}
    elif op == "tool_sources":
        return await mcp_source_case(client, step)
    elif op == "tool":
        tool, arguments = step["tool"], step["arguments"]
    elif op == "explain":
        result = await client.call_tool(
            route(step, "_"), {**call_params(step), "explain": True}
        )
        return explain_answer(
            remote_answer(step, json.loads(result.content[0].text))
        )
    elif op == "bytes":
        result = await client.call_tool(route(step, "_"), call_params(step))
        answer = json.loads(result.content[0].text)
        if result.is_error:
            answer = {"errno": answer.get("errno", answer["message"])}
        else:
            answer = remote_answer(step, answer)
        return bytes_answer(step, answer)
    elif op == "cancel":
        # The call is cancelled once its line has begun: MCP's cancel is a
        # message of its own, which, sent on a timer, can reach the server
        # before the call it names, and the line then runs to its end.
        call = asyncio.ensure_future(
            client.call_tool("shell", {"command": step["command"]})
        )
        started = await server.begun(wid, 15)
        call.cancel()
        await asyncio.wait([call])
        if not started:
            return {"text": "the line never started"}
        return {"text": await server.outcome(wid)}
    else:
        raise ValueError(op)
    result = await mcp_call(server, client, wid, tool, arguments, step)
    if "wait" in step:
        assert not result.is_error and result.structured_content, result
        cell = result.structured_content["cell_id"]
        assert cell
        header = f"Script running with cell ID {cell}\n"
        assert result.content[0].text.startswith(header), result
        initial = result.content[0].text.removeprefix(header)
        wait = step["wait"]
        args = {"cell_id": cell, **wait.get("arguments", {})}
        result = await mcp_call(server, client, wid, "code_wait", args, wait)
        assert not result.structured_content, result
        stale = await client.call_tool("code_wait", {"cell_id": cell})
        assert (
            stale.is_error
            and stale.content[0].text == "code_wait: cell not found\n"
        ), stale
        return {
            "initial": initial,
            "text": result.content[0].text,
            "is_error": bool(result.is_error),
        }
    return {
        "text": result.content[0].text if result.content else "",
        "is_error": bool(result.is_error),
    }


async def mcp_call(
    server: Server,
    client: Any,
    wid: str,
    tool: str,
    arguments: dict[str, Any],
    step: dict[str, Any],
) -> Any:
    """Call a tool, optionally coordinating progress with a waiting line or cell.

    Args:
        server (Server): the HTTP server for the independent VFS gate.
        client (Any): the connected MCP client.
        wid (str): the case's workspace id.
        tool (str): the tool name.
        arguments (dict[str, Any]): the tool's arguments.
        step (dict[str, Any]): the expected previews and optional gate.
    """
    target = wid if tool == "shell" else f"{wid}-demo"
    if marker := step.get("after"):
        async with asyncio.timeout(STREAM_WAIT):
            while not await server.exists(target, marker):
                pass
    if gate := step.get("terminate_gate"):
        try:
            return await asyncio.wait_for(
                client.call_tool(tool, arguments), STREAM_WAIT
            )
        finally:
            await server.write_file(target, gate)
    if not step.get("progress"):
        return await client.call_tool(tool, arguments)
    updates: list[tuple[float, float | None, str | None]] = []
    first = asyncio.Event()

    async def progress(
        value: float, total: float | None, message: str | None
    ) -> None:
        updates.append((value, total, message))
        first.set()

    pending = asyncio.create_task(
        client.call_tool(tool, arguments, progress_callback=progress)
    )
    pending.add_done_callback(lambda _: first.set())
    try:
        if start := step.get("wait_gate"):
            # Probe with an empty poll while the demo holds the cell.
            # Only release it once the token-bearing waiter is active.
            async with asyncio.timeout(STREAM_WAIT), server.client() as http:
                while not pending.done():
                    reply = await http.post(
                        f"/v1/workspaces/{wid}/tools/code_wait",
                        json={
                            "cell_id": arguments["cell_id"],
                            "yield_time_ms": 0,
                        },
                    )
                    reply.raise_for_status()
                    poll = reply.json()
                    if poll["is_error"]:
                        assert (
                            poll["text"]
                            == "code_wait: cell already has an active waiter\n"
                        ), poll
                        break
                    assert poll["cell_id"] == arguments["cell_id"], poll
            assert not pending.done(), pending.result()
            await server.write_file(target, start)
        if gate := step.get("progress_gate"):
            try:
                await asyncio.wait_for(first.wait(), STREAM_WAIT)
                assert not pending.done(), (
                    "expected progress before command completion",
                    pending.result(),
                )
            finally:
                await server.write_file(target, gate)
        result = await asyncio.wait_for(pending, STREAM_WAIT)
        assert updates or step.get("progress_equals") == "", (
            "the MCP call supplied a progress token but received no previews"
        )
        messages = ""
        previous = -1.0
        for value, total, message in updates:
            assert total is None
            assert message is not None
            if tool == "shell":
                assert message.startswith(("[stdout] ", "[stderr] "))
            else:
                assert message.startswith("[Notification] ")
            assert len(message) <= 2200
            assert value > previous
            previous = value
            messages += message
        for preview in step.get("progress_contains", []):
            assert preview in messages, (preview, messages)
        if "progress_equals" in step:
            assert messages == step["progress_equals"], messages
        return result
    finally:
        if not pending.done():
            pending.cancel()
        await asyncio.gather(pending, return_exceptions=True)


class Rpc:
    """RPC over the HTTP endpoint."""

    name = "rpc"
    OPS = frozenset(
        {"shell", "stdin", "tool", "bytes", "explain", "cancel", "session"}
    )

    def __init__(self, server: Server, scratch: Path) -> None:
        self.server = server

    async def suite(
        self, suite: dict[str, Any], prefix: str, config: dict[str, Any]
    ) -> list[Answer]:
        wid = prefix.rstrip("-")
        await self.server.provision(suite, wid, config)
        session = (suite.get("session") or {}).get("id")
        params = {"session_id": session} if session else {}
        url = f"/v1/workspaces/{wid}/rpc"
        async with self.server.client() as http:

            async def call(
                method: str, body: dict[str, Any]
            ) -> dict[str, Any]:
                reply = await http.post(
                    url, json=rpc_request(1, method, body), params=params
                )
                reply.raise_for_status()
                return reply.json()

            async def cancel(command: str) -> str:
                running = asyncio.ensure_future(
                    http.post(
                        url,
                        json=rpc_request(7, "shell", {"command": command}),
                        params=params,
                    )
                )
                if not await self.server.begun(wid, 15):
                    return "the line never started"
                await http.post(
                    url,
                    json={
                        "jsonrpc": "2.0",
                        "method": "$/cancelRequest",
                        "params": {"id": 7},
                    },
                    params=params,
                )
                await running
                return await self.server.outcome(wid)

            async def held(command: str, cwd: str) -> Awaitable[Answer]:
                return asyncio.ensure_future(
                    rpc_answer(call("shell", shell_params(command, cwd)))
                )

            async def fed(command: str, chunks: list[str]) -> Answer:
                running = asyncio.ensure_future(
                    http.post(
                        url,
                        json=rpc_request(
                            8,
                            "shell",
                            {"command": command, "open_stdin": True},
                        ),
                        params=params,
                    )
                )
                await feed_rpc_stdin(call, self.server, wid, 8, chunks)
                reply = await running
                reply.raise_for_status()
                await self.server.cleared(wid)
                return io_answer(rpc_result(reply.json()))

            return [
                await rpc_case(
                    call,
                    cancel,
                    held,
                    fed,
                    self.server,
                    wid,
                    suite["op"],
                    c["input"],
                )
                for c in suite["cases"]
            ]

    async def traced(self, wid: str, command: str, traceparent: str) -> None:
        """Run a line over RPC with the caller's span in the ``traceparent``
        header."""
        async with self.server.client() as http:
            reply = await http.post(
                f"/v1/workspaces/{wid}/rpc",
                json=rpc_request(1, "shell", {"command": command}),
                headers={"traceparent": traceparent},
            )
            reply.raise_for_status()
            rpc_result(reply.json())


class RpcStdio(Rpc):
    """RPC over ``mirage rpc``'s stdio."""

    name = "rpc_stdio"

    async def suite(
        self, suite: dict[str, Any], prefix: str, config: dict[str, Any]
    ) -> list[Answer]:
        wid = prefix.rstrip("-")
        await self.server.provision(suite, wid, config)
        session = (suite.get("session") or {}).get("id")
        argv = self.server.cli(
            "rpc", "-w", wid, *(["-s", session] if session else [])
        )
        async with RpcStream(argv, self.server.env()) as stream:

            async def cancel(command: str) -> str:
                await stream.send(
                    rpc_request(900, "shell", {"command": command})
                )
                if not await self.server.begun(wid, 15):
                    return "the line never started"
                await stream.send(
                    {
                        "jsonrpc": "2.0",
                        "method": "$/cancelRequest",
                        "params": {"id": 900},
                    }
                )
                await stream.receive(900)
                return await self.server.outcome(wid)

            async def held(command: str, cwd: str) -> Awaitable[Answer]:
                stream.next_id += 1
                sent = stream.next_id
                await stream.send(
                    rpc_request(sent, "shell", shell_params(command, cwd))
                )
                return rpc_answer(stream.receive(sent))

            async def fed(command: str, chunks: list[str]) -> Answer:
                await stream.send(
                    rpc_request(
                        901,
                        "shell",
                        {"command": command, "open_stdin": True},
                    )
                )
                await feed_rpc_stdin(
                    stream.call, self.server, wid, 901, chunks
                )
                answer = io_answer(rpc_result(await stream.receive(901)))
                await self.server.cleared(wid)
                return answer

            return [
                await rpc_case(
                    stream.call,
                    cancel,
                    held,
                    fed,
                    self.server,
                    wid,
                    suite["op"],
                    c["input"],
                )
                for c in suite["cases"]
            ]

    async def traced(self, wid: str, command: str, traceparent: str) -> None:
        """Run a line through ``mirage rpc`` started with ``TRACEPARENT``
        set."""
        argv = self.server.cli("rpc", "-w", wid)
        env = {**self.server.env(), "TRACEPARENT": traceparent}
        async with RpcStream(argv, env) as stream:
            rpc_result(await stream.call("shell", {"command": command}))


async def feed_rpc_stdin(
    call: Callable[[str, dict[str, Any]], Awaitable[dict[str, Any]]],
    server: Server,
    wid: str,
    request_id: int,
    chunks: list[str],
) -> None:
    """Write a case's chunks to its running ``shell``, then end its stdin.

    Args:
        call (Callable): makes one RPC call.
        server (Server): the deployment, to see the line begin.
        wid (str): the workspace.
        request_id (int): the ``shell`` request's id.
        chunks (list[str]): what to write.
    """
    assert await server.begun(wid, 15), "the line never started"
    for chunk in chunks:
        data = base64.b64encode(chunk.encode()).decode()
        rpc_result(await call("stdin/write", {"id": request_id, "data": data}))
    rpc_result(await call("stdin/close", {"id": request_id}))


async def rpc_case(
    call: Callable[[str, dict[str, Any]], Awaitable[dict[str, Any]]],
    cancel: Callable[[str], Awaitable[str]],
    held: Callable[[str, str], Awaitable[Awaitable[Answer]]],
    fed: Callable[[str, list[str]], Awaitable[Answer]],
    server: Server,
    wid: str,
    op: str,
    step: dict[str, Any],
) -> Answer:
    if op in ("shell", "session") and "beside" in step:
        return await beside_answer(
            lambda command, cwd: rpc_answer(
                call("shell", shell_params(command, cwd))
            ),
            held,
            lambda path: server.exists(wid, path),
            lambda path: server.write_file(wid, path),
            step,
        )
    if op in ("shell", "session"):
        return io_answer(
            rpc_result(await call("shell", {"command": step["command"]}))
        )
    if op == "stdin" and "open_stdin" in step:
        return await fed(step["command"], step["open_stdin"])
    if op == "stdin":
        data = base64.b64encode(stdin_bytes(step["stdin"])).decode()
        return io_answer(
            rpc_result(
                await call(
                    "shell", {"command": step["command"], "stdin": data}
                )
            )
        )
    if op == "tool":
        return tool_answer(
            rpc_result(
                await call(
                    "tools/call",
                    {"name": step["tool"], "arguments": step["arguments"]},
                )
            )
        )
    if op == "cancel":
        return {"text": await cancel(step["command"])}
    if op == "explain":
        reply = await call(route(step), {**call_params(step), "explain": True})
        return explain_answer(remote_answer(step, rpc_result(reply)))
    if op != "bytes":
        raise ValueError(op)
    reply = await call(route(step), call_params(step))
    if "error" in reply:
        data = reply["error"].get("data") or {}
        return bytes_answer(
            step, {"errno": data.get("errno", reply["error"]["message"])}
        )
    return bytes_answer(step, remote_answer(step, reply["result"]))


SSH_OPTIONS = [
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
]


def _sftp_error(err: str) -> Answer:
    """An sftp or scp failure as the errno the other accesses name.

    OpenSSH words the server's status rather than passing its errno on,
    so the two refusals a path can meet are read off the words.

    Args:
        err (str): the client's stderr.
    """
    if "not found" in err or "No such file" in err:
        return {"error": "ENOENT"}
    if "Permission denied" in err:
        return {"error": "EACCES"}
    return {"error": err.strip()}


class Ssh:
    """SSH: exec channels, ``sftp`` and ``scp``, with OpenSSH's clients."""

    name = "ssh"
    OPS = frozenset({"shell", "stdin", "bytes", "cancel", "session"})

    def __init__(self, server: Server, scratch: Path) -> None:
        self.server = server
        self.scratch = scratch

    def env(self) -> dict[str, str] | None:
        """The environment ssh, sftp and scp run in; None inherits ours."""
        return None

    async def run(
        self, argv: list[str], stdin: bytes | None = b""
    ) -> tuple[int, str, str]:
        return await run(argv, env=self.env(), stdin=stdin)

    def argv(self, program: str, key: str = "plain") -> list[str]:
        port = "-P" if program in ("sftp", "scp") else "-p"
        return [
            program,
            *SSH_OPTIONS,
            port,
            str(self.server.d.ssh_port),
            "-i",
            str(self.server.d.ssh_key(key)),
        ]

    async def traced(self, wid: str, command: str, traceparent: str) -> None:
        """Run a line on an exec channel that sends ``TRACEPARENT``."""
        code, _, err = await self.run(
            [
                *self.argv("ssh"),
                "-o",
                f"SetEnv=TRACEPARENT={traceparent}",
                "-T",
                f"{wid}@127.0.0.1",
                command,
            ]
        )
        assert code == 0, err

    async def suite(
        self, suite: dict[str, Any], prefix: str, config: dict[str, Any]
    ) -> list[Answer]:
        wid = prefix.rstrip("-")
        await self.server.provision(suite, wid, config)
        key = "guarded" if suite.get("session") else "plain"
        scratch = self.scratch / prefix
        scratch.mkdir(parents=True, exist_ok=True)
        return [
            await self.case(suite["op"], wid, key, scratch, c["input"])
            for c in suite["cases"]
        ]

    async def case(
        self, op: str, wid: str, key: str, scratch: Path, step: dict[str, Any]
    ) -> Answer:
        login = f"{wid}@127.0.0.1"
        if op in ("shell", "session"):
            argv = [*self.argv("ssh", key), "-T", login, step["command"]]
            if gated := step.get("output_gate"):
                async with Gate(self.server, wid, gated) as gate:
                    code, out, err = await gate.run(argv, self.env())
                if gate.held:
                    return {"text": HELD, "is_error": True}
            else:
                code, out, err = await self.run(argv)
            return shell_answer(out, err, code)
        if op == "stdin" and "stream" not in step:
            code, out, err = await self.run(
                [*self.argv("ssh", key), "-T", login, step["command"]],
                stdin=stdin_bytes(step["stdin"]),
            )
            return shell_answer(out, err, code)
        if op == "stdin":
            return await self.stream(login, key, step)
        if op == "bytes":
            return await self.bytes(login, key, scratch, step)
        if op == "cancel":
            return {"text": await self.interrupt(login, step["command"])}
        raise ValueError(op)

    async def stream(
        self, login: str, key: str, step: dict[str, Any]
    ) -> Answer:
        first, *rest = step["stream"]
        process = await asyncio.create_subprocess_exec(
            *self.argv("ssh", key),
            "-T",
            login,
            step["command"],
            stdin=asyncio.subprocess.PIPE,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
            env=self.env(),
        )
        assert process.stdin is not None
        # A line that reads nothing may have ended by now, and draining its
        # closed stdin raises.
        if first:
            process.stdin.write(first.encode())
            await process.stdin.drain()
        try:
            await asyncio.wait_for(process.wait(), STREAM_WAIT)
            waited = False
        except TimeoutError:
            waited = True
            process.stdin.write("".join(rest).encode())
            process.stdin.close()
        out, err = await asyncio.wait_for(process.communicate(), 60)
        if waited:
            return {"text": WAITED, "is_error": True}
        return shell_answer(
            out.decode(), err.decode(), process.returncode or 0
        )

    async def sftp(
        self, login: str, batch: str, key: str = "plain"
    ) -> tuple[int, str, str]:
        return await self.run(
            [*self.argv("sftp", key), "-b", "-", login], stdin=batch.encode()
        )

    async def bytes(
        self, login: str, key: str, scratch: Path, step: dict[str, Any]
    ) -> Answer:
        call, path = step["call"], step.get("path", "")
        local = scratch / "transfer.bin"
        if call == "write":
            local.write_bytes(base64.b64decode(step["data"]))
            if step.get("via") == "scp":
                code, _, err = await self.run(
                    [*self.argv("scp", key), str(local), f"{login}:{path}"]
                )
            else:
                code, _, err = await self.sftp(
                    login, f"put {local} {path}\n", key
                )
            return None if code == 0 else _sftp_error(err)
        if call == "read":
            local.unlink(missing_ok=True)
            if step.get("via") == "scp":
                code, _, err = await self.run(
                    [*self.argv("scp", key), f"{login}:{path}", str(local)]
                )
            else:
                code, _, err = await self.sftp(
                    login, f"get {path} {local}\n", key
                )
            if code != 0:
                return _sftp_error(err)
            return base64.b64encode(local.read_bytes()).decode()
        if call == "stat":
            code, out, err = await self.sftp(login, f"ls -ln {path}\n", key)
            if code != 0:
                return _sftp_error(err)
            row = [
                line
                for line in out.splitlines()
                if not line.startswith("sftp>")
            ][0].split()
            return {
                "type": "directory" if row[0].startswith("d") else "file",
                "size": int(row[4]),
            }
        if call == "readdir":
            code, out, err = await self.sftp(login, f"ls -1 {path}\n", key)
            if code != 0:
                return _sftp_error(err)
            names = [
                line.strip()
                for line in out.splitlines()
                if line.strip() and not line.startswith("sftp>")
            ]
            return _entries(path, [n.rsplit("/", 1)[-1] for n in names])
        command = {
            "mkdir": f"mkdir {path}",
            "rename": f"rename {step.get('src')} {step.get('dst')}",
            "unlink": f"rm {path}",
        }[call]
        code, out, err = await self.sftp(login, command + "\n", key)
        return None if code == 0 else _sftp_error(err)

    async def interrupt(self, login: str, command: str) -> str:
        process = await asyncio.create_subprocess_exec(
            *self.argv("ssh"),
            "-tt",
            login,
            stdin=asyncio.subprocess.PIPE,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.STDOUT,
            env={**(self.env() or os.environ), "TERM": "xterm"},
        )
        assert process.stdin is not None and process.stdout is not None
        # The line prints a marker its echoed text does not contain, and
        # the interrupt waits for it: sent on a timer, a Ctrl-C a slow
        # login has not yet read lands before the line starts, and the
        # line then runs to its end.
        process.stdin.write(
            f"printf '%s-%s\\n' line started; {command}\n".encode()
        )
        await process.stdin.drain()
        seen = b""
        try:
            while b"line-started" not in seen:
                chunk = await asyncio.wait_for(process.stdout.read(4096), 20)
                if not chunk:
                    break
                seen += chunk
        except TimeoutError:
            process.kill()
            return "the line never started"
        process.stdin.write(b"\x03")
        await process.stdin.drain()
        await asyncio.sleep(0.5)
        process.stdin.write(b"echo status=$?\nexit\n")
        await process.stdin.drain()
        try:
            out, _ = await asyncio.wait_for(process.communicate(), 20)
        except TimeoutError:
            process.kill()
            return "the shell never came back"
        text = (seen + out).decode(errors="replace")
        return (
            "canceled"
            if "status=130" in text
            else f"no interrupt: {text[-200:]!r}"
        )


class SshProxy(Ssh):
    """SSH over the HTTPS route: ``mirage ssh-proxy`` is ssh's ProxyCommand.

    The CLI's token logs in, so there is no key and no SSH port; on
    ``jwt`` it is an OAuth access token, as a CLI that logged in through
    the issuer holds. The tunnel runs under the workspace's default
    profile, so the session suite, which binds a key to a profile, is
    not its.
    """

    name = "ssh_proxy"
    OPS = frozenset({"shell", "stdin", "bytes", "cancel"})

    def __init__(self, server: Server, scratch: Path) -> None:
        super().__init__(server, scratch)
        d = server.d
        self.token = d.issuer.oauth_token() if d.name == "jwt" else None

    def env(self) -> dict[str, str] | None:
        return self.server.env(self.token)

    def argv(self, program: str, key: str = "plain") -> list[str]:
        proxy = shlex.join(self.server.cli("ssh-proxy", "%r"))
        return [program, *SSH_OPTIONS, "-o", f"ProxyCommand={proxy}"]

    async def suite(
        self, suite: dict[str, Any], prefix: str, config: dict[str, Any]
    ) -> list[Answer]:
        await self.reach_route()
        return await super().suite(suite, prefix, config)

    async def reach_route(self) -> None:
        """Open the SSH route as the proxy does, and record it only once
        the server's SSH banner comes back over it."""
        d = self.server.d
        route = f"/v1/workspaces/{SEED}/ssh"
        token = self.token or d.bearer()
        async with websockets.connect(
            f"ws://127.0.0.1:{d.port}{route}",
            additional_headers={"Authorization": f"Bearer {token}"},
        ) as ws:
            banner = await asyncio.wait_for(ws.recv(), 10)
        raw = banner.encode() if isinstance(banner, str) else bytes(banner)
        if raw.startswith(b"SSH-"):
            seen = self.server.recorder.requests.setdefault(
                self.server.key, set()
            )
            seen.add(("GET", route))


def server_accesses(server: Server, scratch: Path) -> list[Any]:
    return [
        cls(server, scratch)
        for cls in (Http, Cli, Mcp, McpStdio, Rpc, RpcStdio, Ssh, SshProxy)
    ]
