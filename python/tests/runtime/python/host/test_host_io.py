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
import os
import subprocess
import sys
from collections.abc import AsyncIterator

import pytest

from mirage import MountMode, Workspace
from mirage.bridge.sync import run_async_from_sync
from mirage.context.serving import callers_own
from mirage.execution.process.types import SpawnRequest
from mirage.observe.store import RAMObserverStore
from mirage.policy import Policy
from mirage.runtime.python.host.host_io import (
    host_io,
    in_host_io,
    with_host_io,
)
from mirage.vfs.ram import RAMVFS
from mirage.workspace.mount.namespace.ram import RAMNamespaceStore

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


# Both tracers take a file as seen before they look its path up. One that
# takes it only after, as coverage does, asks again at every line until the
# lookup returns, on whichever thread runs one.
REMEMBERED = """\
        seen.add(name)
        os.path.realpath(name)
"""
TRACERS = pytest.mark.parametrize(
    "lookup",
    [
        pytest.param(REMEMBERED, id="seen-first"),
        pytest.param(
            """\
        os.path.realpath(name)
        seen.add(name)
""",
            id="seen-after",
        ),
    ],
)


# What the workspace asks of the host for a line an async caller awaits: the
# local machine looks up a program by its path and the folder it starts in,
# and a finalizer the garbage collector runs in the middle of the line looks
# at a source file, as the traceback of asyncio's for a dropped subprocess
# does. Sent into the workspace, the first found no program, the second a
# folder only the mount has, and the third was refused.
AWAITED_LINE = """
import asyncio
import gc
import os

from mirage import EXTERNAL_COMMANDS, MountMode, Workspace
from mirage.policy.base import Policy
from mirage.runtime.python import LocalRuntime
from mirage.vfs.ram import RAMVFS

found = []


class Dropped:
    def __init__(self):
        self.own = self

    def __del__(self):
        found.append(os.path.exists(os.__file__))


class Collects(Policy):
    def pre_command(self, ctx):
        Dropped()
        gc.collect()


async def main(ws):
    for line in ("/bin/echo ran", "mkdir /made; cd /made; /bin/echo ran"):
        result = await ws.shell(line)
        said = await result.stdout_str() + await result.stderr_str()
        print(result.exit_code, said, end="")


with Workspace(
    {"/": RAMVFS()},
    mode=MountMode.WRITE,
    policies=[Collects()],
    machines=[LocalRuntime([EXTERNAL_COMMANDS])],
) as ws:
    asyncio.run(main(ws))
print("found", set(found))
"""


# The host files a workspace keeps for itself, on threads of their own: its
# state store's, a snapshot's tar and a copy's folder. Sent into the
# workspace, each waited on the call it was made for: the session load holds
# a lock while the store makes its folder, and a capture holds every write.
OWN_FILES = """
import asyncio
import os
import tempfile
from pathlib import Path

from mirage import MountMode, Workspace
from mirage.runtime.python.host.host_io import host_io
from mirage.vfs.disk import DiskVFS
from mirage.vfs.ram import RAMVFS
from mirage.workspace.store.disk import DiskWorkspaceStateStore

root = str(Path(tempfile.mkdtemp()).resolve())
state = os.path.join(root, "state")


def kept(top):
    with host_io():
        return sorted(name for _, _, files in os.walk(top) for name in files)


async def main(ws):
    await ws.vfs.write("/a.txt", b"x")
    await ws.shell("echo y > /disk/b.txt")
    await ws.flush_sessions()
    print("history", len(await ws.history()))
    await ws.snapshot(os.path.join(root, "ws.tar"))
    copied = await ws.copy()
    print("copied", await copied.vfs.read("/disk/b.txt"))
    await copied.close()
    print("kept", kept(root))
    print("mounted", os.path.exists(root))
    await ws.delete()
    print("kept", kept(state))


with Workspace(
    {"/": RAMVFS(), "/disk": DiskVFS(os.path.join(root, "disk"))},
    mode=MountMode.WRITE,
    store=DiskWorkspaceStateStore(state),
    session_id="s",
) as ws:
    print("exists", os.path.exists("/nothing"))
    asyncio.run(main(ws))
"""


