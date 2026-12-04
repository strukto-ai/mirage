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
import subprocess
import sys
from collections.abc import AsyncIterator

import pytest

from mirage import MountMode, Workspace
from mirage.bridge.sync import run_async_from_sync
from mirage.runtime.python.host.host_io import (
    host_io,
    in_host_io,
    with_host_io,
)
from mirage.vfs.ram import RAMVFS

from .conftest import run

# The configuration the bypass exists for: the mount prefix IS the disk
# VFS's root, so every physical path the backend reaches for is
# spelled exactly like a virtual one. Run in a child process, because a
# regression is an unbounded re-entry that hangs instead of raising.
COLLIDING_ROOT = """
import asyncio
import os
import tempfile
from pathlib import Path

from mirage import MountMode, Workspace
from mirage.vfs.disk import DiskVFS


async def main():
    root = str(Path(tempfile.mkdtemp()).resolve())
    Path(root, "a.txt").write_text("hello")
    mounts = {root + "/": DiskVFS(root=root)}
    with Workspace(mounts, mode=MountMode.WRITE) as ws:
        print("listdir", sorted(os.listdir(root)))
        with open(os.path.join(root, "a.txt")) as f:
            print("read", f.read())
        os.mkdir(os.path.join(root, "sub"))
        print("mkdir", os.path.isdir(os.path.join(root, "sub")))
        result = await ws.shell("cat " + root + "/a.txt")
        print("cat", await result.stdout_str())


asyncio.run(main())
"""


# What a tracer does the first time a line of a file runs, as coverage
# resolves the file's path: a host lookup made by the workspace's own code,
# on the loop serving the block's call. Under a mount at `/` it is spelled
# like a mounted path, and routing it sent that loop back into the
# workspace to wait on itself. Run in a child process, because a
# regression hangs instead of raising.
OWN_HOST_CALL = """
import os

from mirage import MountMode, Workspace
from mirage.policy.base import Policy
from mirage.vfs.ram import RAMVFS

found = []


class Looks(Policy):
    def pre_vfs(self, ctx):
        found.append(os.lstat(os.__file__).st_size > 0)


mounts = {"/": RAMVFS()}
with Workspace(mounts, mode=MountMode.WRITE, policies=[Looks()]) as ws:
    print("exists", os.path.exists("/nothing"))
print("found", bool(found) and all(found))
"""


# What a backend does on its first use: python loads its client module, and
# under a mount at `/` the module's file, like any host file the workspace
# opens on the way, is spelled like a mounted path.
OWN_MODULE_LOAD = """
import importlib
import os
import sys
import tempfile
from pathlib import Path

from mirage import MountMode, Workspace
from mirage.policy.base import Policy
from mirage.vfs.ram import RAMVFS

root = str(Path(tempfile.mkdtemp()).resolve())
Path(root, "mirage_test_client.py").write_text("NAME = 'client'\\n")
Path(root, "own.txt").write_text("host")
sys.path.insert(0, root)
loaded = []


class Loads(Policy):
    def pre_vfs(self, ctx):
        if loaded:
            return
        loaded.append(importlib.import_module("mirage_test_client").NAME)
        with open(os.path.join(root, "own.txt")) as f:
            loaded.append(f.read())


mounts = {"/": RAMVFS()}
with Workspace(mounts, mode=MountMode.WRITE, policies=[Loads()]) as ws:
    with open("/mine.txt", "w") as f:
        f.write("R")
    with open("/mine.txt") as f:
        print("read", f.read())
print("loaded", loaded)
"""


# The same lookup made where no code of the workspace's runs: a tracer
# resolves a file's path the first time one of its lines runs, on every
# thread, the loop's own frames and the first line of a thread the loop
# lent a call included. That thread asked the loop it was lent by, which
# waited on it.
TRACED_BLOCK = """
import os
import sys
import threading

from mirage import MountMode, Workspace
from mirage.vfs.ram import RAMVFS

seen = set()


def tracer(frame, event, arg):
    name = frame.f_code.co_filename
    if event == "call" and name not in seen:
        seen.add(name)
        os.path.realpath(name)
    return None


threading.settrace(tracer)
sys.settrace(tracer)
try:
    with Workspace({"/": RAMVFS()}, mode=MountMode.WRITE) as ws:
        print("exists", os.path.exists("/nothing"))
        with open("/a.txt", "w") as f:
            f.write("kept")
        with open("/a.txt") as f:
            print("read", f.read())
finally:
    sys.settrace(None)
    threading.settrace(None)
"""


# The same tracer while an async caller awaits the workspace on a loop of
# its own inside the block: the first call takes the session-load lock,
# so a lookup sent back into the workspace would wait on that lock.
TRACED_ASYNC_CALLS = """
import asyncio
import os
import sys
import threading

from mirage import MountMode, Workspace
from mirage.vfs.ram import RAMVFS

seen = set()


def tracer(frame, event, arg):
    name = frame.f_code.co_filename
    if event == "call" and name not in seen:
        seen.add(name)
        os.path.realpath(name)
    return None


async def main(ws):
    await ws.vfs.write("/a.txt", b"kept")
    print("read", (await ws.vfs.read("/a.txt")).decode())


with Workspace({"/": RAMVFS()}, mode=MountMode.WRITE) as ws:
    threading.settrace(tracer)
    sys.settrace(tracer)
    try:
        asyncio.run(main(ws))
    finally:
        sys.settrace(None)
        threading.settrace(None)
"""


