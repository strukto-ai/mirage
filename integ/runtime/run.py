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

import sys
from pathlib import Path

_RUNTIME_DIR = str(Path(__file__).parent)
_INTEG_DIR = str(Path(__file__).parent.parent)
sys.path[:] = [p for p in sys.path if p not in (_RUNTIME_DIR, _INTEG_DIR, "")]

import asyncio  # noqa: E402
import builtins  # noqa: E402
import contextlib  # noqa: E402
import copy  # noqa: E402
import dataclasses  # noqa: E402
import errno  # noqa: E402
import faulthandler  # noqa: E402
import functools  # noqa: E402
import hashlib  # noqa: E402
import io  # noqa: E402
import json  # noqa: E402
import logging  # noqa: E402
import os  # noqa: E402
import re  # noqa: E402
import shlex  # noqa: E402
import shutil  # noqa: E402
import signal  # noqa: E402
import tempfile  # noqa: E402
import traceback  # noqa: E402
import uuid  # noqa: E402
import weakref  # noqa: E402
from collections import Counter  # noqa: E402
from collections.abc import AsyncIterator, Callable, Sequence  # noqa: E402
from typing import Any, TextIO  # noqa: E402
from urllib.parse import quote  # noqa: E402

from mirage import (  # noqa: E402
    EXTERNAL_COMMANDS,
    FileEntry,
    FileRead,
    FileSearchControls,
    FileSearchQuery,
    MountMode,
    ProcessExecutorMixin,
    Workspace,
)
from mirage.cache.file.config import CacheConfig  # noqa: E402
from mirage.commands.cli.functions import functions_cli  # noqa: E402
from mirage.commands.cli.specs import cli_spec_for  # noqa: E402
from mirage.commands.cli.types import CLI  # noqa: E402
from mirage.commands.config import Context  # noqa: E402
from mirage.commands.spec.types import CommandSpec  # noqa: E402
from mirage.errors import FsCondition, classify  # noqa: E402
from mirage.errors.fs import fs_error  # noqa: E402
from mirage.execution.process.types import ProcessState  # noqa: E402
from mirage.fuse.fs import MirageFS  # noqa: E402
from mirage.mount.core import MountCore  # noqa: E402
from mirage.observe.context import revision_for  # noqa: E402
from mirage.observe.record import OpRecord  # noqa: E402
from mirage.policy import Policy  # noqa: E402
from mirage.policy.constants import METADATA_OPS  # noqa: E402
from mirage.policy.errors import PolicyDenied, PolicyError  # noqa: E402
from mirage.policy.types import (  # noqa: E402
    CommandContext,
    Deny,
    ExecuteResultContext,
    Route,
    RouteContext,
    VfsContext,
    VfsResultContext,
)
from mirage.runtime.base import Runtime  # noqa: E402
from mirage.runtime.constants import IN_PROCESS  # noqa: E402
from mirage.runtime.mixin import LineExecutorMixin  # noqa: E402
from mirage.runtime.python.host.fs import HostFs  # noqa: E402
from mirage.runtime.table import register_runtime  # noqa: E402
from mirage.runtime.types import (  # noqa: E402
    OutputFn,
    RunResult,
    ScriptSource,
)
from mirage.types import (  # noqa: E402
    LINK_TARGET_KEY,
    FileStat,
    FileType,
    Limit,
    PathSpec,
)
from mirage.utils.key_prefix import mounted_path  # noqa: E402
from mirage.utils.path import norm  # noqa: E402
from mirage.vfs.base import BaseVFS  # noqa: E402
from mirage.vfs.gdrive import GoogleDriveConfig, GoogleDriveVFS  # noqa: E402
from mirage.vfs.ram import RAMVFS  # noqa: E402
from mirage.vfs.registry import build_vfs  # noqa: E402
from mirage.workspace.workspace.lifecycle import (  # noqa: E402
    patch_process,
    unpatch_process,
)

BACKEND_READS: weakref.WeakKeyDictionary[BaseVFS, list[str]] = (
    weakref.WeakKeyDictionary()
)

HOST = "python"
SUITE_DIR = Path(__file__).parent
TOOLS_DIR = SUITE_DIR.parent / "tools"
# The integ/tools folders that hold runtime suites (integ/tools/README.md).
TOOL_SUITES = ("code_mode", "functions", "mcp_stdio", "script")
DB = "mirage_integ_runtime"
BUCKET = "mirage-integ-runtime"
# CI runs several drivers over one list of suites (parallel.sh). They share
# this folder, and a case runs in the driver that makes its directory there.
CLAIMS = os.environ.get("INTEG_RUNTIME_CLAIMS", "")
# A driver started beside one already under way, to take cases off it.
HELPER = os.environ.get("INTEG_RUNTIME_HELPER") == "1"
# The stores a mount has to itself, each under a name its run makes up. An
# S3 mount is one only under a prefix of its own (`scoped`); MongoDB's
# database and a machine's files are every case's. Mirrors run.ts
# OWN_STORES.
OWN_STORES = frozenset(
    {
        "ram",
        "shortcuts",
        "indexed",
        "sizeless",
        "disk",
        "ssh",
        "redis",
        "gdrive",
    }
)
# What a case's `backends` entry needs on this host before it can run.
BACKEND_REQUIRES: dict[str, list[str]] = {
    "ram": [],
    "disk": [],
    "ssh": ["env:MIRAGE_INTEG_SSH_HOST"],
    "redis": ["env:REDIS_URL"],
    "s3": ["s3"],
    "gdrive": ["env:GWS_URL"],
}
# The guest language of every runtime a case's `runtimes` may name, and
# the line head a step's program runs under in it. A sandbox has none: it
# runs whole lines, so a case's plain commands are its program.
RUNTIME_LANGUAGE: dict[str, str | None] = {
    "monty": "python",
    "wasi": "python",
    "pyodide": "python",
    "quickjs": "js",
    "local": "python",
    "sandlock": "python",
    "host": "python",
    "docker": None,
    "ssh": None,
    "e2b": None,
    "smolvm": None,
    "microsandbox": None,
    "apple_container": None,
    "kubernetes": None,
}
PROGRAM_HEAD: dict[str, str] = {"python": "python3 -c", "js": "node -e"}
# Every language a program or an `expect` may be keyed by. `node` is the
# typescript host entry point's: node's own `fs`, where `js` is QuickJS's
# std/os.
LANGUAGES = frozenset({"python", "js", "node"})
# The runtime that is no runtime: the SDK's in-process entry point (`with ws:`
# here, `patchNodeFs` on the typescript host), which runs a program in the
# runner's own process with `open` and `os` pointed at the workspace.
HOST_RUNTIME = "host"
# The expect keys that read the workspace's op log.
OP_LOG_CHECKS = frozenset({"ops_contain", "ops_absent", "ops_count"})
# How long a step runs before the runner prints what it waits on, well inside
# a line's 600 s deadline, so a step that then hangs says where.
STUCK_STEP_SECONDS = 240.0
# How long that print waits for the processes running on the machines, since
# a hung machine may not answer the scan either.
STUCK_SCAN_SECONDS = 20.0
# How long it gives stdin-holders.sh, which asks the box too.
STUCK_HOLDERS_SECONDS = 60.0
# What a `runtimes` entry needs on this host before it can run. A runtime
# missing here does not exist on this host (pyodide is typescript's), so
# its variant is not listed at all.
RUNTIME_REQUIRES: dict[str, list[str]] = {
    "monty": [],
    "wasi": ["env:MIRAGE_WASI_HOME"],
    "quickjs": ["env:MIRAGE_QUICKJS_HOME"],
    "local": [],
    "sandlock": ["env:MIRAGE_INTEG_SANDLOCK"],
    "host": [],
    "docker": ["env:MIRAGE_INTEG_DOCKER_CONTAINER"],
    "ssh": ["env:MIRAGE_INTEG_SSH_HOST"],
    "e2b": ["env:MIRAGE_INTEG_E2B_SANDBOX"],
    "smolvm": ["env:MIRAGE_INTEG_SMOLVM_MACHINE"],
    "microsandbox": ["env:MIRAGE_INTEG_MICROSANDBOX_SANDBOX"],
    "apple_container": ["env:MIRAGE_INTEG_APPLE_CONTAINER"],
    "kubernetes": ["env:MIRAGE_INTEG_KUBERNETES_POD"],
}
# The world entry a runtime is built from, before a case's own `entry`
# narrows its captures or adds config. A machine provider's variant runs
# the remote runtime on a machine of that provider, reached through the
# config the job provides, which becomes the machine's `machines:` entry;
# a name missing here is built by name alone.
RUNTIME_ENTRY: dict[str, dict[str, Any]] = {
    "sandlock": {"captures": ["python3", "node", "@external"]},
    "docker": {
        "captures": ["@line"],
        "config": {"container": "${MIRAGE_INTEG_DOCKER_CONTAINER}"},
    },
    "ssh": {
        "captures": ["@line"],
        "config": {
            "host": "${MIRAGE_INTEG_SSH_HOST}",
            "port": 2222,
            "username": "${MIRAGE_INTEG_SSH_USERNAME}",
            "identity_file": "${MIRAGE_INTEG_SSH_KEY}",
        },
    },
    "e2b": {
        "captures": ["@line"],
        "config": {"sandbox_id": "${MIRAGE_INTEG_E2B_SANDBOX}"},
    },
    "smolvm": {
        "captures": ["@line"],
        "config": {"machine": "${MIRAGE_INTEG_SMOLVM_MACHINE}"},
    },
    "microsandbox": {
        "captures": ["@line"],
        "config": {"sandbox": "${MIRAGE_INTEG_MICROSANDBOX_SANDBOX}"},
    },
    "apple_container": {
        "captures": ["@line"],
        "config": {"container": "${MIRAGE_INTEG_APPLE_CONTAINER}"},
    },
    "kubernetes": {
        "captures": ["@line"],
        "config": {"pod": "${MIRAGE_INTEG_KUBERNETES_POD}"},
    },
}
# The machine provider each of Mirage's own runtimes runs on, when it is
# not in process. Mirrors run.ts ENGINE_PROVIDERS.
ENGINE_PROVIDERS = {"local": "host"}
MACHINE_PROVIDERS = frozenset(
    {
        "docker",
        "ssh",
        "e2b",
        "smolvm",
        "microsandbox",
        "apple_container",
        "kubernetes",
    }
)
# Runtimes that need a host the hosted runners do not give every job
# (a live sandbox, a hypervisor, Landlock): an unmet requirement skips
# their variants even under INTEG_RUNTIME_STRICT.
OPTIONAL_RUNTIMES = {
    "sandlock",
    "e2b",
    "smolvm",
    "microsandbox",
    "apple_container",
    "kubernetes",
}

_moto_server: Any = None
_s3_endpoint: str | None = None
_mongo_seeded = False


class EchoBox(Runtime[None], LineExecutorMixin[None]):
    """A test-only whole-line runtime: echoes the raw line back."""

    name = "echobox"
    reach = "workspace"
    captures = ("nvidia-smi",)

    async def run_line(
        self,
        engine: None,
        paths: list[PathSpec],
        texts: list[str],
        ctx: Context,
        output: OutputFn,
        errors: OutputFn,
    ) -> RunResult:
        await output(f"box:{ctx.flags['c']}\n".encode())
        return RunResult(exit_code=0)


