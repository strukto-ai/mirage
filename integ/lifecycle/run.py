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
"""Host-side workspace lifecycle cases shared with both TypeScript wrappers.

The JSON supplies workspace settings, ordered API actions and expected
results. Filesystem facade checks exercise the dispatcher even when a
shell command can answer directly through a backend's command handler.
"""

import asyncio
import errno
import io
import json
import sys
from collections.abc import AsyncIterator, Callable
from contextlib import aclosing
from pathlib import Path
from typing import Any

from mirage import ShellExecution
from mirage.commands.cli.types import CLI, CLIHandler
from mirage.commands.registry import command
from mirage.commands.spec.flag_view import flag_occurrences
from mirage.commands.spec.types import Argument, CommandSpec, FlagValue
from mirage.commands.types import Context
from mirage.config import load_config
from mirage.context import reset_caller, set_current_session
from mirage.errors import classify
from mirage.execution.process.types import SpawnRequest
from mirage.io.cooperative import chunks
from mirage.io.types import ByteSource, IOResult, materialize
from mirage.policy import Policy, PolicyDenied
from mirage.policy.match import Outcome
from mirage.policy.types import (
    Action,
    Ask,
    CommandContext,
    CommandExplanation,
    CommandResultContext,
    Deny,
    ExecuteResultContext,
    Route,
    RouteContext,
    Scope,
    ShellExplanation,
    ShellNode,
    VfsContext,
    VfsExplanation,
    VfsResultContext,
)
from mirage.runtime.constants import IN_PROCESS
from mirage.runtime.types import ScriptSource
from mirage.server import io_serde
from mirage.server.vfs_calls import VFS_CALL_BY_NAME
from mirage.shell.console import Channel, JobConsole
from mirage.types import Limit, MountMode, PathSpec, PolicyDecision
from mirage.utils.errors import MirageAbortError
from mirage.vfs.ram import RAMVFS
from mirage.vfs.registry import build_vfs, register_vfs
from mirage.workspace import Session, Workspace
from mirage.workspace.snapshot import apply_state_dict, to_state_dict

SUITE = Path(__file__).with_name("cases.json")
STALL_DEADLINE = 10.0


class ChangedRAMVFS(RAMVFS):
    """A local fixture whose files change behind every workspace, like a
    shared backend."""

    def change(self, key: str, data: bytes | None) -> None:
        """Replace or remove a file without telling any workspace.

        Args:
            key (str): the mount-relative path.
            data (bytes | None): the new bytes, None to remove the file.
        """
        if data is None:
            self._store.files.pop(key, None)
        else:
            self._store.files[key] = data


class CachedRAMVFS(ChangedRAMVFS):
    """A local fixture exercising the same read cache as remote mounts."""

    caches_reads = True

    def __init__(self, files: dict[str, str] | None = None) -> None:
        super().__init__()
        self.load_state(
            {
                "files": {
                    path: data.encode() for path, data in (files or {}).items()
                }
            }
        )


register_vfs("cached-ram", CachedRAMVFS)


class ListedRAMVFS(ChangedRAMVFS):
    """A local fixture keeping listings, changed behind them like a shared backend."""

    index_ttl = 600


register_vfs("listed-ram", ListedRAMVFS)


class LimitedRAMVFS(RAMVFS):
    """A local fixture holding ``files``, its walks held by its mount's
    ``walk_limit``."""

    def __init__(self, files: dict[str, str] | None = None) -> None:
        super().__init__()
        files = files or {}
        self.load_state(
            {
                "files": {path: data.encode() for path, data in files.items()},
                "dirs": sorted(
                    {"/"}
                    | {
                        "/".join(path.split("/")[:depth])
                        for path in files
                        for depth in range(2, path.count("/") + 1)
                    }
                ),
            }
        )


register_vfs("limited-ram", LimitedRAMVFS)