# A SQLite state store whose file is opened by a call that runs no line and
# no file operation. Opening it looks at the file, and sent into the
# workspace, that look waited on the store it was opening.
SQL_STORE = """
import asyncio
import tempfile
from pathlib import Path

from mirage import MountMode, Workspace
from mirage.vfs.ram import RAMVFS
from mirage.vfs.sql.driver import SqliteDriver
from mirage.workspace.store.sql import SqlWorkspaceStateStore

state = Path(tempfile.mkdtemp()).resolve() / "state.db"

with Workspace(
    {"/": RAMVFS()},
    mode=MountMode.WRITE,
    store=SqlWorkspaceStateStore(SqliteDriver(str(state))),
) as ws:
    print("jobs", asyncio.run(ws.jobs()))
print("kept", state.exists())
"""


# An iterator the caller hands over is the caller's own code, though the
# workspace is what pulls and closes it, at times from inside a backend's
# write: the path it opens is the mount's, not the host file spelled alike.
HANDED_OVER = """
import asyncio
import tempfile
from pathlib import Path

from mirage import MountMode, Workspace
from mirage.vfs.disk import DiskVFS
from mirage.vfs.ram import RAMVFS

root = Path(tempfile.mkdtemp()).resolve()
(root / "note.txt").write_text("host")
note = str(root / "note.txt")


async def source(seen):
    try:
        seen.append(open(note).read())
        yield b"a line\\n"
        yield bytes(2000)
    finally:
        seen.append(open(note).read())


async def main(ws):
    await ws.shell(f"mkdir -p {root}")
    await ws.vfs.write(note, b"mount")
    for name, call in {
        "line": lambda data: ws.shell("read a; cat > /got", stdin=data),
        "write": lambda data: ws.vfs.write("/got", data),
        "disk": lambda data: ws.vfs.write("/disk/got", data),
        "full": lambda data: ws.vfs.write("/small/got", data),
    }.items():
        seen = []
        try:
            await call(source(seen))
        except OSError:
            seen.append("refused")
        print(name, *seen)


mounts = {
    "/": RAMVFS(),
    "/disk": DiskVFS(str(root / "disk")),
    "/small": RAMVFS(capacity=1000),
}
with Workspace(mounts, mode=MountMode.WRITE) as ws:
    asyncio.run(main(ws))
"""


async def chunks(seen: list[bool]) -> AsyncIterator[bytes]:
    """A backend-shaped stream that records the bypass as it yields."""
    for text in (b"a", b"b"):
        seen.append(in_host_io())
        yield text