# Registered the way a host registers its own runtime, so a case names
# it by string like a builtin, a machine's `runtime` resolves it, and the
# unknown-name refusal lists it. The registry suite pins that entry point.
register_runtime(EchoBox.name, EchoBox)


class ProcessBox(Runtime[None], ProcessExecutorMixin[None]):
    """A host-authored argv runtime using the public capability import."""

    name = "processbox"
    reach = "workspace"
    captures = (EXTERNAL_COMMANDS,)

    async def run_process(
        self,
        engine: None,
        paths: list[PathSpec],
        texts: list[str],
        ctx: Context,
        output: OutputFn,
        errors: OutputFn,
    ) -> RunResult:
        await output(
            (json.dumps(texts, separators=(",", ":")) + "\n").encode()
        )
        return RunResult(exit_code=0)


RUNTIME_KINDS: dict[str, type[Runtime]] = {
    EchoBox.name: EchoBox,
    ProcessBox.name: ProcessBox,
}


# Each test policy decides synchronously in `decide`; the hook the engine
# calls is stamped on per case, as `async def` (the default) or a plain
# `def` (`"sync": true`), so one case runs under both shapes on both
# hosts. The seam has to await whatever a hook returns: a plain `def`
# used to raise inside python's fail-closed arm, and every command read
# `policy X failed` (TypeScript has always accepted a value or a
# promise). Neither base defines its hook, so only a shaped instance acts.
class DenyFlag(Policy):
    """Test-only pre_command policy: refuse a command carrying a flag."""

    HOOK = "pre_command"

    def __init__(self, spec: dict[str, Any]) -> None:
        self._command = spec["command"]
        self._flag = spec["flag"]
        self._reason = spec["reason"]

    def decide(self, ctx: CommandContext) -> Deny | None:
        if ctx.command == self._command and self._flag in ctx.argv:
            return Deny(self._reason)
        return None


class PlaceLine(Policy):
    """Test-only pre_execute policy: place a line holding a word on a
    machine, or refuse it when the entry names a ``deny`` reason."""

    HOOK = "pre_execute"

    def __init__(self, spec: dict[str, Any]) -> None:
        self._contains = spec["contains"]
        self._machine = spec.get("machine", "")
        self._deny = spec.get("deny")

    def decide(self, ctx: RouteContext) -> Deny | Route | None:
        if self._contains not in ctx.line:
            return None
        if self._deny is not None:
            return Deny(self._deny)
        return Route(self._machine)


class PlaceCommand(Policy):
    """Test-only pre_command policy: place the commands of one name on a
    machine."""

    HOOK = "pre_command"

    def __init__(self, spec: dict[str, Any]) -> None:
        self._contains = spec["contains"]
        self._machine = spec["machine"]

    def decide(self, ctx: CommandContext) -> Route | None:
        return Route(self._machine) if ctx.command == self._contains else None


class LockWrites(Policy):
    """Test-only pre_vfs policy: refuse write ops under a prefix."""

    HOOK = "pre_vfs"

    def __init__(self, spec: dict[str, Any]) -> None:
        self._prefix = spec["prefix"]

    def decide(self, ctx: VfsContext) -> Deny | None:
        if ctx.write and ctx.path.virtual.startswith(self._prefix):
            return Deny("locked")
        return None


class SealReads(Policy):
    """Test-only pre_vfs policy: refuse read ops on a path suffix;
    ``allow_metadata`` lets ``stat`` and ``exists`` through, so a file
    opens and only its content is refused."""

    HOOK = "pre_vfs"

    def __init__(self, spec: dict[str, Any]) -> None:
        self._suffix = spec["suffix"]
        self._skip = METADATA_OPS if spec.get("allow_metadata") else ()

    def decide(self, ctx: VfsContext) -> Deny | None:
        if ctx.call.name in self._skip:
            return None
        if not ctx.write and ctx.path.virtual.endswith(self._suffix):
            return Deny("sealed")
        return None


class RedactReads(Policy):
    """Test-only post_vfs policy: refuse read results holding a marker."""

    HOOK = "post_vfs"

    def __init__(self, spec: dict[str, Any]) -> None:
        self._marker = spec["marker"].encode()

    def decide(self, ctx: VfsResultContext) -> Deny | None:
        data = (
            ctx.result if isinstance(ctx.result, (bytes, bytearray)) else None
        )
        if (
            ctx.call.name == "read"
            and data is not None
            and self._marker in data
        ):
            return Deny("redacted")
        return None


class DecideLines(Policy):
    """Run shell lines while deciding a read of one path."""

    def __init__(self, ws: Workspace, path: str, lines: list[str]) -> None:
        self.ws = ws
        self.path = path
        self.lines = lines

    async def pre_vfs(self, ctx: VfsContext) -> Deny | None:
        if ctx.call.name == "read" and ctx.path.virtual == self.path:
            for line in self.lines:
                await self.ws.shell(line)
        return None


class ReadControl(Policy):
    """Change the current file policy through a guest-readable control file."""

    def __init__(self, ws: Workspace, path: str) -> None:
        self.ws = ws
        self.path = path
        self.mode = "allow"

    async def pre_vfs(self, ctx: VfsContext) -> Deny | None:
        if ctx.call.name == "read" and ctx.path.virtual.startswith(
            "/control/"
        ):
            mode = ctx.path.virtual.rsplit("/", 1)[-1]
            if mode not in (
                "allow",
                "hide",
                "pre",
                "post",
                "pre_stat",
                "post_stat",
            ):
                raise ValueError(f"unknown read control: {mode}")
            previous = self.mode
            self.mode = mode
            profile = (
                {"paths": {"hide": [self.path]}} if mode == "hide" else {}
            )
            if "hide" in (mode, previous):
                await self.ws.set_session_profile(
                    self.ws.default_session_id, profile
                )
        if (
            (self.mode == "pre" and ctx.call.name == "read")
            or (self.mode == "pre_stat" and ctx.call.name == "stat")
        ) and ctx.path.virtual == self.path:
            return Deny("sealed")
        return None

    async def post_vfs(self, ctx: VfsResultContext) -> Deny | None:
        if (
            self.mode == "post_stat"
            and ctx.call.name == "stat"
            and ctx.path.virtual == self.path
        ):
            return Deny("metadata refused")
        if (
            self.mode == "post"
            and ctx.call.name == "read"
            and ctx.path.virtual == self.path
            and isinstance(ctx.result, (bytes, bytearray))
            and ctx.result
        ):
            return Deny("redacted")
        return None


class RetainedHandles:
    """Real host, MountCore and FUSE descriptors kept between JSON steps."""

    def __init__(self, ws: Workspace) -> None:
        self.ws = ws
        self.host = HostFs(ws.vfs, asyncio.get_running_loop())
        self.core = MountCore(
            ws.vfs, session=ws.get_session(ws.default_session_id)
        )
        self.fuse: MirageFS | None = None
        self.opened: dict[str, tuple[str, str, int]] = {}

    async def run(self, spec: dict[str, Any]) -> bytes | int | None:
        name = spec["id"]
        operation = spec["op"]
        if operation == "open":
            if name in self.opened:
                raise ValueError(f"handle already open: {name}")
            path, surface = spec["path"], spec["surface"]
            if surface == "host":
                fd = await asyncio.to_thread(self.host.open, path, os.O_RDONLY)
            elif surface == "mount":
                fd = await self.core.open(path)
            elif surface == "fuse":
                if self.fuse is None:
                    self.fuse = MirageFS(
                        self.ws.vfs,
                        session=self.ws.get_session(
                            self.ws.default_session_id
                        ),
                    )
                fd = await asyncio.to_thread(self.fuse.open, path, os.O_RDONLY)
            else:
                raise ValueError(f"unknown handle surface: {surface}")
            self.opened[name] = (path, surface, fd)
            return None
        path, surface, fd = self.opened[name]
        if operation == "stat":
            if surface == "host":
                return (await asyncio.to_thread(self.host.fstat, fd)).st_size
            if surface == "mount":
                return (await self.core.fgetattr(path, fd)).size
            assert self.fuse is not None
            return (await asyncio.to_thread(self.fuse.getattr, path, fd))[
                "st_size"
            ]
        if operation == "unlink":
            if surface == "host":
                await asyncio.to_thread(self.host.unlink, path)
            elif surface == "mount":
                await self.core.unlink(path)
            else:
                assert self.fuse is not None
                await asyncio.to_thread(self.fuse.unlink, path)
            return None
        if operation == "close":
            if surface == "host":
                await asyncio.to_thread(self.host.close, fd)
                assert self.host._descriptors.get(fd) is None
            elif surface == "mount":
                await self.core.release(fd)
                assert fd not in self.core.handles
            else:
                assert self.fuse is not None
                await asyncio.to_thread(self.fuse.release, path, fd)
                assert fd not in self.fuse.core.handles
            del self.opened[name]
            return None
        if operation != "read":
            raise ValueError(f"unknown handle operation: {operation}")
        offset, size = spec.get("offset", 0), spec.get("size", 4096)
        if surface == "host":
            await asyncio.to_thread(self.host.lseek, fd, offset, os.SEEK_SET)
            return await asyncio.to_thread(self.host.read, fd, size)
        if surface == "mount":
            return await self.core.read(path, size, offset, fd)
        assert self.fuse is not None
        return await asyncio.to_thread(self.fuse.read, path, size, offset, fd)

    async def close(self) -> None:
        for name in list(self.opened):
            await self.run({"id": name, "op": "close"})
        if self.fuse is not None:
            loop = self.fuse._loop
            loop.call_soon_threadsafe(loop.stop)
            while loop.is_running():
                await asyncio.sleep(0)
            loop.close()


class LineCap(Policy):
    """Test-only post_execute policy: bound every line's output."""

    HOOK = "post_execute"

    def __init__(self, spec: dict[str, Any]) -> None:
        self._limit = Limit(
            **{k: v for k, v in spec.items() if k not in ("name", "sync")}
        )

    def decide(self, ctx: ExecuteResultContext) -> Limit | None:
        return self._limit


class Boom(Policy):
    """Test-only post_execute policy that throws: must fail closed."""

    HOOK = "post_execute"

    def __init__(self, spec: dict[str, Any]) -> None:
        pass

    def decide(self, ctx: ExecuteResultContext) -> Limit | None:
        raise RuntimeError("boom")


POLICY_KINDS = {
    "deny_flag": DenyFlag,
    "place_line": PlaceLine,
    "place_command": PlaceCommand,
    "lock_writes": LockWrites,
    "seal_reads": SealReads,
    "redact_reads": RedactReads,
    "line_cap": LineCap,
    "boom": Boom,
}


def _sync_hook(self: Policy, ctx: Any) -> Any:
    return self.decide(ctx)


async def _async_hook(self: Policy, ctx: Any) -> Any:
    return self.decide(ctx)