class TrackedStreamVFS(CachedRAMVFS):
    """A chunked source tracking pulls, bytes delivered and closes."""

    def __init__(
        self,
        files: dict[str, str] | None = None,
        chunk_size: int = 16384,
        fail_after: int | None = None,
        stall_after: int | None = None,
        repeat: int = 1,
        fail_errno: str | None = None,
    ) -> None:
        super().__init__(
            {path: data * repeat for path, data in (files or {}).items()}
        )
        self.chunk_size = chunk_size
        self.fail_after = fail_after
        self.fail_errno = fail_errno
        self.stall_after = stall_after
        self.pulls = 0
        self.bytes_read = 0
        self.closed = 0
        self.on_stall: Callable[[], None] | None = None

    async def read(
        self, path: PathSpec, offset: int = 0, size: int | None = None
    ) -> ByteSource:
        if offset or size is not None:
            return await super().read(path, offset, size)
        return self._tracked(await super().read(path))

    async def _tracked(self, data: bytes) -> AsyncIterator[bytes]:
        try:
            for offset in range(0, len(data), self.chunk_size):
                self.pulls += 1
                if (
                    self.stall_after is not None
                    and offset // self.chunk_size >= self.stall_after
                ):
                    if self.on_stall is not None:
                        asyncio.get_running_loop().call_soon(self.on_stall)
                    await asyncio.Event().wait()
                if (
                    self.fail_after is not None
                    and offset // self.chunk_size >= self.fail_after
                ):
                    if self.fail_errno is not None:
                        raise OSError(
                            getattr(errno, self.fail_errno),
                            "stream tail fetched",
                        )
                    raise OSError("stream tail fetched")
                chunk = data[offset : offset + self.chunk_size]
                self.bytes_read += len(chunk)
                yield chunk
        finally:
            self.closed += 1


register_vfs("tracked-stream", TrackedStreamVFS)


class RejectedUploadVFS(RAMVFS):
    """A store whose uploads fail with its own error, no OSError, as a
    Drive 503 or an S3 client's error on commit does."""

    def __init__(self, message: str = "upload refused") -> None:
        super().__init__()
        self.message = message

    async def write(self, path: PathSpec, data: ByteSource) -> None:
        raise RuntimeError(self.message)

    async def append(self, path: PathSpec, data: ByteSource) -> None:
        raise RuntimeError(self.message)

    async def pwrite(self, path: PathSpec, data: bytes, offset: int) -> None:
        raise RuntimeError(self.message)


register_vfs("rejected-upload", RejectedUploadVFS)


class TrackedStreamCLI:
    """A registered CLI exercising stdin, deferred status, and producer closure."""

    def __init__(self, exit_code: int = 0, stderr: str = "") -> None:
        self.exit_code = exit_code
        self.stderr = stderr.encode()
        self.pulls = 0
        self.closed = 0

    async def invoke(self, config, paths, texts, ctx: Context):
        result = IOResult(stderr=self.stderr)
        return self.output(ctx, result), result

    async def output(self, ctx: Context, result: IOResult):
        try:
            async with aclosing(chunks(ctx.stdin or b"")) as source:
                async for chunk in source:
                    self.pulls += 1
                    yield chunk
            result.exit_code = self.exit_code
        finally:
            self.closed += 1


class RulePolicy(Policy):
    """A host policy whose answers are supplied by JSON: per hook, the
    answer for a word of the line, a command or a path."""

    def __init__(self, rule: dict[str, Any]) -> None:
        self.rule = rule

    def answer(
        self, hook: str, subject: str, line: bool = False
    ) -> Action | None:
        """The answer the JSON gives at ``hook`` for ``subject``.

        Args:
            hook (str): the hook in python spelling.
            subject (str): the line, command name or path.
            line (bool): match a word the line contains, not the whole.
        """
        for key, answer in self.rule.get(hook, {}).items():
            if key == subject or (line and key in subject):
                ((kind, value),) = answer.items()
                if kind == "limit":
                    return Limit(**value)
                return {"deny": Deny, "ask": Ask, "route": Route}[kind](value)
        return None

    async def pre_execute(self, ctx: RouteContext) -> Action | None:
        return self.answer("pre_execute", ctx.line, True)

    async def post_execute(self, ctx: ExecuteResultContext) -> Action | None:
        return self.answer("post_execute", ctx.line, True)

    async def pre_command(self, ctx: CommandContext) -> Action | None:
        return self.answer("pre_command", ctx.command)

    async def post_command(self, ctx: CommandResultContext) -> Action | None:
        return self.answer("post_command", ctx.command)

    async def pre_vfs(self, ctx: VfsContext) -> Action | None:
        return self.answer("pre_vfs", ctx.path.virtual)

    async def post_vfs(self, ctx: VfsResultContext) -> Action | None:
        return self.answer("post_vfs", ctx.path.virtual)


def answered(answers: tuple[Deny | Ask | Route, ...]) -> list[dict[str, Any]]:
    """Each policy answer as a case pins it: its kind, who gave it, its
    reason and the machine a route names."""
    return [
        {
            "kind": a.kind,
            "policy": a.policy,
            "reason": a.reason,
            **({"machine": a.machine} if isinstance(a, Route) else {}),
        }
        for a in answers
    ]