async def chunks(seen: list[bool]) -> AsyncIterator[bytes]:
    """A backend-shaped stream that records the bypass as it yields."""
    for text in (b"a", b"b"):
        seen.append(in_host_io())
        yield text


class TestDepth:
    def test_nothing_is_serving_by_default(self):
        assert in_host_io() is False

    def test_a_scope_holds_the_bypass_and_gives_it_back(self):
        with host_io():
            assert in_host_io() is True
        assert in_host_io() is False

    def test_scopes_nest(self):
        with host_io():
            with host_io():
                assert in_host_io() is True
            # An op whose core function ran another op's is still
            # serving after the inner one returned.
            assert in_host_io() is True
        assert in_host_io() is False

    def test_a_raising_scope_still_gives_it_back(self):
        with pytest.raises(ValueError):
            with host_io():
                raise ValueError("backend failed")
        assert in_host_io() is False


class TestPatchedFunctions:
    def test_the_patched_functions_answer_nothing_while_a_backend_serves(self):
        ws = Workspace({"/mem/": RAMVFS()}, mode=MountMode.WRITE)
        run(ws.vfs.mkdir("/mem/dir"))
        run(ws.vfs.write("/mem/dir/a.txt", b"a"))
        with ws:
            assert os.listdir("/mem/dir") == ["a.txt"]
            with host_io():
                # The host has no /mem, which is the answer a backend
                # reaching for its own physical path needs.
                assert os.path.exists("/mem/dir/a.txt") is False
                with pytest.raises(FileNotFoundError):
                    os.listdir("/mem/dir")
                with pytest.raises(FileNotFoundError):
                    open("/mem/dir/a.txt")
            assert os.path.exists("/mem/dir/a.txt") is True

    def test_a_disk_root_at_its_own_prefix_does_not_re_enter(self):
        proc = subprocess.run(
            [sys.executable, "-c", COLLIDING_ROOT],
            capture_output=True,
            text=True,
            timeout=90,
        )
        assert proc.returncode == 0, proc.stderr
        assert proc.stdout.splitlines() == [
            "listdir ['a.txt']",
            "read hello",
            "mkdir True",
            "cat hello",
        ]


class TestServing:
    def test_a_call_run_for_a_synchronous_caller_is_the_workspaces_own(self):
        # The coroutine the bridge runs for a call is the workspace
        # serving it, so the entry points answer nothing to what runs in
        # it; the caller's own code, once the call returns, is routed.
        async def asked() -> bool:
            return in_host_io()

        assert in_host_io() is False
        assert run_async_from_sync(asked()) is True
        assert in_host_io() is False

    def test_the_workspace_reaches_the_host_while_it_serves_a_call(self):
        proc = subprocess.run(
            [sys.executable, "-c", OWN_HOST_CALL],
            capture_output=True,
            text=True,
            timeout=90,
        )
        assert proc.returncode == 0, proc.stderr
        assert proc.stdout.splitlines() == ["exists False", "found True"]

    def test_the_workspace_loads_a_module_while_it_serves_a_call(self):
        proc = subprocess.run(
            [sys.executable, "-c", OWN_MODULE_LOAD],
            capture_output=True,
            text=True,
            timeout=90,
        )
        assert proc.returncode == 0, proc.stderr
        assert proc.stdout.splitlines() == [
            "read R",
            "loaded ['client', 'host']",
        ]

    def test_a_tracer_that_resolves_paths_does_not_stop_the_block(self):
        proc = subprocess.run(
            [sys.executable, "-c", TRACED_BLOCK],
            capture_output=True,
            text=True,
            timeout=90,
        )
        assert proc.returncode == 0, proc.stderr
        assert proc.stdout.splitlines() == ["exists False", "read kept"]

    def test_a_tracer_does_not_stop_an_async_call_inside_the_block(self):
        proc = subprocess.run(
            [sys.executable, "-c", TRACED_ASYNC_CALLS],
            capture_output=True,
            text=True,
            timeout=90,
        )
        assert proc.returncode == 0, proc.stderr
        assert proc.stdout.splitlines() == ["read kept"]


class TestStreams:
    def test_a_wrapped_stream_serves_each_chunk_inside_the_bypass(self):
        async def drain():
            seen: list[bool] = []
            outside: list[bool] = []
            async for chunk in with_host_io(chunks(seen)):
                assert chunk in (b"a", b"b")
                outside.append(in_host_io())
            return seen, outside

        seen, outside = run(drain())
        # The backend body runs with the bypass up; the consumer between
        # chunks does not, so a stream cannot leave it held.
        assert seen == [True, True]
        assert outside == [False, False]