def _build_policy(spec: dict[str, Any]) -> Policy:
    """One world policies entry, dispatched on its ``name``.

    Args:
        spec (dict[str, Any]): the entry; ``name`` picks the test policy
            class, ``sync`` picks a plain ``def`` hook over the default
            ``async def``, the remaining keys are its config.
    """
    base = POLICY_KINDS[spec["name"]]
    hook = _sync_hook if spec.get("sync", False) else _async_hook
    shaped = type(base.__name__, (base,), {base.HOOK: hook})
    return shaped(spec)


def _register_runtimes(entries: dict[str, str]) -> None:
    """The world's host-side runtime registrations, ``name -> kind``.

    Runs before the world's runtimes are built, so a refused
    registration (a builtin's name) surfaces as the case's build error.

    Args:
        entries (dict[str, str]): the name to register under, and the
            test runtime class it names (``echobox``).
    """
    for name, kind in entries.items():
        register_runtime(name, RUNTIME_KINDS[kind])


def _expand(value: Any) -> Any:
    """Expand ``${ENV}`` placeholders in config values.

    Args:
        value (Any): a config scalar, list, or dict from a case file.
    """
    if isinstance(value, str):
        return re.sub(
            r"\$\{([A-Z0-9_]+)\}",
            lambda m: os.environ.get(m.group(1), ""),
            value,
        )
    if isinstance(value, dict):
        return {k: _expand(v) for k, v in value.items()}
    if isinstance(value, list):
        return [_expand(v) for v in value]
    return value


def _requirement_met(req: str) -> bool:
    """Whether one suite requirement holds on this host.

    Args:
        req (str): ``env:NAME`` (environment variable set) or ``s3``
            (this host can serve an S3 endpoint; python always can,
            via an in-process moto server).
    """
    if req.startswith("env:"):
        return bool(os.environ.get(req[4:]))
    if req == "s3":
        return True
    raise ValueError(f"unknown requirement: {req!r}")


def _s3_config(key_prefix: str | None = None) -> Any:
    from mirage.vfs.s3 import S3Config

    endpoint = _ensure_s3()
    return S3Config(
        bucket=BUCKET,
        key_prefix=key_prefix,
        region="us-east-1",
        endpoint_url=endpoint,
        aws_access_key_id="testing",
        aws_secret_access_key="testing",
        path_style=True,
    )


def _s3_client() -> Any:
    import boto3

    endpoint = _ensure_s3()
    return boto3.client(
        "s3",
        region_name="us-east-1",
        endpoint_url=endpoint,
        aws_access_key_id="testing",
        aws_secret_access_key="testing",
    )


def _ensure_s3() -> str:
    """Start the in-process moto server once and seed the bucket."""
    global _moto_server, _s3_endpoint
    if _s3_endpoint is not None:
        return _s3_endpoint
    from moto.server import ThreadedMotoServer

    logging.getLogger("werkzeug").setLevel(logging.ERROR)
    _moto_server = ThreadedMotoServer(
        ip_address="127.0.0.1", port=0, verbose=False
    )
    _moto_server.start()
    host, port = _moto_server.get_host_and_port()
    _s3_endpoint = f"http://{host}:{port}"
    import boto3

    client = boto3.client(
        "s3",
        region_name="us-east-1",
        endpoint_url=_s3_endpoint,
        aws_access_key_id="testing",
        aws_secret_access_key="testing",
    )
    client.create_bucket(Bucket=BUCKET)
    client.put_object(
        Bucket=BUCKET, Key="greeting.txt", Body=b"hello from s3\n"
    )
    return _s3_endpoint


async def _ensure_mongo() -> None:
    global _mongo_seeded
    if _mongo_seeded:
        return
    from pymongo import AsyncMongoClient

    client = AsyncMongoClient(os.environ["MONGODB_URI"])
    try:
        await client.drop_database(DB)
        db = client[DB]
        await db["books"].insert_many(
            [{"_id": 1, "title": "alpha"}, {"_id": 2, "title": "beta"}]
        )
        await db["authors"].insert_many([{"_id": 1, "name": "ada"}])
    finally:
        await client.close()
    _mongo_seeded = True


class ShortcutRAMVFS(RAMVFS):
    """RAM content exposed through real optional VFS shortcut operations."""

    def __init__(self, spec: dict[str, Any]) -> None:
        super().__init__()
        self.search_covers_tree = spec.get("search_covers_tree", False)
        self.search_limit = spec.get("search_limit")
        self.caches_reads = not self.search_covers_tree
        self.native_link = spec.get("native_link")
        self.asked: list[str] = []

    async def stat(self, path: PathSpec) -> FileStat:
        row = await super().stat(path)
        if path.vfs_path == self.native_link:
            return FileStat(
                name=row.name,
                type=FileType.SYMLINK,
                extra={LINK_TARGET_KEY: "target"},
            )
        return row

    async def read(
        self, path: PathSpec, offset: int = 0, size: int | None = None
    ) -> bytes:
        # For this fixture the revision token is the saved file content.
        # All shortcut operations see only the current version.
        saved = revision_for(path.virtual)
        if saved is None:
            return await super().read(path, offset, size)
        return saved.encode()[offset : None if size is None else offset + size]

    def _body(self, name: str, path: PathSpec) -> bytes:
        self.asked.append(name)
        return self._store.files[norm(path.mount_path)]

    async def first_lines(self, path: PathSpec, n: int) -> bytes:
        return b"".join(
            self._body("first_lines", path).splitlines(keepends=True)[:n]
        )

    async def last_lines(self, path: PathSpec, n: int) -> bytes:
        return b"".join(
            self._body("last_lines", path).splitlines(keepends=True)[-n:]
        )

    async def line_count(self, path: PathSpec) -> int:
        return self._body("line_count", path).count(b"\n")

    async def checksum(self, path: PathSpec, algorithm: str) -> str | None:
        data = self._body("checksum", path)
        if algorithm.startswith("blake2b-"):
            return None
        return hashlib.new(algorithm, data).hexdigest()

    async def files_containing(
        self, path: PathSpec, text: str, *, whole_word: bool, ignore_case: bool
    ) -> list[PathSpec]:
        self.asked.append("files_containing")
        needle = text.lower() if ignore_case else text
        prefix = path.mount_path.rstrip("/") + "/"
        return [
            mounted_path(path, key)
            for key, data in self._store.files.items()
            if key.startswith(prefix)
            and needle
            in (data.decode().lower() if ignore_case else data.decode())
        ]

    async def lines_containing(
        self, path: PathSpec, text: str, *, ignore_case: bool
    ) -> bytes:
        return self._body("lines_containing", path)

    async def follow(self, path: PathSpec, n: int, interval: float):
        data = b"".join(
            self._body("follow", path).splitlines(keepends=True)[-n:]
        )

        async def stream():
            try:
                yield data
            finally:
                self.asked.append("follow_closed")

        return stream()


class PathOnlyRAMVFS(ShortcutRAMVFS):
    """A remote index that returns paths in walk order and no matching lines."""

    local = False
    bounded_read_ahead = True
    search_in_walk_order = True

    def supports(self, name: str) -> bool:
        return name != "lines_containing" and super().supports(name)


# The ways an index fails, by the name a mount's `fail_with` gives. Mirrors
# run.ts's `INDEX_FAILURES`, but for the abort each host's own libraries raise:
# `cancelled_error` here and `abort_error` there. A case naming either one
# lists its host in `hosts`.
INDEX_FAILURES: dict[str, Callable[[PathSpec], BaseException]] = {
    "driver": lambda scope: RuntimeError("index went away"),
    "type_error": lambda scope: TypeError("not a row"),
    "EACCES": lambda scope: fs_error(scope, FsCondition.EACCES),
    "ENOENT": lambda scope: fs_error(scope, FsCondition.ENOENT),
    "policy_denied": lambda scope: PolicyDenied(
        errno.EACCES, "Permission denied", scope.virtual
    ),
    "policy_error": lambda scope: PolicyError("rule went wrong"),
    "refusal": lambda scope: ValueError("search a longer word"),
    "cancelled_error": lambda scope: asyncio.CancelledError(),
}


def _search_faults(spec: dict[str, Any]) -> dict[str, dict[str, Any]]:
    """How the search of each folder goes wrong: what ``folders`` says of it,
    and what the mount's own flags say of the one folder each names.

    Args:
        spec (dict[str, Any]): the mount.
    """
    faults = {name: dict(own) for name, own in spec.get("folders", {}).items()}
    for flag in ("decline_search", "fail_search", "fail_containing"):
        if flag in spec:
            own = faults.setdefault(spec[flag], {})
            own[flag] = True
            own.update(
                {k: spec[k] for k in ("fail_with", "fail_after") if k in spec}
            )
    for own in (spec, *faults.values()):
        kind = own.get("fail_with", "driver")
        if kind not in INDEX_FAILURES:
            raise ValueError(f"unknown index failure: {kind}")
    return faults