def matched_of(decision: PolicyDecision | None) -> dict[str, Any] | None:
    """What fired in the profile rule that refused, as a case pins it."""
    if decision is None or decision.matched is None:
        return None
    return {
        "command": list(decision.matched.command),
        "flags": list(decision.matched.flags),
        "keys": list(decision.matched.keys),
    }


def explained(expl: ShellExplanation | VfsExplanation) -> dict[str, Any]:
    """An explanation as a case pins it: a VFS call's verdict, or a
    line's with its commands in the order the line reads them."""
    verdict = {
        "outcome": expl.outcome.value,
        "reason": expl.reason,
        "answers": answered(expl.answers),
        "decision": expl.decision.kind if expl.decision is not None else None,
        "matched": matched_of(expl.decision),
    }
    if isinstance(expl, VfsExplanation):
        return {"call": expl.call, **verdict, "error": expl.error}
    return {
        **verdict,
        "exit_code": expl.exit_code,
        "stderr": expl.stderr,
        "commands": [
            {
                "command": c.command,
                "outcome": c.outcome.value,
                "answers": answered(c.answers),
                "machine": c.machine,
            }
            for c in commands_of(expl.node)
        ],
    }


def commands_of(
    node: ShellNode | CommandExplanation,
) -> list[CommandExplanation]:
    """Every command under a node of a line's tree, in source order."""
    mine = [node] if isinstance(node, CommandExplanation) else []
    return mine + [c for child in node.children for c in commands_of(child)]


class SlowSink(JobConsole):
    """A caller streaming a line that takes a while over each chunk.

    Args:
        delay (float): seconds per chunk.
    """

    def __init__(self, delay: float) -> None:
        super().__init__()
        self.delay = delay

    async def emit(self, channel: Channel, data: bytes) -> None:
        await asyncio.sleep(self.delay)
        await super().emit(channel, data)


def profile_document(raw: dict[str, Any]) -> dict[str, Any]:
    """Embed a JSON policy program as the ordinary config loader does."""
    doc = dict(raw)
    if doc.get("policy") is not None:
        doc["policy"] = {
            method: [
                {**program, "script": ScriptSource(**program["script"])}
                for program in programs
            ]
            for method, programs in doc["policy"].items()
        }
    return doc


def flag_value(value: FlagValue) -> Any:
    """Keep a path distinguishable from text with the same spelling."""
    if isinstance(value, PathSpec):
        return {"path": value.virtual, "raw": value.raw_path}
    if isinstance(value, list):
        return [flag_value(item) for item in value]
    return value