async def streamed(ws: Workspace) -> None:
    """Run a line whose output the caller pulls."""
    execution = await ws.shell("echo x > /a.txt", stream=True)
    await execution.collect()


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

    @pytest.mark.parametrize(
        "call",
        [
            pytest.param(
                lambda ws: ws.vfs.write("/a.txt", b"x"), id="file-call"
            ),
            pytest.param(lambda ws: ws.shell("echo x > /a.txt"), id="line"),
            pytest.param(streamed, id="streamed-line"),
            pytest.param(
                lambda ws: ws.spawn(
                    SpawnRequest(("touch", "/a.txt"))
                ).communicate(),
                id="spawned-program",
            ),
            pytest.param(
                lambda ws: (
                    ws.runtime_context()
                    .ctx.processes.spawn(SpawnRequest(("touch", "/a.txt")))
                    .communicate()
                ),
                id="program-a-runtime-spawns",
            ),
            pytest.param(lambda ws: ws.explain("touch /a.txt"), id="dry-run"),
        ],
    )
    def test_a_call_an_async_caller_awaits_is_the_workspaces_own(self, call):
        own: list[bool] = []

        class Looks(Policy):
            async def pre_command(self, ctx):
                own.append(in_host_io())

            async def pre_vfs(self, ctx):
                own.append(in_host_io())

        class Sessions(RAMNamespaceStore):
            async def load(self):
                own.append(in_host_io())
                return await super().load()

        class Log(RAMObserverStore):
            async def append(self, path, data):
                own.append(in_host_io())
                await super().append(path, data)

        async def main() -> bool:
            ws = Workspace(
                {"/": RAMVFS()},
                mode=MountMode.WRITE,
                policies=[Looks()],
                session_store=Sessions(),
                observe=Log(),
            )
            await call(ws)
            mine = in_host_io()
            await ws.close()
            return mine

        assert run(main()) is False
        assert own and all(own)

    def test_a_line_an_async_caller_awaits_reaches_the_host(self):
        proc = subprocess.run(
            [sys.executable, "-c", AWAITED_LINE],
            capture_output=True,
            text=True,
            timeout=90,
        )
        assert proc.returncode == 0, proc.stderr
        assert proc.stdout.splitlines() == [
            "0 ran",
            "126 /bin/echo: the working directory /made is not on this host",
            "found {True}",
        ]

    def test_the_workspace_keeps_its_own_files_on_the_host(self):
        proc = subprocess.run(
            [sys.executable, "-c", OWN_FILES],
            capture_output=True,
            text=True,
            timeout=90,
        )
        assert proc.returncode == 0, proc.stderr
        assert proc.stdout.splitlines() == [
            "exists False",
            "history 2",
            "copied b'y\\n'",
            "kept ['b.txt', 'namespace.json', 's.json', 's.jsonl', "
            "'workspace.json', 'ws.tar']",
            "mounted False",
            "kept []",
        ]

    def test_a_sql_store_opens_its_file_on_the_host_whoever_awaits_it(self):
        proc = subprocess.run(
            [sys.executable, "-c", SQL_STORE],
            capture_output=True,
            text=True,
            timeout=30,
        )
        assert proc.returncode == 0, proc.stderr
        assert proc.stdout.splitlines() == ["jobs []", "kept True"]

    @pytest.mark.parametrize("iterator", [True, False])
    def test_a_backend_the_callers_iterator_reaches_is_not_the_callers(
        self, iterator
    ):
        seen = []

        class Source:
            async def __aiter__(self) -> AsyncIterator[bytes]:
                seen.append(in_host_io())
                with host_io():
                    seen.append(in_host_io())
                seen.append(in_host_io())
                yield b""

        async def pulled(given: AsyncIterator[bytes]) -> None:
            with host_io():
                async for _ in given:
                    seen.append(in_host_io())

        source = aiter(Source()) if iterator else Source()
        asyncio.run(pulled(callers_own(source)))
        assert seen == [False, True, False, True]

    def test_an_iterator_the_caller_hands_over_stays_the_callers_own(self):
        proc = subprocess.run(
            [sys.executable, "-c", HANDED_OVER],
            capture_output=True,
            text=True,
            timeout=30,
        )
        assert proc.returncode == 0, proc.stderr
        assert proc.stdout.splitlines() == [
            "line mount mount",
            "write mount mount",
            "disk mount mount",
            "full mount mount refused",
        ]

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

    @TRACERS
    def test_a_tracer_that_resolves_paths_does_not_stop_the_block(
        self, lookup
    ):
        proc = subprocess.run(
            [sys.executable, "-c", TRACED_BLOCK.replace(REMEMBERED, lookup)],
            capture_output=True,
            text=True,
            timeout=90,
        )
        assert proc.returncode == 0, proc.stderr
        assert proc.stdout.splitlines() == ["exists False", "read kept"]

    @TRACERS
    def test_a_tracer_does_not_stop_an_async_call_inside_the_block(
        self, lookup
    ):
        script = TRACED_ASYNC_CALLS.replace(REMEMBERED, lookup)
        proc = subprocess.run(
            [sys.executable, "-c", script],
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