class IndexedRAMVFS(RAMVFS):
    """A complete index that answers no lines_containing lookup, and
    files_containing only where its mount says that hook fails."""

    search_covers_tree = True

    def __init__(self, spec: dict[str, Any]) -> None:
        super().__init__()
        self.walk_limit = spec.get("walk_limit", self.walk_limit)
        self.search_limit = spec.get("search_limit")
        self.search_in_walk_order = spec.get("search_in_walk_order", False)
        self.inline_cap: int | None = spec.get("inline_cap")
        self.answers_empty_texts: bool = spec.get("answers_empty_texts", False)
        self.refuse_search: str | None = spec.get("refuse_search")
        self.faults = _search_faults(spec)
        self.always_named = frozenset(spec.get("always_named", ()))
        self.asked: list[str] = []
        self.results: Counter[str] = Counter()

    async def stat(self, path: PathSpec) -> FileStat:
        self.asked.append(f"stat {path.virtual}")
        return await super().stat(path)

    async def readdir(self, path: PathSpec) -> list[FileStat]:
        self.asked.append(f"readdir {path.virtual}")
        return await super().readdir(path)

    async def read_tree(
        self, path: PathSpec, limit: int | None = None
    ) -> dict[str, FileStat] | None:
        self.asked.append(f"read_tree {path.virtual}")
        tree = await super().read_tree(path, limit)
        if tree is not None:
            self.results["tree_entries"] += len(tree)
        return tree

    async def copy(self, src: PathSpec, dst: PathSpec) -> None:
        self.asked.append(f"copy {src.virtual} {dst.virtual}")
        await super().copy(src, dst)

    async def read_many(
        self,
        paths: Sequence[PathSpec],
        *,
        first_lines: int | None = None,
        last_lines: int | None = None,
    ) -> AsyncIterator[FileRead]:
        window = ""
        if first_lines is not None:
            window = f" first_lines={first_lines}"
        if last_lines is not None:
            window = f" last_lines={last_lines}"
        names = " ".join(path.virtual for path in paths)
        self.asked.append(f"read_many{window} {names}")
        for path in reversed(paths):
            data = self._store.files.get(path.mount_path)
            if data is None:
                continue
            if first_lines is not None:
                data = b"".join(data.splitlines(keepends=True)[:first_lines])
            if last_lines is not None:
                data = b"".join(data.splitlines(keepends=True)[-last_lines:])
            stat = await super().stat(path)
            self.results["batch_files"] += 1
            yield FileRead(path, data, stat)

    def supports(self, name: str) -> bool:
        if name == "files_containing":
            return any("fail_containing" in f for f in self.faults.values())
        return super().supports(name)

    def _fault(self, scope: PathSpec, flag: str) -> Any:
        return self.faults.get(scope.virtual, {}).get(flag)

    def _failure(self, scope: PathSpec) -> BaseException:
        kind = self._fault(scope, "fail_with") or "driver"
        return INDEX_FAILURES[kind](scope)

    async def files_containing(
        self, path: PathSpec, text: str, *, whole_word: bool, ignore_case: bool
    ) -> list[PathSpec]:
        self.asked.append(f"files_containing {path.virtual}")
        if self._fault(path, "fail_containing"):
            raise self._failure(path)
        needle = text.lower() if ignore_case else text
        prefix = path.mount_path.rstrip("/") + "/"
        return [
            mounted_path(path, key)
            for key, data in self._store.files.items()
            if key.startswith(prefix)
            and needle
            in (data.decode().lower() if ignore_case else data.decode())
        ]

    def search_files(
        self,
        scope: PathSpec,
        query: FileSearchQuery,
        *,
        controls: FileSearchControls,
    ) -> AsyncIterator[FileEntry] | None:
        texts = query.texts
        ignore_case = query.ignore_case
        inline_bytes = controls.inline_bytes
        flags = ("i" if ignore_case else "") + (
            "w" if query.whole_word else ""
        )
        mode = f" -{flags}" if flags else ""
        self.asked.append(
            f"search_files {scope.virtual}{mode} {'|'.join(texts) or '*'}"
        )
        if not texts and self.refuse_search is not None:
            raise ValueError(self.refuse_search)
        fails = self._fault(scope, "fail_search")
        fail_after = self._fault(scope, "fail_after")
        if fails and fail_after is None:
            raise self._failure(scope)
        if (
            (not texts and not self.answers_empty_texts)
            or self._fault(scope, "decline_search")
            or any(len(text) < 3 for text in texts)
        ):
            return None
        terms = tuple(t.casefold() if ignore_case else t for t in texts)
        if self.inline_cap is not None:
            inline_bytes = min(inline_bytes, self.inline_cap)
        rows = self._candidates(scope, terms, ignore_case, inline_bytes)
        if not fails:
            return rows
        return self._failing_after(rows, fail_after, self._failure(scope))

    async def _candidates(
        self,
        scope: PathSpec,
        terms: tuple[str, ...],
        ignore_case: bool,
        remaining: int,
    ) -> AsyncIterator[FileEntry]:
        prefix = scope.mount_path.rstrip("/") + "/"
        for key, data in list(self._store.files.items()):
            if not key.startswith(prefix):
                continue
            body = data.decode()
            if ignore_case:
                body = body.casefold()
            named = key.rsplit("/", 1)[-1] in self.always_named
            if named or any(term in body for term in terms):
                path = mounted_path(scope, key)
                content = data if len(data) <= remaining else None
                remaining -= len(content or b"")
                stat = await super().stat(path)
                self.results["search_hits"] += 1
                yield FileEntry(path, stat, content)

    async def _failing_after(
        self,
        rows: AsyncIterator[FileEntry],
        left: int,
        failure: BaseException,
    ) -> AsyncIterator[FileEntry]:
        """The first ``left`` of ``rows``, then the failure.

        Args:
            rows (AsyncIterator[FileEntry]): the search's rows.
            left (int): how many to send.
            failure (BaseException): what the search raises after them.
        """
        async for row in rows:
            if left == 0:
                break
            yield row
            left -= 1
        raise failure


def _native_logs(ws: Workspace) -> list[list[str]]:
    return [
        entry.vfs.asked
        for entry in ws.mounts()
        if isinstance(entry.vfs, (ShortcutRAMVFS, IndexedRAMVFS))
    ]


def _write_on_batch_hit(
    ws: Workspace, prefix: str, files: dict[str, str | None]
) -> None:
    mount = ws.mount(prefix)
    observe = mount.observe_batch_hit
    pending = {norm(f"{prefix}/{key}"): text for key, text in files.items()}

    async def replace_hit(path: PathSpec) -> None:
        await observe(path)
        if path.virtual not in pending:
            return
        text = pending.pop(path.virtual)
        if text is None:
            await ws.dispatch("unlink", path)
        else:
            await ws.dispatch("write", path, data=text.encode())

    mount.observe_batch_hit = replace_hit


class SizelessRAMVFS(RAMVFS):
    """A RAM mount that names no file's size, as an API mount whose
    service sizes a file only by sending it: its stat, listing and tree
    rows carry none."""

    sizes_always_known = False

    async def stat(self, path: PathSpec) -> FileStat:
        return _sizeless(await super().stat(path))

    async def readdir(self, path: PathSpec) -> list[FileStat]:
        return [_sizeless(s) for s in await super().readdir(path)]

    async def read_tree(
        self, path: PathSpec, limit: int | None = None
    ) -> dict[str, FileStat] | None:
        tree = await super().read_tree(path, limit)
        if tree is None:
            return None
        return {key: _sizeless(row) for key, row in tree.items()}


def _sizeless(row: FileStat) -> FileStat:
    return (
        dataclasses.replace(row, size=None)
        if row.type is FileType.FILE
        else row
    )


class FailingRAMVFS(RAMVFS):
    """A RAM mount whose named records fail on stat or read.

    The shape of one broken record behind a REST collection: the
    listing names it, and every question about it errors with whatever
    the upstream said, which is no filesystem error at all. Its commands
    ask the same functions, so ``ls`` and ``find`` meet the record where
    a remote mount's commands do, and with no ``read_tree`` of its own,
    as such a mount has none, ``find`` stats each entry.

    Args:
        failing (list[str]): names, spelled as a mount's ``files``
            spells them, whose stat and read fail.
        read_errors (dict[str, int]): names that stat successfully and
            the byte offset where each read fails with EIO.
    """

    read_tree = BaseVFS.read_tree

    def __init__(
        self, failing: list[str], read_errors: dict[str, int]
    ) -> None:
        super().__init__()
        self._failing = frozenset(failing)
        self._read_errors = read_errors

    async def stat(self, path: PathSpec) -> FileStat:
        self._checked_name(path)
        return await super().stat(path)

    async def read(
        self, path: PathSpec, offset: int = 0, size: int | None = None
    ) -> bytes | AsyncIterator[bytes]:
        end = self._read_errors.get(self._checked_name(path))
        if end is None or (size is not None and offset + size <= end):
            return await super().read(path, offset, size)
        if offset >= end:
            raise fs_error(path, FsCondition.EIO)
        data = await super().read(path, offset, end - offset)

        async def stream() -> AsyncIterator[bytes]:
            yield data
            raise fs_error(path, FsCondition.EIO)

        return stream()

    def _checked_name(self, path: PathSpec) -> str:
        name = path.vfs_path.strip("/")
        if name in self._failing:
            raise RuntimeError("upstream 502 Bad Gateway")
        return name


async def _build_vfs(spec: dict[str, Any], run_id: str) -> Any:
    kind = spec["vfs"]
    if kind == "shortcuts":
        if spec.get("path_only"):
            return PathOnlyRAMVFS(spec)
        return ShortcutRAMVFS(spec)
    if kind == "indexed":
        return IndexedRAMVFS(spec)
    if kind == "sizeless":
        return SizelessRAMVFS()
    if kind == "ram":
        vfs = (
            FailingRAMVFS(spec.get("failing", []), spec.get("read_errors", {}))
            if "failing" in spec or "read_errors" in spec
            else RAMVFS(**spec.get("config", {}))
        )
        if "generated_files" in spec:
            vfs.load_state(
                {
                    "files": {
                        f"/file-{i}.txt": b"unused"
                        for i in range(spec["generated_files"])
                    },
                }
            )
        return vfs
    if kind == "disk":
        from mirage.vfs.disk import DiskVFS

        return DiskVFS(
            tempfile.mkdtemp(prefix=f"mirage-integ-runtime-{run_id}-")
        )
    if kind == "ssh":
        from mirage.vfs.ssh import SSHVFS, SSHConfig

        # The ssh runtime's box: a fresh directory per mount, made before
        # the mount is, since a root that does not exist serves nothing.
        vfs = SSHVFS(
            SSHConfig(
                host=os.environ["MIRAGE_INTEG_SSH_HOST"],
                port=2222,
                username=os.environ.get("MIRAGE_INTEG_SSH_USERNAME"),
                identity_file=os.environ.get("MIRAGE_INTEG_SSH_KEY"),
                root=f"/tmp/mirage-integ-runtime-{run_id}",
            )
        )
        sftp = await vfs.accessor.sftp()
        await sftp.mkdir(vfs.config.root)
        return vfs
    if kind == "redis":
        from mirage.vfs.redis import RedisVFS

        return RedisVFS(
            url=os.environ["REDIS_URL"],
            key_prefix=f"mirage-integ-runtime-{run_id}/",
        )
    if kind == "gdrive":
        return GoogleDriveVFS(
            GoogleDriveConfig(
                client_id="integ",
                refresh_token="gws-integ-token",
                api_base=f"{os.environ['GWS_URL'].rstrip('/')}/_run/py-{run_id}",
            )
        )
    if kind == "s3":
        from mirage.vfs.s3 import S3VFS

        scoped = spec.get("scoped", False)
        return S3VFS(
            _s3_config(f"mirage-integ-runtime-{run_id}/" if scoped else None)
        )
    if kind == "mongodb":
        from mirage.vfs.mongodb import MongoDBConfig, MongoDBVFS

        await _ensure_mongo()
        return MongoDBVFS(
            config=MongoDBConfig(uri=os.environ["MONGODB_URI"], databases=[DB])
        )
    if kind == "machine":
        return build_vfs("machine", spec.get("config", {}))
    raise ValueError(f"unknown VFS kind: {kind!r}")


def _install_clis(ws: Workspace, clis: dict[str, Any]) -> None:
    """Install the world's script CLIs, with inline source.

    Each entry embeds its program instead of naming a file, the same
    way the route policy embeds its program here; cli.sh writes them
    back out to files to drive the yaml path. An entry with
    ``functions`` embeds a functions file the same way.

    Args:
        ws (Workspace): the workspace being built.
        clis (dict[str, Any]): head word -> {script, language, machine,
            runtime, config}, or {functions, machine}.
    """
    for name, entry in clis.items():
        if "functions" in entry:
            ws.register_cli(
                name,
                functions_cli(entry["functions"]),
                code_mode=entry.get("code_mode", True),
            )
            continue
        spec = CLI(
            spec=CommandSpec(name=name),
            script=ScriptSource(
                entry["script"], language=entry.get("language", "python")
            ),
            machine=entry.get("machine", IN_PROCESS),
            runtime=entry.get("runtime"),
        )
        ws.register_cli(
            name,
            spec,
            entry.get("config"),
            code_mode=entry.get("code_mode", True),
        )