async def action(
    ws: Workspace,
    step: dict[str, Any],
    policies: dict[str, RulePolicy],
    held: dict[str, Any],
) -> Any:
    """Run one host API action; no shell command mutates the mount table.

    Args:
        ws (Workspace): the scenario's workspace.
        step (dict[str, Any]): the action document.
        policies (dict[str, RulePolicy]): the coded policies registered
            so far, by id.
        held (dict[str, Any]): what earlier steps put aside for later
            ones; ``snapshot`` stores the state dict ``checkout`` applies.
    """
    op = step["op"]
    if op == "register_stream_cli":
        cli = TrackedStreamCLI(
            step.get("exit_code", 0), step.get("stderr", "")
        )
        held.setdefault("stream_clis", {})[step["name"]] = cli
        ws.register_cli(
            step["name"],
            CLI(
                spec=CommandSpec(name=step["name"]),
                handlers={"": CLIHandler(fn=cli.invoke)},
            ),
        )
        return None
    if op == "stream_cli_stats":
        cli = held["stream_clis"][step["name"]]
        return {"pulls": cli.pulls, "closed": cli.closed}
    if op == "stream_stats":
        vfs = ws.mount(step["path"]).vfs
        assert isinstance(vfs, TrackedStreamVFS)
        limit = step.get("max_bytes")
        if limit is not None and vfs.bytes_read > limit:
            raise AssertionError(
                f"source delivered {vfs.bytes_read} bytes, limit {limit}"
            )
        return {
            "pulls": vfs.pulls,
            "bytes_read": vfs.bytes_read,
            "closed": vfs.closed,
        }
    if op == "change":
        vfs = ws.mount(step["mount"]).vfs
        assert isinstance(vfs, ChangedRAMVFS)
        data = step.get("data")
        vfs.change(step["path"], None if data is None else data.encode())
        return None
    if op == "cached":
        value = await ws.cache.get(step["path"])
        return value.decode() if value is not None else None
    if op in {"read", "write", "readdir", "stat"} and "session" in step:
        token = set_current_session(ws.get_session(step["session"]))
        try:
            return await action(
                ws,
                {k: v for k, v in step.items() if k != "session"},
                policies,
                held,
            )
        finally:
            reset_caller(token)
    if op == "mount":
        vfs = build_vfs(step["vfs"], step.get("config", {}))
        try:
            return ws.add_mount(
                step["path"], vfs, MountMode(step.get("mode", "read"))
            ).prefix
        except Exception:
            await vfs.close()
            raise
    if op == "unmount":
        await ws.unmount(step["path"])
    elif op == "set_mode":
        ws.set_mount_mode(step["path"], MountMode(step["mode"]))
    elif op == "session":
        ws.create_session(
            step["id"], profile=profile_document(step.get("profile", {}))
        )
    elif op == "close_session":
        await ws.close_session(step["id"])
    elif op == "set_profile":
        raw = step["profile"]
        profile = profile_document(raw) if isinstance(raw, dict) else raw
        await ws.set_session_profile(
            step.get("session", ws.default_session_id), profile
        )
    elif op == "register_cli":
        ws.register_cli(
            step["name"],
            CLI(
                spec=CommandSpec(name=step["name"]),
                script=ScriptSource(**step["script"]),
                machine=step.get("machine", IN_PROCESS),
                runtime=step.get("runtime"),
            ),
            step.get("config"),
        )
    elif op == "register_command":
        out = step.get("stdout", "").encode()

        async def answer(
            client: Any, paths: Any, texts: Any, ctx: Context
        ) -> tuple[bytes, IOResult]:
            return out, IOResult()

        verbs = step.get("verbs")
        if verbs is not None:
            ws.mount(step["path"]).register_commands(
                [
                    CLI(
                        spec=CommandSpec(
                            name=step["name"],
                            subcommands=tuple(
                                CommandSpec(
                                    name=verb["name"],
                                    aliases=tuple(verb.get("aliases", ())),
                                    arguments=(Argument("words", nargs="*"),),
                                )
                                for verb in verbs
                            ),
                        ),
                        handlers={
                            verb["name"]: CLIHandler(answer) for verb in verbs
                        },
                    )
                ]
            )
            return None
        arguments = step.get("arguments")

        async def handed(
            client: Any, paths: Any, texts: Any, ctx: Context
        ) -> tuple[bytes, IOResult]:
            """A line for each path, with the options and texts beside it."""
            held["command_calls"].append(
                {
                    "name": step["name"],
                    "flags": {k: flag_value(v) for k, v in ctx.flags.items()},
                    "order": [k for k, _ in flag_occurrences(ctx.flags)],
                    "paths": [path.virtual for path in paths],
                    "texts": texts,
                    **(
                        {"stdin": (await materialize(ctx.stdin)).decode()}
                        if step.get("read_stdin")
                        else {}
                    ),
                }
            )
            words = [
                step["name"],
                *sorted(name for name, value in ctx.flags.items() if value),
                *texts,
            ]
            lines = [f"{' '.join([*words, path.virtual])}\n" for path in paths]
            return "".join(lines).encode(), IOResult()

        ws.mount(step["path"]).register_commands(
            [
                command(
                    step["name"],
                    vfs=None,
                    spec=CommandSpec(
                        arguments=tuple(
                            Argument(each.pop("name"), **each)
                            for each in map(dict, arguments or ())
                        )
                    ),
                    write=step.get("write", False),
                )(answer if arguments is None else handed)
            ]
        )
    elif op == "unregister_cli":
        await ws.unregister_cli(step["name"])
    elif op == "clis":
        return sorted(ws.clis())
    elif op == "add_machine":
        return ws.add_machine(step["name"], step["machine"]).name
    elif op == "remove_machine":
        await ws.remove_machine(step["name"])
    elif op == "machines":
        return [entry.name for entry in ws.engines()]
    elif op == "register_policy":
        if step["id"] in policies:
            raise ValueError("policy already registered")
        policy = RulePolicy(step)
        ws.policies.add(policy)
        policies[step["id"]] = policy
    elif op == "unregister_policy":
        policy = policies.pop(step["id"], None)
        return ws.policies.remove(policy) if policy is not None else False
    elif op == "write":
        await ws.vfs.write(step["path"], step["data"].encode())
    elif op == "read":
        return (await ws.vfs.read(step["path"])).decode()
    elif op == "readdir":
        return sorted(await ws.vfs.readdir(step["path"]))
    elif op == "stat":
        row = await ws.vfs.stat(step["path"], fresh=step.get("fresh", False))
        return {"type": row.type.value, "size": row.size}
    elif op == "drain_processes":
        await ws.process_table.drain()
    elif op == "spawn":
        child = ws.spawn(
            SpawnRequest(tuple(step["argv"])), step.get("session")
        )
        child.stdin.close()
        return child.pid
    elif op == "stream_exec":
        session = Session(ws, step.get("session"))
        execution: ShellExecution = await session.shell(
            step["command"], stream=True
        )
        completion = asyncio.create_task(execution.wait())
        events = []
        first_before_done = False
        value = {}
        try:
            async for event in execution.events:
                if not events:
                    first_before_done = not completion.done()
                events.append(
                    {"stream": event.stream, "data": list(event.data)}
                )
                if "consume_delay_ms" in step:
                    await asyncio.sleep(step["consume_delay_ms"] / 1000)
                if step.get("stop") == "cancel":
                    execution.cancel()
                    break
                if step.get("stop") == "close":
                    await execution.aclose()
                    break
            try:
                result = await completion
                value = {
                    "exit_code": result.exit_code,
                    "stdout": await result.stdout_str(),
                    "stderr": await result.stderr_str(),
                    "decision": result.decision.reason
                    if result.decision
                    else None,
                    "matched": matched_of(result.decision),
                }
            except MirageAbortError:
                value = {"aborted": True}
        finally:
            await execution.aclose()
            await asyncio.gather(completion, return_exceptions=True)
        return {
            "events": events,
            "bounded": all(len(event["data"]) <= 16384 for event in events),
            "stdout_bytes": sum(
                len(event["data"])
                for event in events
                if event["stream"] == "stdout"
            ),
            "stderr_bytes": sum(
                len(event["data"])
                for event in events
                if event["stream"] == "stderr"
            ),
            "first_before_done": first_before_done,
            **value,
        }
    elif op == "exec":
        cancel = (
            asyncio.Event()
            if "cancel_after_ms" in step or "cancel_on_stall" in step
            else None
        )
        stalled: TrackedStreamVFS | None = None
        if "cancel_on_stall" in step:
            vfs = ws.mount(step["cancel_on_stall"]).vfs
            assert isinstance(vfs, TrackedStreamVFS)
            assert cancel is not None
            stalled = vfs
            stalled.on_stall = cancel.set
        sink = (
            SlowSink(step["sink_delay_ms"] / 1000)
            if "sink_delay_ms" in step
            else None
        )
        gave_up = asyncio.Event()

        def give_up() -> None:
            assert cancel is not None
            gave_up.set()
            cancel.set()

        loop = asyncio.get_running_loop()
        if "cancel_after_ms" in step:
            assert cancel is not None
            timer = loop.call_later(step["cancel_after_ms"] / 1000, cancel.set)
        elif stalled is not None:
            timer = loop.call_later(STALL_DEADLINE, give_up)
        else:
            timer = None
        try:
            result = await ws.shell(
                step["command"],
                session_id=step.get("session"),
                cancel=cancel,
                env=step.get("env"),
                cwd=step.get("cwd"),
                sink=sink,
            )
        except MirageAbortError:
            if gave_up.is_set():
                raise AssertionError(
                    f"{step['cancel_on_stall']} did not stall within "
                    f"{STALL_DEADLINE:g}s"
                ) from None
            return {"aborted": True}
        finally:
            if stalled is not None:
                stalled.on_stall = None
            if timer is not None:
                timer.cancel()
        value = {
            "exit_code": result.exit_code,
            "stdout": await result.stdout_str(),
            "stderr": await result.stderr_str(),
            "decision": result.decision.reason if result.decision else None,
            "matched": matched_of(result.decision),
        }
        if sink is not None:
            value["streamed"] = (await sink.snapshot(Channel.STDOUT)).decode()
        return value
    elif op == "concurrent":
        return list(
            await asyncio.gather(
                *(action(ws, sub, policies, held) for sub in step["steps"])
            )
        )
    elif op == "series":
        return [await action(ws, sub, policies, held) for sub in step["steps"]]
    elif op == "snapshot":
        held["state"] = await to_state_dict(ws)
    elif op == "checkout":
        # A checkout onto the running workspace: the restored state wins.
        await apply_state_dict(ws, held["state"])
    elif op == "mounts":
        return sorted(m.prefix for m in ws.mounts())
    elif op == "tools":
        return list(Session(ws, step.get("session")).tools.names())
    elif op == "tool":
        tools = Session(ws, step.get("session")).tools
        result = await tools.call(step["tool"], step["arguments"])
        return {"text": result.text, "is_error": result.is_error}
    elif op == "asks":
        return [
            {"command": r.command, "paths": list(r.paths), "reason": r.reason}
            for r in ws.decisions.pending(step.get("session", ""))
        ]
    elif op == "answer":
        for record in ws.decisions.pending():
            await ws.decisions.answer(
                record.id,
                Outcome(step.get("outcome", "allow")),
                Scope(step.get("scope", "once")),
            )
    elif op == "explain":
        explain = Session(ws, step.get("session")).explain
        return explained(await explain.shell(step["command"]))
    elif op == "vfs":
        session = Session(ws, step.get("session"))
        call = VFS_CALL_BY_NAME[step["call"]]
        args = io_serde.checked(call, step.get("args", {}))
        if step.get("explain"):
            vfs = session.explain.vfs
            return explained(await getattr(vfs, call.name)(**args))
        return await io_serde.answered(session, call, args, False)
    elif op == "close":
        await ws.close()
    else:
        raise ValueError(f"unknown lifecycle action: {op}")
    return None


async def reload(ws: Workspace) -> Workspace:
    """Save ``ws`` to a tar and load it as a new workspace, closing ``ws``.

    Args:
        ws (Workspace): the workspace the case has run so far.
    """
    tar = io.BytesIO()
    await ws.snapshot(tar)
    tar.seek(0)
    loaded = await Workspace.load(tar)
    await ws.close()
    return loaded


async def run(case: dict[str, Any]) -> int:
    """Stop a failed scenario at its first mismatch and always close it."""
    ws = Workspace(**load_config(case["settings"]).to_workspace_kwargs())
    policies: dict[str, RulePolicy] = {}
    held: dict[str, Any] = {}
    try:
        for index, step in enumerate(case["steps"]):
            held["command_calls"] = []
            try:
                if step["op"] == "load":
                    ws = await reload(ws)
                    actual: dict[str, Any] = {"value": None}
                else:
                    actual = {"value": await action(ws, step, policies, held)}
            except Exception as exc:
                actual = {"error": str(exc)}
                condition = classify(exc)
                if isinstance(exc, OSError) and exc.errno is not None:
                    actual["errno"] = errno.errorcode.get(exc.errno)
                elif condition is not None:
                    actual["errno"] = condition.name
                if isinstance(exc, PolicyDenied) and exc.decision is not None:
                    actual["reason"] = exc.decision.reason
            actual["command_calls"] = held["command_calls"]
            expected = step.get("expect", {"value": None})
            if not matches(actual, expected):
                raise AssertionError(
                    f"step {index + 1} ({step['op']}): "
                    f"expected {expected!r}, got {actual!r}"
                )
        return len(case["steps"])
    finally:
        await ws.close()