def _track_reads(vfs: BaseVFS) -> None:
    original = vfs.read
    calls: list[str] = []
    BACKEND_READS[vfs] = calls

    @functools.wraps(original)
    def read(path: PathSpec, *args: Any, **kwargs: Any) -> Any:
        calls.append(path.virtual)
        return original(path, *args, **kwargs)

    vfs.read = read


def _backend_reads(ws: Workspace) -> list[str]:
    return [
        path
        for entry in ws.mounts()
        for path in BACKEND_READS.get(entry.vfs, ())
    ]


def _backend_counts(ws: Workspace) -> Counter[str]:
    counts: Counter[str] = Counter()
    for entry in ws.mounts():
        vfs = entry.vfs
        if vfs in BACKEND_READS:
            counts["read"] += len(BACKEND_READS[vfs])
        if isinstance(vfs, (ShortcutRAMVFS, IndexedRAMVFS)):
            counts.update(call.partition(" ")[0] for call in vfs.asked)
        if isinstance(vfs, IndexedRAMVFS):
            counts.update(vfs.results)
    if "read" not in counts:
        raise ValueError("backend_counts requires world.track_reads")
    return counts


async def _build_workspace(world: dict[str, Any], run_id: str) -> Workspace:
    _register_runtimes(world.get("register_runtimes", {}))
    mounts: dict[str, Any] = {}
    seeds: list[tuple[str, str, bytes]] = []
    mount_specs = world.get("mounts", {"/ram": {"vfs": "ram"}})
    for index, (prefix, spec) in enumerate(mount_specs.items()):
        vfs = await _build_vfs(spec, f"{run_id}-{index}")
        if spec.get("cache_reads"):
            vfs.caches_reads = True
        if "read_control" in world or world.get("track_reads"):
            _track_reads(vfs)
        guards = {
            cmd: Limit(**kwargs)
            for cmd, kwargs in spec.get("limits", {}).items()
        }
        mode = MountMode(spec.get("mode", "exec"))
        mounts[prefix] = (
            (vfs, mode, guards) if guards or "mode" in spec else vfs
        )
        for name, content in spec.get("files", {}).items():
            if isinstance(vfs, IndexedRAMVFS):
                # Seed the parent store before a nested mount shadows its keys.
                path = PathSpec.from_str_path(f"/{name}")
                if "/" in name:
                    await vfs.mkdir(path.parent, parents=True)
                await vfs.write(path, content.encode())
            else:
                seeds.append((prefix, name, content.encode()))
    # A `<backend>+cache` variant serves repeat reads from the file
    # cache, which a workspace keeps only when its config asks for one.
    kwargs: dict[str, Any] = {"cache": CacheConfig()}
    if "session_id" in world:
        kwargs["session_id"] = world["session_id"]
    if "machines" in world:
        kwargs["machines"] = _expand(world["machines"])
    if "route_policy" in world:
        route = world["route_policy"]
        kwargs["route_policy"] = {
            "script": ScriptSource(route["script"]),
            "runtime": route["runtime"],
        }
    if "policies" in world:
        kwargs["policies"] = [_build_policy(s) for s in world["policies"]]
    if "command_limits" in world:
        kwargs["command_limits"] = {
            name: Limit(**limit)
            for name, limit in world["command_limits"].items()
        }
    if "profiles" in world:
        kwargs["profiles"] = world["profiles"]
    if "profile" in world:
        kwargs["profile"] = world["profile"]
    if "max_memory" in world:
        kwargs["max_memory"] = world["max_memory"]
    if "code_mode" in world:
        kwargs["code_mode"] = world["code_mode"]
    if "network" in world:
        kwargs["network"] = world["network"]
    ws = Workspace(mounts, mode=MountMode.EXEC, **kwargs)
    if "read_control" in world:
        ws.policies.add(ReadControl(ws, world["read_control"]))
    if "decide_lines" in world:
        ws.policies.add(DecideLines(ws, **world["decide_lines"]))
    if "clis" in world:
        _install_clis(ws, world["clis"])
    if "tools" in world:
        await ws.add_tools(world["tools"])
    for name in world.get("builtin_clis", []):
        ws.register_cli(name, cli_spec_for(name))
    if "vfs_md" in world:
        await ws.vfs_md(world["vfs_md"])
    made_dirs: set[str] = set()
    for prefix, name, data in seeds:
        # A nested seed needs its directory first: write refuses a
        # missing parent (GNU dest-parent semantics), and the op-level
        # mkdir creates the whole chain.
        parent = f"{prefix}/{name.rpartition('/')[0]}"
        if "/" in name and parent not in made_dirs:
            await ws.dispatch(
                "mkdir", PathSpec.from_str_path(parent), parents=True
            )
            made_dirs.add(parent)
        await ws.dispatch(
            "write", PathSpec.from_str_path(f"{prefix}/{name}"), data=data
        )
    # A seed is a file the backend already holds, not one the case wrote.
    await ws.cache.clear()
    for prefix, spec in mount_specs.items():
        if "write_on_batch_hit" in spec:
            _write_on_batch_hit(ws, prefix, spec["write_on_batch_hit"])
        for name, content in spec.get("pinned_files", {}).items():
            ws.mount(prefix).revisions[norm(f"{prefix}/{name}")] = content
    return ws


def _newest_op(ws: Workspace) -> OpRecord | None:
    """The op log's newest record, for a step to begin after.

    Args:
        ws (Workspace): the workspace under test.
    """
    records = ws.vfs.records
    return records[-1] if records else None


def _ops_after(ws: Workspace, newest: OpRecord | None) -> list[str]:
    """The ops the op log took after ``newest``, each as ``op path``.

    The op log drops records in place once it holds enough of them, so a
    count taken before a step is no index into it afterwards; the record
    the step began after still marks where its own start.

    Args:
        ws (Workspace): the workspace under test.
        newest (OpRecord | None): the newest record before the step,
            None when the op log was empty.
    """
    records = ws.vfs.records
    start = 0
    if newest is not None:
        start = len(records)
        while start > 0 and records[start - 1] is not newest:
            start -= 1
        if start == 0:
            raise RuntimeError(
                "the op log dropped the record this step began after"
            )
    return [f"{r.op} {r.path}" for r in records[start:]]


def _check_ops(expect: dict[str, Any], seen: list[str]) -> list[str]:
    """Op log expectations for one step, against the ops it added.

    Args:
        expect (dict[str, Any]): the step's expect block; ``ops_contain``
            and ``ops_absent`` hold an op name or ``"<op> <path>"``, and
            ``ops_count`` maps one of those to how many records match it.
        seen (list[str]): the records the step appended, one
            ``"<op> <path>"`` string per record, in arrival order.
    """
    recorded = set(seen) | {entry.partition(" ")[0] for entry in seen}
    problems = []
    for entry in expect.get("ops_contain", []):
        if entry not in recorded:
            problems.append(f"op log missing {entry!r}: got {seen!r}")
    for entry in expect.get("ops_absent", []):
        if entry in recorded:
            problems.append(f"op log must not hold {entry!r}: got {seen!r}")
    for entry, want in expect.get("ops_count", {}).items():
        got = sum(1 for s in seen if entry in (s, s.partition(" ")[0]))
        if got != want:
            problems.append(
                f"op log holds {entry!r} {got} times, not {want}: got {seen!r}"
            )
    return problems


async def _run_facade(
    ws: Workspace, expect: dict[str, Any], spec: dict[str, Any]
) -> list[str]:
    """One facade step: call a typed Files convenience and check its value.

    Args:
        ws (Workspace): the workspace under test.
        expect (dict[str, Any]): ``value`` (JSON-comparable result,
            bytes as their UTF-8 text) or ``throws_contains``.
        spec (dict[str, Any]): ``method`` (the python facade spelling,
            e.g. ``is_dir``), ``path``, ``data`` for a write, ``offset``
            for ``pwrite`` and ``length`` for ``truncate``.
    """
    method = getattr(ws.vfs, spec["method"])
    args: list[Any] = [spec["path"]]
    if "data" in spec:
        args.append(spec["data"].encode())
    if "offset" in spec:
        args.append(spec["offset"])
    if "length" in spec:
        args.append(spec["length"])
    if "errno" in expect:
        # The cross-language error assertion. `throws_contains` reads the
        # message, which the two languages word differently for the same
        # condition (python's OSError renders the strerror, the TypeScript
        # FsError carries only the path), so an errno case must name the
        # condition instead.
        try:
            await method(*args)
            name = "NONE"
        except Exception as exc:
            condition = classify(exc)
            name = (
                condition.name if condition is not None else type(exc).__name__
            )
        if name != expect["errno"]:
            return [f"facade errno {name}, expected {expect['errno']}"]
        return []
    if "throws_contains" in expect:
        try:
            await method(*args)
        except Exception as exc:
            if expect["throws_contains"] in str(exc):
                return []
            return [
                f"facade raised {exc!r}, expected "
                f"{expect['throws_contains']!r} in the message"
            ]
        return ["facade: expected an error, none raised"]
    answer = await method(*args)
    value = (
        answer.decode("utf-8", errors="replace")
        if isinstance(answer, bytes)
        else answer
    )
    if "value" in expect and value != expect["value"]:
        return [f"facade value {value!r}, expected {expect['value']!r}"]
    return []


def _check(
    case_id: str,
    label: str,
    expect: dict[str, Any],
    exit_code: int,
    stdout: str,
    stderr: str,
) -> list[str]:
    problems = []
    if "exit" in expect and exit_code != expect["exit"]:
        problems.append(
            f"exit: expected {expect['exit']}, got {exit_code} "
            f"(stderr {stderr[-300:]!r})"
        )
    if "stdout" in expect and stdout != expect["stdout"]:
        problems.append(
            f"stdout: expected {expect['stdout']!r}, got {stdout!r}"
        )
    if "stdout_contains" in expect and expect["stdout_contains"] not in stdout:
        problems.append(
            f"stdout missing {expect['stdout_contains']!r}: got {stdout!r}"
        )
    if "stderr" in expect and stderr != expect["stderr"]:
        problems.append(
            f"stderr: expected {expect['stderr']!r}, got {stderr!r}"
        )
    if "stderr_contains" in expect and expect["stderr_contains"] not in stderr:
        problems.append(
            f"stderr missing {expect['stderr_contains']!r}: got {stderr!r}"
        )
    return [f"{case_id} {label}: {p}" for p in problems]


async def _run_parallel(
    ws: Workspace, case_id: str, index: int, branches: list[dict[str, Any]]
) -> list[str]:
    """Run each branch on a session of its own, all at once.

    The branches start together, so their ops reach the mounts
    interleaved as two agents' would, and each is checked against its
    own ``expect``. A branch cannot check the op log: the workspace
    keeps one, and every branch's ops land in it.

    Args:
        ws (Workspace): the workspace under test.
        case_id (str): the case, for failure lines.
        index (int): the step's place in the case.
        branches (list[dict[str, Any]]): the steps to run together.
    """
    refused = [
        f"{case_id} step[{index}].parallel[{k}]: a branch cannot check "
        "the op log, which holds every branch's ops"
        for k, branch in enumerate(branches)
        if set(branch.get("expect", {})) & OP_LOG_CHECKS
    ]
    if refused:
        return refused
    runs = []
    for k, branch in enumerate(branches):
        session_id = f"parallel-{index}-{k}"
        ws.create_session(session_id)
        label = f"step[{index}].parallel[{k}]"
        runs.append(_run_step(ws, case_id, label, branch, session_id))
    results = await asyncio.gather(*runs)
    return [problem for problems in results for problem in problems]


async def _bash_answer(command: str, stdin: str | None) -> dict[str, Any]:
    """What plain bash on the docker machine answers ``command``, reading
    the step's stdin: a ``same_as_bash`` step expects exactly this, so it
    fails on any difference between Mirage and the machine's own bash.

    Args:
        command (str): the step's line.
        stdin (str | None): what the line reads; None for an empty input.
    """
    container = os.environ["MIRAGE_INTEG_DOCKER_CONTAINER"]
    proc = await asyncio.create_subprocess_exec(
        "docker",
        "exec",
        *(["-i"] if stdin is not None else []),
        container,
        "bash",
        "-c",
        command,
        stdin=(
            asyncio.subprocess.DEVNULL
            if stdin is None
            else asyncio.subprocess.PIPE
        ),
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
    )
    out, err = await proc.communicate(
        None if stdin is None else stdin.encode()
    )
    return {
        "exit": proc.returncode,
        "stdout": out.decode(),
        "stderr": err.decode(),
    }


def _await_chain(task: asyncio.Task[Any]) -> list[str]:
    """Where a task waits: each coroutine it awaits, innermost last, then
    what the innermost awaits, which ``Task.print_stack`` leaves out for a
    suspended task.

    Args:
        task (asyncio.Task[Any]): the task.
    """
    lines: list[str] = []
    awaited: Any = task.get_coro()
    while awaited is not None:
        frame = (
            getattr(awaited, "cr_frame", None)
            or getattr(awaited, "gi_frame", None)
            or getattr(awaited, "ag_frame", None)
        )
        if frame is None:
            lines.append(f"    waiting on {awaited!r}")
            break
        code = frame.f_code
        lines.append(
            f"    {code.co_filename}:{frame.f_lineno} in {code.co_name}"
        )
        awaited = (
            getattr(awaited, "cr_await", None)
            or getattr(awaited, "gi_yieldfrom", None)
            or getattr(awaited, "ag_await", None)
        )
    return lines


async def _print_stdin_holders(err: TextIO) -> None:
    """Print who holds each end of the stdin pipes a stuck machine write
    runs through (``stdin-holders.sh``), giving it
    ``STUCK_HOLDERS_SECONDS``. It leads a process group of its own, and
    the whole group goes when it runs out of time or the step ends first.

    Args:
        err (TextIO): the process's own stderr.
    """
    child = await asyncio.create_subprocess_exec(
        "bash",
        str(SUITE_DIR / "stdin-holders.sh"),
        stdin=asyncio.subprocess.DEVNULL,
        stdout=err,
        stderr=err,
        start_new_session=True,
    )
    try:
        await asyncio.wait_for(child.wait(), STUCK_HOLDERS_SECONDS)
    except TimeoutError:
        print(
            f"--- stdin holders: no answer in {STUCK_HOLDERS_SECONDS:g}s",
            file=err,
            flush=True,
        )
    finally:
        if child.returncode is None:
            with contextlib.suppress(ProcessLookupError):
                os.killpg(child.pid, signal.SIGKILL)
            await child.wait()


async def _say_where_stuck(ws: Workspace, where: str) -> None:
    """Print what a step still running after ``STUCK_STEP_SECONDS`` waits
    on: every task's await chain, every thread's stack, the processes
    running on the workspace's machines and who holds their stdin. A step
    that then hits its line deadline says where it hung. It writes to the
    process's own stderr, since a host program may hold ``sys.stderr``
    meanwhile.

    Args:
        ws (Workspace): the case's workspace.
        where (str): the case and step.
    """
    await asyncio.sleep(STUCK_STEP_SECONDS)
    err = sys.__stderr__
    assert err is not None
    lines = [f"--- {where}: still running after {STUCK_STEP_SECONDS:g}s"]
    for task in asyncio.all_tasks():
        if task is not asyncio.current_task():
            lines.append(f"  task {task.get_name()}")
            lines.extend(_await_chain(task))
    print("\n".join(lines), file=err, flush=True)
    faulthandler.dump_traceback(file=err, all_threads=True)
    try:
        running = await asyncio.wait_for(
            ws.processes(state=ProcessState.RUNNING), STUCK_SCAN_SECONDS
        )
    except TimeoutError:
        print(
            f"--- {where}: the machines' scan did not answer in "
            f"{STUCK_SCAN_SECONDS:g}s",
            file=err,
            flush=True,
        )
        running = []
    for record in running:
        print(
            f"--- {where}: running {record.id.pid} on {record.machine}: "
            f"{record.command}",
            file=err,
            flush=True,
        )
    await _print_stdin_holders(err)


def _calls_match(actual: list[str], expected: list[str]) -> bool:
    """Whether each call is spelled as its expected one, a ``?`` there
    standing for any one character, as in a name a command draws (zip's
    ``ziXXXXXX``).

    Args:
        actual (list[str]): the calls made.
        expected (list[str]): the calls the step expects.
    """
    return len(actual) == len(expected) and all(
        len(call) == len(want)
        and all(w in ("?", c) for c, w in zip(call, want, strict=True))
        for call, want in zip(actual, expected, strict=True)
    )


async def _run_step(
    ws: Workspace,
    case_id: str,
    label: str,
    step: dict[str, Any],
    session_id: str | None = None,
    handles: RetainedHandles | None = None,
) -> list[str]:
    stuck = asyncio.create_task(_say_where_stuck(ws, f"{case_id} {label}"))
    try:
        if step.get("same_as_bash"):
            step = {
                **step,
                "expect": await _bash_answer(
                    step["command"], step.get("stdin")
                ),
            }
        before = _backend_reads(ws)
        native_before = [(log, len(log)) for log in _native_logs(ws)]
        counts = step.get("expect", {}).get("backend_counts")
        if counts:
            start = _backend_counts(ws)
        problems = await _perform_step(
            ws, case_id, label, step, session_id, handles
        )
    finally:
        stuck.cancel()
    if counts:
        end = _backend_counts(ws)
        for name, want in counts.items():
            got = end[name] - start[name]
            if got != want:
                problems.append(
                    f"{case_id} {label}: backend {name}: expected {want}, got {got}"
                )
    native_expected = step.get("expect", {}).get("native_calls")
    if native_expected is not None:
        actual = [
            call for log, offset in native_before for call in log[offset:]
        ]
        if not _calls_match(actual, native_expected):
            problems.append(
                f"{case_id} {label}: native calls {actual!r}, "
                f"expected {native_expected!r}"
            )
    expected = step.get("expect", {}).get("backend_reads")
    if expected is not None:
        after = _backend_reads(ws)
        for path, count in expected.items():
            actual = after.count(path) - before.count(path)
            if actual != count:
                problems.append(
                    f"{case_id} {label}: backend read {path}: "
                    f"expected {count}, got {actual}"
                )
    return problems


async def _perform_step(
    ws: Workspace,
    case_id: str,
    label: str,
    step: dict[str, Any],
    session_id: str | None = None,
    handles: RetainedHandles | None = None,
) -> list[str]:
    expect = step.get("expect", {})
    # The op log slice this step adds: ws.vfs.records is the one
    # workspace-wide account, so the step's own ops are the tail.
    newest = _newest_op(ws)
    if "add_policies" in step:
        for spec in step["add_policies"]:
            ws.policies.add(_build_policy(spec))
        return []
    if "handle" in step:
        assert handles is not None
        content = None
        value = None
        try:
            value = await handles.run(step["handle"])
            content = value.decode() if isinstance(value, bytes) else None
            errno_name = "NONE"
        except Exception as exc:
            condition = classify(exc)
            errno_name = (
                condition.name if condition is not None else type(exc).__name__
            )
        problems = []
        if errno_name != expect.get("errno", "NONE"):
            problems.append(
                f"handle errno {errno_name}, expected {expect.get('errno', 'NONE')}"
            )
        if "value" in expect and value != expect["value"]:
            problems.append(
                f"handle value {value!r}, expected {expect['value']!r}"
            )
        if "content" in expect and content != expect["content"]:
            problems.append(
                f"handle content {content!r}, expected {expect['content']!r}"
            )
        seen = _ops_after(ws, newest)
        problems.extend(_check_ops(expect, seen))
        return [f"{case_id} {label}: {p}" for p in problems]
    if "facade" in step:
        problems = await _run_facade(ws, expect, step["facade"])
        seen = _ops_after(ws, newest)
        problems.extend(_check_ops(expect, seen))
        return [f"{case_id} {label}: {p}" for p in problems]
    if "s3_put" in step:
        put = step["s3_put"]
        _s3_client().put_object(
            Bucket=BUCKET, Key=put["key"], Body=put["body"].encode()
        )
        return []
    if "add_machine" in step:
        for name, spec in step["add_machine"].items():
            ws.add_machine(name, spec)
        return []
    if "wait_job" in step:
        await ws.job_table.wait(step["wait_job"], ws.default_session_id)
        return []
    if "profile" in step:
        # The default session's profile from here on: a world's own
        # profile applies before its files are seeded, so a case that
        # hides a seeded file sets it as a step.
        await ws.set_session_profile(ws.default_session_id, step["profile"])
        return []
    if "rename" in step:
        spec = step["rename"]
        try:
            await ws.dispatch(
                "rename",
                PathSpec.from_str_path(spec["src"]),
                dst=PathSpec.from_str_path(spec["dst"]),
            )
            errno_name = "NONE"
        except Exception as exc:
            condition = classify(exc)
            errno_name = (
                condition.name if condition is not None else type(exc).__name__
            )
        if errno_name != expect.get("errno", "NONE"):
            return [
                f"{case_id} {label}: rename errno {errno_name}, "
                f"expected {expect.get('errno')}"
            ]
        return []
    if "read_op" in step:
        # Reads through the dispatcher (the surface FUSE and programmatic
        # access share), where pre_vfs/post_vfs policies fire.
        content = ""
        try:
            result, _ = await ws.dispatch(
                "read", PathSpec.from_str_path(step["read_op"])
            )
            errno_name = "NONE"
            content = bytes(result).decode()
        except PermissionError:
            errno_name = "EACCES"
        problems = []
        if errno_name != expect.get("errno", "NONE"):
            problems.append(
                f"read_op errno {errno_name}, "
                f"expected {expect.get('errno', 'NONE')}"
            )
        if "content" in expect and content != expect["content"]:
            problems.append(
                f"read_op content {content!r}, expected {expect['content']!r}"
            )
        return [f"{case_id} {label}: {p}" for p in problems]
    command = step["command"]
    if "script" in step:
        source = (
            SUITE_DIR.parent / "fixtures" / "runtime" / step["script"]
        ).read_text()
        command += " " + shlex.quote(source)
    kwargs: dict[str, Any] = {}
    if session_id is not None:
        kwargs["session_id"] = session_id
    if "machine" in step:
        kwargs["machine"] = step["machine"]
    if "stdin" in step:
        kwargs["stdin"] = step["stdin"].encode()
    if expect.get("cancelled"):
        try:
            await ws.shell(command, **kwargs)
        except asyncio.CancelledError:
            return []
        return [
            f"{case_id} {label}: expected session revocation to cancel the command"
        ]
    if "throws_contains" in expect:
        try:
            await ws.shell(command, **kwargs)
        except Exception as exc:
            if expect["throws_contains"] in str(exc):
                return []
            return [
                f"{case_id} {label}: raised {exc!r}, expected "
                f"{expect['throws_contains']!r} in the message"
            ]
        return [f"{case_id} {label}: expected an error, none raised"]
    result = await ws.shell(command, **kwargs)
    stdout = await result.stdout_str()
    stderr = await result.stderr_str()
    problems = _check(case_id, label, expect, result.exit_code, stdout, stderr)
    seen = _ops_after(ws, newest)
    problems.extend(
        f"{case_id} {label}: {p}" for p in _check_ops(expect, seen)
    )
    return problems