def matches(actual: Any, expected: Any) -> bool:
    """Objects select fields; error and *_contains assertions select text."""
    if isinstance(expected, list):
        return (
            isinstance(actual, list)
            and len(actual) == len(expected)
            and all(matches(got, want) for got, want in zip(actual, expected))
        )
    if not isinstance(expected, dict):
        return actual == expected
    if not isinstance(actual, dict):
        return False
    for key, want in expected.items():
        field = key.removesuffix("_contains")
        if field not in actual:
            return False
        got = actual[field]
        if key == "error" or key.endswith("_contains"):
            if not isinstance(got, str) or want not in got:
                return False
        elif not matches(got, want):
            return False
    return True


async def main() -> int:
    suite = json.loads(
        (Path(sys.argv[1]) if len(sys.argv) > 1 else SUITE).read_text()
    )
    passed = 0
    steps = 0
    failures = 0
    for case in suite["cases"]:
        try:
            steps += await run(case)
        except Exception as exc:
            failures += 1
            print(f"FAIL python/{case['id']}: {exc}")
        else:
            passed += 1
            print(f"ok python/{case['id']}")
    print(f"{passed} cases / {steps} steps passed, {failures} failed")
    return 1 if failures else 0


if __name__ == "__main__":
    raise SystemExit(asyncio.run(main()))