def _overlay(step: dict[str, Any], keys: list[str]) -> dict[str, Any]:
    """The step with its ``expect_on`` entries for ``keys`` laid over
    ``expect`` in order, a parallel step's branches each the same way.

    Args:
        step (dict[str, Any]): the step as the variant holds it.
        keys (list[str]): the ``expect_on`` keys that apply, weakest
            first.
    """
    on = step.get("expect_on", {})
    expect = dict(step.get("expect", {}))
    for key in keys:
        expect.update(on.get(key, {}))
    overlaid = {**step, "expect": expect}
    if "parallel" in step:
        overlaid["parallel"] = [_overlay(b, keys) for b in step["parallel"]]
    return overlaid


def _step_for(
    step: dict[str, Any], language: str | None, on_host: bool = False
) -> tuple[dict[str, Any] | None, bool]:
    """One step as a runtime of ``language`` runs it, and whether it
    holds a guest program; None when nothing in it runs there.

    A ``program`` (inline source) or ``script`` (a fixture path) maps a
    guest language to what that language runs, under ``python3 -c`` or
    ``node -e``, and a ``command`` map gives the whole line per
    language. An ``expect`` keyed by language, as ``program`` is, gives
    each language its own answer, and must hold one for the language.
    A parallel step keeps the branches that run there. The host entry point
    runs a program in the runner itself (``host_program``), so it has
    no line for a ``command`` map to give.

    Args:
        step (dict[str, Any]): the step as the suite spells it.
        language (str | None): the runtime's guest language; None for a
            sandbox, which runs the plain lines.
        on_host (bool): the runtime is the host entry point.
    """
    if "parallel" in step:
        if on_host:
            raise ValueError("the host entry point runs no parallel step")
        mapped = [_step_for(branch, language) for branch in step["parallel"]]
        branches = [branch for branch, _ in mapped if branch is not None]
        if not branches:
            return None, False
        return {**step, "parallel": branches}, any(g for _, g in mapped)
    key = next(
        (
            k
            for k in ("program", "script", "command")
            if isinstance(step.get(k), dict)
        ),
        None,
    )
    if key is None:
        return step, False
    by_language = step[key]
    if language is None or language not in by_language:
        return None, False
    source = by_language[language]
    step = {k: v for k, v in step.items() if k not in ("program", "script")}
    if on_host:
        if key == "command":
            raise ValueError(
                "the host entry point has no line for a command map"
            )
        if key == "script":
            source = (
                SUITE_DIR.parent / "fixtures" / "runtime" / source
            ).read_text()
        step["host_program"] = source
    elif key == "program":
        step["command"] = f"{PROGRAM_HEAD[language]} {shlex.quote(source)}"
    elif key == "script":
        step.update(command=PROGRAM_HEAD[language], script=source)
    else:
        step["command"] = source
    expect = step.get("expect", {})
    if expect.keys() & LANGUAGES:
        if language not in expect:
            raise ValueError(
                f"an expect keyed by language holds no {language}"
            )
        step["expect"] = expect[language]
    return step, True


def _for_runtime(case: dict[str, Any], runtime: str) -> dict[str, Any] | None:
    """The case as one runtime runs it, or None when nothing runs there.

    Each step runs as ``_step_for`` maps it to the runtime's language;
    a step with nothing in that language is left out, and a case left
    with no program is not the runtime's (a sandbox runs the plain
    lines). A step's ``expect_on`` keyed by the runtime, then by
    ``runtime@host``, is what it answers differently, and the case's
    ``filesystem`` entry for it is the capabilities it declares. The
    world runs the runtime from its ``RUNTIME_ENTRY``, with the case's
    ``entry`` captures and config laid over it, and a ``tools`` entry
    that names no machine runs on the runtime's.

    Args:
        case (dict[str, Any]): the case as the suite spells it.
        runtime (str): one name from the case's ``runtimes``.
    """
    language = RUNTIME_LANGUAGE[runtime]
    on_host = runtime == HOST_RUNTIME
    steps: list[dict[str, Any]] = []
    programs = 0
    for listed in case["steps"]:
        try:
            step, guest = _step_for(listed, language, on_host)
        except ValueError as exc:
            raise ValueError(f"{case['id']}@{runtime}: {exc}") from exc
        if step is None:
            continue
        programs += guest
        steps.append(_overlay(step, [runtime, f"{runtime}@{HOST}"]))
    if programs == 0 and language is not None:
        return None
    world = copy.deepcopy(case.get("world", {}))
    if not on_host:
        world["machines"] = {
            **_machines(runtime, case),
            **world.get("machines", {}),
        }
        if "tools" in world:
            world["tools"] = {
                name: {"machine": runtime, **entry}
                for name, entry in world["tools"].items()
            }
    variant = {
        **case,
        "id": f"{case['id']}@{runtime}",
        "runtime": runtime,
        "world": world,
        "steps": steps,
        "requires": case.get("requires", []) + RUNTIME_REQUIRES[runtime],
        "optional": runtime in OPTIONAL_RUNTIMES,
    }
    if runtime in case.get("filesystem", {}):
        variant["filesystem"] = {runtime: case["filesystem"][runtime]}
    else:
        variant.pop("filesystem", None)
    return variant


def _machines(runtime: str, case: dict[str, Any]) -> dict[str, Any]:
    """The machines one runtime of a case's matrix runs on, by name.

    The runtime's machine takes its name and runs it from its
    ``RUNTIME_ENTRY``, the case's ``entry`` captures and config laid
    over it. A machine provider's variant adds the case's
    ``also_machines``, each capturing what an ``also_entries`` entry
    names for it and nothing else, that entry's ``config`` laid over its
    own, such as another container.

    Args:
        runtime (str): one name from the case's ``runtimes``.
        case (dict[str, Any]): the case as the suite spells it.
    """
    base = RUNTIME_ENTRY.get(runtime, {})
    override = case.get("entry", {})
    config = {**base.get("config", {}), **override.get("config", {})}
    captures = override.get("captures", base.get("captures"))
    if runtime in MACHINE_PROVIDERS:
        spec: dict[str, Any] = {"provider": runtime, **config}
    elif runtime == "sandlock":
        spec = {"provider": "host", "sandbox": config}
    elif runtime in ENGINE_PROVIDERS:
        spec = {"provider": ENGINE_PROVIDERS[runtime], **config}
    else:
        spec = {"provider": "in_process", "runtime": runtime, **config}
    if captures is not None:
        spec["captures"] = captures
    machines = {runtime: spec}
    for name in case.get("also_machines", []):
        machines[name] = {"provider": runtime, **config, "captures": []}
    for entry in case.get("also_entries", []):
        also = machines[entry["machine"]]
        also.update(entry.get("config", {}))
        also["captures"] = entry["captures"]
    return machines


def _variants(case: dict[str, Any]) -> list[dict[str, Any]]:
    """The case once per runtime and backend it names.

    A case lists ``runtimes`` to pin that one behavior holds whatever
    guest runs it (see ``_for_runtime``), and ``backends`` to pin that it
    holds whatever serves the mount: each backend variant replaces every
    ``ram`` mount with that backend (an S3 one under a key prefix of its
    own, so variants never see each other's objects). Each variant takes
    its runtime's and backend's requirements. A step's ``expect_on``
    keyed by the backend, then by ``runtime@backend``, holds what that
    variant answers differently, merged over its ``expect`` for it only.

    Args:
        case (dict[str, Any]): the case as the suite spells it.
    """
    if "runtimes" in case:
        unknown = [r for r in case["runtimes"] if r not in RUNTIME_LANGUAGE]
        if unknown:
            raise ValueError(f"{case['id']}: unknown runtimes {unknown}")
        only = {
            r for r in os.environ.get("INTEG_RUNTIMES", "").split(",") if r
        }
        variants = []
        for runtime in case["runtimes"]:
            if runtime not in RUNTIME_REQUIRES or (
                only and runtime not in only
            ):
                continue
            variant = _for_runtime(case, runtime)
            if variant is not None:
                variants.extend(_backend_variants(variant))
        return variants
    return _backend_variants(case)


def _backend_variants(case: dict[str, Any]) -> list[dict[str, Any]]:
    backends = case.get("backends")
    if backends is None:
        return [case]
    variants = []
    for backend in backends:
        # `<backend>+cache` serves repeat reads from the file cache.
        base, _, cached = backend.partition("+")
        if cached not in ("", "cache"):
            raise ValueError(f"{case['id']}: unknown backend {backend}")
        world = copy.deepcopy(case.get("world", {}))
        for spec in world.get("mounts", {}).values():
            if spec.get("vfs") == "ram":
                spec["vfs"] = base
                spec["scoped"] = True
                if cached:
                    spec["cache_reads"] = True
        variants.append(
            {
                **case,
                "id": f"{case['id']}@{backend}",
                "backend": backend,
                "world": world,
                "requires": case.get("requires", []) + BACKEND_REQUIRES[base],
            }
        )
    return variants


def _shares(step: dict[str, Any]) -> bool:
    """Whether the step reaches what every case reaches: a machine it
    adds, the box's own bash, the bucket's root.

    Args:
        step (dict[str, Any]): one step of a case.
    """
    return (
        "add_machine" in step
        or step.get("same_as_bash") is True
        or "s3_put" in step
        or any(_shares(branch) for branch in step.get("parallel", []))
    )


def _stands_alone(case: dict[str, Any]) -> bool:
    """Whether the case shares nothing with another: each machine runs
    in this process, each mount is a store of the run's own, and no step
    reaches further. Only such a case runs beside the other cases of its
    host.

    Args:
        case (dict[str, Any]): one variant of a case.
    """
    world = case.get("world", {})
    return (
        all(
            machine.get("provider") == "in_process"
            for machine in world.get("machines", {}).values()
        )
        and all(
            spec.get("vfs") in OWN_STORES
            or (spec.get("vfs") == "s3" and spec.get("scoped") is True)
            for spec in world.get("mounts", {}).values()
        )
        and not any(_shares(step) for step in case.get("steps", []))
    )


def _claim(suite: str, place: int, case: dict[str, Any]) -> bool:
    """Whether this driver runs the case.

    Alone, it runs every case. Beside others, the first to make the
    case's directory in the folder they share does, and a helper asks
    only for a case that stands alone, which leaves the rest to the
    driver it helps, one at a time as before. The directory includes
    the case's position so distinct entries with the same id still run.

    Args:
        suite (str): the suite's name.
        place (int): where the suite lists the case.
        case (dict[str, Any]): one variant of a case.
    """
    if not CLAIMS:
        return True
    if HELPER and not _stands_alone(case):
        return False
    try:
        name = quote(f"{suite}/{place}/{case['id']}", safe="")
        os.mkdir(Path(CLAIMS) / name)
    except FileExistsError:
        return False
    return True


def _backend_keys(backend: str | None, runtime: str | None) -> list[str]:
    """The ``expect_on`` keys a backend variant answers to, weakest first:
    a cached one answers as its backend does, then as itself.

    Args:
        backend (str | None): the variant's backend; None for none.
        runtime (str | None): the variant's runtime; None for none.
    """
    if backend is None:
        return []
    names = dict.fromkeys([backend.partition("+")[0], backend])
    keys = list(names)
    if runtime is not None:
        keys += [f"{runtime}@{name}" for name in names]
    return keys


async def _remove_roots(ws: Workspace) -> None:
    """Remove the directory each disk and ssh backend mount was given.

    Args:
        ws (Workspace): the case's workspace, still open, since an ssh
            root goes over the mount's own connection.
    """
    for entry in ws.mounts():
        vfs = entry.vfs
        if vfs.name == "disk":
            await asyncio.to_thread(shutil.rmtree, vfs.root)
        elif vfs.name == "ssh":
            sftp = await vfs.accessor.sftp()
            await sftp.rmtree(vfs.config.root)


def _exit_status(exc: SystemExit) -> int:
    """The status CPython exits with for an uncaught ``SystemExit``.

    Args:
        exc (SystemExit): what the program raised.
    """
    if exc.code is None:
        return 0
    if isinstance(exc.code, int):
        return exc.code & 0xFF
    print(exc.code, file=sys.stderr)
    return 1


def _run_host_program(
    ws: Workspace,
    loop: asyncio.AbstractEventLoop,
    case_id: str,
    label: str,
    step: dict[str, Any],
) -> list[str]:
    """Run one program the way ``python3 -c`` would, inside ``with ws:``.

    The entry point is ``patch_process``, what ``with ws:`` installs, over the
    case's own loop, which sits idle while the program runs on this
    thread and is driven a call at a time, as a ``with ws:`` block's is.
    The streams, argv and exit status are the interpreter's: an uncaught
    exception prints its traceback and exits 1, ``SystemExit`` exits
    with its code.

    Args:
        ws (Workspace): the case's workspace.
        loop (asyncio.AbstractEventLoop): the loop the workspace was
            built on, not running.
        case_id (str): the case, for failure lines.
        label (str): the step, for failure lines.
        step (dict[str, Any]): the step; ``host_program`` is the source,
            ``stdin`` what the program reads.
    """
    expect = step.get("expect", {})
    newest = _newest_op(ws)
    stdout = io.TextIOWrapper(io.BytesIO(), encoding="utf-8")
    stderr = io.TextIOWrapper(
        io.BytesIO(), encoding="utf-8", errors="backslashreplace"
    )
    stdin = io.TextIOWrapper(
        io.BytesIO(step.get("stdin", "").encode()), encoding="utf-8"
    )
    saved = sys.stdin, sys.stdout, sys.stderr, sys.argv
    patched = patch_process(ws.vfs, loop)
    try:
        sys.stdin, sys.stdout, sys.stderr, sys.argv = (
            stdin,
            stdout,
            stderr,
            ["-c"],
        )
        code = compile(step["host_program"], "<string>", "exec")
        try:
            exec(code, {"__name__": "__main__", "__builtins__": builtins})
            exit_code = 0
        except SystemExit as exc:
            exit_code = _exit_status(exc)
        except BaseException as exc:
            # The program's own frames, as the interpreter prints them:
            # the first frame is this runner's exec.
            traceback.print_exception(
                type(exc),
                exc,
                exc.__traceback__.tb_next if exc.__traceback__ else None,
            )
            exit_code = 1
        stdout.flush()
        stderr.flush()
    finally:
        unpatch_process(patched)
        sys.stdin, sys.stdout, sys.stderr, sys.argv = saved
    out = stdout.buffer.getvalue().decode(errors="replace")
    err = stderr.buffer.getvalue().decode(errors="replace")
    problems = _check(case_id, label, expect, exit_code, out, err)
    seen = _ops_after(ws, newest)
    problems.extend(
        f"{case_id} {label}: {p}" for p in _check_ops(expect, seen)
    )
    return problems


def _run_host_case(suite: str, case: dict[str, Any]) -> list[str]:
    """One host entry point variant, on a loop of its own on this thread.

    A ``with ws:`` block drives its workspace's loop from the block's
    own thread, so the case builds its workspace on a fresh loop here,
    runs each program step between that loop's turns, and runs every
    other step on it. The entry point patches the whole process, which is safe
    because the runner runs one case at a time.

    Args:
        suite (str): the suite, for failure lines.
        case (dict[str, Any]): the variant.
    """
    case_id = f"{suite}/{case['id']}"
    loop = asyncio.new_event_loop()
    try:
        ws = loop.run_until_complete(
            _build_workspace(case.get("world", {}), uuid.uuid4().hex[:8])
        )
        problems: list[str] = []
        try:
            keys = _backend_keys(case.get("backend"), HOST_RUNTIME)
            for index, step in enumerate(case["steps"]):
                step = _overlay(step, keys)
                label = f"step[{index}]"
                if "host_program" in step:
                    problems.extend(
                        _run_host_program(ws, loop, case_id, label, step)
                    )
                else:
                    problems.extend(
                        loop.run_until_complete(
                            _run_step(ws, case_id, label, step)
                        )
                    )
        finally:
            try:
                loop.run_until_complete(_remove_roots(ws))
            finally:
                loop.run_until_complete(ws.close())
        return problems
    finally:
        loop.close()


async def _run_case(suite: str, case: dict[str, Any]) -> list[str]:
    if case.get("runtime") == HOST_RUNTIME:
        return await asyncio.to_thread(_run_host_case, suite, case)
    case_id = f"{suite}/{case['id']}"
    world = case.get("world", {})
    run_id = uuid.uuid4().hex[:8]
    if "build_error" in case:
        try:
            ws = await _build_workspace(world, run_id)
        except Exception as exc:
            if case["build_error"]["contains"] in str(exc):
                return []
            return [
                f"{case_id}: build raised {exc!r}, expected "
                f"{case['build_error']['contains']!r} in the message"
            ]
        await ws.close()
        return [f"{case_id}: expected the world build to fail"]
    ws = await _build_workspace(world, run_id)
    handles = RetainedHandles(ws)
    problems: list[str] = []
    try:
        runtimes = {runtime.name: runtime for runtime in ws.engines()}
        for name, operations in case.get("filesystem", {}).items():
            supported = runtimes[name].filesystem
            for operation, expected in operations.items():
                if (operation in supported) != expected:
                    problems.append(
                        f"{case_id}: {name} filesystem {operation}: "
                        f"expected {expected}, got {operation in supported}"
                    )
        keys = _backend_keys(case.get("backend"), case.get("runtime"))
        for index, step in enumerate(case["steps"]):
            step = _overlay(step, keys)
            if "parallel" in step:
                problems.extend(
                    await _run_parallel(ws, case_id, index, step["parallel"])
                )
            else:
                label = f"step[{index}]"
                problems.extend(
                    await _run_step(ws, case_id, label, step, handles=handles)
                )
    finally:
        try:
            await handles.close()
        finally:
            try:
                await _remove_roots(ws)
            finally:
                await ws.close()
    return problems


def _machine_requires(case: dict[str, Any]) -> list[str]:
    """What the runtimes a case's world machines name need, as the same
    runtime in a ``runtimes`` matrix would."""
    machines = (case.get("world") or {}).get("machines") or {}
    return [
        requirement
        for machine in machines.values()
        for requirement in RUNTIME_REQUIRES.get(
            str(machine.get("runtime")), []
        )
    ]


def suite_paths() -> list[tuple[str, Path]]:
    """Every suite by name, ``<folder>/<name>``, and its file: those under
    integ/runtime, then those in integ/tools' runtime folders."""
    paths = [(path, SUITE_DIR) for path in SUITE_DIR.rglob("*.json")]
    for folder in TOOL_SUITES:
        paths += [
            (path, TOOLS_DIR) for path in (TOOLS_DIR / folder).rglob("*.json")
        ]
    return sorted(
        (path.relative_to(base).with_suffix("").as_posix(), path)
        for path, base in paths
    )


async def main() -> int:
    only = set(sys.argv[1:])
    strict = os.environ.get("INTEG_RUNTIME_STRICT") == "1"
    passed = failed = skipped = 0
    failures: list[str] = []
    for name, path in suite_paths():
        if only and not any(
            name == o or name.startswith(f"{o}/") for o in only
        ):
            continue
        suite = json.loads(path.read_text())
        requires = suite.get("requires", {})
        if isinstance(requires, list):
            host_requires = requires
        else:
            host_requires = requires.get(HOST, [])
        unmet = [r for r in host_requires if not _requirement_met(r)]
        if unmet:
            # The driver a helper works beside says so once.
            if HELPER:
                continue
            if strict and not suite.get("optional", False):
                failures.append(
                    f"{name}: unmet requirements {unmet} "
                    "(INTEG_RUNTIME_STRICT=1)"
                )
                failed += 1
            else:
                print(f"skip {name} (unmet: {', '.join(unmet)})")
                skipped += 1
            continue
        for place, listed in enumerate(suite["cases"]):
            if HOST not in listed.get("hosts", ["python", "typescript"]):
                continue
            for case in _variants(listed):
                if not _claim(name, place, case):
                    continue
                unmet = [
                    r
                    for r in case.get("requires", []) + _machine_requires(case)
                    if not _requirement_met(r)
                ]
                if unmet:
                    if strict and not case.get("optional", False):
                        failures.append(
                            f"{name}/{case['id']}: unmet requirements {unmet} "
                            "(INTEG_RUNTIME_STRICT=1)"
                        )
                        failed += 1
                    else:
                        print(
                            f"skip {name}/{case['id']} (unmet: {', '.join(unmet)})"
                        )
                    continue
                problems = await _run_case(name, case)
                if problems:
                    failed += 1
                    failures.extend(problems)
                    print(f"FAIL {name}/{case['id']}")
                else:
                    passed += 1
                    print(f"ok {name}/{case['id']}")
    if _moto_server is not None:
        _moto_server.stop()
    print(f"\n{passed} passed, {failed} failed, {skipped} suites skipped")
    for line in failures:
        print(f"  {line}")
    return 1 if failures else 0


if __name__ == "__main__":
    sys.exit(asyncio.run(main()))
